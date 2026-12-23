/**
 * engineAudio.ts — game-ready engine audio for the driving kit.
 *
 * FiringOrderEngineAudio runs the firing-order AudioWorklet synth in
 * ./engineWorklet.js (real per-cylinder firing angles, header delay lines,
 * exhaust waveguides, overrun crackle, turbo/BOV, exterior/cabin listening).
 * If AudioWorklet is unavailable it falls back to a small oscillator synth.
 *
 * ProceduralEngineAudio (the original oscillator starter, including horn())
 * is kept for backwards compatibility.
 *
 * Quick start:
 *   const engine = new FiringOrderEngineAudio({ preset: 'mustang69' });
 *   await engine.start();                  // call from a click / key / touch handler
 *   engine.setState({ rpm: 3200, throttle: 0.8, gear: 3, speedKmh: 90 });
 */

export type EnginePresetId = 'mustang69' | 'subaru22b' | 'harleyFatBoy' | 'f250Highboy' | 'porsche911rs' | 'slsAmg';
export type ListeningPosition = 'exterior' | 'cabin';

export interface EngineState {
  /** Engine speed in RPM. */
  rpm?: number;
  /** Throttle pedal 0..1. A quick drop to ~0 at mid/high RPM triggers overrun pops / BOV flutter. */
  throttle?: number;
  /** Engine load 0..1 (defaults to throttle when omitted). */
  load?: number;
  speedKmh?: number;
  gear?: number;
  /** Ignition cut during a gear shift: boolean or 0..1. */
  shiftCut?: boolean | number;
}

export interface FiringOrderEngineAudioOptions {
  /** Existing AudioContext to use (e.g. shared with other game audio). */
  context?: AudioContext;
  preset?: EnginePresetId | string;
  masterVolume?: number;
  listeningPosition?: ListeningPosition;
  /** Worklet source text. If given, it is loaded from a Blob URL (no fetch needed). */
  workletSource?: string;
  /** Explicit URL of engineWorklet.js (overrides auto-resolution). */
  workletUrl?: string | URL;
  /** Force the oscillator fallback (useful for testing). */
  forceFallback?: boolean;
}

export const ENGINE_PRESETS: Record<EnginePresetId, { name: string; idleRpm: number; redlineRpm: number; turbo: boolean }> = {
  mustang69:    { name: "1969 Ford Mustang Fastback (cross-plane V8)", idleRpm: 750,  redlineRpm: 5800, turbo: false },
  subaru22b:    { name: '1998 Subaru Impreza STI 22B (turbo boxer-4)', idleRpm: 850,  redlineRpm: 7000, turbo: true },
  harleyFatBoy: { name: 'Harley-Davidson Fat Boy (45° V-twin)',       idleRpm: 1000, redlineRpm: 5500, turbo: false },
  f250Highboy:  { name: 'Vintage Ford F-250 Highboy (big-block V8)',   idleRpm: 600,  redlineRpm: 4600, turbo: false },
  porsche911rs: { name: '1973 Porsche 911 Carrera RS (flat-6)',        idleRpm: 900,  redlineRpm: 7300, turbo: false },
  slsAmg:       { name: '2012 Mercedes-Benz SLS AMG Gullwing (6.2L NA M159 cross-plane V8)', idleRpm: 700, redlineRpm: 7200, turbo: false },
};

export const ENGINE_WORKLET_PROCESSOR_NAME = 'firing-order-engine';

/** Wrap worklet source text in a Blob URL that audioWorklet.addModule() accepts. */
export function createWorkletBlobUrl(source: string): string {
  return URL.createObjectURL(new Blob([source], { type: 'application/javascript' }));
}

const loadedContexts = new WeakMap<BaseAudioContext, Promise<void>>();

/**
 * Load engineWorklet.js into a context once per context, via a Blob URL so the
 * server's MIME type for .js never matters. Source resolution order:
 *   1. opts.workletSource (inline text, e.g. bundled by the game)
 *   2. fetch opts.workletUrl, or ./engineWorklet.js next to this module
 *      (new URL(..., import.meta.url) is rewritten by Vite/webpack to the emitted asset)
 *   3. direct audioWorklet.addModule(url) if fetch is unavailable
 */
export function loadEngineWorklet(ctx: BaseAudioContext, opts: FiringOrderEngineAudioOptions = {}): Promise<void> {
  const existing = loadedContexts.get(ctx);
  if (existing) return existing;
  const p = (async () => {
    const addFromSource = async (source: string) => {
      const blobUrl = createWorkletBlobUrl(source);
      try { await ctx.audioWorklet.addModule(blobUrl); } finally { URL.revokeObjectURL(blobUrl); }
    };
    if (opts.workletSource) { await addFromSource(opts.workletSource); return; }
    const url = String(opts.workletUrl ?? new URL('./engineWorklet.js', import.meta.url));
    let text: string | null = null;
    try {
      const res = await fetch(url);
      if (res.ok) text = await res.text();
    } catch { /* fall through to direct addModule */ }
    if (text !== null) await addFromSource(text);
    else await ctx.audioWorklet.addModule(url);
  })();
  loadedContexts.set(ctx, p);
  p.catch(() => loadedContexts.delete(ctx));
  return p;
}

