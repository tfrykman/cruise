import { RADIO_STATIONS } from './audio';
import type { TransmissionMode, VehicleState } from './physics';

export interface HudModel {
  camera: string;
  mph: number;
  rpm: number;
  gear: number;
  miles: number;
  tod: string;
  weather: string;
  station: number;
  radioOn: boolean;
  transmission: TransmissionMode;
  firstPerson: boolean;
  hudOff: boolean;
  photo: boolean;
  headlights: boolean;
  tilt: boolean;
  repairHint: boolean;
}

const ICONS = {
  horn: '<svg viewBox="0 0 24 24" aria-hidden="true"><ellipse cx="6.1" cy="12" rx="3.15" ry="3.55"/><path d="M9.15 12h2.35"/><path d="M11.5 9.15 20.3 5.55v12.9L11.5 14.85Z"/><path d="M20.3 5.55c1.05.55 1.05 12.35 0 12.9"/></svg>',
  lights: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8.2 7.2h4.2c2.8 0 4.6 2.1 4.6 4.8s-1.8 4.8-4.6 4.8H8.2z"/><path d="M4.2 9.2h2.2M4.2 12h2.2M4.2 14.8h2.2"/></svg>',
  radio: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18.2a2.4 2.4 0 1 1-2.4-2.4H9z"/><path d="M9 15.8V6.4l9-1.8v9.4"/><path d="M18 16.4a2.4 2.4 0 1 1-2.4-2.4H18z"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3.4" width="6" height="10.2" rx="3"/><path d="M6.6 11.4a5.4 5.4 0 0 0 10.8 0"/><path d="M12 16.8v3.4M9.2 20.2h5.6"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6.2" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="17.8" cy="12" r="1.5"/></svg>',
};

export class Hud {
  readonly root: HTMLElement;
  minimap: HTMLCanvasElement;
  shifter: HTMLCanvasElement;
  onCam: (() => void) | null = null;
  onCamSet: ((mode: string) => void) | null = null;
  onHorn: ((v: boolean) => void) | null = null;
  onRadio: (() => void) | null = null;
  onRadioPower: (() => void) | null = null;
  onLights: (() => void) | null = null;
  onDebug: (() => void) | null = null;
  onFresh: (() => void) | null = null;
  onTilt: (() => void) | null = null;
  onTiltRequest: (() => Promise<string>) | null = null;
  onHudToggle: (() => void) | null = null;
  onGear: ((g: number) => void) | null = null;
  onCb: ((v: boolean) => void) | null = null;
  onWeather: ((mode: string) => void) | null = null;
  onLockTime: ((on: boolean) => void) | null = null;
  onCrack: (() => void) | null = null;
  onTransmission: ((mode: TransmissionMode) => void) | null = null;
  private radioTimer = 0;
  private radioPress = 0;
  private radioLong = false;

