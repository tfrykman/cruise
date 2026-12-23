import * as THREE from 'three';

/**
 * particlesSkids.ts — zero-GC persistent tire marks + surface debris particles for driving games.
 *
 * Zero external assets: the particle sprite is a procedural soft radial puff drawn on an offscreen canvas.
 *
 *   const skids = new SkidMarkSystem({ maxSegments: 24000, wheelCount: 4 });
 *   scene.add(skids.mesh);
 *   const fx = new SurfaceParticleSystem({ maxParticles: 3000 });
 *   scene.add(fx.points);
 *
 *   // every physics tick, per wheel in contact:
 *   skids.addWheelSample(i, contactPos, wheelRight, groundNormal, slipRatio, surface, 0.24);
 *   fx.emitWheel(contactPos, wheelVelocity, slipRatio, speedKmh, surface, rain01);
 *   // when the wheel leaves the ground / teleports:
 *   skids.breakWheel(i);
 *
 *   // every frame:
 *   skids.update(dt);
 *   fx.update(dt);
 *
 * Slip convention: slipRatio is 0 (full grip) .. 1 (fully sliding). Values > 1 are clamped.
 * Coordinates are world-space metres; the game's world axes are assumed Y-up.
 */

// ---------------------------------------------------------------------------------------------
// Surfaces

export type SkidSurface = 'asphalt' | 'wet_asphalt' | 'gravel' | 'dirt' | 'snow';

export const SKID_SURFACES: readonly SkidSurface[] = ['asphalt', 'wet_asphalt', 'gravel', 'dirt', 'snow'];

/** Accepts common aliases ('asphalt_dry', 'dry', 'wet', 'rally_gravel', 'mud', 'ice', ...) and maps to a SkidSurface. */
export function normalizeSurface(surface: string | SkidSurface): SkidSurface {
  const s = String(surface).toLowerCase();
  if (s === 'asphalt' || s === 'asphalt_dry' || s === 'dry' || s === 'road' || s === 'pavement' || s === 'concrete') return 'asphalt';
  if (s === 'wet_asphalt' || s === 'asphalt_wet' || s === 'wet' || s === 'rain') return 'wet_asphalt';
  if (s.includes('gravel') || s.includes('track') || s.includes('trail')) return 'gravel';
  if (s.includes('dirt') || s.includes('mud') || s.includes('sand') || s.includes('grass') || s.includes('desert')) return 'dirt';
  if (s.includes('snow') || s.includes('ice')) return 'snow';
  return 'asphalt';
}

const SURFACE_INDEX: Record<SkidSurface, number> = { asphalt: 0, wet_asphalt: 1, gravel: 2, dirt: 3, snow: 4 };

// ---------------------------------------------------------------------------------------------
// SkidMarkSystem

export interface SkidSurfaceStyle {
  /** Base colour of a fresh mark (linear-ish sRGB hex; converted by THREE.Color). */
  color: THREE.ColorRepresentation;
  /** Peak opacity of a fresh, full-slip mark. */
  opacity: number;
  /** Seconds a mark stays fully visible. */
  holdSeconds: number;
  /** Seconds over which the mark then fades to nothing. */
  fadeSeconds: number;
  /** Slip ratio below which this surface leaves no mark (dry pavement only marks when sliding). */
  minSlip: number;
  /** Minimum speed (m/s) for rolling tracks on loose surfaces; ignored when slipping above minSlip. */
  minSpeed: number;
  /** Height above the contact point along the normal (m), to avoid z-fighting. */
  lift: number;
}

export const DEFAULT_SKID_STYLES: Record<SkidSurface, SkidSurfaceStyle> = {
  asphalt: { color: 0x0b0b0c, opacity: 0.82, holdSeconds: 150, fadeSeconds: 90, minSlip: 0.28, minSpeed: 0, lift: 0.012 },
  wet_asphalt: { color: 0x1c232b, opacity: 0.34, holdSeconds: 25, fadeSeconds: 25, minSlip: 0.02, minSpeed: 2.0, lift: 0.012 },
  gravel: { color: 0x6b5a44, opacity: 0.62, holdSeconds: 240, fadeSeconds: 180, minSlip: 0.0, minSpeed: 0.6, lift: 0.014 },
  dirt: { color: 0x4e3a27, opacity: 0.66, holdSeconds: 240, fadeSeconds: 180, minSlip: 0.0, minSpeed: 0.6, lift: 0.014 },
  snow: { color: 0x8fa6c4, opacity: 0.72, holdSeconds: 300, fadeSeconds: 240, minSlip: 0.0, minSpeed: 0.6, lift: 0.016 },
};

