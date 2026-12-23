export interface RadioHandle {
  setOn: (on: boolean) => void;
  setStation: (station: number) => void;
  chirp: () => void;
  rms: () => number;
  dispose: () => void;
}

interface StationVoice {
  bpm: number;
  root: number;
  scale: number[];
  progression: number[];
  wave: OscillatorType;
  bassWave: OscillatorType;
  drums: 'rock' | 'lofi' | 'disco' | 'none';
  arp: boolean;
}

const STATIONS: StationVoice[] = [
  { bpm: 112, root: 196, scale: [0, 2, 4, 7, 9], progression: [0, 5, 3, 4], wave: 'sawtooth', bassWave: 'square', drums: 'rock', arp: false },
  { bpm: 100, root: 174, scale: [0, 3, 5, 7, 10], progression: [0, 3, 5, 4], wave: 'sawtooth', bassWave: 'sawtooth', drums: 'disco', arp: true },
  { bpm: 92, root: 146, scale: [0, 2, 3, 7, 9], progression: [0, 4, 5, 3], wave: 'triangle', bassWave: 'sine', drums: 'lofi', arp: false },
  { bpm: 84, root: 164, scale: [0, 2, 3, 5, 7, 9, 10], progression: [0, 3, 4, 0], wave: 'triangle', bassWave: 'sine', drums: 'lofi', arp: true },
  { bpm: 108, root: 220, scale: [0, 2, 4, 7, 9], progression: [0, 4, 5, 3], wave: 'square', bassWave: 'triangle', drums: 'disco', arp: true },
  { bpm: 96, root: 185, scale: [0, 2, 4, 5, 7, 9], progression: [0, 5, 3, 4], wave: 'triangle', bassWave: 'sine', drums: 'rock', arp: false },
  { bpm: 76, root: 130, scale: [0, 2, 4, 7, 11], progression: [0, 3, 4, 5], wave: 'sine', bassWave: 'sine', drums: 'none', arp: true },
  { bpm: 90, root: 155, scale: [0, 2, 3, 5, 7, 8, 10], progression: [0, 5, 3, 4], wave: 'triangle', bassWave: 'triangle', drums: 'lofi', arp: true },
  { bpm: 104, root: 138, scale: [0, 3, 5, 7, 10], progression: [0, 4, 0, 5], wave: 'sawtooth', bassWave: 'square', drums: 'rock', arp: false },
  { bpm: 72, root: 123, scale: [0, 2, 4, 7, 9], progression: [0, 3, 5, 4], wave: 'sine', bassWave: 'sine', drums: 'none', arp: true },
];

function midiHz(root: number, semis: number): number {
  return root * Math.pow(2, semis / 12);
}

export function createRadio(ctx: AudioContext, destination: AudioNode): RadioHandle {
  const master = ctx.createGain();
  master.gain.value = 0;
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  master.connect(analyser);
  analyser.connect(destination);

  let on = true;
  let station = 0;
  let timer = 0;
  const noiseBuf = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const noiseData = noiseBuf.getChannelData(0);
  for (let i = 0; i < noiseData.length; i++) noiseData[i] = Math.random() * 2 - 1;

  const playTone = (freq: number, when: number, dur: number, gain: number, type: OscillatorType) => {
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, when);
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(gain, when + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    osc.connect(g);
    g.connect(master);
    osc.start(when);
    osc.stop(when + dur + 0.02);
  };

  const playNoise = (when: number, dur: number, gain: number, hp: number) => {
    const src = ctx.createBufferSource();
    src.buffer = noiseBuf;
    const filter = ctx.createBiquadFilter();
    filter.type = 'highpass';
    filter.frequency.value = hp;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, when);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    src.connect(filter);
    filter.connect(g);
    g.connect(master);
    src.start(when);
    src.stop(when + dur + 0.02);
  };

  const tick = () => {
    if (!on) return;
    const voice = STATIONS[station % STATIONS.length];
    const beat = 60 / voice.bpm;
    const nowMs = Date.now();
    const step = Math.floor(nowMs / (beat * 500));
    const phase = (nowMs / 1000) % (beat * 8);
    const when = ctx.currentTime + 0.03;
    const chord = voice.progression[Math.floor(step / 2) % voice.progression.length];
    const root = midiHz(voice.root, voice.scale[chord % voice.scale.length] - 12);
    playTone(root, when, beat * 0.9, 0.11, voice.bassWave);
    playTone(midiHz(voice.root, voice.scale[chord % voice.scale.length]), when, beat * 0.45, 0.045, voice.wave);
    playTone(midiHz(voice.root, voice.scale[(chord + 2) % voice.scale.length]), when, beat * 0.45, 0.03, voice.wave);
    if (voice.arp) {
      const note = voice.scale[step % voice.scale.length];
      playTone(midiHz(voice.root * 2, note), when, beat * 0.28, 0.035, 'triangle');
    }
    if (voice.drums === 'rock' || voice.drums === 'disco') {
      if (step % 2 === 0) playTone(62, when, 0.12, 0.16, 'sine');
      if (step % 2 === 1) playNoise(when, 0.08, 0.05, 1800);
      if (voice.drums === 'disco' && step % 1 === 0) playNoise(when, 0.03, 0.02, 5000);
    } else if (voice.drums === 'lofi') {
      if (step % 2 === 0) playTone(70, when, 0.14, 0.1, 'sine');
      playNoise(when, 0.04, 0.018, 3500);
    }
    void phase;
  };

  const startClock = () => {
    window.clearInterval(timer);
    timer = window.setInterval(tick, 180);
  };
  startClock();

  return {
    setOn(next) {
      on = next;
      master.gain.setTargetAtTime(next ? 0.9 : 0, ctx.currentTime, 0.04);
      if (next) tick();
    },
    setStation(next) {
      station = next;
      if (on) tick();
    },
    chirp() {
      const when = ctx.currentTime;
      playNoise(when, 0.2, 0.08, 900);
      playTone(880, when, 0.08, 0.04, 'square');
    },
    rms() {
      const data = new Uint8Array(analyser.fftSize);
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (let i = 0; i < data.length; i++) {
        const v = (data[i] - 128) / 128;
        sum += v * v;
      }
      return Math.sqrt(sum / data.length);
    },
    dispose() {
      window.clearInterval(timer);
      master.disconnect();
    },
  };
}
