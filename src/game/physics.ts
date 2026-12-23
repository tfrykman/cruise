import type { PeninsulaMap } from './map';

export type TransmissionMode = 'automatic' | 'sequential' | 'hpattern' | 'manual';

export interface DriveInput {
  throttle: number;
  brake: number;
  steer: number;
  handbrake: boolean;
  clutch: number;
  shiftUp: boolean;
  shiftDown: boolean;
  gearRequest: number | null;
}

export interface WheelState {
  x: number;
  y: number;
  z: number;
  compression: number;
  slipRatio: number;
  slipAngle: number;
  grounded: boolean;
  surface: 'asphalt' | 'wet_asphalt' | 'gravel' | 'dirt' | 'snow';
  spin: number;
  steer: number;
}

export interface VehicleState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  vx: number;
  vy: number;
  vz: number;
  yawRate: number;
  speed: number;
  rpm: number;
  gear: number;
  clutch: number;
  wheels: WheelState[];
  damage: number;
  crack: number;
  totaled: boolean;
  wreckCause: string;
  miles: number;
  topSpeedMph: number;
  airTime: number;
}

const GEARS = [0, 3.35, 1.99, 1.34, 1.00, 0.78];
const FINAL = 3.50;
const WHEEL_R = 0.34;
const MASS = 1580;
const IZZ = 2400;
const MAX_STEER = 0.52;

const GRIP: Record<WheelState['surface'], number> = {
  asphalt: 1.12,
  wet_asphalt: 0.74,
  gravel: 0.62,
  dirt: 0.58,
  snow: 0.38,
};

export class VehiclePhysics {
  readonly state: VehicleState;
  transmission: TransmissionMode = 'automatic';
  private map: PeninsulaMap;
  private shiftCooldown = 0;
  private autoTimer = 0;
  wet = false;
  snow = false;

  constructor(map: PeninsulaMap) {
    this.map = map;
    const s = map.spawn;
    this.state = {
      x: s.x, y: s.y + 0.101, z: s.z, yaw: s.yaw,
      pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0, yawRate: 0,
      speed: 0, rpm: 800, gear: 1, clutch: 1, damage: 0, crack: 0,
      totaled: false, wreckCause: '', miles: 0, topSpeedMph: 0, airTime: 0,
      wheels: [0, 1, 2, 3].map(() => ({
        x: 0, y: 0, z: 0, compression: 0, slipRatio: 0, slipAngle: 0,
        grounded: true, surface: 'asphalt', spin: 0, steer: 0,
      })),
    };
  }

  reset(): void {
    const s = this.map.spawn;
    Object.assign(this.state, {
      x: s.x, y: s.y + 0.101, z: s.z, yaw: s.yaw,
      pitch: 0, roll: 0, vx: 0, vy: 0, vz: 0, yawRate: 0,
      speed: 0, rpm: 800, gear: 1, clutch: 1, damage: 0, crack: 0,
      totaled: false, wreckCause: '', miles: 0, topSpeedMph: 0, airTime: 0,
    });
  }

  repair(): void {
    this.state.damage = 0;
    this.state.crack = 0;
    this.state.totaled = false;
    this.state.wreckCause = '';
  }