export class FiringOrderEngineAudio {
  readonly options: FiringOrderEngineAudioOptions;
  private ctx: AudioContext | null = null;
  private ownsContext = false;
  private node: AudioWorkletNode | null = null;
  private out: GainNode | null = null;
  private fallback: OscillatorFallback | null = null;
  private started = false;
  private running = false;
  private _usingFallback = false;

  private preset: string;
  private state: EngineState = {};
  private position: ListeningPosition;
  private volume: number;

  constructor(options: FiringOrderEngineAudioOptions = {}) {
    this.options = options;
    this.preset = options.preset ?? 'mustang69';
    this.position = options.listeningPosition ?? 'exterior';
    this.volume = options.masterVolume ?? 0.8;
  }

  get context(): AudioContext | null { return this.ctx; }
  get isRunning(): boolean { return this.running; }
  get usingFallback(): boolean { return this._usingFallback; }
  get currentPreset(): string { return this.preset; }

  /** Create/resume audio and start the engine. Call from a user gesture the first time. */
  async start(): Promise<void> {
    if (!this.ctx) {
      if (this.options.context) {
        this.ctx = this.options.context;
      } else {
        const Ctor: typeof AudioContext | undefined =
          typeof AudioContext !== 'undefined' ? AudioContext : (globalThis as any).webkitAudioContext;
        if (!Ctor) throw new Error('Web Audio API is not available in this environment');
        this.ctx = new Ctor();
        this.ownsContext = true;
      }
      this.out = this.ctx.createGain();
      this.out.gain.value = 1;
      this.out.connect(this.ctx.destination);
    }
    const ctx = this.ctx;
    if (ctx.state === 'suspended') { try { await ctx.resume(); } catch { /* ignored */ } }

    if (!this.node && !this.fallback) {
      const canWorklet = !this.options.forceFallback && typeof AudioWorkletNode !== 'undefined' && !!ctx.audioWorklet;
      if (canWorklet) {
        try {
          await loadEngineWorklet(ctx, this.options);
          const node = new AudioWorkletNode(ctx, ENGINE_WORKLET_PROCESSOR_NAME, {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            processorOptions: { preset: this.preset, masterVolume: this.volume, listeningPosition: this.position, running: true },
          });
          node.onprocessorerror = () => { /* keep the game alive; nothing else to do */ };
          node.connect(this.out!);
          this.node = node;
        } catch (err) {
          console.warn('[engineAudio] AudioWorklet unavailable, using oscillator fallback:', err);
        }
      }
      if (!this.node) {
        this._usingFallback = true;
        this.fallback = new OscillatorFallback(ctx, this.out!);
      }
      // Re-apply anything set before start().
      this.setPreset(this.preset);
      this.setListeningPosition(this.position);
      this.setMasterVolume(this.volume);
      if (Object.keys(this.state).length) this.setState(this.state);
    }

    this.started = true;
    this.running = true;
    this.post({ type: 'running', value: true });
    this.fallback?.setRunning(true);
  }

  /** Fade the engine out (keeps the audio graph alive so start() can restart it). */
  stop(): void {
    this.running = false;
    this.post({ type: 'running', value: false });
    this.fallback?.setRunning(false);
  }

  /** Fully tear down nodes (and close the context if this instance created it). */
  async dispose(): Promise<void> {
    this.stop();
    this.node?.disconnect();
    this.node = null;
    this.fallback?.dispose();
    this.fallback = null;
    this.out?.disconnect();
    this.out = null;
    if (this.ctx && this.ownsContext) { try { await this.ctx.close(); } catch { /* ignored */ } }
    this.ctx = null;
    this.started = false;
  }

  setPreset(id: EnginePresetId | string): void {
    this.preset = id;
    this.post({ type: 'preset', id });
    this.fallback?.setPreset(id);
  }

  setState(state: EngineState): void {
    this.state = { ...this.state, ...state };
    const s: Record<string, unknown> = { ...state };
    if (typeof state.shiftCut === 'boolean') s.shiftCut = state.shiftCut ? 1 : 0;
    this.post({ type: 'state', state: s });
    this.fallback?.setState(this.state);
  }

  setListeningPosition(position: ListeningPosition): void {
    this.position = position;
    this.post({ type: 'position', position });
  }

  setMasterVolume(v: number): void {
    this.volume = Math.max(0, Math.min(2, v));
    this.post({ type: 'volume', value: this.volume });
    this.fallback?.setVolume(this.volume);
  }