export interface SkidMarkSystemOptions {
  /** Maximum stored ribbon segments (quads) across all wheels. Oldest are overwritten. Default 24000. */
  maxSegments?: number;
  /** Number of wheels tracked (4 for cars, 2 for the motorcycle). Default 4. */
  wheelCount?: number;
  /** Minimum distance (m) between consecutive samples of one wheel. Default 0.18. */
  minSampleDistance?: number;
  /** If consecutive samples are farther apart than this (m), the ribbon is broken (teleport/respawn). Default 4. */
  maxSampleDistance?: number;
  /** Per-surface style overrides. */
  styles?: Partial<Record<SkidSurface, Partial<SkidSurfaceStyle>>>;
  /** Render order for the ribbon mesh. Default 1. */
  renderOrder?: number;
}

interface WheelTrail {
  hasPrev: boolean;
  px: number; py: number; pz: number;
  rx: number; ry: number; rz: number;
  surf: number;
  strength: number;
  time: number;
}

const VERTS_PER_SEGMENT = 4;
const INDICES_PER_SEGMENT = 6;

/**
 * Preallocated, ring-buffered tire-mark ribbons. One draw call, zero per-frame allocations.
 *
 * Each segment stores its 4 corner vertices; a vertex shader fades marks by age:
 *   alpha = baseAlpha * (1 - smoothstep(hold, hold + fade, now - birth))
 * so update(dt) only advances a clock uniform.
 */
export class SkidMarkSystem {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly maxSegments: number;
  readonly wheelCount: number;
  readonly styles: Record<SkidSurface, SkidSurfaceStyle>;

  private readonly positions: Float32Array;
  private readonly colors: Float32Array; // rgb + base alpha
  private readonly uvs: Float32Array; // x = across (0..1), y = edge feather
  private readonly births: Float32Array;
  private readonly timing: Float32Array; // hold, fade
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private readonly uvAttr: THREE.BufferAttribute;
  private readonly birthAttr: THREE.BufferAttribute;
  private readonly timeAttr: THREE.BufferAttribute;
  private readonly indexAttr: THREE.BufferAttribute;
  private readonly trails: WheelTrail[] = [];
  private readonly minSampleDistance: number;
  private readonly maxSampleDistance: number;

  private head = 0; // next segment slot to write
  private written = 0; // total segments ever written
  private live = 0; // segments currently allocated in the ring
  private clock = 0;
  private dirtyFrom = -1;
  private dirtyTo = -1;
  private wrappedDirty = false;

  // scratch
  private readonly tmpRight = new THREE.Vector3();

  constructor(options: SkidMarkSystemOptions = {}) {
    this.maxSegments = Math.max(16, Math.floor(options.maxSegments ?? 24000));
    this.wheelCount = Math.max(1, Math.floor(options.wheelCount ?? 4));
    this.minSampleDistance = options.minSampleDistance ?? 0.18;
    this.maxSampleDistance = options.maxSampleDistance ?? 4;
    this.styles = { ...DEFAULT_SKID_STYLES } as Record<SkidSurface, SkidSurfaceStyle>;
    for (const k of SKID_SURFACES) this.styles[k] = { ...DEFAULT_SKID_STYLES[k], ...(options.styles?.[k] ?? {}) };

    const vCount = this.maxSegments * VERTS_PER_SEGMENT;
    this.positions = new Float32Array(vCount * 3);
    this.colors = new Float32Array(vCount * 4);
    this.uvs = new Float32Array(vCount * 2);
    this.births = new Float32Array(vCount);
    this.timing = new Float32Array(vCount * 2);

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.positions, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.colors, 4).setUsage(THREE.DynamicDrawUsage);
    this.uvAttr = new THREE.BufferAttribute(this.uvs, 2).setUsage(THREE.DynamicDrawUsage);
    this.birthAttr = new THREE.BufferAttribute(this.births, 1).setUsage(THREE.DynamicDrawUsage);
    this.timeAttr = new THREE.BufferAttribute(this.timing, 2).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aColor', this.colAttr);
    geo.setAttribute('uv', this.uvAttr);
    geo.setAttribute('aBirth', this.birthAttr);
    geo.setAttribute('aTiming', this.timeAttr);

    const IndexArray = vCount > 65535 ? Uint32Array : Uint16Array;
    const indices = new IndexArray(this.maxSegments * INDICES_PER_SEGMENT);
    for (let s = 0; s < this.maxSegments; s++) {
      const v = s * 4;
      const o = s * 6;
      // corners: 0 = prev left, 1 = prev right, 2 = cur left, 3 = cur right
      indices[o] = v; indices[o + 1] = v + 2; indices[o + 2] = v + 1;
      indices[o + 3] = v + 1; indices[o + 4] = v + 2; indices[o + 5] = v + 3;
    }
    this.indexAttr = new THREE.BufferAttribute(indices, 1);
    geo.setIndex(this.indexAttr);
    geo.setDrawRange(0, 0);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geometry = geo;