  step(dt: number, input: DriveInput): void {
    const st = this.state;
    if (st.totaled) {
      st.vx *= 0.96; st.vz *= 0.96; st.speed = Math.hypot(st.vx, st.vz);
      return;
    }

    this.shiftCooldown = Math.max(0, this.shiftCooldown - dt);
    this.handleTransmission(dt, input);

    const cy = Math.cos(st.yaw), sy = Math.sin(st.yaw);
    const fwdX = sy, fwdZ = cy;
    const rightX = cy, rightZ = -sy;
    const speedLong = st.vx * fwdX + st.vz * fwdZ;
    const speedLat = st.vx * rightX + st.vz * rightZ;
    st.speed = Math.hypot(st.vx, st.vz);

    // Input is negative for a left command. The chase camera's screen-right is cross(forward, up),
    // which is the opposite of the physics right axis, so the drivetrain steer sign is flipped
    // to make a left command yaw the nose toward screen-left.
    const steer = -input.steer * MAX_STEER * (1 - Math.min(0.45, st.speed / 70));
    const wheelLocal = [
      { x: -0.78, z: 1.32, front: true, drive: false },
      { x: 0.78, z: 1.32, front: true, drive: false },
      { x: -0.78, z: -1.28, front: false, drive: true },
      { x: 0.78, z: -1.28, front: false, drive: true },
    ];

    let groundedCount = 0;
    let forceLong = 0;
    let forceLat = 0;
    let torqueYaw = 0;
    let avgCompress = 0;
    let frontC = 0, rearC = 0, leftC = 0, rightC = 0;

    const clutch = this.transmission === 'manual' ? input.clutch : (this.shiftCooldown > 0 ? 0.15 : 1);
    st.clutch = clutch;
    const gearRatio = st.gear === 0 ? 0 : st.gear < 0 ? -3.2 : GEARS[st.gear] ?? 1;
    const drivenOmega = (Math.abs(speedLong) / WHEEL_R) * Math.max(0.2, Math.abs(gearRatio) * FINAL);
    const targetRpm = 780 + drivenOmega * 9.4;
    const throttle = input.throttle;
    if (st.gear === 0 || clutch < 0.4) {
      st.rpm += ((820 + throttle * 4200) - st.rpm) * Math.min(1, dt * 6);
    } else {
      const cruiseRpm = Math.max(820, Math.min(6200, targetRpm + throttle * 700));
      st.rpm += (cruiseRpm - st.rpm) * Math.min(1, dt * 8);
    }

    // No idle torque: throttle 0 produces zero drive force so the car can sit still and coast.
    const engineTorque = st.gear === 0 || throttle <= 0.01 ? 0 : throttle * 740 * clutch * (st.rpm < 5600 ? 1 : 0.35);
    const driveForceTotal = st.gear === 0 ? 0 : (engineTorque * Math.abs(gearRatio) * FINAL) / WHEEL_R * Math.sign(st.gear || 1) * 1.35;
    const brakeForce = input.brake * 9800 + (input.handbrake ? 6200 : 0);
    const engineBraking = throttle <= 0.01 && st.gear !== 0 && Math.abs(speedLong) > 0.2 ? 980 : 0;

    for (let i = 0; i < 4; i++) {
      const w = wheelLocal[i];
      const wx = st.x + rightX * w.x + fwdX * w.z;
      const wz = st.z + rightZ * w.x + fwdZ * w.z;
      const ground = this.map.heightAt(wx, wz);
      const rest = 0.36;
      const compression = Math.max(0, Math.min(0.22, rest + 0.16 - (st.y - ground)));
      const grounded = compression > 0.005 && !this.map.isWater(wx, wz);
      const hit = this.map.surfaceAt(wx, wz, this.wet, this.snow);
      const wheel = st.wheels[i];
      wheel.x = wx; wheel.z = wz; wheel.y = ground + WHEEL_R;
      wheel.compression = compression;
      wheel.grounded = grounded;
      wheel.surface = hit.surface;
      wheel.steer = w.front ? steer : 0;
      if (!grounded) {
        wheel.slipRatio = 0;
        continue;
      }
      groundedCount++;
      avgCompress += compression;
      if (w.front) frontC += compression; else rearC += compression;
      if (w.x < 0) leftC += compression; else rightC += compression;

      const load = (MASS * 9.81) / 4 * (0.75 + compression * 2.2);
      const grip = GRIP[hit.surface] * (1 - st.damage * 0.25);
      const maxF = load * grip;

      const wheelFwdX = Math.sin(st.yaw + wheel.steer);
      const wheelFwdZ = Math.cos(st.yaw + wheel.steer);
      const wheelRightX = Math.cos(st.yaw + wheel.steer);
      const wheelRightZ = -Math.sin(st.yaw + wheel.steer);
      const vLong = st.vx * wheelFwdX + st.vz * wheelFwdZ;
      const vLat = st.vx * wheelRightX + st.vz * wheelRightZ;

      let fLong = 0;
      if (w.drive) fLong += driveForceTotal * 0.5;
      const brakeShare = w.front ? 0.62 : input.handbrake ? 0.9 : 0.38;
      if (Math.abs(vLong) > 0.15) fLong -= Math.sign(vLong) * (brakeForce * brakeShare * 0.25 + engineBraking * (w.drive ? 0.5 : 0.12));
      else if (input.brake > 0.2 || input.handbrake) fLong -= Math.sign(vLong || 1) * 200;

      const slipRatio = Math.abs(fLong) / Math.max(800, maxF);
      const latDemand = Math.abs(vLat) * 1800 + Math.abs(steer) * st.speed * 90;
      const combined = Math.hypot(fLong, latDemand);
      let scale = 1;
      if (combined > maxF) scale = maxF / combined;
      fLong *= scale;
      let fLat = -vLat * (w.front ? 2100 : 1750) * grip * scale;
      if (w.drive && slipRatio > 0.55 && throttle > 0.55) {
        fLat *= 0.42; // RWD power-on oversteer
      }
      if (!w.front && input.handbrake) fLat *= 0.25;

      const latMax = Math.sqrt(Math.max(0, maxF * maxF - fLong * fLong));
      if (Math.abs(fLat) > latMax) fLat = Math.sign(fLat) * latMax;

      wheel.slipRatio = Math.min(1.4, Math.hypot(1 - scale, Math.abs(vLat) / Math.max(2, Math.abs(vLong) + 1)));
      if (w.drive && throttle > 0.7 && Math.abs(speedLong) < 12 && hit.surface !== 'asphalt') {
        wheel.slipRatio = Math.max(wheel.slipRatio, 0.55 + throttle * 0.4);
      }
      if (w.drive && throttle > 0.85 && Math.abs(speedLong) < 8) {
        wheel.slipRatio = Math.max(wheel.slipRatio, 0.7);
      }
      wheel.slipAngle = Math.atan2(vLat, Math.abs(vLong) + 0.4);
      wheel.spin += (vLong / WHEEL_R) * dt * (1 + wheel.slipRatio * (w.drive ? 1.8 : 0.2));

      const fx = wheelFwdX * fLong + wheelRightX * fLat;
      const fz = wheelFwdZ * fLong + wheelRightZ * fLat;
      forceLong += fx * fwdX + fz * fwdZ;
      forceLat += fx * rightX + fz * rightZ;
      torqueYaw += (w.z * (fx * rightX + fz * rightZ) - w.x * (fx * fwdX + fz * fwdZ));
    }

    if (groundedCount === 0) st.airTime += dt;
    else st.airTime = 0;

    const drag = 0.42 * st.speed * st.speed;
    const rollResist = groundedCount ? 260 : 0;
    const ax = (forceLong - Math.sign(speedLong || 1) * (drag + rollResist)) / MASS;
    const ayaw = torqueYaw / IZZ;

    st.vx += (fwdX * ax + rightX * (forceLat / MASS)) * dt;
    st.vz += (fwdZ * ax + rightZ * (forceLat / MASS)) * dt;
    st.yawRate += ayaw * dt;
    st.yawRate *= groundedCount ? 0.92 : 0.98;
    st.yaw += st.yawRate * dt;

    // Tire bottoms sit at local y≈0. Asphalt is lifted ~0.10 above terrain, so this ride height seats the tires on the road.
    const targetY = this.map.heightAt(st.x, st.z) + 0.101;
    if (groundedCount) {
      st.vy += ((targetY - st.y) * 28 - st.vy * 8) * dt;
    } else {
      st.vy -= 9.81 * dt;
    }
    st.x += st.vx * dt;
    st.z += st.vz * dt;
    st.y += st.vy * dt;
    st.speed = Math.hypot(st.vx, st.vz);
    // Parked or fully coasted to a stop: kill residual creep.
    if (input.throttle <= 0.01 && input.brake <= 0.01 && !input.handbrake && st.speed < 0.18) {
      st.vx = 0;
      st.vz = 0;
      st.speed = 0;
      st.yawRate *= 0.4;
    }
    if (st.y < targetY && groundedCount) {
      st.y = targetY;
      st.vy = 0;
    }

    st.pitch += (((rearC - frontC) * 0.55) - st.pitch) * Math.min(1, dt * 8);
    st.roll += (((leftC - rightC) * 0.7) - st.roll) * Math.min(1, dt * 8);

    if (!this.map.inBounds(st.x, st.z, 8) || this.map.isWater(st.x, st.z)) {
      this.applyImpact(Math.max(8, st.speed), this.map.isWater(st.x, st.z) ? 'Left the road into the lake' : 'Left the park road');
      st.x = Math.max(this.map.manifest.minX + 12, Math.min(this.map.manifest.maxX - 12, st.x));
      st.z = Math.max(this.map.manifest.minZ + 12, Math.min(this.map.manifest.maxZ - 12, st.z));
      st.vx *= 0.3; st.vz *= 0.3;
    }

    st.miles += (st.speed * dt) / 1609.344;
    st.topSpeedMph = Math.max(st.topSpeedMph, st.speed * 2.236936);
  }

