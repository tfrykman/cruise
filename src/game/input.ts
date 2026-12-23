import type { TransmissionMode } from './physics';

export interface InputFrame {
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
  clutch: number;
  shiftUp: boolean;
  shiftDown: boolean;
  gearRequest: number | null;
  horn: boolean;
  cb: boolean;
  lookX: number;
  lookY: number;
  looking: boolean;
}

type HoldRole = 'gas' | 'brake' | 'horn' | 'cb';

export class InputController {
  transmission: TransmissionMode = 'automatic';
  tiltEnabled = false;
  tiltZero = 0;
  hudOff = false;
  photo = false;
  cameraCycle = false;
  headlightsToggle = false;
  radioNext = false;
  pause = false;
  private keys = new Set<string>();
  private prev = new Set<string>();
  private touchSteer = 0;
  private touchThrottle = 0;
  private touchBrake = 0;
  private touchHorn = false;
  private touchCb = false;
  private lookX = 0;
  private lookY = 0;
  private looking = false;
  private pointers = new Map<number, { x: number; y: number; role: string }>();
  private holds = new Map<number, HoldRole>();
  private steerPointer: number | null = null;
  private steerOriginX = 0;
  gearRequest: number | null = null;
  clutchHeld = false;
  tiltGamma = 0;
  tiltBeta = 0;
  handTouch = false;
  private latched: string[] = [];
  private steerPad: HTMLElement | null = null;