    this.material = new THREE.ShaderMaterial({
      uniforms: { uTime: { value: 0 } },
      vertexShader: /* glsl */ [
        'attribute vec4 aColor;',
        'attribute float aBirth;',
        'attribute vec2 aTiming;',
        'uniform float uTime;',
        'varying vec4 vColor;',
        'varying vec2 vUv;',
        'void main() {',
        '  float age = uTime - aBirth;',
        '  float f = 1.0 - smoothstep(aTiming.x, aTiming.x + max(aTiming.y, 0.001), age);',
        '  vColor = vec4(aColor.rgb, aColor.a * f);',
        '  vUv = uv;',
        '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
        '}',
      ].join('\n'),
      fragmentShader: /* glsl */ [
        'varying vec4 vColor;',
        'varying vec2 vUv;',
        'void main() {',
        '  float edge = smoothstep(0.0, 0.22, vUv.x) * (1.0 - smoothstep(0.78, 1.0, vUv.x));',
        '  float streak = 0.86 + 0.14 * sin(vUv.x * 37.0);',
        '  float a = vColor.a * edge * streak;',
        '  if (a < 0.004) discard;',
        '  gl_FragColor = vec4(vColor.rgb, a);',
        '  #include <tonemapping_fragment>',
        '  #include <colorspace_fragment>',
        '}',
      ].join('\n'),
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = options.renderOrder ?? 1;
    this.mesh.name = 'SkidMarks';
    this.mesh.matrixAutoUpdate = false;

    for (let i = 0; i < this.wheelCount; i++) {
      this.trails.push({ hasPrev: false, px: 0, py: 0, pz: 0, rx: 1, ry: 0, rz: 0, surf: 0, strength: 0, time: 0 });
    }
  }

  /** Number of ribbon segments currently stored (including fully faded ones awaiting overwrite). */
  get segmentCount(): number { return this.live; }

  /** Total segments ever emitted. */
  get totalEmitted(): number { return this.written; }

  /** Current internal clock (seconds). */
  get time(): number { return this.clock; }

  /**
   * Feed one wheel contact sample.
   * @param wheelIndex 0..wheelCount-1
   * @param pos contact point on the ground (world)
   * @param rightDir wheel lateral (axle) direction (world, need not be normalized)
   * @param normal ground normal (world)
   * @param slipRatio 0 = grip .. 1 = fully sliding (longitudinal or lateral)
   * @param surface surface under the wheel
   * @param width tire width (m)
   */
  addWheelSample(
    wheelIndex: number,
    pos: THREE.Vector3,
    rightDir: THREE.Vector3,
    normal: THREE.Vector3,
    slipRatio: number,
    surface: SkidSurface | string,
    width: number,
  ): void {
    const tr = this.trails[wheelIndex];
    if (!tr) return;
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;

    const surf = normalizeSurface(surface);
    const si = SURFACE_INDEX[surf];
    const st = this.styles[surf];
    const slip = THREE.MathUtils.clamp(Number.isFinite(slipRatio) ? slipRatio : 0, 0, 1);

    // Project rightDir onto the ground plane and normalize.
    const r = this.tmpRight.copy(rightDir);
    const nl = normal.length();
    const nx = nl > 1e-6 ? normal.x / nl : 0;
    const ny = nl > 1e-6 ? normal.y / nl : 1;
    const nz = nl > 1e-6 ? normal.z / nl : 0;
    const d = r.x * nx + r.y * ny + r.z * nz;
    r.x -= nx * d; r.y -= ny * d; r.z -= nz * d;
    let rl = r.length();
    if (rl < 1e-5) { r.set(1, 0, 0); rl = 1; }
    r.multiplyScalar(1 / rl);

    let strength = 0;
    if (surf === 'asphalt') {
      // Dark rubber only while sliding (burnouts, lock-ups, drifting); fades in with slip.
      strength = slip <= st.minSlip ? 0 : THREE.MathUtils.clamp((slip - st.minSlip) / (0.85 - st.minSlip), 0, 1);
      strength = Math.pow(strength, 0.7);
    } else if (surf === 'wet_asphalt') {
      strength = 0.55 + 0.45 * slip;
    } else {
      // Loose surfaces: carved tracks whenever rolling; deeper when sliding.
      strength = 0.7 + 0.3 * slip;
    }

    if (tr.hasPrev) {
      const dx = pos.x - tr.px, dy = pos.y - tr.py, dz = pos.z - tr.pz;
      const dist = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dist < this.minSampleDistance) return; // keep previous anchor; accumulate until far enough
      if (dist > this.maxSampleDistance || tr.surf !== si) {
        // teleport or surface change: start a new ribbon from this sample
        this.storeSample(tr, pos, r, si, strength);
        return;
      }
      // Speed gate for rolling tracks on loose/wet surfaces.
      const dt = Math.max(1e-3, this.clock - tr.time);
      const speed = dist / dt;
      if (surf !== 'asphalt' && slip < 0.2 && speed < st.minSpeed) strength = 0;

      if (strength > 0.01 || tr.strength > 0.01) {
        this.writeSegment(tr, pos, r, nx, ny, nz, si, st, strength, Math.max(0.05, width));
      }
    }
    this.storeSample(tr, pos, r, si, strength);
  }

