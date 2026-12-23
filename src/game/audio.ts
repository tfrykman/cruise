import { FiringOrderEngineAudio } from '../driving-kit/engineAudio';
import { DrivingEnvAudio } from '../driving-kit/drivingEnvAudio';
import workletSource from '../driving-kit/engineWorklet.js?raw';
import type { VehicleState } from './physics';
import { createRadio, type RadioHandle } from './radio';

export const RADIO_STATIONS = [
  { ch: 1, name: 'FM 98.7 · CLASSIC ROCK' },
  { ch: 2, name: 'FM 101.3 · MIDNIGHT HIGHWAY' },
  { ch: 3, name: 'AM 640 · LAKESHORE TALK' },
  { ch: 4, name: 'FM 88.1 · NORTHWOODS JAZZ' },
  { ch: 5, name: 'FM 104.5 · SUNSET DRIVE' },
  { ch: 6, name: 'AM 1120 · FISH CREEK AM' },
  { ch: 7, name: 'FM 92.9 · DOOR COUNTY GOLD' },
  { ch: 8, name: 'FM 96.5 · HARBOR LIGHTS' },
  { ch: 9, name: 'AM 790 · NIGHT HAUL' },
  { ch: 10, name: 'FM 107.1 · CEDAR & PINE' },
];

export class GameAudio {
  engine: FiringOrderEngineAudio;
  env: DrivingEnvAudio | null = null;
  station = 0;
  radioOn = true;
  private ctx: AudioContext | null = null;
  private radio: RadioHandle | null = null;
  private cbGain: GainNode | null = null;
  started = false;

  constructor() {
    this.engine = new FiringOrderEngineAudio({ preset: 'mustang69', workletSource, masterVolume: 0.7 });
  }

  unlockFromGesture(): void {
    const ctx = this.ensureContext();
    if (!ctx) return;
    if (!this.started && this.engine.context !== ctx) {
      this.engine = new FiringOrderEngineAudio({ context: ctx, preset: 'mustang69', workletSource, masterVolume: 0.7 });
    }
    if (ctx.state === 'suspended') void ctx.resume();
    const buf = ctx.createBuffer(1, 1, 22050);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(ctx.destination);
    src.start(0);
    if (this.radio) this.radio.setOn(this.radioOn);
  }

  contextState(): string {
    return this.ctx?.state ?? this.engine.context?.state ?? 'none';
  }

  radioRms(): number {
    return this.radio?.rms() ?? 0;
  }

  async start(): Promise<void> {
    this.unlockFromGesture();
    await this.engine.start();
    this.ctx = this.engine.context;
    if (!this.ctx) return;
    this.unlockFromGesture();
    this.env = new DrivingEnvAudio({ context: this.ctx, preset: 'mustang69', masterVolume: 0.75 });
    await this.env.start();
    this.buildRadio();
    this.started = true;
  }

  setCabin(cabin: boolean): void {
    this.engine.setListeningPosition(cabin ? 'cabin' : 'exterior');
    this.env?.setListeningPosition(cabin ? 'cabin' : 'exterior');
  }

  update(st: VehicleState, slip: number, surface: 'asphalt' | 'wet_asphalt' | 'gravel' | 'snow' | 'dirt', rain: number, throttle: number, shifting: boolean): void {
    this.engine.setState({
      rpm: st.rpm,
      throttle,
      gear: st.gear,
      speedKmh: st.speed * 3.6,
      shiftCut: shifting,
      load: throttle,
    });
    this.env?.setState({
      speedKmh: st.speed * 3.6,
      slipRatio: slip,
      surface,
      rainIntensity: rain,
      windSpeedKmh: 8 + st.speed * 0.4,
    });
  }

  horn(on: boolean): void { this.env?.setHorn(on); }
  collision(intensity: number, glass: boolean): void { this.env?.triggerCollision(intensity, { glass, metallic: true }); }
  wiper(wet: number): void { this.env?.triggerWiperSwipe(wet); }
  thunder(): void { this.env?.triggerThunder(0.4); }

  nextStation(): void {
    this.station = (this.station + 1) % RADIO_STATIONS.length;
    this.radio?.chirp();
    this.radio?.setStation(this.station);
  }

  setRadioOn(on: boolean): void {
    this.radioOn = on;
    this.radio?.setOn(on);
    if (on) this.radio?.chirp();
  }

  toggleRadio(): void {
    this.setRadioOn(!this.radioOn);
  }

  setCb(active: boolean): void {
    if (!this.ctx || !this.cbGain) this.buildCb();
    if (!this.ctx || !this.cbGain) return;
    const t = this.ctx.currentTime;
    this.cbGain.gain.cancelScheduledValues(t);
    this.cbGain.gain.setTargetAtTime(active ? 0.18 : 0.0, t, 0.03);
    if (active) this.squelch();
  }

  private ensureContext(): AudioContext | null {
    if (this.ctx) return this.ctx;
    if (this.engine.context) {
      this.ctx = this.engine.context;
      return this.ctx;
    }
    const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return null;
    this.ctx = new Ctor();
    return this.ctx;
  }

  private buildRadio(): void {
    if (!this.ctx || this.radio) return;
    this.radio = createRadio(this.ctx, this.ctx.destination);
    this.radio.setStation(this.station);
    this.radio.setOn(this.radioOn);
  }

  private buildCb(): void {
    if (!this.ctx) return;
    this.cbGain = this.ctx.createGain();
    this.cbGain.gain.value = 0;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1800;
    filter.Q.value = 2.4;
    const noise = this.ctx.createBufferSource();
    const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * 1.0, this.ctx.sampleRate);
    const data = buf.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
    noise.buffer = buf;
    noise.loop = true;
    noise.connect(filter);
    filter.connect(this.cbGain);
    this.cbGain.connect(this.ctx.destination);
    noise.start();
  }

  private squelch(): void {
    if (!this.ctx) return;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.frequency.value = 1400;
    g.gain.value = 0.05;
    o.connect(g); g.connect(this.ctx.destination);
    o.start();
    g.gain.exponentialRampToValueAtTime(0.0001, this.ctx.currentTime + 0.08);
    o.stop(this.ctx.currentTime + 0.09);
  }
}
