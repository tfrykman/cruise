/**
 * engineWorklet.js — firing-order engine synthesizer DSP core + AudioWorkletProcessor.
 *
 * Original, zero-dependency implementation (no third-party code).
 *
 * The file is plain classic-script JavaScript on purpose:
 *   - It can be loaded with audioWorklet.addModule(url) OR from a Blob URL.
 *   - In Node it can be evaluated with new Function(source + '; return EngineDSP;')
 *     so the exact same DSP can be rendered offline and unit-tested.
 *
 * Signal flow (per sample):
 *   crank phase (720 deg 4-stroke cycle)
 *     -> per-cylinder firing events at real crank angles (+1-3% cycle-to-cycle jitter)
 *     -> combustion blow-down pulse (exhaust) + intake gulp + mechanical tick
 *     -> per-cylinder header delay line (unequal-length headers)
 *     -> per-bank collector waveguide (quarter-wave reflection, damped)
 *     -> muffler / tailpipe waveguide
 *     -> block / induction resonances
 *     -> overrun pops & crackles, turbo spool whine, BOV flutter
 *     -> listening position mix (exterior <-> cabin crossfade)
 *     -> DC blocker -> tanh soft saturation -> gentle output low-pass -> master
 */

var EngineDSP = (function () {
  'use strict';

  var TAU = Math.PI * 2;

  function clamp(v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }

  // Deterministic PRNG so offline renders are reproducible.
  function makeRng(seed) {
    var s = (seed >>> 0) || 0x9e3779b9;
    return function () {
      s ^= s << 13; s >>>= 0;
      s ^= s >>> 17;
      s ^= s << 5; s >>>= 0;
      return s / 4294967296;
    };
  }

  // ---------------------------------------------------------------- filters
  function Biquad() { this.b0 = 1; this.b1 = 0; this.b2 = 0; this.a1 = 0; this.a2 = 0; this.z1 = 0; this.z2 = 0; }
  Biquad.prototype.process = function (x) {
    var y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  };
  Biquad.prototype._norm = function (b0, b1, b2, a0, a1, a2) {
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = a1 / a0; this.a2 = a2 / a0;
  };
  Biquad.prototype.lowpass = function (sr, f, q) {
    f = clamp(f, 10, sr * 0.45);
    var w = TAU * f / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    this._norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + al, -2 * c, 1 - al);
  };
  Biquad.prototype.highpass = function (sr, f, q) {
    f = clamp(f, 5, sr * 0.45);
    var w = TAU * f / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    this._norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
  };
  /** Constant 0 dB peak-gain band-pass. */
  Biquad.prototype.bandpass = function (sr, f, q) {
    f = clamp(f, 10, sr * 0.45);
    var w = TAU * f / sr, c = Math.cos(w), al = Math.sin(w) / (2 * q);
    this._norm(al, 0, -al, 1 + al, -2 * c, 1 - al);
  };

  // ------------------------------------------------------------- delay line
  function DelayLine(maxLen) {
    this.buf = new Float32Array(Math.max(4, maxLen | 0));
    this.mask = 0;
    // power-of-two size keeps indexing cheap
    var n = 4; while (n < this.buf.length) n <<= 1;
    this.buf = new Float32Array(n);
    this.mask = n - 1;
    this.w = 0;
  }
  DelayLine.prototype.write = function (x) { this.buf[this.w] = x; this.w = (this.w + 1) & this.mask; };
  /** Read d samples in the past (d >= 1), linearly interpolated. */
  DelayLine.prototype.read = function (d) {
    var maxD = this.buf.length - 2;
    if (d < 1) d = 1; else if (d > maxD) d = maxD;
    var pos = this.w - d;
    var i = Math.floor(pos);
    var f = pos - i;
    var a = this.buf[i & this.mask];
    var b = this.buf[(i + 1) & this.mask];
    return a + (b - a) * f;
  };
  DelayLine.prototype.clear = function () { this.buf.fill(0); };

  // ---------------------------------------------------------------- presets
  /**
   * Firing tables: angle = crank degrees (0..720) after cylinder #1 TDC firing.
   * Cylinders are listed in firing order. bank selects the exhaust bank / pipe.
   * headerM = primary header length in metres (converted to an acoustic delay).
   */
  function v8CrossPlane(headerScale) {
    // Cross-plane V8, firing order 1-8-4-3-6-5-7-2, 90 deg between firings.
    // Left bank 1-3-5-7, right bank 2-4-6-8 -> each bank sees 180-270-180-90 deg gaps.
    var order = [1, 8, 4, 3, 6, 5, 7, 2];
    var out = [];
    for (var i = 0; i < 8; i++) {
      var cyl = order[i];
      out.push({ cyl: cyl, angle: i * 90, bank: (cyl % 2 === 1) ? 0 : 1, headerM: 0.55 * headerScale });
    }
    return out;
  }

  var EXHAUST_SOUND_SPEED = 500; // m/s, hot exhaust gas

  var PRESETS = {
    mustang69: {
      id: 'mustang69',
      name: '1969 Ford Mustang Fastback — cross-plane V8 (302/428)',
      cylinders: v8CrossPlane(1.0),
      banks: [
        { collectorM: 1.05, feedback: 0.58, lpHz: 2200 },
        { collectorM: 1.15, feedback: 0.58, lpHz: 2200 }
      ],
      tailpipeM: 1.35, tailFeedback: 0.42, tailLpHz: 1800, mufflerLpHz: 3200,
      idleRpm: 750, redlineRpm: 5800,
      pulse: { widthMs: 2.4, attack: 0.12, brightness: 0.55 },
      exhaustGain: 1.0, intakeGain: 0.30, mechGain: 0.10,
      blockHz: 115, blockQ: 2.2, blockGain: 0.35,
      inductionHz: 260, inductionGain: 0.25,
      overrun: { amount: 1.0, rate: 26, minRpm: 1800, popGain: 0.9, crackleGain: 0.55 },
      turbo: null,
      rasp: 0.35,
      jitter: 0.025,
      cabinLpHz: 750,
      outputGain: 1.0, drive: 2.2
    },

    subaru22b: {
      id: 'subaru22b',
      name: '1998 Subaru Impreza 22B STi — EJ22 turbo boxer-4, unequal-length headers',
      // Boxer-4 firing order 1-3-2-4, even 180 deg firing.
      // Cylinders 1 & 2 share the short-header bank, 3 & 4 the long-header bank.
      // The header length difference (~0.6 m ≈ 1.2 ms) shifts one bank's pulses,
      // turning even 180/180 spacing into the uneven Subaru "rumble".
      cylinders: [
        { cyl: 1, angle: 0,   bank: 0, headerM: 0.42 },
        { cyl: 3, angle: 180, bank: 1, headerM: 1.02 },
        { cyl: 2, angle: 360, bank: 0, headerM: 0.42 },
        { cyl: 4, angle: 540, bank: 1, headerM: 1.02 }
      ],
      banks: [
        { collectorM: 0.85, feedback: 0.50, lpHz: 2600 },
        { collectorM: 0.95, feedback: 0.50, lpHz: 2400 }
      ],
      tailpipeM: 1.2, tailFeedback: 0.40, tailLpHz: 2200, mufflerLpHz: 4200,
      idleRpm: 850, redlineRpm: 7000,
      pulse: { widthMs: 2.0, attack: 0.10, brightness: 0.6 },
      exhaustGain: 1.0, intakeGain: 0.28, mechGain: 0.12,
      blockHz: 150, blockQ: 2.0, blockGain: 0.30,
      inductionHz: 330, inductionGain: 0.22,
      overrun: { amount: 0.45, rate: 14, minRpm: 2600, popGain: 0.6, crackleGain: 0.35 },
      turbo: {
        whineGain: 0.075, spoolTau: 0.55, blowTau: 0.35,
        whineBaseHz: 900, whineRangeHz: 5200, blades: 11,
        bovGain: 0.55, bovFlutterHz: 24, bovDecay: 0.32
      },
      rasp: 0.25,
      jitter: 0.02,
      cabinLpHz: 850,
      outputGain: 1.0, drive: 2.0
    },

    harleyFatBoy: {
      id: 'harleyFatBoy',
      name: 'Harley-Davidson Fat Boy — 45° V-twin, 315°/405° firing',
      // Single crank pin, 45° cylinder angle: cylinder 1 fires at 0°,
      // cylinder 2 fires 315° later, then 405° until cylinder 1 fires again.
      // Each cylinder gets its own pipe (dual exhaust), slightly different lengths.
      cylinders: [
        { cyl: 1, angle: 0,   bank: 0, headerM: 0.95 },
        { cyl: 2, angle: 315, bank: 1, headerM: 1.10 }
      ],
      banks: [
        { collectorM: 1.30, feedback: 0.62, lpHz: 1500 },
        { collectorM: 1.40, feedback: 0.62, lpHz: 1500 }
      ],
      tailpipeM: 1.1, tailFeedback: 0.45, tailLpHz: 1300, mufflerLpHz: 2400,
      idleRpm: 1000, redlineRpm: 5500,
      pulse: { widthMs: 3.6, attack: 0.18, brightness: 0.42 },
      exhaustGain: 1.15, intakeGain: 0.32, mechGain: 0.20,
      blockHz: 78, blockQ: 2.0, blockGain: 0.55,
      inductionHz: 190, inductionGain: 0.35,
      overrun: { amount: 0.35, rate: 9, minRpm: 2000, popGain: 0.7, crackleGain: 0.3 },
      turbo: null,
      rasp: 0.18,
      jitter: 0.03,
      cabinLpHz: 650,
      outputGain: 1.0, drive: 2.4
    },

    f250Highboy: {
      id: 'f250Highboy',
      name: 'Vintage Ford F-250 Highboy — big-block cross-plane V8',
      cylinders: v8CrossPlane(1.25),
      banks: [
        { collectorM: 1.45, feedback: 0.64, lpHz: 1500 },
        { collectorM: 1.55, feedback: 0.64, lpHz: 1500 }
      ],
      tailpipeM: 1.9, tailFeedback: 0.50, tailLpHz: 1200, mufflerLpHz: 2200,
      idleRpm: 600, redlineRpm: 4600,
      pulse: { widthMs: 3.4, attack: 0.2, brightness: 0.38 },
      exhaustGain: 1.2, intakeGain: 0.26, mechGain: 0.14,
      blockHz: 72, blockQ: 1.8, blockGain: 0.6,
      inductionHz: 180, inductionGain: 0.28,
      overrun: { amount: 0.5, rate: 12, minRpm: 1600, popGain: 0.8, crackleGain: 0.3 },
      turbo: null,
      rasp: 0.15,
      jitter: 0.028,
      cabinLpHz: 600,
      outputGain: 1.0, drive: 2.5
    },

    slsAmg: {
      id: 'slsAmg',
      name: '2012 Mercedes-Benz SLS AMG Gullwing — 6.2L NA M159 cross-plane V8, dual side pipes',
      // AMG M159 cross-plane V8, firing order 1-5-4-2-6-3-7-8, 90 deg between firings.
      // Mercedes numbering: left bank 1-4, right bank 5-8. Short, equal-length headers
      // keep the pulses tight; the cross-plane bank spacing still gives the V8 burble,
      // but tighter and harder-edged than the classic Ford 1-8-4-3-6-5-7-2 layout.
      cylinders: (function () {
        var order = [1, 5, 4, 2, 6, 3, 7, 8];
        var out = [];
        for (var i = 0; i < 8; i++) {
          var cyl = order[i];
          out.push({ cyl: cyl, angle: i * 90, bank: (cyl <= 4) ? 0 : 1, headerM: 0.40 });
        }
        return out;
      })(),
      // Shorter, less damped, brighter collectors than the Mustang / F-250.
      banks: [
        { collectorM: 0.72, feedback: 0.46, lpHz: 4200 },
        { collectorM: 0.78, feedback: 0.46, lpHz: 4200 }
      ],
      // Short side-exit pipes: high, metallic tailpipe resonance.
      tailpipeM: 0.70, tailFeedback: 0.40, tailLpHz: 3800, mufflerLpHz: 6000,
      idleRpm: 700, redlineRpm: 7200,
      pulse: { widthMs: 1.7, attack: 0.06, brightness: 0.82 },
      exhaustGain: 1.0, intakeGain: 0.36, mechGain: 0.24,
      blockHz: 175, blockQ: 3.0, blockGain: 0.32,
      inductionHz: 440, inductionGain: 0.32,
      overrun: { amount: 1.35, rate: 34, minRpm: 2000, popGain: 1.0, crackleGain: 1.1 },
      turbo: null,
      rasp: 0.75,
      jitter: 0.015,
      cabinLpHz: 950,
      outputGain: 0.72, drive: 2.1
    },

    porsche911rs: {
      id: 'porsche911rs',
      name: '1973 Porsche 911 Carrera RS — air-cooled flat-6',
      // Flat-6 firing order 1-6-2-4-3-5, even 120 deg firing.
      // Left bank 1-2-3, right bank 4-5-6.
      cylinders: [
        { cyl: 1, angle: 0,   bank: 0, headerM: 0.50 },
        { cyl: 6, angle: 120, bank: 1, headerM: 0.50 },
        { cyl: 2, angle: 240, bank: 0, headerM: 0.55 },
        { cyl: 4, angle: 360, bank: 1, headerM: 0.55 },
        { cyl: 3, angle: 480, bank: 0, headerM: 0.60 },
        { cyl: 5, angle: 600, bank: 1, headerM: 0.60 }
      ],
      banks: [
        { collectorM: 0.75, feedback: 0.48, lpHz: 3800 },
        { collectorM: 0.80, feedback: 0.48, lpHz: 3800 }
      ],
      tailpipeM: 0.85, tailFeedback: 0.36, tailLpHz: 3600, mufflerLpHz: 6500,
      idleRpm: 900, redlineRpm: 7300,
      pulse: { widthMs: 1.5, attack: 0.07, brightness: 0.8 },
      exhaustGain: 0.95, intakeGain: 0.34, mechGain: 0.26,
      blockHz: 210, blockQ: 2.6, blockGain: 0.30,
      inductionHz: 520, inductionGain: 0.30,
      overrun: { amount: 1.0, rate: 24, minRpm: 2600, popGain: 0.7, crackleGain: 1.0 },
      turbo: null,
      rasp: 0.6,
      jitter: 0.018,
      cabinLpHz: 1100,
      outputGain: 1.0, drive: 1.9
    }
  };

  var PRESET_ALIASES = {
    'mustang': 'mustang69', 'mustang-69': 'mustang69', '1969-mustang': 'mustang69',
    'subaru': 'subaru22b', '22b': 'subaru22b', 'subaru-22b': 'subaru22b',
    'harley': 'harleyFatBoy', 'fatboy': 'harleyFatBoy', 'fat-boy': 'harleyFatBoy', 'harley-fat-boy': 'harleyFatBoy',
    'f250': 'f250Highboy', 'highboy': 'f250Highboy', 'f-250': 'f250Highboy', 'f250-highboy': 'f250Highboy',
    'porsche': 'porsche911rs', '911': 'porsche911rs', '911rs': 'porsche911rs', 'carrera-rs': 'porsche911rs',
    'sls': 'slsAmg', 'sls-amg': 'slsAmg', 'slsamg': 'slsAmg', 'mercedes': 'slsAmg', 'gullwing': 'slsAmg',
    'mercedes-sls': 'slsAmg', 'sls-gullwing': 'slsAmg', 'mercedes-amg': 'slsAmg'
  };

  function resolvePresetId(id) {
    if (typeof id !== 'string') return null;
    if (PRESETS[id]) return id;
    var k = id.trim();
    if (PRESETS[k]) return k;
    var lower = k.toLowerCase();
    for (var p in PRESETS) if (p.toLowerCase() === lower) return p;
    return PRESET_ALIASES[lower] || null;
  }

  // -------------------------------------------------------------- voice pool
  function Voice() { this.active = false; this.t = 0; this.dur = 1; this.amp = 0; this.kind = 0; this.f = 0; this.ph = 0; this.lp = 0; }

  // ------------------------------------------------------------ synth engine
  function EngineSynth(sampleRate, opts) {
    opts = opts || {};
    this.sr = sampleRate || 48000;
    this.rng = makeRng(opts.seed || 12345);

    // targets (set from the game) and smoothed values
    this.target = { rpm: 800, throttle: 0, load: 0, speedKmh: 0, gear: 1, shiftCut: 0, running: 0 };
    this.rpm = 800; this.throttle = 0; this.load = 0; this.shiftCut = 0;
    this.gear = 1; this.autoShiftCut = 0; this.presetFade = 1; this.pendingPreset = null;
    this.prevThrottle = 0;
    this.runGain = 0;           // fades engine on start/stop (starter/shutdown)
    this.master = 0.8; this.masterTarget = 0.8;
    this.cabin = 0; this.cabinTarget = 0; // 0 = exterior, 1 = cabin

    this.cyclePhase = 0;        // 0..1 over 720 crank degrees
    this.fireCount = 0;

    // worklet output fade-in to avoid a click on construction
    this.maxDelaySamples = Math.ceil(this.sr * 0.05);

    this.cyl = [];
    this.banks = [];
    this.tail = { line: new DelayLine(this.maxDelaySamples), d: 100, fb: 0.4, lp: 0, a: 0.5 };
    this.voices = [];
    for (var v = 0; v < 24; v++) this.voices.push(new Voice());

    this.blockBp = new Biquad(); this.blockBp2 = new Biquad();
    this.indBp = new Biquad();
    this.exHp = new Biquad();
    this.cabinLp1 = new Biquad(); this.cabinLp2 = new Biquad(); this.cabinMixLp = new Biquad();
    this.intakeLp = new Biquad();
    this.outLp = new Biquad();
    this.raspHp = new Biquad();
    this.turboBp = new Biquad();
    this.bovBp = new Biquad();
    this.popBp = new Biquad();

    this.dcX = 0; this.dcY = 0;
    this.turboSpool = 0; this.turboPhase = 0; this.turboBladePhase = 0; this.turboBpTick = 0;
    this.bovEnv = 0; this.bovPhase = 0;
    this.overrun = 0; this.overrunTimer = 0;
    this.mechLp = 0;

    this.presetId = null;
    this.setPreset(opts.preset || 'mustang69');
    this.outLp.lowpass(this.sr, 14000, 0.707);
    this.exHp.highpass(this.sr, 28, 0.707);
    this.intakeLp.lowpass(this.sr, 1800, 0.8);
    this.raspHp.highpass(this.sr, 2500, 0.7);
    this.bovBp.bandpass(this.sr, 2400, 1.2);
    this.popBp.bandpass(this.sr, 1500, 0.9);
  }

  EngineSynth.presets = PRESETS;
  EngineSynth.presetIds = Object.keys(PRESETS);
  EngineSynth.resolvePresetId = resolvePresetId;

  EngineSynth.prototype.metresToSamples = function (m) {
    return clamp(m / EXHAUST_SOUND_SPEED * this.sr, 1, this.maxDelaySamples - 4);
  };

  EngineSynth.prototype.setPreset = function (id) {
    var rid = resolvePresetId(id);
    if (!rid) return false;
    if (rid === this.presetId) { this.pendingPreset = null; return true; }
    if (this.presetId !== null && this.runGain > 0.01 && this.presetFade > 0.05) {
      // Fade out first; the swap happens in process() at the bottom of the fade.
      this.pendingPreset = rid;
      return true;
    }
    return this.applyPreset(rid);
  };

  EngineSynth.prototype.applyPreset = function (rid) {
    var p = PRESETS[rid];
    this.preset = p;
    this.presetId = rid;

    this.cyl = p.cylinders.map(function (c) {
      return {
        cyl: c.cyl, phase: c.angle / 720, bank: c.bank,
        header: new DelayLine(this.maxDelaySamples),
        headerD: this.metresToSamples(c.headerM),
        nextJitter: 0, ampJit: 1, brightJit: 1
      };
    }, this);
    for (var i = 0; i < this.cyl.length; i++) this.scheduleCylinderJitter(this.cyl[i]);

    this.banks = p.banks.map(function (b) {
      var line = new DelayLine(this.maxDelaySamples);
      return { line: line, d: this.metresToSamples(b.collectorM), fb: b.feedback, lp: 0,
               a: 1 - Math.exp(-TAU * b.lpHz / this.sr), out: 0 };
    }, this);

    this.tail.line.clear();
    this.tail.d = this.metresToSamples(p.tailpipeM);
    this.tail.fb = p.tailFeedback;
    this.tail.a = 1 - Math.exp(-TAU * p.tailLpHz / this.sr);
    this.tail.lp = 0;
    this.muffA = 1 - Math.exp(-TAU * p.mufflerLpHz / this.sr);
    this.muffLp = 0;

    this.blockBp.bandpass(this.sr, p.blockHz, p.blockQ);
    this.blockBp2.bandpass(this.sr, p.blockHz * 2.03, p.blockQ * 1.3);
    this.indBp.bandpass(this.sr, p.inductionHz, 1.6);
    this.cabinLp1.lowpass(this.sr, p.cabinLpHz, 0.707);
    this.cabinLp2.lowpass(this.sr, p.cabinLpHz * 1.3, 0.707);
    this.cabinMixLp.lowpass(this.sr, Math.min(6000, p.cabinLpHz * 3.2), 0.707);
    if (p.turbo) this.turboBp.bandpass(this.sr, 4000, 3);
    for (var k = 0; k < this.voices.length; k++) this.voices[k].active = false;
    this.overrun = 0; this.bovEnv = 0;
    if (this.target.rpm < p.idleRpm * 0.5) this.target.rpm = p.idleRpm;
    return true;
  };

  EngineSynth.prototype.scheduleCylinderJitter = function (c) {
    var j = this.preset.jitter;
    // Small timing jitter for the *next* firing (+/- jitter of the cycle) and amplitude/brightness jitter.
    // Timing jitter: +/- ~1% of the 720 deg cycle (a few crank degrees), scaled by the preset jitter.
    c.nextJitter = (this.rng() * 2 - 1) * j * 0.4;
    c.ampJit = 1 + (this.rng() * 2 - 1) * j;       // amplitude +/- 1.8-3%
    c.brightJit = 1 + (this.rng() * 2 - 1) * j * 2; // brightness +/- ~4-6%
  };

  EngineSynth.prototype.setState = function (s) {
    if (!s) return;
    var t = this.target;
    if (typeof s.rpm === 'number' && isFinite(s.rpm)) t.rpm = clamp(s.rpm, 0, 16000);
    if (typeof s.throttle === 'number' && isFinite(s.throttle)) t.throttle = clamp(s.throttle, 0, 1);
    if (typeof s.load === 'number' && isFinite(s.load)) t.load = clamp(s.load, 0, 1);
    else if (typeof s.throttle === 'number' && isFinite(s.throttle)) t.load = clamp(s.throttle, 0, 1);
    if (typeof s.speedKmh === 'number' && isFinite(s.speedKmh)) t.speedKmh = Math.max(0, s.speedKmh);
    if (typeof s.gear === 'number' && isFinite(s.gear)) {
      // Gear change without an explicit shiftCut -> short automatic ignition cut (shift bark).
      if (s.gear !== this.gear && this.runGain > 0.5 && this.rpm > this.preset.idleRpm * 1.5) this.autoShiftCut = 1;
      this.gear = s.gear; t.gear = s.gear;
    }
    if (typeof s.shiftCut === 'number' && isFinite(s.shiftCut)) t.shiftCut = clamp(s.shiftCut, 0, 1);
    else if (typeof s.shiftCut === 'boolean') t.shiftCut = s.shiftCut ? 1 : 0;
    if (typeof s.running === 'boolean') t.running = s.running ? 1 : 0;
  };

  EngineSynth.prototype.setListeningPosition = function (pos) {
    this.cabinTarget = pos === 'cabin' ? 1 : 0;
  };
  EngineSynth.prototype.setMasterVolume = function (v) {
    if (typeof v === 'number' && isFinite(v)) this.masterTarget = clamp(v, 0, 2);
  };
  EngineSynth.prototype.setRunning = function (on) { this.target.running = on ? 1 : 0; };

  EngineSynth.prototype.spawnVoice = function (kind, dur, amp, freq) {
    for (var i = 0; i < this.voices.length; i++) {
      var v = this.voices[i];
      if (!v.active) {
        v.active = true; v.t = 0; v.dur = Math.max(1, dur); v.amp = amp; v.kind = kind;
        v.f = freq || 0; v.ph = 0; v.lp = 0;
        return v;
      }
    }
    return null;
  };

  /** Called when throttle closes quickly: arm overrun crackle and BOV flutter. */
  EngineSynth.prototype.onThrottleLift = function (dropAmount) {
    var p = this.preset;
    var rpmN = clamp((this.rpm - p.overrun.minRpm) / (p.redlineRpm - p.overrun.minRpm), 0, 1);
    if (this.rpm > p.overrun.minRpm * 0.8) {
      this.overrun = Math.min(1.4, this.overrun + p.overrun.amount * dropAmount * (0.35 + 0.65 * rpmN) * 1.6);
    }
    if (p.turbo && this.turboSpool > 0.25 && this.rpm > p.idleRpm * 1.6) {
      this.bovEnv = Math.min(1, this.bovEnv + p.turbo.bovGain * this.turboSpool * dropAmount * 1.5);
      this.turboSpool *= 0.55; // boost vented
    }
  };

  EngineSynth.prototype.fireCylinder = function (c, rpmN, thr, load) {
    var p = this.preset;
    var fire = (this.shiftCut > 0.5 || this.autoShiftCut > 0.35) ? 0.08 : 1; // ignition cut on shifts
    // Combustion strength: idle pumps weakly, load + throttle add cylinder pressure.
    var strength = (0.32 + 0.68 * Math.max(thr, load * 0.85)) * (0.85 + 0.3 * rpmN);
    var amp = strength * c.ampJit * fire * this.runGain;
    var bright = p.pulse.brightness * (0.7 + 0.6 * rpmN + 0.3 * thr) * c.brightJit;

    // Exhaust blow-down pulse into this cylinder's header.
    c.pendingExhaust = (c.pendingExhaust || 0) + amp;
    c.pendingBright = bright;
    // Intake gulp: louder when the throttle is open (more air drawn in).
    this.intakeAcc = (this.intakeAcc || 0) + amp * (0.25 + 0.75 * thr);
    // Mechanical tick (valve train / injectors), mostly rpm-driven.
    this.mechAcc = (this.mechAcc || 0) + (0.3 + 0.7 * rpmN) * this.runGain * (0.9 + 0.1 * c.ampJit);
    this.blockAcc = (this.blockAcc || 0) + amp;
    this.fireCount++;
    this.scheduleCylinderJitter(c);
  };

  /**
   * Render n samples into outL (and outR if given; the synth is mono, duplicated).
   */
  EngineSynth.prototype.process = function (outL, outR) {
    var n = outL.length;
    var sr = this.sr;
    var p = this.preset;
    var t = this.target;

    var rpmCoef = 1 - Math.exp(-1 / (0.025 * sr));
    var thrCoef = 1 - Math.exp(-1 / (0.012 * sr));
    var runCoef = 1 - Math.exp(-1 / (0.08 * sr));
    var cabCoef = 1 - Math.exp(-1 / (0.12 * sr));
    var masCoef = 1 - Math.exp(-1 / (0.03 * sr));
    var cutCoef = 1 - Math.exp(-1 / (0.004 * sr));
    var fadeOutCoef = 1 - Math.exp(-1 / (0.025 * sr));
    var fadeInCoef = 1 - Math.exp(-1 / (0.06 * sr));
    var autoCutDecay = Math.exp(-1 / (0.07 * sr));
    var windCoef = 1 - Math.exp(-1 / (0.2 * sr));

    for (var i = 0; i < n; i++) {
      // ---- smooth controls
      this.rpm += (t.rpm - this.rpm) * rpmCoef;
      var prevThr = this.throttle;
      this.throttle += (t.throttle - this.throttle) * thrCoef;
      this.load += (t.load - this.load) * thrCoef;
      this.shiftCut += (t.shiftCut - this.shiftCut) * cutCoef;
      this.runGain += (t.running - this.runGain) * runCoef;
      this.cabin += (this.cabinTarget - this.cabin) * cabCoef;
      this.master += (this.masterTarget - this.master) * masCoef;

      // preset crossfade
      if (this.pendingPreset) {
        this.presetFade += (0 - this.presetFade) * fadeOutCoef;
        if (this.presetFade < 0.02) {
          this.applyPreset(this.pendingPreset);
          this.pendingPreset = null;
          p = this.preset;
        }
      } else if (this.presetFade < 1) {
        this.presetFade += (1 - this.presetFade) * fadeInCoef;
      }
      p = this.preset;

      // automatic shift cut decays over ~150 ms
      if (this.autoShiftCut > 0.001) this.autoShiftCut *= autoCutDecay; else this.autoShiftCut = 0;

      var rpm = this.rpm < 1 ? 1 : this.rpm;
      var rpmN = clamp((rpm - p.idleRpm) / (p.redlineRpm - p.idleRpm), 0, 1.15);
      var thr = this.throttle;
      var load = this.load;

      // ---- lift-off detection on the smoothed throttle (per-sample slope accumulated over ~30 ms)
      this.liftAcc = (this.liftAcc || 0) + (this.throttle - prevThr);
      this.liftCount = (this.liftCount || 0) + 1;
      if (this.liftCount >= (sr * 0.03) | 0) {
        if (this.liftAcc < -0.25 && prevThr < 0.45) this.onThrottleLift(Math.min(1, -this.liftAcc * 1.4));
        this.liftAcc = 0; this.liftCount = 0;
      }

      // ---- crank phase: continuous accumulation, so RPM changes never click
      var cyclesPerSec = rpm / 120; // 4-stroke: one full cycle = 2 revolutions
      var prevPhase = this.cyclePhase;
      this.cyclePhase += cyclesPerSec / sr;
      var wrapped = false;
      if (this.cyclePhase >= 1) { this.cyclePhase -= 1; wrapped = true; }

      // ---- firing events
      this.intakeAcc = 0; this.mechAcc = 0; this.blockAcc = 0;
      for (var c = 0; c < this.cyl.length; c++) {
        var cy = this.cyl[c];
        var fp = cy.phase + cy.nextJitter;
        if (fp < 0) fp += 1; else if (fp >= 1) fp -= 1;
        var fired = wrapped ? (fp > prevPhase || fp <= this.cyclePhase) : (fp > prevPhase && fp <= this.cyclePhase);
        if (fired) this.fireCylinder(cy, rpmN, thr, load);
      }

      // ---- exhaust pulse shaping per cylinder -> header delay line
      // Pulse = fast rise, exponential blow-down decay; width shortens with RPM.
      var widthMs = p.pulse.widthMs * (1 - 0.45 * Math.min(1, rpmN));
      var width = Math.max(4, widthMs * 0.001 * sr);
      var atk = Math.max(1, width * p.pulse.attack);
      var dec = Math.exp(-1 / (width * 0.55));
      var bankIn0 = 0, bankIn1 = 0;
      for (var k = 0; k < this.cyl.length; k++) {
        var cc = this.cyl[k];
        if (cc.pendingExhaust) {
          // start a new pulse on this cylinder
          cc.pT = 0; cc.pAmp = cc.pendingExhaust; cc.pBright = cc.pendingBright; cc.pEnv = 0; cc.pActive = true;
          cc.pendingExhaust = 0;
        }
        var ex = 0;
        if (cc.pActive) {
          var target = cc.pT < atk ? cc.pT / atk : Math.pow(dec, cc.pT - atk);
          cc.pEnv += (target - cc.pEnv) * (cc.pT < atk ? 0.6 : 0.35);
          // blow-down is followed by a slight negative rarefaction (pipe suction)
          var tailNeg = cc.pT > width * 1.2 ? -0.22 * Math.exp(-(cc.pT - width * 1.2) / (width * 0.9)) : 0;
          var noise = (this.rng() * 2 - 1) * cc.pBright * 0.35 * cc.pEnv;
          ex = cc.pAmp * (cc.pEnv * (1 - 0.35 * cc.pBright) + noise + tailNeg * 0.6);
          cc.pT++;
          if (cc.pT > width * 5) cc.pActive = false;
        }
        cc.header.write(ex);
        var hd = cc.header.read(cc.headerD);
        if (cc.bank === 0) bankIn0 += hd; else bankIn1 += hd;
      }

      // ---- per-bank collector waveguides (reflection with inverted, damped return)
      var bankSum = 0;
      for (var b = 0; b < this.banks.length; b++) {
        var bk = this.banks[b];
        var inp = b === 0 ? bankIn0 : bankIn1;
        var ret = bk.line.read(bk.d);
        bk.lp += (ret - bk.lp) * bk.a;
        bk.line.write(inp - bk.fb * bk.lp);
        // Radiated pressure at the collector exit ~ forward wave + (-reflected)
        bk.out = ret - 0.5 * bk.lp;
        bankSum += bk.out;
      }
      bankSum /= Math.sqrt(this.banks.length);

      // muffler absorption + tailpipe resonance
      this.muffLp += (bankSum - this.muffLp) * this.muffA;
      var tRet = this.tail.line.read(this.tail.d);
      this.tail.lp += (tRet - this.tail.lp) * this.tail.a;
      this.tail.line.write(this.muffLp - this.tail.fb * this.tail.lp);
      var exhaust = (tRet - 0.45 * this.tail.lp) * p.exhaustGain;
      exhaust = this.exHp.process(exhaust);

      // ---- intake / induction & block resonances
      var intakeNoise = (this.rng() * 2 - 1);
      this.intakeEnv = (this.intakeEnv || 0) * 0.9992 + this.intakeAcc;
      var intake = this.intakeLp.process(this.intakeAcc * 0.8 + intakeNoise * this.intakeEnv * 0.08 * (0.3 + thr));
      this.intakeEnv *= 0.998;
      intake = this.indBp.process(intake) * p.intakeGain * (0.4 + 0.6 * thr) * 3.0;

      var block = (this.blockBp.process(this.blockAcc) * 1.0 + this.blockBp2.process(this.blockAcc) * 0.5) * p.blockGain * 2.0;

      // mechanical valvetrain tick: short highpassed noise burst per firing
      this.mechEnv = (this.mechEnv || 0) * Math.exp(-1 / (0.0012 * sr)) + this.mechAcc;
      var mech = this.raspHp.process((this.rng() * 2 - 1) * this.mechEnv) * p.mechGain * 0.8;

      // high-RPM rasp: waveshaped exhaust highs that grow with rpm & throttle
      var rasp = this.raspHp.process(exhaust);
      rasp = Math.tanh(rasp * 3) * p.rasp * rpmN * rpmN * (0.4 + 0.6 * thr) * 0.5;

      // ---- overrun pops & crackles
      var pops = 0;
      if (this.overrun > 0.001) {
        this.overrunTimer -= 1;
        if (this.overrunTimer <= 0) {
          var rate = p.overrun.rate * (0.5 + 0.5 * rpmN) * (0.4 + 0.6 * Math.min(1, this.overrun));
          this.overrunTimer = sr / Math.max(1, rate) * (0.35 + this.rng() * 1.3);
          if (this.rng() < 0.45) {
            // deep exhaust pop
            this.spawnVoice(0, sr * (0.012 + this.rng() * 0.02), this.overrun * p.overrun.popGain * (0.5 + this.rng() * 0.5), 70 + this.rng() * 60);
          } else {
            // sharp crackle
            this.spawnVoice(1, sr * (0.003 + this.rng() * 0.006), this.overrun * p.overrun.crackleGain * (0.4 + this.rng() * 0.6), 0);
          }
        }
        // decay; throttle re-application kills overrun quickly
        this.overrun *= Math.exp(-1 / ((0.55 + 0.5 * rpmN) * sr));
        if (thr > 0.3) this.overrun *= Math.exp(-1 / (0.05 * sr));
      }
      for (var vi = 0; vi < this.voices.length; vi++) {
        var vo = this.voices[vi];
        if (!vo.active) continue;
        var x = vo.t / vo.dur;
        if (vo.kind === 0) {
          // pop: damped low thump + noise burst
          var env = Math.exp(-x * 5) * (1 - Math.exp(-vo.t / (sr * 0.0006)));
          vo.ph += TAU * vo.f / sr;
          pops += vo.amp * env * (Math.sin(vo.ph) * 0.8 + (this.rng() * 2 - 1) * 0.5);
        } else {
          var env2 = Math.exp(-x * 6);
          pops += vo.amp * env2 * (this.rng() * 2 - 1) * 0.9;
        }
        vo.t++;
        if (vo.t >= vo.dur) vo.active = false;
      }
      pops = this.popBp.process(pops) * 2.2;

      // ---- turbo spool whine + BOV flutter
      var turbo = 0;
      if (p.turbo) {
        var tb = p.turbo;
        var spoolTarget = clamp((rpm / p.redlineRpm) * (0.15 + 0.85 * thr) * (0.4 + 0.6 * load) * 1.25 - 0.08, 0, 1) * this.runGain;
        var tau = spoolTarget > this.turboSpool ? tb.spoolTau : tb.blowTau;
        this.turboSpool += (spoolTarget - this.turboSpool) * (1 - Math.exp(-1 / (tau * sr)));
        var whineHz = tb.whineBaseHz + tb.whineRangeHz * this.turboSpool;
        this.turboPhase += TAU * whineHz / sr; if (this.turboPhase > TAU) this.turboPhase -= TAU;
        this.turboBladePhase += TAU * whineHz / tb.blades / sr; if (this.turboBladePhase > TAU) this.turboBladePhase -= TAU;
        var wg = this.turboSpool * this.turboSpool;
        // cabin hears more turbo/induction
        turbo = (Math.sin(this.turboPhase) * 0.7 + Math.sin(this.turboPhase * 2) * 0.15 + Math.sin(this.turboBladePhase) * 0.15)
                * wg * tb.whineGain * (1 + 0.6 * this.cabin);

        if (this.bovEnv > 0.0005) {
          this.bovPhase += TAU * tb.bovFlutterHz / sr; if (this.bovPhase > TAU) this.bovPhase -= TAU;
          var flutter = 0.5 + 0.5 * Math.sin(this.bovPhase);
          flutter *= flutter;
          var hiss = this.bovBp.process(this.rng() * 2 - 1) * 2.5;
          turbo += hiss * flutter * this.bovEnv * 0.6 + Math.sin(this.bovPhase * 0.5) * flutter * this.bovEnv * 0.08;
          this.bovEnv *= Math.exp(-1 / (tb.bovDecay * sr));
        }
      }

      // ---- listening position mix (smooth crossfade)
      var cab = this.cabin;
      var extExhaust = exhaust + rasp + pops;
      var cabExhaust = this.cabinLp2.process(this.cabinLp1.process(exhaust + pops * 0.8)) * 0.95;
      var extMix = extExhaust * 1.0 + intake * 0.55 + block * 0.6 + mech * 0.8 + turbo;
      var cabMix = cabExhaust * 0.8 + intake * 1.25 + block * 1.5 + mech * 0.6 + turbo * 1.1;
      cabMix = this.cabinMixLp.process(cabMix);
      var mix = lerp(extMix, cabMix, cab);

      // subtle wind / road noise that grows with road speed (quieter, duller in the cabin)
      var spd = t.speedKmh;
      this.windTarget = spd > 1 ? Math.pow(Math.min(spd, 260) / 200, 1.6) * 0.05 : 0;
      this.wind = (this.wind || 0) + ((this.windTarget || 0) - (this.wind || 0)) * windCoef;
      if (this.wind > 0.00001) {
        var wn = this.rng() * 2 - 1;
        this.windLp = (this.windLp || 0) + (wn - (this.windLp || 0)) * (0.25 - 0.15 * cab);
        mix += this.windLp * this.wind * (1 - 0.45 * cab);
      }

      // engine braking burble: closed throttle at rpm -> slightly quieter, we already scale by strength
      mix *= 0.9;

      // ---- DC blocker, soft saturation, output low-pass, master
      var dc = mix - this.dcX + 0.9975 * this.dcY;
      this.dcX = mix; this.dcY = dc;
      var sat = Math.tanh(dc * p.drive) / Math.tanh(p.drive) * 0.9;
      var out = this.outLp.process(sat) * p.outputGain * this.master * this.presetFade * 1.7;
      if (!isFinite(out)) { out = 0; this.dcX = 0; this.dcY = 0; }
      outL[i] = out;
      if (outR) outR[i] = out;
    }
  };

  EngineSynth.prototype.render = function (seconds, blockSize) {
    var total = Math.floor(seconds * this.sr);
    var out = new Float32Array(total);
    var bs = blockSize || 128;
    var tmp = new Float32Array(bs);
    for (var off = 0; off < total; off += bs) {
      var len = Math.min(bs, total - off);
      var view = len === bs ? tmp : new Float32Array(len);
      this.process(view, null);
      out.set(view, off);
    }
    return out;
  };

  return EngineSynth;
})();

