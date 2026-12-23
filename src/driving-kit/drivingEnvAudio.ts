/**
 * drivingEnvAudio.ts — procedural driving environment & SFX audio for the driving kit.
 *
 * Companion to engineAudio.ts (FiringOrderEngineAudio). Pure Web Audio API nodes fed by
 * pre-generated stereo white / pink / brown / crackle noise buffers — no AudioWorklet,
 * no audio files, works on live AudioContexts and OfflineAudioContext alike.
 *
 * Continuous layers (driven by setState):
 *   - tire roll per surface: asphalt hum, wet-asphalt spray hiss, gravel crackle,
 *     snow crunch, dirt rumble (equal-power crossfades between surfaces)
 *   - tire slip: resonant pavement screech (burnouts / hard cornering) with warble and
 *     stick-slip chatter; loose-surface scrub on gravel / dirt / snow
 *   - speed wind, ambient wind + slow gusts
 *   - rain: exterior wash vs. muffled cabin wash + individual roof/windshield drops
 * One-shots: wiper swipes (wetness-dependent), thunder (distance-dependent), collisions
 *   (thud + metallic crunch + optional glass shatter), sustained per-vehicle horns.
 *
 * Quick start:
 *   const engine = new FiringOrderEngineAudio({ preset: 'mustang69' });
 *   await engine.start();                         // from a click / key / touch handler
 *   const env = new DrivingEnvAudio({ context: engine.context!, preset: 'mustang69' });
 *   await env.start();
 *   env.setState({ speedKmh: 90, slipRatio: 0.05, surface: 'asphalt', rainIntensity: 0.3 });
 */

import type { EnginePresetId, ListeningPosition } from './engineAudio';

/** Same vehicle IDs as engineAudio.ts (EnginePresetId). */
export type VehiclePresetId = EnginePresetId;
export type { ListeningPosition };
export type DrivingSurface = 'asphalt' | 'wet_asphalt' | 'gravel' | 'snow' | 'dirt';

export interface DrivingEnvState {
  /** Vehicle speed over ground, km/h. */
  speedKmh?: number;
  /** Combined lateral/longitudinal tire slip, 0..1+ (0.05 = rolling grip, 0.9 = burnout / big slide). */
  slipRatio?: number;
  surface?: DrivingSurface;
  /** 0..1 */
  rainIntensity?: number;
  /** Ambient wind speed, km/h (gusts are generated internally). */
  windSpeedKmh?: number;
}

export interface DrivingEnvAudioOptions {
  /** Existing context to share (e.g. engine.context). AudioContext or OfflineAudioContext. */
  context?: BaseAudioContext;
  /** Node to connect to (e.g. a shared master bus). Defaults to context.destination. */
  destination?: AudioNode;
  masterVolume?: number;
  listeningPosition?: ListeningPosition;
  /** Default horn voice. */
  preset?: VehiclePresetId | string;
  /** Seed for the generated noise buffers (deterministic output for tests). */
  seed?: number;
}

export interface CollisionOptions {
  /** Add a glass / debris shatter tail. */
  glass?: boolean;
  /** Emphasise the metallic crunch (body panels). Default true. */
  metallic?: boolean;
}

export interface HornPreset {
  name: string;
  /** Fundamental frequencies of the horn's tone(s), Hz. */
  tones: number[];
  wave: OscillatorType;
  /** Brightness: lowpass cutoff on the horn, Hz. */
  cutoff: number;
  /** Relative loudness. */
  level: number;
  /** Attack / release time constants, seconds. */
  attack: number;
  release: number;
  /** Slight pitch droop at the start (air horns), fraction. */
  droop: number;
}

export const HORN_PRESETS: Record<VehiclePresetId, HornPreset> = {
  // F4 / A4 major third — classic American muscle-car dual horn.
  mustang69:    { name: 'Classic American dual-tone muscle horn', tones: [349.23, 440.0],  wave: 'sawtooth', cutoff: 2600, level: 1.0,  attack: 0.012, release: 0.05, droop: 0.01 },
  // Crisp, slightly higher compact dual tone.
  subaru22b:    { name: 'Crisp Japanese compact dual-tone horn',  tones: [415.3, 523.25],  wave: 'square',   cutoff: 3400, level: 0.8,  attack: 0.008, release: 0.035, droop: 0.005 },
  // Single punchy motorcycle horn.
  harleyFatBoy: { name: 'Punchy single-tone motorcycle horn',     tones: [466.16],         wave: 'sawtooth', cutoff: 3000, level: 0.9,  attack: 0.006, release: 0.03, droop: 0.02 },
  // Deep vintage truck dual horn (around D3 / F#3).
  f250Highboy:  { name: 'Deep dual-tone vintage truck horn',      tones: [146.83, 185.0],  wave: 'sawtooth', cutoff: 1500, level: 1.15, attack: 0.03, release: 0.08, droop: 0.035 },
  // Sharp European twin-tone, high/low (around A4 / F#5).
  porsche911rs: { name: 'Sharp European high-low twin-tone horn', tones: [440.0, 739.99],  wave: 'square',   cutoff: 4200, level: 0.85, attack: 0.006, release: 0.03, droop: 0.004 },
  // Refined, assertive German luxury twin-tone (400 Hz / 500 Hz, a major third), smoother sawtooth voicing.
  slsAmg:       { name: 'Refined German luxury twin-tone horn',   tones: [400.0, 500.0],  wave: 'sawtooth', cutoff: 2400, level: 0.95, attack: 0.010, release: 0.045, droop: 0.006 },
};

export const DRIVING_SURFACES: readonly DrivingSurface[] = ['asphalt', 'wet_asphalt', 'gravel', 'snow', 'dirt'];

// ------------------------------------------------------------------ helpers
const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);
const finite = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
const smoothstep = (a: number, b: number, x: number): number => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type NoiseKind = 'white' | 'pink' | 'brown' | 'crackle' | 'drops';