  applyImpact(speed: number, cause: string): { intensity: number; glass: boolean } {
    const st = this.state;
    const intensity = Math.min(1, speed / 28);
    if (speed < 4) return { intensity: 0.08, glass: false };
    st.damage = Math.min(1, st.damage + intensity * 0.28);
    if (speed > 11) st.crack = Math.min(1, st.crack + (speed - 11) / 22);
    if (st.damage >= 0.98 || speed > 32) {
      st.totaled = true;
      st.wreckCause = cause;
    }
    st.vx *= 0.35; st.vz *= 0.35;
    return { intensity, glass: speed > 11 };
  }

  private handleTransmission(dt: number, input: DriveInput): void {
    const st = this.state;
    if (this.transmission === 'automatic') {
      this.autoTimer += dt;
      if (input.brake > 0.6 && st.speed < 1.2) st.gear = input.throttle > 0.1 ? 1 : 1;
      if (st.gear >= 1 && st.rpm > 4800 && st.gear < 5 && this.autoTimer > 0.35) {
        st.gear++; this.autoTimer = 0; this.shiftCooldown = 0.18;
      } else if (st.gear > 1 && st.rpm < 1800 && this.autoTimer > 0.35) {
        st.gear--; this.autoTimer = 0; this.shiftCooldown = 0.16;
      }
      if (st.gear < 1) st.gear = 1;
      return;
    }
    if (this.transmission === 'hpattern' && input.gearRequest !== null) {
      if (this.transmission === 'hpattern' && input.clutch < 0.55 && this.transmission) {
        /* clutch optional assist for drag shifter */
      }
      st.gear = input.gearRequest;
      this.shiftCooldown = 0.2;
      return;
    }
    if (input.shiftUp && this.shiftCooldown <= 0) {
      if (this.transmission !== 'manual' || input.clutch > 0.55) {
        st.gear = Math.min(5, st.gear + 1);
        this.shiftCooldown = 0.2;
      }
    }
    if (input.shiftDown && this.shiftCooldown <= 0) {
      if (this.transmission !== 'manual' || input.clutch > 0.55) {
        st.gear = Math.max(this.transmission === 'manual' ? -1 : 1, st.gear - 1);
        this.shiftCooldown = 0.2;
      }
    }
  }
}