// ------------------------------------------------------ AudioWorklet glue
if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
  var FiringOrderEngineProcessor = class extends AudioWorkletProcessor {
    constructor(options) {
      super();
      var opts = (options && options.processorOptions) || {};
      this.synth = new EngineDSP(sampleRate, { preset: opts.preset, seed: opts.seed });
      if (typeof opts.masterVolume === 'number') this.synth.setMasterVolume(opts.masterVolume);
      if (opts.listeningPosition) this.synth.setListeningPosition(opts.listeningPosition);
      // Starts running unless the host passes processorOptions: { running: false }.
      // Messages posted before an OfflineAudioContext starts rendering are only delivered
      // after rendering finishes, so offline users should use processorOptions instead.
      this.synth.setRunning(opts.running !== false);
      this.reportCounter = 0;
      this.port.onmessage = (e) => this.handle(e.data);
    }

    handle(msg) {
      if (!msg || typeof msg.type !== 'string') return;
      var s = this.synth;
      switch (msg.type) {
        case 'preset': {
          var ok = s.setPreset(msg.id);
          this.port.postMessage({ type: 'preset', id: s.presetId, ok: ok });
          break;
        }
        case 'state': s.setState(msg.state); break;
        case 'position': s.setListeningPosition(msg.position); break;
        case 'volume': s.setMasterVolume(msg.value); break;
        case 'running': s.setRunning(!!msg.value); break;
        default: break;
      }
    }

    process(inputs, outputs) {
      var out = outputs[0];
      if (!out || out.length === 0) return true;
      this.synth.process(out[0], out.length > 1 ? out[1] : null);
      for (var ch = 2; ch < out.length; ch++) out[ch].set(out[0]);
      return true;
    }
  };
  registerProcessor('firing-order-engine', FiringOrderEngineProcessor);
}
