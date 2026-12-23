import * as THREE from 'three';
import { SkidMarkSystem, SurfaceParticleSystem } from '../driving-kit/particlesSkids';
import { loadPeninsulaMap, type PeninsulaMap } from './map';
import { VehiclePhysics, type TransmissionMode } from './physics';
import { loadMustang, type MustangVisual } from './mustang';
import { buildWorld, applyPmrem, type WorldHandle } from './world';
import { InputController } from './input';
import { Hud } from './hud';
import { GameAudio } from './audio';

type CamMode = 'CHASE' | 'RALLY' | 'COCKPIT';
type WeatherMode = 'auto' | 'Clear' | 'Rain' | 'Snow' | 'Storm';

export class CruiseGame {
  private renderer: THREE.WebGLRenderer;
  private scene = new THREE.Scene();
  private camera = new THREE.PerspectiveCamera(62, 1, 0.08, 4000);
  private map!: PeninsulaMap;
  private physics!: VehiclePhysics;
  private car!: MustangVisual;
  private world!: WorldHandle;
  private input: InputController;
  private hud: Hud;
  private audio = new GameAudio();
  private skids: SkidMarkSystem;
  private particles: SurfaceParticleSystem;
  private cam: CamMode = 'CHASE';
  private camYaw = 0;
  private camPos = new THREE.Vector3();
  private camReady = false;
  private lookYaw = 0;
  private lookPitch = 0;
  private lookIdle = 0;
  private clock = new THREE.Clock();
  private acc = 0;
  private runTime = 0;
  private todHours = 16.35;
  private weather: WeatherMode = 'auto';
  private autoWeather: WeatherMode = 'Clear';
  private weatherTimer = 0;
  private lockTime = false;
  private headlights = false;
  private lightsManual = false;
  private paused = false;
  private mobile: boolean;
  private mirrorRear: THREE.WebGLRenderTarget;
  private mirrorLeft: THREE.WebGLRenderTarget;
  private mirrorCam = new THREE.PerspectiveCamera(50, 2, 0.1, 400);
  private mirrorTick = 0;
  private lastShift = 1;
  private lastInput = { throttle: 0, brake: 0, steer: 0 };
  private shiftHold = 0;
  private radioReach = 0;
  private wiperTick = 0;
  private detached = { hood: false, bumper: false, fender: false };
  private traffic: THREE.Group[] = [];
  private repairTimer = 0;
  private rearFill: THREE.DirectionalLight;

  constructor(canvas: HTMLCanvasElement, hudRoot: HTMLElement) {
    this.mobile = matchMedia('(pointer: coarse)').matches || innerWidth < 800;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: !this.mobile, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(devicePixelRatio, this.mobile ? 1.25 : 1.6));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.22;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.input = new InputController(canvas);
    this.hud = new Hud(hudRoot);
    this.input.bindHud(hudRoot);
    const mw = this.mobile ? 192 : 256;
    const mh = this.mobile ? 96 : 128;
    this.mirrorRear = new THREE.WebGLRenderTarget(mw, mh);
    this.mirrorLeft = new THREE.WebGLRenderTarget(mw, mh);
    for (const rt of [this.mirrorRear, this.mirrorLeft]) {
      rt.texture.colorSpace = THREE.SRGBColorSpace;
      rt.texture.wrapS = THREE.RepeatWrapping;
      rt.texture.wrapT = THREE.ClampToEdgeWrapping;
      rt.texture.repeat.x = -1;
      rt.texture.offset.x = 1;
      rt.texture.minFilter = THREE.LinearFilter;
      rt.texture.magFilter = THREE.LinearFilter;
    }
    this.skids = new SkidMarkSystem({ maxSegments: this.mobile ? 8000 : 18000, wheelCount: 4 });
    this.particles = new SurfaceParticleSystem({ maxParticles: this.mobile ? 1200 : 2500 });
    this.scene.fog = new THREE.FogExp2(0xf0c8a4, 0.00155);
    this.scene.add(this.camera);
    const fill = new THREE.DirectionalLight(0xfff4e4, 0.7);
    fill.position.set(-4, 6, 8);
    this.scene.add(fill);
    this.rearFill = new THREE.DirectionalLight(0xe7eef8, 0.85);
    this.scene.add(this.rearFill, this.rearFill.target);
    this.bindHud();
    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  async load(status: (s: string) => void): Promise<void> {
    status('Loading Peninsula State Park…');
    this.map = await loadPeninsulaMap();
    this.physics = new VehiclePhysics(this.map);
    status('Building shoreline, roads, and forest…');
    this.world = await buildWorld(this.scene, this.map, this.mobile);
    applyPmrem(this.renderer, this.scene);
    status('Loading the 1969 Mustang…');
    this.car = await loadMustang();
    this.scene.add(this.car.root);
    this.scene.add(this.skids.mesh);
    this.scene.add(this.particles.points);
    this.attachMirrors();
    this.spawnTraffic();
    status('Ready to cruise.');
  }