  constructor(root: HTMLElement) {
    this.root = root;
    root.innerHTML = `
      <div class="minimap" id="minimap-wrap">
        <canvas id="minimap" width="176" height="176"></canvas>
        <span class="minimap-label">200 FT</span>
      </div>
      <div class="radio-banner" id="radio-banner"><span class="dot">●</span><span id="radio-name">FM 98.7 · CLASSIC ROCK</span></div>
      <div class="icon-row">
        <button class="icon-btn touch-ctrl" id="btn-horn" type="button" aria-label="Horn">${ICONS.horn}</button>
        <button class="icon-btn touch-ctrl" id="btn-lights" type="button" aria-label="Lights">${ICONS.lights}</button>
        <button class="icon-btn touch-ctrl" id="btn-radio" type="button" aria-label="Radio">${ICONS.radio}</button>
        <button class="icon-btn touch-ctrl" id="btn-cb" type="button" aria-label="CB">${ICONS.mic}</button>
        <button class="icon-btn touch-ctrl" id="btn-menu" type="button" aria-label="Menu">${ICONS.menu}</button>
      </div>
      <div class="menu-drawer" id="menu-drawer" hidden>
        <p class="menu-kicker">CAMERA</p>
        <div class="menu-row" id="menu-cam">
          <button type="button" data-cam="CHASE">Chase</button>
          <button type="button" data-cam="RALLY">Rally</button>
          <button type="button" data-cam="COCKPIT">Cockpit</button>
        </div>
        <label class="menu-toggle"><span>Tilt Steering</span><input id="menu-tilt" type="checkbox"></label>
        <label class="menu-toggle"><span>HUD Auto-Hide</span><input id="menu-hud" type="checkbox"></label>
        <p class="menu-kicker">TRANSMISSION</p>
        <div class="menu-row" id="menu-tx">
          <button type="button" data-tx="automatic">Automatic</button>
          <button type="button" data-tx="sequential">Sequential</button>
          <button type="button" data-tx="hpattern">Draggable Shifter</button>
          <button type="button" data-tx="manual">Manual + Clutch</button>
        </div>
        <p class="menu-kicker">WEATHER</p>
        <div class="menu-row" id="menu-weather">
          <button type="button" data-weather="Clear">Clear</button>
          <button type="button" data-weather="Rain">Rain</button>
          <button type="button" data-weather="Snow">Snow</button>
          <button type="button" data-weather="Storm">Storm</button>
        </div>
        <label class="menu-toggle"><span>Lock Time of Day</span><input id="menu-lock" type="checkbox"></label>
        <button class="menu-action" id="menu-crack" type="button">Crack Windshield</button>
        <button class="menu-action" id="menu-repair" type="button">Repair Car / Reset</button>
      </div>
      <div class="steer-pad touch-ui touch-ctrl" id="wheelpad">
        <span class="steer-cue"><span>‹</span><span class="steer-ring"></span><span>›</span></span>
        <span class="steer-label">STEER</span>
      </div>
      <div class="cluster">
        <div class="speedbox">
          <div class="rpmbar" id="rpmbar"></div>
          <div class="speed-row">
            <div>
              <div class="mph-line"><span class="mph" id="mph">0</span><span class="mph-unit">MPH</span></div>
              <div class="meta"><span id="odo">0.0 MI</span></div>
            </div>
            <div class="gear-col">
              <div class="gear" id="gear">1</div>
              <div class="meta clock" id="tod">4:15 PM</div>
            </div>
          </div>
        </div>
      </div>
      <div class="pedals touch-ui">
        <button class="pedal brake touch-ctrl" id="btn-brake" type="button">BRAKE</button>
        <button class="pedal gas touch-ctrl" id="btn-gas" type="button">GAS</button>
      </div>
      <div class="shifter" id="shifter-wrap" style="display:none"><canvas id="shifter" width="150" height="120"></canvas></div>
      <div class="overlay" id="summary">
        <div class="card">
          <h2>Run Summary</h2>
          <p id="sum-body"></p>
          <button id="btn-fresh">Drive Fresh Mustang</button>
        </div>
      </div>
      <div class="overlay" id="pause">
        <div class="card">
          <h2>Paused</h2>
          <p>WASD drive · Space handbrake · C camera · H horn · V CB · L lights · R radio · U HUD</p>
          <button id="btn-resume">Resume</button>
        </div>
      </div>
    `;
    this.minimap = root.querySelector('#minimap') as HTMLCanvasElement;
    this.shifter = root.querySelector('#shifter') as HTMLCanvasElement;
    const bar = root.querySelector('#rpmbar')!;
    for (let i = 0; i < 10; i++) bar.appendChild(document.createElement('i'));

    root.querySelector('#btn-lights')!.addEventListener('click', (e) => toggleLightsFromTap(e));
    root.querySelector('#btn-fresh')!.addEventListener('click', () => this.onFresh?.());
    root.querySelector('#btn-resume')!.addEventListener('click', () => this.hidePause());
    const menuBtn = root.querySelector('#btn-menu') as HTMLElement;
    let menuTapLock = 0;
    const toggleMenuFromTap = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      const now = performance.now();
      if (now - menuTapLock < 350) return;
      menuTapLock = now;
      this.toggleMenu();
    };
    menuBtn.addEventListener('pointerup', toggleMenuFromTap);
    menuBtn.addEventListener('click', toggleMenuFromTap);
    let lightsTapLock = 0;
    const toggleLightsFromTap = (e: Event) => {
      const now = performance.now();
      if (now - lightsTapLock < 350) return;
      lightsTapLock = now;
      this.onLights?.();
    };
    root.querySelector('#btn-lights')!.addEventListener('pointerup', toggleLightsFromTap);
    // Existing click listener remains for keyboard/mouse; the lock prevents a double toggle.
    document.addEventListener('pointerdown', (e) => {
      const drawer = this.root.querySelector('#menu-drawer') as HTMLElement | null;
      if (!drawer || drawer.hidden) return;
      const target = e.target as Node | null;
      if (target && (drawer.contains(target) || menuBtn.contains(target))) return;
      this.closeMenu();
    });
    root.querySelector('#menu-repair')!.addEventListener('click', () => { this.onFresh?.(); this.closeMenu(); });
    root.querySelector('#menu-crack')!.addEventListener('click', () => this.onCrack?.());
    root.querySelector('#menu-cam')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      if (btn?.dataset.cam) this.onCamSet?.(btn.dataset.cam);
    });
    root.querySelector('#menu-tx')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      if (btn?.dataset.tx) this.onTransmission?.(btn.dataset.tx as TransmissionMode);
    });
    root.querySelector('#menu-weather')!.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button');
      if (btn?.dataset.weather) this.onWeather?.(btn.dataset.weather);
    });
    const tilt = root.querySelector('#menu-tilt') as HTMLInputElement;
    tilt.addEventListener('click', (e) => {
      // iOS requires requestPermission to start inside this tap, before any await.
      if (tilt.checked && this.onTiltRequest) {
        const pending = this.onTiltRequest();
        e.preventDefault();
        tilt.checked = false;
        void pending.then((state) => {
          if (state === 'granted') {
            tilt.checked = true;
            this.onTilt?.();
          }
        });
        return;
      }
      this.onTilt?.();
    });
    const hudToggle = root.querySelector('#menu-hud') as HTMLInputElement;
    hudToggle.addEventListener('change', () => this.onHudToggle?.());
    const lock = root.querySelector('#menu-lock') as HTMLInputElement;
    lock.addEventListener('change', () => this.onLockTime?.(lock.checked));
    this.bindRadio();
    this.bindShifter();
    this.showRadio('FM 98.7 · CLASSIC ROCK');
  }

  update(m: HudModel): void {
    this.root.classList.toggle('hidden-hud', m.hudOff || m.photo);
    this.root.classList.toggle('fp', m.firstPerson);
    this.root.classList.toggle('photo', m.photo);
    (this.root.querySelector('#mph') as HTMLElement).textContent = String(Math.round(m.mph));
    (this.root.querySelector('#gear') as HTMLElement).textContent = m.gear < 0 ? 'R' : m.gear === 0 ? 'N' : String(m.gear);
    (this.root.querySelector('#odo') as HTMLElement).textContent = `${m.miles.toFixed(1)} MI`;
    (this.root.querySelector('#tod') as HTMLElement).textContent = m.tod;
    (this.root.querySelector('#btn-lights') as HTMLElement).classList.toggle('on', m.headlights);
    (this.root.querySelector('#btn-radio') as HTMLElement).classList.toggle('on', m.radioOn);
    this.root.querySelectorAll('#menu-cam button').forEach((btn) => {
      btn.classList.toggle('active', (btn as HTMLButtonElement).dataset.cam === m.camera);
    });
    this.root.querySelectorAll('#menu-tx button').forEach((btn) => {
      btn.classList.toggle('active', (btn as HTMLButtonElement).dataset.tx === m.transmission);
    });
    this.root.querySelectorAll('#menu-weather button').forEach((btn) => {
      btn.classList.toggle('active', (btn as HTMLButtonElement).dataset.weather === titleWeather(m.weather));
    });
    const tilt = this.root.querySelector('#menu-tilt') as HTMLInputElement;
    if (tilt && document.activeElement !== tilt) tilt.checked = m.tilt;
    const hudToggle = this.root.querySelector('#menu-hud') as HTMLInputElement;
    if (hudToggle && document.activeElement !== hudToggle) hudToggle.checked = m.hudOff;
    const ticks = this.root.querySelectorAll('#rpmbar i');
    const lit = Math.round((m.rpm / 6000) * ticks.length);
    ticks.forEach((el, i) => {
      el.className = i < lit ? (i > 8 ? 'red' : i > 6 ? 'hot' : 'on') : '';
    });
    (this.root.querySelector('#shifter-wrap') as HTMLElement).style.display = m.transmission === 'hpattern' ? 'block' : 'none';
    if (m.repairHint) this.root.classList.add('repair-near');
    else this.root.classList.remove('repair-near');
  }

  showRadio(text: string): void {
    const banner = this.root.querySelector('#radio-banner') as HTMLElement;
    (this.root.querySelector('#radio-name') as HTMLElement).textContent = text;
    banner.classList.add('show');
    window.clearTimeout(this.radioTimer);
    this.radioTimer = window.setTimeout(() => banner.classList.remove('show'), 3000);
  }

  stationLabel(station: number, radioOn: boolean): string {
    if (!radioOn) return 'RADIO OFF';
    return RADIO_STATIONS[station]?.name ?? '';
  }

  drawMinimap(carX: number, carZ: number, yaw: number, roads: { points: [number, number, number][]; surface?: string; rallyTrail?: boolean }[], repair: { x: number; z: number }): void {
    const ctx = this.minimap.getContext('2d')!;
    const w = this.minimap.width, h = this.minimap.height;
    const radiusM = 60.96;
    const scale = (w * 0.46) / radiusM;
    ctx.clearRect(0, 0, w, h);
    ctx.save();
    ctx.beginPath();
    ctx.arc(w / 2, h / 2, w / 2 - 1, 0, Math.PI * 2);
    ctx.clip();
    ctx.fillStyle = '#1d3a28';
    ctx.fillRect(0, 0, w, h);
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-yaw);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    for (const r of roads) {
      const gravel = r.rallyTrail || r.surface === 'gravel' || r.surface === 'rally_gravel';
      ctx.strokeStyle = gravel ? '#c4a574' : '#d5dbe3';
      ctx.lineWidth = gravel ? 3.2 : 4.4;
      ctx.beginPath();
      let started = false;
      r.points.forEach((p) => {
        const x = (p[0] - carX) * scale;
        const y = (p[2] - carZ) * scale;
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
    }
    const rx = (repair.x - carX) * scale;
    const ry = (repair.z - carZ) * scale;
    if (Math.hypot(rx, ry) < w * 0.48) {
      ctx.fillStyle = '#7dffa3';
      ctx.fillRect(rx - 3, ry - 3, 6, 6);
    }
    ctx.restore();
    ctx.fillStyle = '#f0c14a';
    ctx.beginPath();
    ctx.moveTo(w / 2, h / 2 - 9);
    ctx.lineTo(w / 2 - 6, h / 2 + 7);
    ctx.lineTo(w / 2, h / 2 + 3);
    ctx.lineTo(w / 2 + 6, h / 2 + 7);
    ctx.closePath();
    ctx.fill();
  }

  showSummary(st: VehicleState, seconds: number): void {
    const el = this.root.querySelector('#summary')!;
    el.classList.add('show');
    (this.root.querySelector('#sum-body') as HTMLElement).innerHTML =
      `Miles driven: ${st.miles.toFixed(2)}<br>Time survived: ${formatTime(seconds)}<br>Top speed: ${st.topSpeedMph.toFixed(0)} mph<br>Cause: ${st.wreckCause || 'Totaled'}`;
  }

  hideSummary(): void { this.root.querySelector('#summary')!.classList.remove('show'); }
  showPause(): void { this.root.querySelector('#pause')!.classList.add('show'); }
  hidePause(): void { this.root.querySelector('#pause')!.classList.remove('show'); }
  toggleDebug(): void { this.toggleMenu(); }
  closeMenu(): void {
    const drawer = this.root.querySelector('#menu-drawer') as HTMLElement;
    drawer.hidden = true;
  }

  private toggleMenu(): void {
    const drawer = this.root.querySelector('#menu-drawer') as HTMLElement;
    drawer.hidden = !drawer.hidden;
    this.onDebug?.();
  }

  private bindRadio(): void {
    const btn = this.root.querySelector('#btn-radio') as HTMLElement;
    const clear = () => { window.clearTimeout(this.radioPress); this.radioPress = 0; };
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      this.radioLong = false;
      clear();
      this.radioPress = window.setTimeout(() => {
        this.radioLong = true;
        this.onRadioPower?.();
      }, 450);
    });
    const end = () => {
      if (!this.radioPress && !this.radioLong) return;
      const wasLong = this.radioLong;
      clear();
      if (!wasLong) this.onRadio?.();
      this.radioLong = false;
    };
    btn.addEventListener('pointerup', end);
    btn.addEventListener('pointercancel', () => { clear(); this.radioLong = false; });
    btn.addEventListener('lostpointercapture', () => { clear(); });
  }

  private bindShifter(): void {
    const canvas = this.shifter;
    const gates = [
      { g: 1, x: 40, y: 30 }, { g: 2, x: 40, y: 90 },
      { g: 3, x: 75, y: 30 }, { g: 4, x: 75, y: 90 },
      { g: 5, x: 110, y: 30 }, { g: -1, x: 110, y: 90 },
    ];
    const draw = (gx: number, gy: number) => {
      const ctx = canvas.getContext('2d')!;
      ctx.clearRect(0, 0, 150, 120);
      ctx.strokeStyle = '#ddd';
      ctx.beginPath(); ctx.moveTo(40, 30); ctx.lineTo(40, 90); ctx.moveTo(75, 30); ctx.lineTo(75, 90); ctx.moveTo(110, 30); ctx.lineTo(110, 90); ctx.moveTo(40, 60); ctx.lineTo(110, 60); ctx.stroke();
      ctx.fillStyle = '#f0c14a';
      ctx.beginPath(); ctx.arc(gx, gy, 8, 0, Math.PI * 2); ctx.fill();
    };
    draw(40, 30);
    const pick = (e: PointerEvent) => {
      const r = canvas.getBoundingClientRect();
      const x = ((e.clientX - r.left) / r.width) * 150;
      const y = ((e.clientY - r.top) / r.height) * 120;
      let best = gates[0], bd = 999;
      for (const g of gates) {
        const d = Math.hypot(g.x - x, g.y - y);
        if (d < bd) { bd = d; best = g; }
      }
      draw(best.x, best.y);
      this.onGear?.(best.g);
    };
    canvas.addEventListener('pointerdown', pick);
    canvas.addEventListener('pointermove', (e) => { if (e.buttons) pick(e); });
  }
}

function titleWeather(weather: string): string {
  const w = weather.toLowerCase();
  return w.charAt(0).toUpperCase() + w.slice(1);
}

function formatTime(s: number): string {
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  return `${m}:${r.toString().padStart(2, '0')}`;
}