  constructor(private canvas: HTMLCanvasElement) {
    window.addEventListener('keydown', (e) => {
      this.keys.add(e.code);
      this.latched.push(e.code);
      if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    canvas.addEventListener('pointerdown', (e) => this.onPointer(e, true));
    canvas.addEventListener('pointermove', (e) => this.onPointer(e, true));
    canvas.addEventListener('pointerup', (e) => this.onPointer(e, false));
    canvas.addEventListener('pointercancel', (e) => this.onPointer(e, false));
    window.addEventListener('deviceorientation', (e) => {
      if (typeof e.gamma === 'number') this.tiltGamma = e.gamma;
      if (typeof e.beta === 'number') this.tiltBeta = e.beta;
    });
    const release = () => this.releaseAll();
    window.addEventListener('blur', release);
    window.addEventListener('pointerup', (e) => this.releasePointer(e.pointerId));
    window.addEventListener('pointercancel', (e) => this.releasePointer(e.pointerId));
    window.addEventListener('touchend', (e) => this.releaseTouches(e), { passive: false });
    window.addEventListener('touchcancel', (e) => this.releaseTouches(e), { passive: false });
    document.addEventListener('visibilitychange', () => { if (document.hidden) this.releaseAll(); });
  }

  bindHud(root: HTMLElement): void {
    this.bindHold(root.querySelector('#btn-gas'), 'gas');
    this.bindHold(root.querySelector('#btn-brake'), 'brake');
    this.bindHold(root.querySelector('#btn-horn'), 'horn');
    this.bindHold(root.querySelector('#btn-cb'), 'cb');
    this.steerPad = root.querySelector('#wheelpad');
    if (this.steerPad) this.bindSteer(this.steerPad);
    this.guard(root);
    this.releaseAll();
  }

  /** Call from the synchronous tilt-toggle click so iOS shows the permission sheet. */
  requestTiltPermission(): Promise<string> {
    const doe = DeviceOrientationEvent as unknown as { requestPermission?: () => Promise<string> };
    if (typeof doe.requestPermission === 'function') return doe.requestPermission();
    return Promise.resolve('granted');
  }

  setTiltEnabled(on: boolean): void {
    this.tiltEnabled = on;
    this.tiltZero = this.tiltAxis();
    document.body.classList.toggle('tilt-on', on);
    if (on) {
      this.touchSteer = 0;
      this.steerPointer = null;
    }
  }

  releaseAll(): void {
    this.touchThrottle = 0;
    this.touchBrake = 0;
    this.touchSteer = 0;
    this.touchHorn = false;
    this.touchCb = false;
    this.handTouch = false;
    this.holds.clear();
    this.steerPointer = null;
    this.pointers.clear();
    this.looking = false;
  }

  sample(): InputFrame {
    const k = this.keys;
    const axis = (neg: string[], pos: string[]) => (pos.some((c) => k.has(c)) ? 1 : 0) - (neg.some((c) => k.has(c)) ? 1 : 0);
    let steer = axis(['KeyA', 'ArrowLeft'], ['KeyD', 'ArrowRight']) || this.touchSteer;
    if (this.tiltEnabled) steer = this.tiltSteer();
    let throttle = (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) || this.touchThrottle;
    let brake = (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0) || this.touchBrake;
    let handbrake = k.has('Space') || this.handTouch;
    let clutch = this.clutchHeld || k.has('ShiftLeft') || k.has('ShiftRight') ? 1 : 0;
    if (this.transmission !== 'manual') clutch = 1;

    const pad = navigator.getGamepads?.()[0];
    if (pad?.connected) {
      steer = Math.abs(pad.axes[0] ?? 0) > 0.08 ? pad.axes[0] : steer;
      throttle = Math.max(throttle, pad.buttons[7]?.value ?? 0);
      brake = Math.max(brake, pad.buttons[6]?.value ?? 0);
      handbrake = handbrake || !!pad.buttons[0]?.pressed;
      if (this.transmission === 'manual') clutch = Math.max(clutch, pad.buttons[5]?.value ?? 0);
      if (pad.buttons[4]?.pressed && !this.prevPadLB) this.shiftDownPad = true;
      if (pad.buttons[5]?.pressed && this.transmission !== 'manual' && !this.prevPadRB) this.shiftUpPad = true;
      this.prevPadLB = !!pad.buttons[4]?.pressed;
      this.prevPadRB = !!pad.buttons[5]?.pressed;
      if (Math.abs(pad.axes[2] ?? 0) > 0.12 || Math.abs(pad.axes[3] ?? 0) > 0.12) {
        this.lookX = pad.axes[2] ?? 0;
        this.lookY = pad.axes[3] ?? 0;
        this.looking = true;
      }
    }

    const shiftUp = this.edge('KeyE') || this.shiftUpPad;
    const shiftDown = this.edge('KeyQ') || this.shiftDownPad;
    this.shiftUpPad = false;
    this.shiftDownPad = false;
    this.cameraCycle = this.edge('KeyC');
    this.headlightsToggle = this.edge('KeyL');
    this.radioNext = this.edge('KeyR');
    this.pause = this.edge('Escape');
    if (this.edge('KeyU')) this.hudOff = !this.hudOff;
    if (this.edge('KeyP')) this.photo = !this.photo;

    const frame: InputFrame = {
      throttle, brake, steer, handbrake, clutch,
      shiftUp, shiftDown, gearRequest: this.gearRequest,
      horn: k.has('KeyH') || this.touchHorn,
      cb: k.has('KeyV') || this.touchCb,
      lookX: this.lookX, lookY: this.lookY, looking: this.looking,
    };
    this.gearRequest = null;
    this.prev = new Set(this.keys);
    if (!this.looking) { this.lookX *= 0.9; this.lookY *= 0.9; }
    return frame;
  }

  consumeCamera(): boolean { const v = this.cameraCycle; this.cameraCycle = false; return v; }

  private shiftUpPad = false;
  private shiftDownPad = false;
  private prevPadLB = false;
  private prevPadRB = false;

  private tiltAxis(): number {
    const angle = window.screen.orientation?.angle ?? (window as unknown as { orientation?: number }).orientation ?? 0;
    if (angle === 90) return this.tiltBeta;
    if (angle === -90 || angle === 270) return -this.tiltBeta;
    if (angle === 180) return -this.tiltGamma;
    return this.tiltGamma;
  }

  private tiltSteer(): number {
    const delta = this.tiltAxis() - this.tiltZero;
    const dead = 3;
    const full = 30;
    if (Math.abs(delta) <= dead) return 0;
    const signed = Math.sign(delta) * (Math.abs(delta) - dead);
    return Math.max(-1, Math.min(1, signed / (full - dead)));
  }

  private bindHold(el: Element | null, role: HoldRole): void {
    if (!el) return;
    const node = el as HTMLElement;
    const start = (e: PointerEvent) => {
      e.preventDefault();
      e.stopPropagation();
      try { node.setPointerCapture(e.pointerId); } catch { /* unsupported */ }
      this.holds.set(e.pointerId, role);
      this.applyHolds();
      node.classList.add('held');
    };
    const end = (e: PointerEvent) => {
      if (this.holds.get(e.pointerId) !== role) return;
      this.holds.delete(e.pointerId);
      this.applyHolds();
      if (![...this.holds.values()].includes(role)) node.classList.remove('held');
    };
    node.addEventListener('pointerdown', start);
    node.addEventListener('pointerup', end);
    node.addEventListener('pointercancel', end);
    node.addEventListener('lostpointercapture', end);
    this.blockGestures(node);
  }

  private bindSteer(wheel: HTMLElement): void {
    const set = (e: PointerEvent) => {
      const r = wheel.getBoundingClientRect();
      // Relative drag: moving left from the touch origin steers left, matching ArrowLeft.
      const dx = (e.clientX - this.steerOriginX) / Math.max(28, r.width * 0.42);
      this.touchSteer = Math.max(-1, Math.min(1, dx));
    };
    wheel.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.steerPointer = e.pointerId;
      this.steerOriginX = e.clientX;
      try { wheel.setPointerCapture(e.pointerId); } catch { /* unsupported */ }
      set(e);
    });
    wheel.addEventListener('pointermove', (e) => {
      if (this.steerPointer !== e.pointerId) return;
      set(e);
    });
    const end = (e: PointerEvent) => {
      if (this.steerPointer !== e.pointerId) return;
      this.steerPointer = null;
      this.touchSteer = 0;
    };
    wheel.addEventListener('pointerup', end);
    wheel.addEventListener('pointercancel', end);
    wheel.addEventListener('lostpointercapture', end);
    this.blockGestures(wheel);
  }