  unlockAudio(): void {
    this.audio.unlockFromGesture();
  }

  async startAudio(): Promise<void> {
    this.audio.unlockFromGesture();
    await this.audio.start();
    this.audio.unlockFromGesture();
  }

  begin(): void {
    this.input.releaseAll();
    this.hud.showRadio(this.hud.stationLabel(this.audio.station, this.audio.radioOn));
    this.renderer.setAnimationLoop(() => this.frame());
    (window as unknown as { __cruise: unknown }).__cruise = this;
  }

  private bindHud(): void {
    this.hud.onCam = () => this.cycleCam();
    this.hud.onCamSet = (mode) => {
      this.cam = mode as CamMode;
      this.audio.setCabin(this.cam === 'COCKPIT');
    };
    this.hud.onRadio = () => {
      this.audio.unlockFromGesture();
      if (!this.audio.radioOn) this.audio.setRadioOn(true);
      else this.audio.nextStation();
      this.radioReach = 0.7;
      this.hud.showRadio(this.hud.stationLabel(this.audio.station, this.audio.radioOn));
    };
    this.hud.onRadioPower = () => {
      this.audio.unlockFromGesture();
      this.audio.toggleRadio();
      this.hud.showRadio(this.hud.stationLabel(this.audio.station, this.audio.radioOn));
    };
    this.hud.onLights = () => { this.lightsManual = true; this.headlights = !this.headlights; };
    this.hud.onFresh = () => this.fresh();
    this.hud.onTiltRequest = () => this.input.requestTiltPermission();
    this.hud.onTilt = () => {
      const box = this.hud.root.querySelector('#menu-tilt') as HTMLInputElement | null;
      this.input.setTiltEnabled(!!box?.checked);
    };
    this.hud.onHudToggle = () => {
      const box = this.hud.root.querySelector('#menu-hud') as HTMLInputElement | null;
      this.input.hudOff = !!box?.checked;
    };
    this.hud.onGear = (g) => { this.input.gearRequest = g; };
    this.hud.onWeather = (mode) => { this.weather = mode as WeatherMode; };
    this.hud.onLockTime = (on) => { this.lockTime = on; };
    this.hud.onCrack = () => {
      this.physics.state.crack = 1;
      this.car.setCrack(1);
    };
    this.hud.onTransmission = (mode) => {
      this.physics.transmission = mode;
      this.input.transmission = mode;
    };
  }

  private cycleCam(): void {
    this.cam = this.cam === 'CHASE' ? 'RALLY' : this.cam === 'RALLY' ? 'COCKPIT' : 'CHASE';
    this.audio.setCabin(this.cam === 'COCKPIT');
  }