  private post(msg: unknown): void {
    // Messages posted before the processor starts are queued by the port, so this is safe any time.
    this.node?.port.postMessage(msg);
  }
}

/** Minimal oscillator engine used only when AudioWorklet cannot run. */
class OscillatorFallback {
  private osc1: OscillatorNode;
  private osc2: OscillatorNode;
  private filter: BiquadFilterNode;
  private gain: GainNode;
  private cylinders = 8;
  private idleRpm = 800;
  private rpm = 800;
  private throttle = 0;
  private volume = 0.8;
  private running = false;

  constructor(private ctx: AudioContext, destination: AudioNode) {
    this.osc1 = ctx.createOscillator();
    this.osc2 = ctx.createOscillator();
    this.filter = ctx.createBiquadFilter();
    this.gain = ctx.createGain();
    this.osc1.type = 'sawtooth';
    this.osc2.type = 'square';
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 400;
    this.gain.gain.value = 0;
    this.osc1.connect(this.filter);
    this.osc2.connect(this.filter);
    this.filter.connect(this.gain);
    this.gain.connect(destination);
    this.osc1.start();
    this.osc2.start();
  }

  setPreset(id: string): void {
    const key = (Object.keys(ENGINE_PRESETS) as EnginePresetId[]).find((k) => k.toLowerCase() === String(id).toLowerCase());
    const cyl: Record<EnginePresetId, number> = { mustang69: 8, subaru22b: 4, harleyFatBoy: 2, f250Highboy: 8, porsche911rs: 6, slsAmg: 8 };
    if (key) { this.cylinders = cyl[key]; this.idleRpm = ENGINE_PRESETS[key].idleRpm; }
    this.apply();
  }
  setState(s: EngineState): void {
    if (typeof s.rpm === 'number') this.rpm = s.rpm;
    if (typeof s.throttle === 'number') this.throttle = s.throttle;
    this.apply();
  }
  setVolume(v: number): void { this.volume = v; this.apply(); }
  setRunning(on: boolean): void { this.running = on; this.apply(); }

  private apply(): void {
    const t = this.ctx.currentTime;
    const rpm = Math.max(this.rpm, this.idleRpm * 0.5);
    // firing frequency = rpm/60 * cylinders/2 for a 4-stroke
    const f = Math.max(12, (rpm / 60) * (this.cylinders / 2) * (this.cylinders === 2 ? 0.9 : 1));
    this.osc1.frequency.setTargetAtTime(f, t, 0.03);
    this.osc2.frequency.setTargetAtTime(f * 0.5, t, 0.03);
    this.filter.frequency.setTargetAtTime(250 + this.throttle * 900 + rpm * 0.08, t, 0.05);
    const g = this.running ? (0.04 + 0.06 * this.throttle) * this.volume : 0;
    this.gain.gain.setTargetAtTime(g, t, 0.06);
  }

  dispose(): void {
    try { this.osc1.stop(); this.osc2.stop(); } catch { /* already stopped */ }
    this.gain.disconnect();
  }
}

/** Original oscillator starter kept for backwards compatibility (includes horn()). */
export class ProceduralEngineAudio {
  private ctx: AudioContext | null = null;
  private osc1: OscillatorNode | null = null;
  private osc2: OscillatorNode | null = null;
  private gain: GainNode | null = null;

  start() {
    if (this.ctx) return;
    const ctx = new AudioContext();
    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const filter = ctx.createBiquadFilter();
    const gain = ctx.createGain();
    osc1.type = 'sawtooth';
    osc2.type = 'triangle';
    filter.type = 'lowpass';
    filter.frequency.value = 320;
    gain.gain.value = 0.08;
    osc1.connect(filter);
    osc2.connect(filter);
    filter.connect(gain);
    gain.connect(ctx.destination);
    osc1.start();
    osc2.start();
    this.ctx = ctx; this.osc1 = osc1; this.osc2 = osc2; this.gain = gain;
  }

  update(speedNorm: number, throttle: number) {
    if (!this.ctx || !this.osc1 || !this.osc2 || !this.gain) return;
    const baseHz = 55 + speedNorm * 140 + throttle * 25;
    this.osc1.frequency.setTargetAtTime(baseHz, this.ctx.currentTime, 0.05);
    this.osc2.frequency.setTargetAtTime(baseHz * 0.5, this.ctx.currentTime, 0.05);
    this.gain.gain.setTargetAtTime(0.05 + throttle * 0.06, this.ctx.currentTime, 0.05);
  }

  horn() {
    if (!this.ctx) return;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = 'sawtooth';
    o.frequency.value = 392;
    g.gain.setValueAtTime(0.12, this.ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.001, this.ctx.currentTime + 0.35);
    o.connect(g); g.connect(this.ctx.destination);
    o.start(); o.stop(this.ctx.currentTime + 0.36);
  }
}