  private applyHolds(): void {
    const roles = new Set(this.holds.values());
    this.touchThrottle = roles.has('gas') ? 1 : 0;
    this.touchBrake = roles.has('brake') ? 1 : 0;
    this.touchHorn = roles.has('horn');
    this.touchCb = roles.has('cb');
  }

  private releasePointer(id: number): void {
    if (this.holds.has(id)) {
      this.holds.delete(id);
      this.applyHolds();
    }
    if (this.steerPointer === id) {
      this.steerPointer = null;
      this.touchSteer = 0;
    }
  }

  private releaseTouches(e: TouchEvent): void {
    if (e.touches.length === 0) this.releaseAll();
  }

  private guard(root: HTMLElement): void {
    // Hold controls need gesture blocking. Menu, lights, and radio must keep their taps on iOS.
    root.querySelectorAll('#btn-gas, #btn-brake, #btn-horn, #btn-cb, #wheelpad').forEach((el) => this.blockGestures(el as HTMLElement));
  }

  private blockGestures(el: HTMLElement): void {
    const stop = (e: Event) => { e.preventDefault(); };
    el.addEventListener('touchstart', stop, { passive: false });
    el.addEventListener('touchmove', stop, { passive: false });
    el.addEventListener('contextmenu', stop);
    el.addEventListener('selectstart', stop);
  }

  private edge(code: string): boolean {
    const idx = this.latched.indexOf(code);
    if (idx >= 0) {
      this.latched.splice(idx, 1);
      return true;
    }
    return this.keys.has(code) && !this.prev.has(code);
  }

  private onPointer(e: PointerEvent, down: boolean): void {
    if (!down) {
      this.pointers.delete(e.pointerId);
      if (![...this.pointers.values()].some((p) => p.role === 'look')) this.looking = false;
      return;
    }
    if (e.pointerType === 'mouse' && e.buttons !== 1 && e.buttons !== 2) return;
    this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, role: 'look' });
    const prev = this.pointers.get(e.pointerId);
    if (e.type === 'pointermove' && prev) {
      this.lookX = Math.max(-1, Math.min(1, this.lookX + (e.clientX - prev.x) * 0.005));
      this.lookY = Math.max(-1, Math.min(1, this.lookY + (e.clientY - prev.y) * 0.005));
      this.looking = true;
      prev.x = e.clientX; prev.y = e.clientY;
    }
  }
}