  private storeSample(tr: WheelTrail, pos: THREE.Vector3, r: THREE.Vector3, si: number, strength: number): void {
    tr.hasPrev = true;
    tr.px = pos.x; tr.py = pos.y; tr.pz = pos.z;
    tr.rx = r.x; tr.ry = r.y; tr.rz = r.z;
    tr.surf = si;
    tr.strength = strength;
    tr.time = this.clock;
  }

  private writeSegment(
    tr: WheelTrail, pos: THREE.Vector3, r: THREE.Vector3,
    nx: number, ny: number, nz: number,
    si: number, st: SkidSurfaceStyle, strength: number, width: number,
  ): void {
    const s = this.head;
    this.head = (this.head + 1) % this.maxSegments;
    this.written++;
    if (this.live < this.maxSegments) this.live++;

    const half = width * 0.5;
    const lift = st.lift;
    const p0x = tr.px + nx * lift, p0y = tr.py + ny * lift, p0z = tr.pz + nz * lift;
    const p1x = pos.x + nx * lift, p1y = pos.y + ny * lift, p1z = pos.z + nz * lift;
    const hw0 = half * (si >= 2 ? 1.08 : 1.0); // loose-surface ruts are slightly wider than the tire
    const hw1 = hw0;

    const v = s * 4;
    const P = this.positions;
    let o = v * 3;
    P[o] = p0x - tr.rx * hw0; P[o + 1] = p0y - tr.ry * hw0; P[o + 2] = p0z - tr.rz * hw0;
    P[o + 3] = p0x + tr.rx * hw0; P[o + 4] = p0y + tr.ry * hw0; P[o + 5] = p0z + tr.rz * hw0;
    P[o + 6] = p1x - r.x * hw1; P[o + 7] = p1y - r.y * hw1; P[o + 8] = p1z - r.z * hw1;
    P[o + 9] = p1x + r.x * hw1; P[o + 10] = p1y + r.y * hw1; P[o + 11] = p1z + r.z * hw1;

    const c = _skidColor.set(st.color);
    const a0 = st.opacity * tr.strength;
    const a1 = st.opacity * strength;
    const C = this.colors;
    o = v * 4;
    for (let k = 0; k < 4; k++) {
      C[o + k * 4] = c.r; C[o + k * 4 + 1] = c.g; C[o + k * 4 + 2] = c.b;
      C[o + k * 4 + 3] = k < 2 ? a0 : a1;
    }
    const U = this.uvs;
    o = v * 2;
    U[o] = 0; U[o + 1] = 0;
    U[o + 2] = 1; U[o + 3] = 0;
    U[o + 4] = 0; U[o + 5] = 1;
    U[o + 6] = 1; U[o + 7] = 1;

    for (let k = 0; k < 4; k++) {
      this.births[v + k] = this.clock;
      this.timing[(v + k) * 2] = st.holdSeconds;
      this.timing[(v + k) * 2 + 1] = st.fadeSeconds;
    }

    if (this.dirtyFrom < 0) { this.dirtyFrom = s; this.dirtyTo = s; }
    else if (s === this.dirtyTo + 1) this.dirtyTo = s;
    else this.wrappedDirty = true;
  }

  /** Break a wheel's ribbon (wheel left the ground, vehicle respawned, etc.). */
  breakWheel(wheelIndex: number): void {
    const tr = this.trails[wheelIndex];
    if (tr) tr.hasPrev = false;
  }

  /** Break every wheel's ribbon. */
  breakAll(): void {
    for (const tr of this.trails) tr.hasPrev = false;
  }

  /** Advance the fade clock and upload newly written segments. Zero allocations. */
  update(dt: number): void {
    if (Number.isFinite(dt) && dt > 0) this.clock += dt;
    (this.material.uniforms.uTime as { value: number }).value = this.clock;

    if (this.dirtyFrom >= 0) {
      const attrs = [this.posAttr, this.colAttr, this.uvAttr, this.birthAttr, this.timeAttr];
      if (this.wrappedDirty) {
        for (const a of attrs) { a.clearUpdateRanges(); a.needsUpdate = true; }
      } else {
        const v0 = this.dirtyFrom * 4;
        const vCount = (this.dirtyTo - this.dirtyFrom + 1) * 4;
        this.posAttr.addUpdateRange(v0 * 3, vCount * 3);
        this.colAttr.addUpdateRange(v0 * 4, vCount * 4);
        this.uvAttr.addUpdateRange(v0 * 2, vCount * 2);
        this.birthAttr.addUpdateRange(v0, vCount);
        this.timeAttr.addUpdateRange(v0 * 2, vCount * 2);
        for (const a of attrs) a.needsUpdate = true;
      }
      this.dirtyFrom = -1; this.dirtyTo = -1; this.wrappedDirty = false;
    }
    this.geometry.setDrawRange(0, this.live * INDICES_PER_SEGMENT);
  }