/** Fill one channel with noise, normalised to unit RMS, and crossfade the loop seam. */
function fillNoise(out: Float32Array, kind: NoiseKind, rand: () => number, sampleRate: number): void {
  const n = out.length;
  const fade = Math.min(Math.floor(sampleRate * 0.05), n >> 2);
  const gen = new Float32Array(n + fade);
  if (kind === 'white') {
    for (let i = 0; i < gen.length; i++) gen[i] = rand() * 2 - 1;
  } else if (kind === 'pink') {
    // Paul Kellet's refined pink filter.
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
    for (let i = 0; i < gen.length; i++) {
      const w = rand() * 2 - 1;
      b0 = 0.99886 * b0 + w * 0.0555179;
      b1 = 0.99332 * b1 + w * 0.0750759;
      b2 = 0.969 * b2 + w * 0.153852;
      b3 = 0.8665 * b3 + w * 0.3104856;
      b4 = 0.55 * b4 + w * 0.5329522;
      b5 = -0.7616 * b5 - w * 0.016898;
      gen[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
      b6 = w * 0.115926;
    }
  } else if (kind === 'brown') {
    let last = 0;
    for (let i = 0; i < gen.length; i++) {
      const w = rand() * 2 - 1;
      last = (last + 0.02 * w) / 1.02;
      gen[i] = last;
    }
  } else if (kind === 'drops') {
    // Very sparse raindrop impacts: short ticks with random spacing (~25/s).
    let env = 0, sign = 1;
    const decay = Math.exp(-1 / (sampleRate * 0.0018));
    const pDrop = 25 / sampleRate;
    for (let i = 0; i < gen.length; i++) {
      if (rand() < pDrop) { env = 0.3 + rand() * 0.7; sign = rand() * 2 - 1; }
      gen[i] = sign * env + (rand() * 2 - 1) * env * 0.6;
      env *= decay;
    }
  } else {
    // Sparse short decaying grains (stone/ice chip impacts) over a faint bed.
    let env = 0;
    const decay = Math.exp(-1 / (sampleRate * 0.0025));
    for (let i = 0; i < gen.length; i++) {
      if (rand() < 0.0035) env = 0.4 + rand() * 0.6;
      gen[i] = (rand() * 2 - 1) * (env + 0.03);
      env *= decay;
    }
  }
  // Remove DC, normalise to RMS 0.25 (peaks well below 1 for all kinds).
  let mean = 0;
  for (let i = 0; i < gen.length; i++) mean += gen[i];
  mean /= gen.length;
  let sq = 0;
  for (let i = 0; i < gen.length; i++) { gen[i] -= mean; sq += gen[i] * gen[i]; }
  const k = 0.25 / Math.sqrt(sq / gen.length || 1);
  for (let i = 0; i < gen.length; i++) gen[i] *= k;
  // Seamless loop: out[0..fade) blends the tail continuation into the head.
  for (let i = 0; i < n; i++) out[i] = gen[i];
  for (let i = 0; i < fade; i++) {
    const t = i / fade;
    out[i] = gen[n + i] * (1 - t) + gen[i] * t;
  }
}

interface NoiseBank { white: AudioBuffer; pink: AudioBuffer; brown: AudioBuffer; crackle: AudioBuffer; drops: AudioBuffer }

function makeNoiseBank(ctx: BaseAudioContext, seed: number): NoiseBank {
  const sr = ctx.sampleRate;
  const len = Math.floor(sr * 4);
  const make = (kind: NoiseKind, s: number): AudioBuffer => {
    const buf = ctx.createBuffer(2, len, sr);
    const rand = rng(s);
    fillNoise(buf.getChannelData(0), kind, rand, sr);
    fillNoise(buf.getChannelData(1), kind, rand, sr);
    return buf;
  };
  return { white: make('white', seed + 1), pink: make('pink', seed + 2), brown: make('brown', seed + 3), crackle: make('crackle', seed + 4), drops: make('drops', seed + 5) };
}

interface SurfaceVoice {
  gain: GainNode;
  nodes: AudioNode[];
  sources: AudioScheduledSourceNode[];
}

interface HornVoice {
  osc: OscillatorNode[];
  filter: BiquadFilterNode;
  gain: GainNode;
  preset: HornPreset;
}

// ------------------------------------------------------------------ main class
export class DrivingEnvAudio {
  readonly options: DrivingEnvAudioOptions;
  private ctx: BaseAudioContext | null = null;
  private ownsContext = false;
  private destination: AudioNode | null = null;
  private built = false;
  private running = false;
  private disposed = false;

  private master: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private clipper: WaveShaperNode | null = null;
  private runGain: GainNode | null = null;
  private noise: NoiseBank | null = null;
  private loops: AudioBufferSourceNode[] = [];
  private allNodes: AudioNode[] = [];
  private liveSources: Set<AudioScheduledSourceNode> = new Set();

  // continuous layer nodes
  private surfaces: Partial<Record<DrivingSurface, SurfaceVoice>> = {};
  private gravelGrain: GainNode | null = null;
  private tireBus!: GainNode;
  private tireCabin!: BiquadFilterNode;
  private screechGain!: GainNode;
  private screechBp1!: BiquadFilterNode;
  private screechBp2!: BiquadFilterNode;
  private screechBp3!: BiquadFilterNode;
  private screechWarble!: OscillatorNode;
  private screechWarbleDepth!: GainNode;
  private screechChatter!: GainNode;
  private screechLfoRate!: OscillatorNode;
  private looseGain!: GainNode;
  private looseBp!: BiquadFilterNode;
  private windSpeedGain!: GainNode;
  private windSpeedLp!: BiquadFilterNode;
  private ambientGain!: GainNode;
  private ambientLp!: BiquadFilterNode;
  private gustDepth!: GainNode;
  private windCabin!: BiquadFilterNode;
  private rainExtGain!: GainNode;
  private rainExtHp!: BiquadFilterNode;
  private rainCabinGain!: GainNode;
  private rainDropsGain!: GainNode;
  private rainDropsMod!: GainNode;
  private sfxBus!: GainNode;
  private wiperBus!: GainNode;
  private hornBus!: GainNode;
  private hornCabin!: BiquadFilterNode;

  // state
  private state: Required<DrivingEnvState> = { speedKmh: 0, slipRatio: 0, surface: 'asphalt', rainIntensity: 0, windSpeedKmh: 0 };
  private position: ListeningPosition;
  private volume: number;
  private hornPreset: string;
  private horn: HornVoice | null = null;
  private hornActive = false;
  private rand: () => number;

  constructor(options: DrivingEnvAudioOptions = {}) {
    this.options = options;
    this.position = options.listeningPosition ?? 'exterior';
    this.volume = clamp(finite(options.masterVolume, 0.8), 0, 2);
    this.hornPreset = options.preset ?? 'mustang69';
    this.rand = rng(finite(options.seed, 0x5eed) + 99);
  }

  get context(): BaseAudioContext | null { return this.ctx; }
  get isRunning(): boolean { return this.running; }
  get listeningPosition(): ListeningPosition { return this.position; }
  get currentHornPreset(): string { return this.hornPreset; }
  get isHornActive(): boolean { return this.hornActive; }

  /** Build the graph (once) and fade the ambience in. Call from a user gesture the first time. */
  async start(): Promise<void> {
    if (this.disposed) throw new Error('DrivingEnvAudio has been disposed');
    if (!this.ctx) {
      if (this.options.context) {
        this.ctx = this.options.context;
      } else {
        const Ctor: typeof AudioContext | undefined =
          typeof AudioContext !== 'undefined' ? AudioContext : (globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Ctor) throw new Error('Web Audio API is not available in this environment');
        this.ctx = new Ctor();
        this.ownsContext = true;
      }
    }
    const ctx = this.ctx;
    // Only live contexts can be resumed; an OfflineAudioContext is started by startRendering().
    if (!this.isOffline(ctx) && (ctx as AudioContext).state === 'suspended') {
      try { await (ctx as AudioContext).resume(); } catch { /* ignored */ }
    }
    if (!this.built) this.build();
    this.running = true;
    const t = ctx.currentTime;
    this.runGain!.gain.cancelScheduledValues(t);
    this.runGain!.gain.setTargetAtTime(1, t, 0.05);
    if (this.hornActive) this.startHornVoice(t);
  }

  /** Fade all ambience and the horn out (graph stays alive so start() can resume it). */
  stop(): void {
    this.running = false;
    if (!this.built || !this.ctx) return;
    const t = this.ctx.currentTime;
    this.runGain!.gain.cancelScheduledValues(t);
    this.runGain!.gain.setTargetAtTime(0, t, 0.06);
    this.releaseHornVoice(t);
  }

  /** Fully tear down nodes (and close the context if this instance created it). */
  async dispose(): Promise<void> {
    this.running = false;
    this.disposed = true;
    for (const s of this.loops) { try { s.stop(); } catch { /* already stopped */ } }
    for (const s of this.liveSources) { try { s.stop(); } catch { /* already stopped */ } }
    this.loops = [];
    this.liveSources.clear();
    for (const n of this.allNodes) { try { n.disconnect(); } catch { /* ignored */ } }
    this.allNodes = [];
    this.master?.disconnect();
    this.limiter?.disconnect();
    this.clipper?.disconnect();
    this.master = null;
    this.limiter = null;
    this.clipper = null;
    this.built = false;
    this.horn = null;
    this.hornActive = false;
    if (this.ctx && this.ownsContext) { try { await (this.ctx as AudioContext).close(); } catch { /* ignored */ } }
    this.ctx = null;
  }

  setMasterVolume(v: number): void {
    this.volume = clamp(finite(v, this.volume), 0, 2);
    if (this.built && this.ctx) this.master!.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.03);
  }

  setListeningPosition(position: ListeningPosition): void {
    this.position = position === 'cabin' ? 'cabin' : 'exterior';
    if (this.built) this.applyPosition(this.ctx!.currentTime);
  }

  /** Update continuous driving / weather state. Omitted fields keep their previous value. */
  setState(state: DrivingEnvState): void {
    const s = this.state;
    if (state.speedKmh !== undefined) s.speedKmh = clamp(finite(state.speedKmh, s.speedKmh), 0, 500);
    if (state.slipRatio !== undefined) s.slipRatio = clamp(finite(state.slipRatio, s.slipRatio), 0, 5);
    if (state.surface !== undefined && DRIVING_SURFACES.includes(state.surface)) s.surface = state.surface;
    if (state.rainIntensity !== undefined) s.rainIntensity = clamp(finite(state.rainIntensity, s.rainIntensity), 0, 1);
    if (state.windSpeedKmh !== undefined) s.windSpeedKmh = clamp(finite(state.windSpeedKmh, s.windSpeedKmh), 0, 300);
    if (this.built) this.applyState(this.ctx!.currentTime);
  }

  getState(): Readonly<Required<DrivingEnvState>> { return { ...this.state }; }

  // ------------------------------------------------------------ one-shots
  /**
   * One wiper pass (call once per swipe; alternate direction is handled internally).
   * wetness 0 = dry glass (squeaky stick-slip chatter), 1 = soaking (soft, wet swish).
   */
  triggerWiperSwipe(wetness: number): void {
    if (!this.canPlay()) return;
    const ctx = this.ctx!;
    const w = clamp(finite(wetness, 0.5), 0, 1);
    const t0 = ctx.currentTime + 0.005;
    const dur = 0.42;
    const cabin = this.position === 'cabin';
    const level = (cabin ? 0.55 : 0.14) * (0.85 + 0.15 * w);
    const dir = this.wiperDir; this.wiperDir = -this.wiperDir;

    const src = this.oneshotSource(this.noise!.white, t0, dur + 0.05, 0.9 + this.rand() * 0.2);
    const bp = ctx.createBiquadFilter();
    bp.type = 'bandpass';
    bp.Q.value = 1.6 + (1 - w) * 4.5;            // dry = narrower, squeakier resonance
    const f0 = 1100 + (1 - w) * 1500, f1 = 1900 + (1 - w) * 1900;
    bp.frequency.setValueAtTime(dir > 0 ? f0 : f1, t0);
    bp.frequency.exponentialRampToValueAtTime(dir > 0 ? f1 : f0, t0 + dur * 0.8);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 9000 - w * 5500;         // wet = duller
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(level, t0 + 0.05);
    g.gain.setValueAtTime(level, t0 + dur * 0.55);
    g.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);
    g.gain.linearRampToValueAtTime(0, t0 + dur + 0.02);
    src.connect(bp); bp.connect(lp); lp.connect(g);

    // Stick-slip chatter: amplitude modulation that is strong on dry glass and gone when wet.
    const chatterAmt = (1 - w) * (1 - w);
    if (chatterAmt > 0.01) {
      const lfo = ctx.createOscillator();
      lfo.type = 'sawtooth';
      lfo.frequency.setValueAtTime(38 + (1 - w) * 30, t0);
      lfo.frequency.linearRampToValueAtTime(26 + (1 - w) * 20, t0 + dur);
      const depth = ctx.createGain();
      depth.gain.value = 0.5 * chatterAmt;
      lfo.connect(depth); depth.connect(g.gain);
      lfo.start(t0); lfo.stop(t0 + dur + 0.03);
      this.track(lfo);
      // faint squeak tone riding the chatter
      const sq = ctx.createOscillator();
      sq.type = 'triangle';
      sq.frequency.setValueAtTime(1900 + (1 - w) * 900, t0);
      sq.frequency.exponentialRampToValueAtTime(2600 + (1 - w) * 1200, t0 + dur * 0.7);
      const sqg = ctx.createGain();
      sqg.gain.setValueAtTime(0, t0);
      sqg.gain.linearRampToValueAtTime(level * 0.18 * chatterAmt, t0 + 0.08);
      sqg.gain.exponentialRampToValueAtTime(0.0004, t0 + dur * 0.9);
      sqg.gain.linearRampToValueAtTime(0, t0 + dur);
      sq.connect(sqg); sqg.connect(this.wiperBus);
      sq.start(t0); sq.stop(t0 + dur + 0.01);
      this.track(sq);
    }
    // Rubber reversal "thunk" at the end of the stroke.
    const th = ctx.createOscillator();
    th.type = 'sine';
    th.frequency.setValueAtTime(160, t0 + dur * 0.85);
    th.frequency.exponentialRampToValueAtTime(70, t0 + dur + 0.06);
    const thg = ctx.createGain();
    thg.gain.setValueAtTime(0, t0 + dur * 0.85);
    thg.gain.linearRampToValueAtTime(level * 0.35, t0 + dur * 0.86);
    thg.gain.exponentialRampToValueAtTime(0.0004, t0 + dur + 0.07);
    th.connect(thg); thg.connect(this.wiperBus);
    th.start(t0 + dur * 0.85); th.stop(t0 + dur + 0.08);
    this.track(th);

    g.connect(this.wiperBus);
  }
  private wiperDir = 1;

  /** Rolling thunder. distance01: 0 = close crack + boom, 1 = distant low rumble. */
  triggerThunder(distance01: number): void {
    if (!this.canPlay()) return;
    const ctx = this.ctx!;
    const d = clamp(finite(distance01, 0.5), 0, 1);
    const t0 = ctx.currentTime + 0.005;
    const cabin = this.position === 'cabin';
    const dur = 2.2 + d * 3.0;
    const level = (0.9 - 0.55 * d) * (cabin ? 0.7 : 1);

    // Rumble body: brown noise through a lowpass that darkens with distance, with rolling swells.
    const src = this.oneshotSource(this.noise!.brown, t0, dur + 0.1, 0.8 + this.rand() * 0.4);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(900 - 650 * d, t0);
    lp.frequency.exponentialRampToValueAtTime(140 - 70 * d, t0 + dur);
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = 28;
    const g = ctx.createGain();
    const attack = 0.015 + d * 0.6;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(level, t0 + attack);
    // rolling decays: a few swells
    const rolls = 3 + Math.floor(this.rand() * 2);
    for (let i = 1; i <= rolls; i++) {
      const tr = t0 + attack + (dur - attack) * (i / (rolls + 1));
      g.gain.exponentialRampToValueAtTime(level * (0.25 + 0.2 * this.rand()), tr - 0.05);
      g.gain.linearRampToValueAtTime(level * (0.7 - 0.5 * (i / rolls)) * (0.7 + 0.5 * this.rand()), tr + 0.08);
    }
    g.gain.exponentialRampToValueAtTime(0.0005, t0 + dur);
    g.gain.linearRampToValueAtTime(0, t0 + dur + 0.05);
    src.connect(hp); hp.connect(lp); lp.connect(g); g.connect(this.sfxBus);

    // Sub boom.
    const sub = ctx.createOscillator();
    sub.type = 'sine';
    sub.frequency.setValueAtTime(70 - 20 * d, t0);
    sub.frequency.exponentialRampToValueAtTime(32, t0 + 1.2);
    const subg = ctx.createGain();
    subg.gain.setValueAtTime(0, t0);
    subg.gain.linearRampToValueAtTime(level * 0.7, t0 + attack + 0.03);
    subg.gain.exponentialRampToValueAtTime(0.0005, t0 + Math.min(dur, 1.8 + d));
    sub.connect(subg); subg.connect(this.sfxBus);
    sub.start(t0); sub.stop(t0 + Math.min(dur, 1.8 + d) + 0.02);
    this.track(sub);

    // Close crack: short bright burst, fades out with distance.
    const crack = (1 - d) * (1 - d);
    if (crack > 0.02) {
      const cs = this.oneshotSource(this.noise!.white, t0, 0.35, 1);
      const cbp = ctx.createBiquadFilter();
      cbp.type = 'bandpass';
      cbp.frequency.setValueAtTime(2600, t0);
      cbp.frequency.exponentialRampToValueAtTime(500, t0 + 0.3);
      cbp.Q.value = 0.7;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0, t0);
      cg.gain.linearRampToValueAtTime(0.8 * crack * (cabin ? 0.6 : 1), t0 + 0.004);
      cg.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.3);
      cg.gain.linearRampToValueAtTime(0, t0 + 0.33);
      cs.connect(cbp); cbp.connect(cg); cg.connect(this.sfxBus);
    }
  }

  /** Impact: low thud + metallic crunch (+ optional glass shatter), scaled by intensity 0..1. */
  triggerCollision(intensity01: number, options: CollisionOptions = {}): void {
    if (!this.canPlay()) return;
    const ctx = this.ctx!;
    const k = clamp(finite(intensity01, 0.5), 0, 1);
    if (k <= 0.001) return;
    const metallic = options.metallic ?? true;
    const t0 = ctx.currentTime + 0.003;
    const level = 0.25 + 0.75 * k;

    // Thud: pitch-dropping sine + lowpassed noise punch.
    const thud = ctx.createOscillator();
    thud.type = 'sine';
    thud.frequency.setValueAtTime(120 + 40 * k, t0);
    thud.frequency.exponentialRampToValueAtTime(38, t0 + 0.25);
    const tg = ctx.createGain();
    tg.gain.setValueAtTime(0, t0);
    tg.gain.linearRampToValueAtTime(0.9 * level, t0 + 0.005);
    tg.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.3 + 0.2 * k);
    thud.connect(tg); tg.connect(this.sfxBus);
    thud.start(t0); thud.stop(t0 + 0.55);
    this.track(thud);

    const punch = this.oneshotSource(this.noise!.pink, t0, 0.25, 1);
    const plp = ctx.createBiquadFilter();
    plp.type = 'lowpass';
    plp.frequency.value = 500 + 1500 * k;
    const pg = ctx.createGain();
    pg.gain.setValueAtTime(0, t0);
    pg.gain.linearRampToValueAtTime(0.8 * level, t0 + 0.003);
    pg.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.18);
    punch.connect(plp); plp.connect(pg); pg.connect(this.sfxBus);

    // Metallic crunch: inharmonic ringing partials, excited by a noise burst, with fast irregular decay.
    if (metallic) {
      const partials = [523, 877, 1319, 1877, 2633, 3511];
      const ring = 0.25 + 0.6 * k;
      partials.forEach((f, i) => {
        const o = ctx.createOscillator();
        o.type = i % 2 ? 'square' : 'triangle';
        const det = 1 + (this.rand() - 0.5) * 0.03;
        o.frequency.setValueAtTime(f * det, t0);
        o.frequency.exponentialRampToValueAtTime(f * det * (0.97 - 0.03 * this.rand()), t0 + ring);
        const og = ctx.createGain();
        const a = 0.16 * level / (1 + i * 0.5);
        const dec = ring * (0.35 + 0.65 * this.rand());
        og.gain.setValueAtTime(0, t0);
        og.gain.linearRampToValueAtTime(a, t0 + 0.002 + i * 0.001);
        og.gain.exponentialRampToValueAtTime(0.0004, t0 + dec);
        og.gain.linearRampToValueAtTime(0, t0 + dec + 0.02);
        o.connect(og); og.connect(this.sfxBus);
        o.start(t0); o.stop(t0 + dec + 0.03);
        this.track(o);
      });
      const crunch = this.oneshotSource(this.noise!.crackle, t0, 0.3 + 0.3 * k, 1);
      const cb = ctx.createBiquadFilter();
      cb.type = 'bandpass';
      cb.frequency.value = 2200;
      cb.Q.value = 0.8;
      const cg = ctx.createGain();
      cg.gain.setValueAtTime(0, t0);
      cg.gain.linearRampToValueAtTime(0.7 * level, t0 + 0.004);
      cg.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.3 + 0.3 * k);
      crunch.connect(cb); cb.connect(cg); cg.connect(this.sfxBus);
    }

    // Glass shatter: bright burst + scattered tinkling shards.
    if (options.glass) {
      const gs = this.oneshotSource(this.noise!.white, t0, 0.2, 1);
      const gh = ctx.createBiquadFilter();
      gh.type = 'highpass';
      gh.frequency.value = 3500;
      const gg = ctx.createGain();
      gg.gain.setValueAtTime(0, t0);
      gg.gain.linearRampToValueAtTime(0.5 * level, t0 + 0.002);
      gg.gain.exponentialRampToValueAtTime(0.0005, t0 + 0.15);
      gs.connect(gh); gh.connect(gg); gg.connect(this.sfxBus);
      const shards = Math.round(8 + 16 * k);
      for (let i = 0; i < shards; i++) {
        const ts = t0 + 0.02 + Math.pow(this.rand(), 1.5) * (0.5 + 0.5 * k);
        const o = ctx.createOscillator();
        o.type = 'sine';
        o.frequency.value = 3000 + this.rand() * 6500;
        const og = ctx.createGain();
        const a = (0.04 + 0.08 * this.rand()) * level;
        const dec = 0.03 + this.rand() * 0.12;
        og.gain.setValueAtTime(0, ts);
        og.gain.linearRampToValueAtTime(a, ts + 0.0015);
        og.gain.exponentialRampToValueAtTime(0.0003, ts + dec);
        o.connect(og); og.connect(this.sfxBus);
        o.start(ts); o.stop(ts + dec + 0.01);
        this.track(o);
      }
    }
  }

  /**
   * Sustained horn: setHorn(true) sounds it until setHorn(false). Quick taps work for
   * multi-honk challenges. presetId optionally switches the vehicle horn voice.
   */
  setHorn(active: boolean, presetId?: VehiclePresetId | string): void {
    if (presetId !== undefined) this.hornPreset = String(presetId);
    this.hornActive = !!active;
    if (!this.built || !this.ctx) return;
    const t = this.ctx.currentTime;
    if (this.hornActive && this.running) this.startHornVoice(t);
    else this.releaseHornVoice(t);
  }

  // ------------------------------------------------------------ internals
  private isOffline(ctx: BaseAudioContext): boolean {
    return typeof OfflineAudioContext !== 'undefined' && ctx instanceof OfflineAudioContext;
  }

  private canPlay(): boolean {
    return this.built && this.running && !this.disposed && !!this.ctx;
  }

  private track<T extends AudioNode>(n: T): T { this.allNodes.push(n); return n; }

  private trackSource<T extends AudioScheduledSourceNode>(s: T): T {
    this.liveSources.add(s);
    s.onended = () => { this.liveSources.delete(s); try { s.disconnect(); } catch { /* ignored */ } };
    return s;
  }

  private loopSource(buf: AudioBuffer, rate = 1): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    // Random offsets decorrelate layers that share a buffer.
    s.start(this.ctx!.currentTime, this.rand() * buf.duration * 0.9);
    this.loops.push(s);
    return s;
  }

  private oneshotSource(buf: AudioBuffer, t0: number, dur: number, rate: number): AudioBufferSourceNode {
    const s = this.ctx!.createBufferSource();
    s.buffer = buf;
    s.loop = true;
    s.playbackRate.value = rate;
    s.start(t0, this.rand() * buf.duration * 0.8);
    s.stop(t0 + dur + 0.05);
    this.trackSource(s);
    return s;
  }

  private gain(v: number): GainNode { const g = this.ctx!.createGain(); g.gain.value = v; return this.track(g); }
  private filter(type: BiquadFilterType, freq: number, q = 0.707): BiquadFilterNode {
    const f = this.ctx!.createBiquadFilter();
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    return this.track(f);
  }

  private build(): void {
    const ctx = this.ctx!;
    this.destination = this.options.destination ?? ctx.destination;
    this.noise = makeNoiseBank(ctx, finite(this.options.seed, 0x5eed));

    this.master = ctx.createGain();
    this.master.gain.value = this.volume;
    this.limiter = ctx.createDynamicsCompressor();
    this.limiter.threshold.value = -6;
    this.limiter.knee.value = 6;
    this.limiter.ratio.value = 12;
    this.limiter.attack.value = 0.002;
    this.limiter.release.value = 0.15;
    this.runGain = ctx.createGain();
    this.runGain.gain.value = 0;
    this.runGain.connect(this.master);
    this.master.connect(this.limiter);
    // Gentle safety soft-clip: transparent below ~0.7, asymptotes to 0.98 (never exceeds full scale).
    this.clipper = ctx.createWaveShaper();
    const N = 2048, curve = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const x = (i / (N - 1)) * 2 - 1;
      const ax = Math.abs(x);
      const y = ax <= 0.7 ? ax : 0.7 + 0.28 * Math.tanh((ax - 0.7) / 0.28);
      curve[i] = Math.sign(x) * y;
    }
    this.clipper.curve = curve;
    this.clipper.oversample = '2x';
    this.limiter.connect(this.clipper);
    this.clipper.connect(this.destination);

    // ---- tires: surface voices -> tireBus -> cabin lowpass -> runGain
    this.tireBus = this.gain(1);
    this.tireCabin = this.filter('lowpass', 20000);
    this.tireBus.connect(this.tireCabin);
    this.tireCabin.connect(this.runGain);

    const surfaceVoice = (build: (v: SurfaceVoice) => AudioNode): SurfaceVoice => {
      const v: SurfaceVoice = { gain: this.gain(0), nodes: [], sources: [] };
      const tail = build(v);
      tail.connect(v.gain);
      v.gain.connect(this.tireBus);
      return v;
    };

    // asphalt: low road hum (brown) + mid texture (pink band)
    this.surfaces.asphalt = surfaceVoice(() => {
      const b = this.loopSource(this.noise!.brown);
      const blp = this.filter('lowpass', 220, 0.8);
      const bg = this.gain(1.6);
      b.connect(blp); blp.connect(bg);
      const mix = this.gain(1);
      bg.connect(mix);
      const p = this.loopSource(this.noise!.pink, 1.01);
      const pbp = this.filter('bandpass', 900, 0.6);
      p.connect(pbp); pbp.connect(mix);
      return mix;
    });
    // wet asphalt: spray hiss — bright highpassed noise plus a watery band
    this.surfaces.wet_asphalt = surfaceVoice(() => {
      const w = this.loopSource(this.noise!.white);
      const hp = this.filter('highpass', 1800, 0.6);
      const lp = this.filter('lowpass', 9000);
      w.connect(hp); hp.connect(lp);
      const b = this.loopSource(this.noise!.brown, 0.97);
      const blp = this.filter('lowpass', 260);
      const bg = this.gain(1.0);
      b.connect(blp); blp.connect(bg);
      const mix = this.gain(1);
      bg.connect(mix); lp.connect(mix);
      return mix;
    });
    // gravel: granular crackle (amplitude-fluttered) + low rumble
    this.surfaces.gravel = surfaceVoice(() => {
      const c = this.loopSource(this.noise!.crackle);
      const bp = this.filter('bandpass', 2400, 0.5);
      this.gravelGrain = this.gain(1);
      c.connect(bp); bp.connect(this.gravelGrain);
      // fast irregular flutter from two slow-ish LFOs multiplied via chained gains
      const flutter = this.gain(1);
      this.gravelGrain.connect(flutter);
      const l1 = ctx.createOscillator(); l1.type = 'sine'; l1.frequency.value = 17.3;
      const l2 = ctx.createOscillator(); l2.type = 'triangle'; l2.frequency.value = 6.1;
      const d1 = this.gain(0.35), d2 = this.gain(0.25);
      l1.connect(d1); d1.connect(flutter.gain);
      l2.connect(d2); d2.connect(flutter.gain);
      l1.start(); l2.start();
      this.loops.push(l1 as unknown as AudioBufferSourceNode, l2 as unknown as AudioBufferSourceNode);
      const b = this.loopSource(this.noise!.brown, 1.03);
      const blp = this.filter('lowpass', 300);
      const bg = this.gain(1.3);
      b.connect(blp); blp.connect(bg);
      const mix = this.gain(1);
      flutter.connect(mix); bg.connect(mix);
      return mix;
    });
    // snow: soft muffled crunch — crackle heavily lowpassed + soft low bed
    this.surfaces.snow = surfaceVoice(() => {
      const c = this.loopSource(this.noise!.crackle, 0.93);
      const lp = this.filter('lowpass', 4500, 0.7);
      const bp = this.filter('highpass', 1500, 0.6);
      c.connect(lp); lp.connect(bp);
      const b = this.loopSource(this.noise!.pink, 0.9);
      const blp = this.filter('lowpass', 350);
      const bg = this.gain(0.7);
      b.connect(blp); blp.connect(bg);
      const mix = this.gain(1.3);
      bp.connect(mix); bg.connect(mix);
      return mix;
    });
    // dirt: low rumble + mid chatter
    this.surfaces.dirt = surfaceVoice(() => {
      const b = this.loopSource(this.noise!.brown, 1.05);
      const blp = this.filter('lowpass', 220, 1.0);
      const bg = this.gain(1.8);
      b.connect(blp); blp.connect(bg);
      const c = this.loopSource(this.noise!.crackle, 1.07);
      const clp = this.filter('lowpass', 900);
      const cg = this.gain(0.45);
      c.connect(clp); clp.connect(cg);
      const mix = this.gain(1);
      bg.connect(mix); cg.connect(mix);
      return mix;
    });

    // ---- slip screech: white -> 3 resonant bandpasses, warble on freq, stick-slip chatter on gain
    {
      const s = this.loopSource(this.noise!.white, 1.0);
      this.screechBp1 = this.filter('bandpass', 1050, 9);
      this.screechBp2 = this.filter('bandpass', 2150, 12);
      this.screechBp3 = this.filter('bandpass', 3300, 14);
      const g2 = this.gain(0.55), g3 = this.gain(0.3);
      s.connect(this.screechBp1);
      s.connect(this.screechBp2);
      s.connect(this.screechBp3);
      const mix = this.gain(1);
      this.screechBp1.connect(mix);
      this.screechBp2.connect(g2); g2.connect(mix);
      this.screechBp3.connect(g3); g3.connect(mix);
      this.screechChatter = this.gain(1);
      mix.connect(this.screechChatter);
      this.screechGain = this.gain(0);
      this.screechChatter.connect(this.screechGain);
      this.screechGain.connect(this.tireBus);

      this.screechWarble = ctx.createOscillator();
      this.screechWarble.type = 'sine';
      this.screechWarble.frequency.value = 5.5;
      this.screechWarbleDepth = this.gain(0);
      this.screechWarble.connect(this.screechWarbleDepth);
      this.screechWarbleDepth.connect(this.screechBp1.detune);
      const d2 = this.gain(1.3), d3 = this.gain(0.8);
      this.screechWarbleDepth.connect(d2); d2.connect(this.screechBp2.detune);
      this.screechWarbleDepth.connect(d3); d3.connect(this.screechBp3.detune);
      this.screechWarble.start();
      this.loops.push(this.screechWarble as unknown as AudioBufferSourceNode);

      // stick-slip chatter: fast AM whose depth grows with slip
      this.screechLfoRate = ctx.createOscillator();
      this.screechLfoRate.type = 'sawtooth';
      this.screechLfoRate.frequency.value = 23;
      const chatDepth = this.gain(0);
      this.screechLfoRate.connect(chatDepth);
      chatDepth.connect(this.screechChatter.gain);
      this.screechLfoRate.start();
      this.loops.push(this.screechLfoRate as unknown as AudioBufferSourceNode);
      (this as unknown as { chatDepth: GainNode }).chatDepth = chatDepth;

      // loose-surface scrub (gravel / dirt / snow slides): gritty band, no tonal squeal
      const l = this.loopSource(this.noise!.crackle, 1.1);
      this.looseBp = this.filter('bandpass', 1500, 0.8);
      this.looseGain = this.gain(0);
      l.connect(this.looseBp); this.looseBp.connect(this.looseGain);
      this.looseGain.connect(this.tireBus);
    }

    // ---- wind: speed wind + ambient wind with gusts -> cabin lowpass
    this.windCabin = this.filter('lowpass', 20000);
    this.windCabin.connect(this.runGain);
    {
      const p = this.loopSource(this.noise!.pink, 0.95);
      this.windSpeedLp = this.filter('lowpass', 500, 0.7);
      this.windSpeedGain = this.gain(0);
      p.connect(this.windSpeedLp); this.windSpeedLp.connect(this.windSpeedGain);
      this.windSpeedGain.connect(this.windCabin);
      // whistle band around the A-pillars
      const w = this.loopSource(this.noise!.white, 1.02);
      const wbp = this.filter('bandpass', 1700, 3);
      const wg = this.gain(0.25);
      w.connect(wbp); wbp.connect(wg); wg.connect(this.windSpeedGain);

      const a = this.loopSource(this.noise!.brown, 0.9);
      this.ambientLp = this.filter('lowpass', 400, 0.8);
      this.ambientGain = this.gain(0);
      a.connect(this.ambientLp); this.ambientLp.connect(this.ambientGain);
      this.ambientGain.connect(this.windCabin);
      // gusts: two slow LFOs
      this.gustDepth = this.gain(0);
      const g1 = ctx.createOscillator(); g1.type = 'sine'; g1.frequency.value = 0.13;
      const g2 = ctx.createOscillator(); g2.type = 'sine'; g2.frequency.value = 0.31;
      const gd2 = this.gain(0.5);
      g1.connect(this.gustDepth); this.gustDepth.connect(this.ambientGain.gain);
      g2.connect(gd2); gd2.connect(this.gustDepth);
      g1.start(); g2.start();
      this.loops.push(g1 as unknown as AudioBufferSourceNode, g2 as unknown as AudioBufferSourceNode);
    }

    // ---- rain: exterior wash; cabin = muffled wash + droplet patter
    {
      const r = this.loopSource(this.noise!.white, 0.99);
      this.rainExtHp = this.filter('highpass', 900, 0.5);
      const lp = this.filter('lowpass', 11000);
      this.rainExtGain = this.gain(0);
      r.connect(this.rainExtHp); this.rainExtHp.connect(lp); lp.connect(this.rainExtGain);
      this.rainExtGain.connect(this.runGain);

      const rc = this.loopSource(this.noise!.pink, 1.04);
      const clp = this.filter('lowpass', 1600, 0.7);
      const cbp = this.filter('bandpass', 700, 0.5);
      this.rainCabinGain = this.gain(0);
      rc.connect(clp); clp.connect(cbp); cbp.connect(this.rainCabinGain);
      this.rainCabinGain.connect(this.runGain);

      // drops: crackle buffer -> resonant "tock" bands, density flutter
      const dsrc = this.loopSource(this.noise!.drops, 1.0);
      const d1 = this.filter('bandpass', 1250, 2.5);
      const d2 = this.filter('bandpass', 2600, 3);
      const d2g = this.gain(0.6);
      this.rainDropsMod = this.gain(1);
      dsrc.connect(d1); d1.connect(this.rainDropsMod);
      dsrc.connect(d2); d2.connect(d2g); d2g.connect(this.rainDropsMod);
      this.rainDropsGain = this.gain(0);
      this.rainDropsMod.connect(this.rainDropsGain);
      this.rainDropsGain.connect(this.runGain);
      const dl = ctx.createOscillator(); dl.type = 'sine'; dl.frequency.value = 3.7;
      const dlg = this.gain(0.3);
      dl.connect(dlg); dlg.connect(this.rainDropsMod.gain);
      dl.start();
      this.loops.push(dl as unknown as AudioBufferSourceNode);
    }

    // ---- one-shot buses
    this.sfxBus = this.gain(1);
    this.sfxBus.connect(this.runGain);
    this.wiperBus = this.gain(1);
    this.wiperBus.connect(this.runGain);
    this.hornCabin = this.filter('lowpass', 20000);
    this.hornBus = this.gain(1);
    this.hornBus.connect(this.hornCabin);
    this.hornCabin.connect(this.runGain);

    this.built = true;
    this.applyPosition(ctx.currentTime, true);
    this.applyState(ctx.currentTime, true);
  }

  private applyPosition(t: number, immediate = false): void {
    const cabin = this.position === 'cabin';
    const tc = immediate ? 0.001 : 0.08;
    const set = (p: AudioParam, v: number) => { if (immediate) p.setValueAtTime(v, t); else p.setTargetAtTime(v, t, tc); };
    set(this.tireCabin.frequency, cabin ? 1100 : 20000);
    set(this.windCabin.frequency, cabin ? 700 : 20000);
    set(this.tireBus.gain, cabin ? 0.8 : 1);
    set(this.hornCabin.frequency, cabin ? 2500 : 20000);
    set(this.hornBus.gain, cabin ? 0.6 : 1);
    this.applyState(t, immediate);
  }

  private applyState(t: number, immediate = false): void {
    const s = this.state;
    const cabin = this.position === 'cabin';
    const set = (p: AudioParam, v: number, tc = 0.08) => {
      if (!Number.isFinite(v)) return;
      if (immediate) p.setValueAtTime(v, t); else p.setTargetAtTime(v, t, tc);
    };
    const spd = s.speedKmh;
    const roll = Math.pow(clamp(spd / 100, 0, 1.6), 0.7);          // 0 at standstill .. ~1 at 100 km/h
    const moving = smoothstep(0, 6, spd);                           // fade in as the car starts rolling
    const slip = s.slipRatio;

    // Surface crossfades (equal-power: sqrt weights).
    const surfGain: Record<DrivingSurface, number> = {
      asphalt: 0.16,
      wet_asphalt: 0.2,
      gravel: 0.22,
      snow: 0.2,
      dirt: 0.2,
    };
    for (const id of DRIVING_SURFACES) {
      const v = this.surfaces[id]!;
      const on = id === s.surface ? 1 : 0;
      set(v.gain.gain, on * surfGain[id] * roll * moving, 0.12);
    }

    // Screech: kicks in above ~0.2 slip, squeal pitch rises with slip, warble/chatter deepen.
    const paved = s.surface === 'asphalt' ? 1 : s.surface === 'wet_asphalt' ? 0.45 : 0;
    const slipAmt = smoothstep(0.18, 0.85, slip);
    const spinFactor = s.surface === 'wet_asphalt' ? 0.8 : 1;
    set(this.screechGain.gain, 3.2 * slipAmt * paved * spinFactor * (0.35 + 0.65 * Math.max(moving, smoothstep(0.3, 0.8, slip))));
    const f = 900 + 520 * clamp(slip, 0, 1.2);
    set(this.screechBp1.frequency, f, 0.05);
    set(this.screechBp2.frequency, f * 2.03, 0.05);
    set(this.screechBp3.frequency, f * 3.1, 0.05);
    set(this.screechWarbleDepth.gain, 25 + 90 * slipAmt, 0.1);
    set(this.screechWarble.frequency, 4.5 + 4 * slipAmt, 0.1);
    const chatDepth = (this as unknown as { chatDepth: GainNode }).chatDepth;
    set(chatDepth.gain, 0.12 + 0.3 * slipAmt, 0.1);
    set(this.screechLfoRate.frequency, 18 + 22 * slipAmt, 0.1);

    const loose = s.surface === 'gravel' || s.surface === 'dirt' || s.surface === 'snow' ? 1 : 0;
    const looseTone = s.surface === 'snow' ? 800 : s.surface === 'dirt' ? 1100 : 1700;
    set(this.looseGain.gain, 0.35 * loose * smoothstep(0.2, 0.9, slip) * (0.4 + 0.6 * moving));
    set(this.looseBp.frequency, looseTone, 0.1);

    // Speed wind (exterior louder & brighter; cabin dull via windCabin).
    const windRoll = Math.pow(clamp(spd / 140, 0, 1.5), 1.6);
    set(this.windSpeedGain.gain, 0.32 * windRoll * (cabin ? 0.55 : 1), 0.15);
    set(this.windSpeedLp.frequency, 350 + spd * 9 + (cabin ? -100 : 300), 0.15);

    // Ambient wind + gusts.
    const aw = clamp(s.windSpeedKmh / 60, 0, 1.5);
    set(this.ambientGain.gain, 0.5 * Math.pow(aw, 1.3) * (cabin ? 0.35 : 1), 0.3);
    set(this.gustDepth.gain, 0.22 * Math.pow(aw, 1.3) * (cabin ? 0.35 : 1), 0.3);
    set(this.ambientLp.frequency, cabin ? 220 : 300 + s.windSpeedKmh * 8, 0.3);

    // Rain.
    const r = s.rainIntensity;
    set(this.rainExtGain.gain, cabin ? 0 : 0.3 * Math.pow(r, 0.8), 0.2);
    set(this.rainExtHp.frequency, 700 + 600 * r, 0.2);
    set(this.rainCabinGain.gain, cabin ? 0.2 * Math.pow(r, 0.8) : 0, 0.2);
    set(this.rainDropsGain.gain, cabin ? 1.1 * Math.pow(r, 0.7) : 0.06 * r, 0.2);
  }

  private resolveHorn(id: string): HornPreset {
    const key = (Object.keys(HORN_PRESETS) as VehiclePresetId[]).find((k) => k.toLowerCase() === id.toLowerCase());
    return key ? HORN_PRESETS[key] : HORN_PRESETS.mustang69;
  }

  private startHornVoice(t: number): void {
    const ctx = this.ctx!;
    const preset = this.resolveHorn(this.hornPreset);
    if (this.horn && this.horn.preset !== preset) this.releaseHornVoice(t, true);
    if (this.horn) {
      // re-press while still releasing: ramp back up
      this.horn.gain.gain.cancelScheduledValues(t);
      this.horn.gain.gain.setTargetAtTime(0.22 * preset.level, t, preset.attack);
      return;
    }
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.setTargetAtTime(0.22 * preset.level, t, preset.attack);
    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = preset.cutoff;
    lp.Q.value = 0.9;
    const hp = ctx.createBiquadFilter();
    hp.type = 'highpass';
    hp.frequency.value = Math.min(...preset.tones) * 0.5;
    lp.connect(hp); hp.connect(g); g.connect(this.hornBus);
    const osc: OscillatorNode[] = [];
    const per = 1 / Math.sqrt(preset.tones.length);
    preset.tones.forEach((f, i) => {
      // each tone: main oscillator + slightly detuned twin for the beating "brassy" honk
      for (const det of [0, 7]) {
        const o = ctx.createOscillator();
        o.type = preset.wave;
        o.frequency.setValueAtTime(f * (1 + preset.droop), t);
        o.frequency.setTargetAtTime(f, t, 0.06);
        o.detune.value = det + (i === 1 ? 3 : 0);
        const og = ctx.createGain();
        og.gain.value = 0.5 * per * (det ? 0.6 : 1);
        o.connect(og); og.connect(lp);
        o.start(t);
        osc.push(o);
      }
    });
    this.horn = { osc, filter: lp, gain: g, preset };
  }

  private releaseHornVoice(t: number, immediate = false): void {
    const h = this.horn;
    if (!h) return;
    this.horn = null;
    const rel = immediate ? 0.01 : h.preset.release;
    h.gain.gain.cancelScheduledValues(t);
    h.gain.gain.setTargetAtTime(0, t, rel);
    const end = t + rel * 6 + 0.02;
    for (const o of h.osc) { try { o.stop(end); } catch { /* already stopped */ } }
    h.osc[0].onended = () => { try { h.gain.disconnect(); h.filter.disconnect(); } catch { /* ignored */ } };
  }
}