  private fresh(): void {
    this.physics.reset();
    this.car.setCrack(0);
    this.car.debris.clear();
    this.detached = { hood: false, bumper: false, fender: false };
    this.runTime = 0;
    this.hud.hideSummary();
    this.paused = false;
  }

  private attachMirrors(): void {
    const apply = (mesh: THREE.Mesh | null, rt: THREE.WebGLRenderTarget) => {
      if (!mesh) return;
      const mat = new THREE.MeshBasicMaterial({
        map: rt.texture,
        side: THREE.DoubleSide,
        depthTest: true,
        depthWrite: true,
        transparent: true,
        opacity: 1,
      });
      mesh.material = mat;
      mesh.renderOrder = 20;
    };
    apply(this.car.mirrors.rear, this.mirrorRear);
    apply(this.car.mirrors.left, this.mirrorLeft);
  }

  private spawnTraffic(): void {
    const colors = [0xaa2222, 0x2244aa, 0xdddddd];
    for (let i = 0; i < 3; i++) {
      const g = new THREE.Group();
      const body = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.7, 4.1), new THREE.MeshStandardMaterial({ color: colors[i], metalness: 0.4, roughness: 0.4 }));
      body.position.y = 0.55;
      g.add(body);
      this.scene.add(g);
      this.traffic.push(g);
    }
  }

  private frame(): void {
    const dt = Math.min(0.05, this.clock.getDelta());
    const input = this.input.sample();
    this.lastInput = { throttle: input.throttle, brake: input.brake, steer: input.steer };
    if (this.input.consumeCamera()) this.cycleCam();
    if (this.input.headlightsToggle) { this.lightsManual = true; this.headlights = !this.headlights; }
    if (this.input.radioNext) {
      this.audio.unlockFromGesture();
      if (!this.audio.radioOn) this.audio.setRadioOn(true);
      else this.audio.nextStation();
      this.radioReach = 0.7;
      this.hud.showRadio(this.hud.stationLabel(this.audio.station, this.audio.radioOn));
    }
    if (this.input.pause) { this.paused = !this.paused; this.paused ? this.hud.showPause() : this.hud.hidePause(); }
    this.audio.horn(input.horn);
    this.audio.setCb(input.cb);
    this.radioReach = Math.max(0, this.radioReach - dt);

    this.updateWeather(dt);
    if (!this.paused && !this.physics.state.totaled) {
      this.acc += dt;
      const step = 1 / 60;
      while (this.acc >= step) {
        this.physics.step(step, {
          throttle: input.throttle,
          brake: input.brake,
          steer: input.steer,
          handbrake: input.handbrake,
          clutch: input.clutch,
          shiftUp: input.shiftUp,
          shiftDown: input.shiftDown,
          gearRequest: input.gearRequest,
        });
        this.acc -= step;
        this.runTime += step;
      }
    }

    const st = this.physics.state;
    this.handleCollisions();
    this.handleRepair(dt);
    this.updateTraffic(dt);

    const raining = this.currentWeather() === 'Rain' || this.currentWeather() === 'Storm';
    const snowing = this.currentWeather() === 'Snow';
    this.physics.wet = raining;
    this.physics.snow = snowing;
    const night = this.todHours < 6.2 || this.todHours > 19.4;
    if (!this.lightsManual) this.headlights = night || raining;

    const shifting = st.gear !== this.lastShift;
    if (shifting) {
      this.lastShift = st.gear;
      this.shiftHold = 0.42;
    }
    this.shiftHold = Math.max(0, this.shiftHold - dt);
    this.car.setCrack(st.crack);
    this.car.update(st, dt, {
      steer: input.steer,
      headlights: this.headlights,
      braking: input.brake > 0.1 || input.handbrake,
      raining,
      shifting: this.shiftHold > 0,
      radioReach: this.radioReach > 0,
      cabin: this.cam === 'COCKPIT',
    });

    this.emitFx(raining);
    this.updateCamera(dt, input.lookX, input.lookY, input.looking);
    this.updateLights();
    this.world.update(this.clock.elapsedTime, this.car.root.position, {
      rain: raining ? (this.currentWeather() === 'Storm' ? 1 : 0.7) : 0,
      snow: snowing ? 0.7 : 0,
      overcast: this.currentWeather() === 'Clear' ? 0.05 : 0.55,
      todHours: this.todHours,
    });
    this.world.grass?.setPushPoints(st.wheels.map((w) => new THREE.Vector3(w.x, w.y, w.z)));

    const slip = st.wheels.reduce((a, w) => a + w.slipRatio, 0) / 4;
    const surface = st.wheels[2]?.surface ?? 'asphalt';
    this.audio.update(st, slip, surface, raining ? 0.7 : 0, input.throttle, shifting);
    if (raining) {
      this.wiperTick += dt;
      if (this.wiperTick > 0.7) { this.audio.wiper(0.8); this.wiperTick = 0; }
    }
    if (input.throttle < 0.05 && st.rpm > 2800 && Math.random() < dt * 2) this.car.triggerBackfire();

    this.hud.update({
      camera: this.cam,
      mph: st.speed * 2.236936,
      rpm: st.rpm,
      gear: st.gear,
      miles: st.miles,
      tod: formatTod(this.todHours),
      weather: this.currentWeather().toUpperCase(),
      station: this.audio.station,
      radioOn: this.audio.radioOn,
      transmission: this.physics.transmission,
      firstPerson: this.cam === 'COCKPIT',
      hudOff: this.input.hudOff,
      photo: this.input.photo,
      headlights: this.headlights,
      tilt: this.input.tiltEnabled,
      repairHint: this.nearRepair(),
    });
    this.hud.drawMinimap(st.x, st.z, st.yaw, this.map.roads, this.map.repair);

    this.renderMirrors();
    this.renderer.setRenderTarget(null);
    this.renderer.render(this.scene, this.camera);

    if (st.totaled) {
      this.hud.showSummary(st, this.runTime);
      this.paused = true;
    }
  }

  private emitFx(raining: boolean): void {
    const st = this.physics.state;
    for (let i = 0; i < 4; i++) {
      const w = st.wheels[i];
      if (!w.grounded) { this.skids.breakWheel(i); continue; }
      const right = new THREE.Vector3(Math.cos(st.yaw), 0, -Math.sin(st.yaw));
      const n = new THREE.Vector3(0, 1, 0);
      this.skids.addWheelSample(i, new THREE.Vector3(w.x, w.y - 0.32, w.z), right, n, w.slipRatio, w.surface, 0.24);
      this.particles.emitWheel(
        new THREE.Vector3(w.x, w.y - 0.28, w.z),
        new THREE.Vector3(st.vx, 0, st.vz),
        w.slipRatio,
        st.speed * 3.6,
        w.surface,
        raining ? 0.7 : 0,
      );
    }
    this.skids.update(1 / 60);
    this.particles.update(1 / 60);
  }

  private handleCollisions(): void {
    const st = this.physics.state;
    // Tree trunks as simple cylinders near the car.
    this.scene.traverse((o) => {
      if (!(o as THREE.InstancedMesh).isInstancedMesh) return;
      if (!o.name.includes('pine') && !o.name.includes('fir') && !o.name.includes('deciduous') && !o.name.includes('aspen')) return;
    });
    // Cheap roadside hazard: if we leave pavement at speed into a steep slope, scrape.
    const n = this.map.normalAt(st.x, st.z);
    if (n.y < 0.72 && st.speed > 8) {
      const hit = this.physics.applyImpact(st.speed * 0.45, 'Slid off the bluff road');
      if (hit.intensity > 0.2) this.audio.collision(hit.intensity, hit.glass);
    }
    if (st.crack > 0.2) this.car.setCrack(st.crack);
    if (st.damage > 0.35 && !this.detached.bumper) { this.car.detachPart('bumper'); this.detached.bumper = true; }
    if (st.damage > 0.6 && !this.detached.hood) { this.car.detachPart('hood'); this.detached.hood = true; }
    if (st.damage > 0.8 && !this.detached.fender) { this.car.detachPart('fender'); this.detached.fender = true; }
  }

  private handleRepair(dt: number): void {
    if (!this.nearRepair()) { this.repairTimer = 0; return; }
    if (this.physics.state.speed < 1.2) {
      this.repairTimer += dt;
      if (this.repairTimer > 1.1) {
        this.physics.repair();
        this.car.setCrack(0);
        this.car.debris.clear();
        this.detached = { hood: false, bumper: false, fender: false };
        this.repairTimer = 0;
      }
    }
  }

  private nearRepair(): boolean {
    const st = this.physics.state;
    return Math.hypot(st.x - this.map.repair.x, st.z - this.map.repair.z) < 8;
  }

  private updateTraffic(dt: number): void {
    const roads = this.map.roads.filter((r) => r.name === 'Shore Road' && r.points.length > 2);
    if (!roads.length) return;
    this.traffic.forEach((car, i) => {
      const road = roads[i % roads.length];
      const t = (this.clock.elapsedTime * (6 + i) + i * 40) % Math.max(1, road.points.length - 1);
      const i0 = Math.floor(t);
      const a = road.points[i0];
      const b = road.points[Math.min(road.points.length - 1, i0 + 1)];
      const f = t - i0;
      const x = a[0] + (b[0] - a[0]) * f;
      const z = a[2] + (b[2] - a[2]) * f;
      car.position.set(x, this.map.heightAt(x, z) + 0.1, z);
      car.rotation.y = Math.atan2(b[0] - a[0], b[2] - a[2]);
    });
    void dt;
  }

  private updateCamera(dt: number, lookX: number, lookY: number, looking: boolean): void {
    if (looking) {
      this.lookYaw = THREE.MathUtils.clamp(this.lookYaw + lookX * 0.08, -1.4, 1.4);
      this.lookPitch = THREE.MathUtils.clamp(this.lookPitch + lookY * 0.06, -0.6, 0.5);
      this.lookIdle = 0;
    } else {
      this.lookIdle += dt;
      if (this.lookIdle > 1.2) {
        this.lookYaw += (0 - this.lookYaw) * Math.min(1, dt * 1.6);
        this.lookPitch += (0 - this.lookPitch) * Math.min(1, dt * 1.6);
      }
    }
    const st = this.physics.state;
    const fwd = new THREE.Vector3(Math.sin(st.yaw), 0, Math.cos(st.yaw));
    if (this.cam === 'COCKPIT') {
      // Root space: driver sits on +X after the GLB yaw. Lower and closer to the glass
      // so the headliner stays a thin band and the windshield opens fully.
      const eye = new THREE.Vector3(0.33, 1.158, -0.285).applyAxisAngle(new THREE.Vector3(0, 1, 0), st.yaw);
      this.camera.position.set(st.x + eye.x, st.y + eye.y, st.z + eye.z);
      const look = fwd.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), this.lookYaw - 0.06);
      this.camera.lookAt(this.camera.position.clone().add(look).add(new THREE.Vector3(0, -0.025 + this.lookPitch, 0)));
      this.camera.fov = 76;
      this.camera.near = 0.05;
      this.camYaw = st.yaw;
    } else {
      const aerial = this.cam === 'RALLY';
      let targetYaw = st.yaw;
      if (st.speed > 2.5) {
        const velYaw = Math.atan2(st.vx, st.vz);
        targetYaw = lerpAngle(st.yaw, velYaw, 0.28);
      }
      targetYaw += this.lookYaw;
      if (!this.camReady) {
        this.camYaw = targetYaw;
        this.camPos.set(st.x, st.y, st.z);
        this.camReady = true;
      }
      const yawK = 1 - Math.exp(-(aerial ? 1.15 : 1.35) * dt);
      const posK = 1 - Math.exp(-(aerial ? 2.4 : 3.4) * dt);
      this.camYaw = lerpAngle(this.camYaw, targetYaw, yawK);
      const follow = new THREE.Vector3(Math.sin(this.camYaw), 0, Math.cos(this.camYaw));
      const pull = (aerial ? 10.5 : 6.6) + Math.min(3.2, st.speed * 0.05);
      const height = (aerial ? 7.6 : 2.35) + this.lookPitch;
      const desired = new THREE.Vector3(st.x - follow.x * pull, st.y + height, st.z - follow.z * pull);
      this.camPos.x += (desired.x - this.camPos.x) * posK;
      this.camPos.z += (desired.z - this.camPos.z) * posK;
      this.camPos.y += (desired.y - this.camPos.y) * (1 - Math.exp(-2.2 * dt));
      const ground = this.map.heightAt(this.camPos.x, this.camPos.z);
      if (this.camPos.y < ground + 1.6) this.camPos.y = ground + 1.6;
      this.camera.position.copy(this.camPos);
      this.camera.lookAt(st.x + follow.x * (aerial ? 2 : 4), st.y + 0.75, st.z + follow.z * (aerial ? 2 : 4));
      this.camera.fov = (aerial ? 54 : 60) + Math.min(8, st.speed * 0.11);
      this.camera.near = 0.08;
    }
    this.camera.updateProjectionMatrix();
  }

  private updateLights(): void {
    const st = this.physics.state;
    const fwd = new THREE.Vector3(Math.sin(st.yaw), -0.08, Math.cos(st.yaw));
    const right = new THREE.Vector3(Math.cos(st.yaw), 0, -Math.sin(st.yaw));
    const base = new THREE.Vector3(st.x, st.y + 0.55, st.z);
    this.world.headlightL.position.copy(base).addScaledVector(right, -0.6).addScaledVector(fwd, 1.8);
    this.world.headlightR.position.copy(base).addScaledVector(right, 0.6).addScaledVector(fwd, 1.8);
    this.world.headlightL.target.position.copy(base).addScaledVector(fwd, 18);
    this.world.headlightR.target.position.copy(base).addScaledVector(fwd, 18);
    this.world.setHeadlightCones(this.headlights, this.headlights ? 7.5 : 0);
    this.world.placeHeadlightBeams(base, fwd, this.headlights);
    const back = fwd.clone().multiplyScalar(-1);
    this.rearFill.position.set(st.x + back.x * 6, st.y + 3.2, st.z + back.z * 6);
    this.rearFill.target.position.set(st.x, st.y + 0.7, st.z);
    this.rearFill.target.updateMatrixWorld();
  }

  private renderMirrors(): void {
    this.mirrorTick++;
    if (this.mobile && this.mirrorTick % 2 === 1) return;
    const st = this.physics.state;
    const fwd = new THREE.Vector3(Math.sin(st.yaw), 0, Math.cos(st.yaw));
    const back = fwd.clone().multiplyScalar(-1);
    this.car.root.updateMatrixWorld(true);

    const shoot = (mesh: THREE.Mesh | null, rt: THREE.WebGLRenderTarget, outward: number) => {
      const origin = new THREE.Vector3(st.x, st.y + 1.12, st.z);
      if (mesh) mesh.getWorldPosition(origin);
      if (mesh && outward !== 0) {
        const side = origin.clone().sub(this.car.root.position).setY(0);
        if (side.lengthSq() > 1e-4) origin.addScaledVector(side.normalize(), outward);
      }
      origin.addScaledVector(back, 0.18);
      this.mirrorCam.position.copy(origin);
      this.mirrorCam.up.set(0, 1, 0);
      const target = origin.clone().addScaledVector(back, 28);
      target.y -= 0.55;
      this.mirrorCam.lookAt(target);
      this.mirrorCam.fov = 58;
      this.mirrorCam.near = 0.12;
      this.mirrorCam.far = 500;
      this.mirrorCam.aspect = rt.width / Math.max(1, rt.height);
      this.mirrorCam.updateProjectionMatrix();
      this.renderer.setRenderTarget(rt);
      this.renderer.render(this.scene, this.mirrorCam);
    };

    // Hide the cabin so the mirror cameras sit clear of interior geometry and see the road.
    const glassFx = this.car.root.getObjectByName('WindshieldFx');
    const glassWasVisible = glassFx?.visible ?? false;
    if (glassFx) glassFx.visible = false;
    this.car.root.visible = false;
    shoot(this.car.mirrors.rear, this.mirrorRear, 0);
    shoot(this.car.mirrors.left, this.mirrorLeft, 0.08);
    this.car.root.visible = true;
    if (glassFx) glassFx.visible = glassWasVisible;
  }

  private updateWeather(dt: number): void {
    if (!this.lockTime) this.todHours = (this.todHours + dt * (24 / 3600)) % 24;
    this.weatherTimer += dt;
    if (this.weather === 'auto' && this.weatherTimer > 90) {
      this.weatherTimer = 0;
      const roll = Math.random();
      this.autoWeather = roll < 0.5 ? 'Clear' : roll < 0.72 ? 'Rain' : roll < 0.86 ? 'Snow' : 'Storm';
      if (this.autoWeather === 'Storm') this.audio.thunder();
    }
  }

  private currentWeather(): WeatherMode {
    return this.weather === 'auto' ? this.autoWeather : this.weather;
  }

  debugDump(): Record<string, unknown> {
    const st = this.physics.state;
    const hit = this.map.surfaceAt(st.x, st.z, false, false);
    let trees = 0;
    this.scene.traverse((o) => { if ((o as THREE.InstancedMesh).isInstancedMesh) trees += (o as THREE.InstancedMesh).count; });
    return {
      pos: [st.x, st.y, st.z],
      yaw: st.yaw,
      speed: st.speed,
      input: this.lastInput,
      mph: st.speed * 2.236936,
      heading: [Math.sin(st.yaw), Math.cos(st.yaw)],
      lights: this.car.lightState,
      headlights: this.headlights,
      menuOpen: !(this.hud.root.querySelector('#menu-drawer') as HTMLElement).hidden,
      camYaw: this.camYaw,
      cam: this.cam,
      audio: { state: this.audio.contextState(), rms: this.audio.radioRms(), radioOn: this.audio.radioOn, station: this.audio.station },
      throttle: this.lastInput.throttle,
      spawn: this.map.spawn,
      repair: this.map.repair,
      surface: hit,
      height: this.map.heightAt(st.x, st.z),
      trees,
      roadMeshes: this.world.group.children.length,
      wheels: st.wheels.map((w) => ({ g: w.grounded, c: w.compression, slip: w.slipRatio, y: w.y })),
      roadBox: (() => {
        const box = new THREE.Box3();
        this.world.group.traverse((o) => {
          if ((o as THREE.Mesh).isMesh && o.parent?.type === 'Group' && (o as THREE.Mesh).geometry?.attributes?.position?.count > 1000) {
            box.expandByObject(o);
          }
        });
        return { min: box.min.toArray(), max: box.max.toArray() };
      })(),
    };
  }

  private resize(): void {
    const w = innerWidth, h = innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }
}

function lerpAngle(a: number, b: number, t: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * t;
}

function formatTod(h: number): string {
  const hr = Math.floor(h);
  const m = Math.floor((h - hr) * 60);
  const ampm = hr >= 12 ? 'PM' : 'AM';
  const h12 = ((hr + 11) % 12) + 1;
  return `${h12}:${m.toString().padStart(2, '0')} ${ampm}`;
}