  /** Remove all marks and reset ribbons. */
  clear(): void {
    this.head = 0;
    this.live = 0;
    this.geometry.setDrawRange(0, 0);
    this.breakAll();
  }

  /** Returns true if every stored vertex attribute is finite (debug/verification helper). */
  validateFinite(): boolean {
    const n = this.live * 4;
    for (let i = 0; i < n * 3; i++) if (!Number.isFinite(this.positions[i])) return false;
    for (let i = 0; i < n * 4; i++) if (!Number.isFinite(this.colors[i])) return false;
    return true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.removeFromParent();
  }
}

const _skidColor = new THREE.Color();

// ---------------------------------------------------------------------------------------------
// SurfaceParticleSystem

export type ParticleKind = 'smoke' | 'dust' | 'pebble' | 'snow' | 'spray';

export interface SurfaceParticleSystemOptions {
  /** Pool size. Default 3000. */
  maxParticles?: number;
  /** Global emission multiplier. Default 1. */
  density?: number;
  /** Sprite texture size in pixels. Default 64. */
  textureSize?: number;
  /** Gravity (m/s^2, positive = down). Default 9.81. */
  gravity?: number;
  renderOrder?: number;
}

interface KindParams {
  life: number;
  size0: number;
  size1: number;
  gravityScale: number;
  drag: number;
  color: [number, number, number];
  alpha: number;
  soft: boolean; // soft puff vs. hard grain
}

const DUST_GRAVEL_TINT: [number, number, number] = [0.74, 0.7, 0.62];
const PEBBLE_GRAVEL_TINT: [number, number, number] = [0.62, 0.6, 0.55];

const KIND_PARAMS: Record<ParticleKind, KindParams> = {
  smoke: { life: 1.6, size0: 0.35, size1: 1.7, gravityScale: -0.05, drag: 1.6, color: [0.88, 0.88, 0.9], alpha: 0.3, soft: true },
  dust: { life: 1.9, size0: 0.5, size1: 2.8, gravityScale: -0.02, drag: 1.1, color: [0.72, 0.62, 0.46], alpha: 0.5, soft: true },
  pebble: { life: 0.9, size0: 0.07, size1: 0.05, gravityScale: 1.0, drag: 0.2, color: [0.45, 0.4, 0.33], alpha: 1.0, soft: false },
  snow: { life: 1.1, size0: 0.22, size1: 0.9, gravityScale: 0.55, drag: 0.9, color: [0.93, 0.96, 1.0], alpha: 0.85, soft: true },
  spray: { life: 0.8, size0: 0.3, size1: 1.3, gravityScale: 0.25, drag: 1.3, color: [0.82, 0.88, 0.94], alpha: 0.38, soft: true },
};

const KIND_INDEX: Record<ParticleKind, number> = { smoke: 0, dust: 1, pebble: 2, snow: 3, spray: 4 };
const KIND_LIST: ParticleKind[] = ['smoke', 'dust', 'pebble', 'snow', 'spray'];

