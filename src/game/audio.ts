import { FiringOrderEngineAudio } from '../driving-kit/engineAudio';
import { DrivingEnvAudio } from '../driving-kit/drivingEnvAudio';
import workletSource from '../driving-kit/engineWorklet.js?raw';
import type { VehicleState } from './physics';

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
  private radioGain: GainNode | null = null;
  private radioOsc: OscillatorNode | null = null;
  private cbGain: GainNode | null = null;
  started = false;

  constructor() {
    this.engine = new FiringOrderEngineAudio({ preset: 'mustang69', workletSource, masterVolume: 0.7 });
  }

  async start(): Promise<void> {
    await this.engine.start();
    this.ctx = this.engine.context;
    if (!this.ctx) return;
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
    this.tuneRadio();
  }

  setRadioOn(on: boolean): void {
    this.radioOn = on;
    if (!this.radioGain || !this.ctx) return;
    this.radioGain.gain.setTargetAtTime(on ? 0.035 : 0, this.ctx.currentTime, 0.04);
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

  private buildRadio(): void {
    if (!this.ctx) return;
    this.radioGain = this.ctx.createGain();
    this.radioGain.gain.value = 0.035;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 1200;
    this.radioOsc = this.ctx.createOscillator();
    this.radioOsc.type = 'sawtooth';
    this.radioOsc.frequency.value = 196;
    this.radioOsc.connect(filter);
    filter.connect(this.radioGain);
    this.radioGain.connect(this.ctx.destination);
    this.radioOsc.start();
    this.tuneRadio();
  }

  private tuneRadio(): void {
    if (!this.radioOsc || !this.ctx) return;
    this.radioOsc.frequency.setTargetAtTime(160 + this.station * 18, this.ctx.currentTime, 0.05);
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