/** Procedural soft radial puff (white RGB, alpha falloff). The 'grain' variant is a harder disc for pebbles. */
export function createPuffTexture(size = 64, grain = false): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const c = size / 2;
    const g = ctx.createRadialGradient(c, c, 0, c, c, c);
    if (grain) {
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.55, 'rgba(255,255,255,1)');
      g.addColorStop(0.75, 'rgba(230,230,230,0.6)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
    } else {
      g.addColorStop(0, 'rgba(255,255,255,0.95)');
      g.addColorStop(0.35, 'rgba(255,255,255,0.55)');
      g.addColorStop(0.7, 'rgba(255,255,255,0.16)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, size, size);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  return tex;
}

/**
 * Preallocated THREE.Points particle pool for tire smoke, gravel/dirt kickup, snow roost and wet spray.
 * Simulation runs on the CPU in typed arrays; nothing is allocated per frame.
 */
export class SurfaceParticleSystem {
  readonly points: THREE.Points;
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.ShaderMaterial;
  readonly maxParticles: number;
  readonly texture: THREE.CanvasTexture;
  readonly grainTexture: THREE.CanvasTexture;

  private readonly pos: Float32Array;
  private readonly col: Float32Array; // rgb
  private readonly size: Float32Array;
  private readonly alpha: Float32Array;
  private readonly grain: Float32Array;
  private readonly vel: Float32Array;
  private readonly age: Float32Array;
  private readonly life: Float32Array;
  private readonly size0: Float32Array;
  private readonly size1: Float32Array;
  private readonly alpha0: Float32Array;
  private readonly kind: Uint8Array;
  private readonly alive: Uint8Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly colAttr: THREE.BufferAttribute;
  private readonly sizeAttr: THREE.BufferAttribute;
  private readonly alphaAttr: THREE.BufferAttribute;
  private readonly grainAttr: THREE.BufferAttribute;
  private cursor = 0;
  private aliveCount = 0;
  private readonly density: number;
  private readonly gravity: number;
  private rngState = 0x9e3779b9;
  private emitAccum = new Float32Array(KIND_LIST.length);
  /** Emission counters per kind since construction (verification / tuning). */
  readonly emitted: Record<ParticleKind, number> = { smoke: 0, dust: 0, pebble: 0, snow: 0, spray: 0 };

  constructor(options: SurfaceParticleSystemOptions = {}) {
    this.maxParticles = Math.max(16, Math.floor(options.maxParticles ?? 3000));
    this.density = options.density ?? 1;
    this.gravity = options.gravity ?? 9.81;
    const n = this.maxParticles;
    this.pos = new Float32Array(n * 3);
    this.col = new Float32Array(n * 3);
    this.size = new Float32Array(n);
    this.alpha = new Float32Array(n);
    this.grain = new Float32Array(n);
    this.vel = new Float32Array(n * 3);
    this.age = new Float32Array(n);
    this.life = new Float32Array(n);
    this.size0 = new Float32Array(n);
    this.size1 = new Float32Array(n);
    this.alpha0 = new Float32Array(n);
    this.kind = new Uint8Array(n);
    this.alive = new Uint8Array(n);
    for (let i = 0; i < n; i++) this.pos[i * 3 + 1] = -1e5; // park dead particles far below

    const geo = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.colAttr = new THREE.BufferAttribute(this.col, 3).setUsage(THREE.DynamicDrawUsage);
    this.sizeAttr = new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(this.alpha, 1).setUsage(THREE.DynamicDrawUsage);
    this.grainAttr = new THREE.BufferAttribute(this.grain, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.posAttr);
    geo.setAttribute('aColor', this.colAttr);
    geo.setAttribute('aSize', this.sizeAttr);
    geo.setAttribute('aAlpha', this.alphaAttr);
    geo.setAttribute('aGrain', this.grainAttr);
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);
    this.geometry = geo;

    const ts = options.textureSize ?? 64;
    this.texture = createPuffTexture(ts, false);
    this.grainTexture = createPuffTexture(ts, true);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uMap: { value: this.texture },
        uGrain: { value: this.grainTexture },
        uScale: { value: 400 },
      },
      vertexShader: /* glsl */ [
        'attribute vec3 aColor;',
        'attribute float aSize;',
        'attribute float aAlpha;',
        'attribute float aGrain;',
        'uniform float uScale;',
        'varying vec3 vColor;',
        'varying float vAlpha;',
        'varying float vGrain;',
        'void main() {',
        '  vColor = aColor; vAlpha = aAlpha; vGrain = aGrain;',
        '  vec4 mv = modelViewMatrix * vec4(position, 1.0);',
        '  gl_PointSize = aAlpha > 0.001 ? aSize * uScale / max(0.1, -mv.z) : 0.0;',
        '  gl_Position = projectionMatrix * mv;',
        '}',
      ].join('\n'),
      fragmentShader: /* glsl */ [
        'uniform sampler2D uMap;',
        'uniform sampler2D uGrain;',
        'varying vec3 vColor;',
        'varying float vAlpha;',
        'varying float vGrain;',
        'void main() {',
        '  vec4 t = mix(texture2D(uMap, gl_PointCoord), texture2D(uGrain, gl_PointCoord), step(0.5, vGrain));',
        '  float a = t.a * vAlpha;',
        '  if (a < 0.003) discard;',
        '  gl_FragColor = vec4(vColor * t.rgb, a);',
        '  #include <tonemapping_fragment>',
        '  #include <colorspace_fragment>',
        '}',
      ].join('\n'),
      transparent: true,
      depthWrite: false,
    });
    this.points = new THREE.Points(geo, this.material);
    this.points.frustumCulled = false;
    this.points.renderOrder = options.renderOrder ?? 2;
    this.points.name = 'SurfaceParticles';
  }

  /** Live particle count. */
  get count(): number { return this.aliveCount; }

  private rand(): number {
    // xorshift32
    let x = this.rngState;
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    this.rngState = x >>> 0;
    return (this.rngState & 0xffffff) / 0x1000000;
  }

  private spawn(
    kind: ParticleKind,
    x: number, y: number, z: number,
    vx: number, vy: number, vz: number,
    sizeScale: number, alphaScale: number,
    tint?: [number, number, number],
  ): void {
    const i = this.cursor;
    this.cursor = (this.cursor + 1) % this.maxParticles;
    if (!this.alive[i]) this.aliveCount++;
    const kp = KIND_PARAMS[kind];
    this.alive[i] = 1;
    this.kind[i] = KIND_INDEX[kind];
    const j = rngJitter;
    const jx = (this.rand() - 0.5) * j, jz = (this.rand() - 0.5) * j;
    this.pos[i * 3] = x + jx;
    this.pos[i * 3 + 1] = y + 0.05 + this.rand() * 0.08;
    this.pos[i * 3 + 2] = z + jz;
    this.vel[i * 3] = vx;
    this.vel[i * 3 + 1] = vy;
    this.vel[i * 3 + 2] = vz;
    this.age[i] = 0;
    this.life[i] = kp.life * (0.75 + this.rand() * 0.5);
    const s = sizeScale * (0.8 + this.rand() * 0.4);
    this.size0[i] = kp.size0 * s;
    this.size1[i] = kp.size1 * s;
    this.size[i] = this.size0[i];
    const c = tint ?? kp.color;
    const shade = 0.9 + this.rand() * 0.15;
    this.col[i * 3] = Math.min(1, c[0] * shade);
    this.col[i * 3 + 1] = Math.min(1, c[1] * shade);
    this.col[i * 3 + 2] = Math.min(1, c[2] * shade);
    this.alpha0[i] = kp.alpha * alphaScale;
    this.alpha[i] = this.alpha0[i];
    this.grain[i] = kp.soft ? 0 : 1;
    void this.emitted[kind]++;
  }

  /**
   * Emit particles for one wheel for this frame. Call once per wheel per frame (or per physics tick).
   * @param pos wheel contact point (world)
   * @param vel wheel/vehicle velocity (world, m/s)
   * @param slipRatio 0 = grip .. 1 = sliding
   * @param speedKmh vehicle speed
   * @param surface surface under the wheel
   * @param rainIntensity 0..1 (adds spray on wet roads)
   * @param dt seconds represented by this call (default 1/60)
   */
  emitWheel(
    pos: THREE.Vector3,
    vel: THREE.Vector3,
    slipRatio: number,
    speedKmh: number,
    surface: SkidSurface | string,
    rainIntensity = 0,
    dt = 1 / 60,
  ): void {
    if (!Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return;
    const surf = normalizeSurface(surface);
    const slip = THREE.MathUtils.clamp(Number.isFinite(slipRatio) ? slipRatio : 0, 0, 1);
    const speed = Math.max(0, Number.isFinite(speedKmh) ? speedKmh : 0) / 3.6;
    const rain = THREE.MathUtils.clamp(rainIntensity, 0, 1);
    const step = Math.max(0, Math.min(0.1, dt));
    const vl = Math.hypot(vel.x, vel.z) || 1;
    const fx = vel.x / vl, fz = vel.z / vl; // horizontal forward
    const D = this.density;

    // rates are particles/second
    let smoke = 0, dust = 0, pebble = 0, snow = 0, spray = 0;
    if (surf === 'asphalt') {
      if (slip > 0.3) smoke = 55 * (slip - 0.3) / 0.7 * Math.min(1, speed / 6 + 0.35);
      // clean dry pavement at normal grip: nothing
    } else if (surf === 'wet_asphalt') {
      spray = Math.min(1, speed / 25) * (14 + 26 * rain + 18 * slip);
    } else if (surf === 'gravel' || surf === 'dirt') {
      const drive = Math.min(1, speed / 22);
      dust = drive * (surf === 'dirt' ? 26 : 18) * (0.6 + 0.8 * slip) * (1 - 0.6 * rain);
      pebble = drive * (surf === 'gravel' ? 22 : 12) * (0.5 + slip);
      if (rain > 0.5 && surf === 'dirt') { dust *= 0.5; }
    } else if (surf === 'snow') {
      snow = Math.min(1, speed / 18) * 30 * (0.6 + 0.9 * slip);
    }
    if (rain > 0.05 && surf !== 'wet_asphalt' && surf !== 'snow') {
      spray += Math.min(1, speed / 25) * 10 * rain;
    }

    const rates: [ParticleKind, number][] = _rates;
    rates[0][1] = smoke; rates[1][1] = dust; rates[2][1] = pebble; rates[3][1] = snow; rates[4][1] = spray;
    for (let k = 0; k < 5; k++) {
      const kind = rates[k][0];
      const rate = rates[k][1] * D;
      if (rate <= 0) continue;
      this.emitAccum[k] += rate * step;
      let n = Math.floor(this.emitAccum[k]);
      this.emitAccum[k] -= n;
      if (n > 12) n = 12;
      for (let e = 0; e < n; e++) {
        const back = 0.25 + this.rand() * 0.5; // thrown backwards
        const side = (this.rand() - 0.5) * 0.8;
        let vx = 0, vy = 0, vz = 0;
        switch (kind) {
          case 'smoke':
            vx = -fx * speed * back * 0.35 + side - fz * side;
            vz = -fz * speed * back * 0.35 + side + fx * side;
            vy = 0.6 + this.rand() * 0.9;
            this.spawn(kind, pos.x, pos.y, pos.z, vx, vy, vz, 1, 0.6 + 0.4 * slip);
            break;
          case 'dust':
            vx = -fx * speed * back * 0.45 + side * 1.5 - fz * side;
            vz = -fz * speed * back * 0.45 + side * 1.5 + fx * side;
            vy = 0.5 + this.rand() * 1.0;
            this.spawn(kind, pos.x, pos.y, pos.z, vx, vy, vz, 1, 0.8, surf === 'gravel' ? DUST_GRAVEL_TINT : undefined);
            break;
          case 'pebble':
            vx = -fx * speed * (0.3 + this.rand() * 0.5) + (this.rand() - 0.5) * 2.5;
            vz = -fz * speed * (0.3 + this.rand() * 0.5) + (this.rand() - 0.5) * 2.5;
            vy = 1.5 + this.rand() * 3.0 + speed * 0.08;
            this.spawn(kind, pos.x, pos.y, pos.z, vx, vy, vz, 1, 1, surf === 'gravel' ? PEBBLE_GRAVEL_TINT : undefined);
            break;
          case 'snow':
            vx = -fx * speed * (0.25 + this.rand() * 0.45) + (this.rand() - 0.5) * 1.8;
            vz = -fz * speed * (0.25 + this.rand() * 0.45) + (this.rand() - 0.5) * 1.8;
            vy = 1.2 + this.rand() * 2.4 + speed * 0.06;
            this.spawn(kind, pos.x, pos.y, pos.z, vx, vy, vz, 1, 1);
            break;
          case 'spray':
            vx = -fx * speed * back * 0.4 + (this.rand() - 0.5) * 1.6;
            vz = -fz * speed * back * 0.4 + (this.rand() - 0.5) * 1.6;
            vy = 0.6 + this.rand() * 1.2 + speed * 0.03;
            this.spawn(kind, pos.x, pos.y, pos.z, vx, vy, vz, 1, 0.7 + 0.3 * rain);
            break;
        }
      }
    }
  }

  /** Integrate particles and upload buffers. Zero allocations. */
  update(dt: number): void {
    const h = Number.isFinite(dt) ? Math.max(0, Math.min(0.1, dt)) : 0;
    const n = this.maxParticles;
    let alive = 0;
    for (let i = 0; i < n; i++) {
      if (!this.alive[i]) continue;
      const a = this.age[i] + h;
      if (a >= this.life[i]) {
        this.alive[i] = 0;
        this.alpha[i] = 0;
        this.size[i] = 0;
        this.pos[i * 3 + 1] = -1e5;
        continue;
      }
      this.age[i] = a;
      alive++;
      const kp = KIND_PARAMS[KIND_LIST[this.kind[i]]];
      const drag = Math.max(0, 1 - kp.drag * h);
      const vi = i * 3;
      this.vel[vi] *= drag;
      this.vel[vi + 2] *= drag;
      this.vel[vi + 1] = this.vel[vi + 1] * drag - this.gravity * kp.gravityScale * h;
      this.pos[vi] += this.vel[vi] * h;
      this.pos[vi + 1] += this.vel[vi + 1] * h;
      this.pos[vi + 2] += this.vel[vi + 2] * h;
      const t = a / this.life[i];
      this.size[i] = this.size0[i] + (this.size1[i] - this.size0[i]) * t;
      // fade in quickly, out over the tail
      const fadeIn = Math.min(1, t / 0.08);
      const fadeOut = 1 - THREE.MathUtils.smoothstep(t, 0.45, 1);
      this.alpha[i] = this.alpha0[i] * fadeIn * fadeOut;
    }
    this.aliveCount = alive;
    this.posAttr.needsUpdate = true;
    this.colAttr.needsUpdate = true;
    this.sizeAttr.needsUpdate = true;
    this.alphaAttr.needsUpdate = true;
    this.grainAttr.needsUpdate = true;
  }

  /** Set point-size scale from the renderer (call on resize): 0.5 * viewportHeight * projection scale. */
  setViewportHeight(heightPx: number, fovDeg = 60): void {
    const f = 1 / Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2);
    (this.material.uniforms.uScale as { value: number }).value = 0.5 * heightPx * f;
  }

  /** Kill all particles. */
  clear(): void {
    this.alive.fill(0);
    this.alpha.fill(0);
    this.aliveCount = 0;
  }

  /** True if all live particle data is finite. */
  validateFinite(): boolean {
    for (let i = 0; i < this.maxParticles; i++) {
      if (!this.alive[i]) continue;
      const vi = i * 3;
      if (!Number.isFinite(this.pos[vi]) || !Number.isFinite(this.pos[vi + 1]) || !Number.isFinite(this.pos[vi + 2])) return false;
      if (!Number.isFinite(this.size[i]) || !Number.isFinite(this.alpha[i])) return false;
    }
    return true;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.texture.dispose();
    this.grainTexture.dispose();
    this.points.removeFromParent();
  }
}

const rngJitter = 0.18;
const _rates: [ParticleKind, number][] = [['smoke', 0], ['dust', 0], ['pebble', 0], ['snow', 0], ['spray', 0]];
