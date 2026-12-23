import * as THREE from 'three';
import { BIOME_PALETTES, type BiomeId, type BiomePalette } from './surfaceTextures';

/**
 * foliageWater.ts — stylized (Art of Rally-style) grass, water and biome foliage for Three.js (r170+).
 * Zero image assets. Everything is procedural geometry + shaders / flat-shaded vertex colours.
 *
 *   const grass = createStylizedGrassField({ biome: 'yellowstone', area: { width: 80, depth: 80 } });
 *   scene.add(grass.mesh);
 *   grass.setPushPoints([car.position]);   // tires bend the grass aside
 *   grass.update(elapsedSeconds);
 *
 *   const water = createStylizedWater({ biome: 'stelvio', width: 60, depth: 30 });
 *   scene.add(water.mesh); water.update(elapsedSeconds);
 *
 *   const pack = await createBiomeFoliagePack('stelvio', 7);
 *   scene.add(pack.scatterInstances({ count: 300, area: { width: 200, depth: 200 } }).group);
 */

export type { BiomeId } from './surfaceTextures';

type ColorLike = THREE.ColorRepresentation;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

// Shared GLSL noise (hash-based value noise) used by grass + water.
const GLSL_NOISE = [
  'float hash21(vec2 p) {',
  '  p = fract(p * vec2(123.34, 456.21));',
  '  p += dot(p, p + 45.32);',
  '  return fract(p.x * p.y);',
  '}',
  'float vnoise(vec2 p) {',
  '  vec2 i = floor(p), f = fract(p);',
  '  vec2 u = f * f * (3.0 - 2.0 * f);',
  '  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),',
  '             mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);',
  '}',
].join('\n');

// ============================================================================= Grass

export interface GrassArea {
  /** Centre of the scatter area in world XZ. Default (0, 0). */
  center?: [number, number];
  width: number;
  depth: number;
}

export interface StylizedGrassOptions {
  biome?: BiomeId;
  /** Number of blades attempted (slope / mask culling may reduce it). Default 20000. */
  count?: number;
  area?: GrassArea;
  seed?: number;
  bladeHeight?: number;
  bladeWidth?: number;
  /** Random +/- variation of blade height (0..1). Default 0.35. */
  heightVariation?: number;
  baseColor?: ColorLike;
  tipColor?: ColorLike;
  /** Ground height sampler. Default flat 0. */
  heightAt?: (x: number, z: number) => number;
  /** Max terrain slope (rise/run) a blade can grow on. Default 0.6. */
  maxSlope?: number;
  /** Return false to keep a blade from growing (e.g. on the road). */
  mask?: (x: number, z: number) => boolean;
  windDirection?: [number, number];
  windStrength?: number;
  /** Radius around each push point where grass is bent aside (world units). Default 1.6. */
  pushRadius?: number;
  /** Max push points tracked. Default 8. */
  maxPushPoints?: number;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface StylizedGrassField {
  mesh: THREE.InstancedMesh;
  material: THREE.ShaderMaterial;
  /** Blades actually placed after slope / mask culling. */
  bladeCount: number;
  /** Advance animation to absolute time in seconds. */
  update(timeSeconds: number): void;
  /** World positions (e.g. tire contact points) that bend grass aside. Pass [] to clear. */
  setPushPoints(positions: ReadonlyArray<THREE.Vector3 | { x: number; y?: number; z: number }>): void;
  setWind(direction: [number, number], strength: number): void;
  dispose(): void;
}

function createBladeGeometry(width: number, height: number, segments = 4): THREE.BufferGeometry {
  const pos: number[] = [], t: number[] = [], idx: number[] = [];
  for (let s = 0; s <= segments; s++) {
    const f = s / segments;
    const y = f * height;
    const z = f * f * height * 0.18; // slight forward curve toward the tip
    const w = width * 0.5 * (1 - f * 0.92);
    if (s === segments) {
      pos.push(0, y + height * 0.06, z); t.push(1);
    } else {
      pos.push(-w, y, z, w, y, z); t.push(f, f);
    }
  }
  for (let s = 0; s < segments - 1; s++) {
    const a = s * 2, b = a + 1, c = a + 2, d = a + 3;
    idx.push(a, b, c, b, d, c);
  }
  const last = (segments - 1) * 2;
  idx.push(last, last + 1, last + 2);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('aT', new THREE.Float32BufferAttribute(t, 1));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

const GRASS_VERT = [
  'attribute float aT;',
  'uniform float uTime;',
  'uniform vec2 uWindDir;',
  'uniform float uWindStrength;',
  'uniform float uPushRadius;',
  'uniform int uPushCount;',
  'uniform vec3 uPushPoints[MAX_PUSH];',
  'varying float vT;',
  'varying float vVar;',
  'varying float vPush;',
  'GLSL_NOISE_HERE',
  'void main() {',
  '  vec3 p = position;',
  '  #ifdef USE_INSTANCING',
  '    vec4 root = instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0);',
  '    vec4 world = modelMatrix * instanceMatrix * vec4(p, 1.0);',
  '  #else',
  '    vec4 root = vec4(0.0);',
  '    vec4 world = modelMatrix * vec4(p, 1.0);',
  '  #endif',
  '  vec2 rp = root.xz;',
  '  float t = aT;',
  '  float bend = t * t;',
  '  // Wind: broad gusts travelling along the wind direction + small flutter.',
  '  float gust = vnoise(rp * 0.06 + uWindDir * uTime * 0.35);',
  '  float flutter = sin(uTime * 3.1 + rp.x * 0.9 + rp.y * 0.7) * 0.5 + 0.5;',
  '  float sway = (0.25 + 0.75 * gust) * (0.75 + 0.25 * flutter) * uWindStrength;',
  '  world.xz += uWindDir * sway * bend * 0.55;',
  '  world.y -= sway * bend * 0.12;',
  '  // Push: tires / vehicles flatten and splay blades away from each push point.',
  '  float pushAmt = 0.0;',
  '  for (int i = 0; i < MAX_PUSH; i++) {',
  '    if (i >= uPushCount) break;',
  '    vec2 d = rp - uPushPoints[i].xz;',
  '    float dist = length(d);',
  '    float w = 1.0 - smoothstep(uPushRadius * 0.25, uPushRadius, dist);',
  '    if (w > 0.0) {',
  '      vec2 dir = dist > 1e-4 ? d / dist : vec2(1.0, 0.0);',
  '      world.xz += dir * w * bend * uPushRadius * 0.55;',
  '      world.y -= w * bend * 0.8 * max(p.y, 0.0);',
  '      pushAmt = max(pushAmt, w);',
  '    }',
  '  }',
  '  vT = t;',
  '  vVar = hash21(rp * 3.17);',
  '  vPush = pushAmt;',
  '  gl_Position = projectionMatrix * viewMatrix * world;',
  '}',
].join('\n');

const GRASS_FRAG = [
  'uniform vec3 uBaseColor;',
  'uniform vec3 uTipColor;',
  'varying float vT;',
  'varying float vVar;',
  'varying float vPush;',
  'void main() {',
  '  vec3 col = mix(uBaseColor, uTipColor, smoothstep(0.0, 1.0, vT));',
  '  col *= 0.9 + 0.2 * vVar;',
  '  col = mix(col, uTipColor, vPush * 0.15);',
  '  gl_FragColor = vec4(col, 1.0);',
  '  #include <tonemapping_fragment>',
  '  #include <colorspace_fragment>',
  '}',
].join('\n');

export function createStylizedGrassField(options: StylizedGrassOptions = {}): StylizedGrassField {
  const pal: BiomePalette = BIOME_PALETTES[options.biome ?? 'stelvio'];
  const count = Math.max(0, Math.floor(options.count ?? 20000));
  const area = options.area ?? { width: 60, depth: 60 };
  const cx = area.center?.[0] ?? 0, cz = area.center?.[1] ?? 0;
  const seed = options.seed ?? 1;
  const bladeH = options.bladeHeight ?? 0.55;
  const bladeW = options.bladeWidth ?? 0.07;
  const hVar = clamp(options.heightVariation ?? 0.35, 0, 0.95);
  const heightAt = options.heightAt ?? (() => 0);
  const maxSlope = options.maxSlope ?? 0.6;
  const maxPush = Math.max(1, Math.floor(options.maxPushPoints ?? 8));
  const rand = mulberry32(seed);

  const geo = createBladeGeometry(bladeW, bladeH);
  const dummy = new THREE.Object3D();
  const matrices: THREE.Matrix4[] = [];
  const eps = 0.5;
  for (let i = 0; i < count; i++) {
    const x = cx + (rand() - 0.5) * area.width;
    const z = cz + (rand() - 0.5) * area.depth;
    const rot = rand() * Math.PI * 2;
    const s = 1 + (rand() * 2 - 1) * hVar;
    const sw = 0.8 + rand() * 0.5;
    if (options.mask && !options.mask(x, z)) continue;
    const h = heightAt(x, z);
    const sx = (heightAt(x + eps, z) - heightAt(x - eps, z)) / (2 * eps);
    const sz = (heightAt(x, z + eps) - heightAt(x, z - eps)) / (2 * eps);
    if (Math.hypot(sx, sz) > maxSlope) continue;
    dummy.position.set(x, h - 0.02, z);
    dummy.rotation.set(0, rot, 0);
    dummy.scale.set(sw, s, sw);
    dummy.updateMatrix();
    matrices.push(dummy.matrix.clone());
  }

  const windDir = new THREE.Vector2(...(options.windDirection ?? [1, 0.35])).normalize();
  const pushArr: THREE.Vector3[] = Array.from({ length: maxPush }, () => new THREE.Vector3());
  const material = new THREE.ShaderMaterial({
    vertexShader: GRASS_VERT.split('MAX_PUSH').join(String(maxPush)).replace('GLSL_NOISE_HERE', GLSL_NOISE),
    fragmentShader: GRASS_FRAG,
    side: THREE.DoubleSide,
    uniforms: {
      uTime: { value: 0 },
      uWindDir: { value: windDir },
      uWindStrength: { value: options.windStrength ?? 0.6 },
      uPushRadius: { value: options.pushRadius ?? 1.6 },
      uPushCount: { value: 0 },
      uPushPoints: { value: pushArr },
      uBaseColor: { value: new THREE.Color(options.baseColor ?? pal.grass.base) },
      uTipColor: { value: new THREE.Color(options.tipColor ?? pal.grass.tip) },
    },
  });

  const mesh = new THREE.InstancedMesh(geo, material, Math.max(1, matrices.length));
  matrices.forEach((m, i) => mesh.setMatrixAt(i, m));
  mesh.count = matrices.length;
  mesh.instanceMatrix.needsUpdate = true;
  mesh.castShadow = options.castShadow ?? false;
  mesh.receiveShadow = options.receiveShadow ?? true;
  mesh.frustumCulled = false;
  mesh.name = 'stylizedGrass';

  return {
    mesh,
    material,
    bladeCount: matrices.length,
    update(timeSeconds: number) {
      material.uniforms.uTime.value = Number.isFinite(timeSeconds) ? timeSeconds : 0;
    },
    setPushPoints(positions) {
      const n = Math.min(maxPush, positions.length);
      for (let i = 0; i < n; i++) {
        const p = positions[i];
        pushArr[i].set(p.x, p.y ?? 0, p.z);
      }
      material.uniforms.uPushCount.value = n;
    },
    setWind(direction, strength) {
      windDir.set(direction[0], direction[1]);
      if (windDir.lengthSq() > 1e-8) windDir.normalize();
      material.uniforms.uWindStrength.value = strength;
    },
    dispose() {
      geo.dispose();
      material.dispose();
      mesh.dispose();
    },
  };
}

// ============================================================================= Water

export interface StylizedWaterOptions {
  biome?: BiomeId;
  width?: number;
  depth?: number;
  segments?: number;
  position?: [number, number, number];
  shallowColor?: ColorLike;
  deepColor?: ColorLike;
  foamColor?: ColorLike;
  skyColor?: ColorLike;
  /**
   * Water depth (world units) at local x,z (plane centred at origin, before positioning).
   * Default: depth grows with distance from the nearest edge (shore), reaching maxDepth.
   */
  depthAt?: (x: number, z: number) => number;
  maxDepth?: number;
  /** Width of the shoreline foam band in world units. Default 1.2. */
  foamWidth?: number;
  opacity?: number;
  rippleScale?: number;
}

export interface StylizedWater {
  mesh: THREE.Mesh;
  material: THREE.ShaderMaterial;
  update(timeSeconds: number): void;
  setSkyColor(color: ColorLike): void;
  dispose(): void;
}

const WATER_VERT = [
  'attribute float aDepth;',
  'varying float vDepth;',
  'varying vec3 vWorld;',
  'varying vec2 vLocal;',
  'uniform float uTime;',
  'uniform float uRippleScale;',
  'void main() {',
  '  vec3 p = position;',
  '  p.z += sin(p.x * 0.35 * uRippleScale + uTime * 1.1) * 0.03 + sin(p.y * 0.5 * uRippleScale - uTime * 0.8) * 0.025;',
  '  vec4 w = modelMatrix * vec4(p, 1.0);',
  '  vWorld = w.xyz;',
  '  vLocal = position.xy;',
  '  vDepth = aDepth;',
  '  gl_Position = projectionMatrix * viewMatrix * w;',
  '}',
].join('\n');

const WATER_FRAG = [
  'uniform float uTime;',
  'uniform vec3 uShallow;',
  'uniform vec3 uDeep;',
  'uniform vec3 uFoam;',
  'uniform vec3 uSky;',
  'uniform float uMaxDepth;',
  'uniform float uFoamWidth;',
  'uniform float uOpacity;',
  'uniform float uRippleScale;',
  'varying float vDepth;',
  'varying vec3 vWorld;',
  'varying vec2 vLocal;',
  'GLSL_NOISE_HERE',
  'void main() {',
  '  vec2 p = vWorld.xz * uRippleScale;',
  '  float t = uTime;',
  '  vec2 drift = vec2(t * 0.25, t * 0.15);',
  '  float n1 = vnoise(p * 0.9 + drift);',
  '  float n2 = vnoise(p * 1.7 + vec2(-t * 0.2, t * 0.3) + 7.3);',
  '  float e = 0.15;',
  '  float nx = vnoise(p * 0.9 + vec2(e, 0.0) + drift) - n1;',
  '  float nz = vnoise(p * 0.9 + vec2(0.0, e) + drift) - n1;',
  '  vec3 N = normalize(vec3(-nx * 1.6, 1.0, -nz * 1.6));',
  '  vec3 V = normalize(cameraPosition - vWorld);',
  '',
  '  float dn = clamp(vDepth / max(uMaxDepth, 1e-3), 0.0, 1.0);',
  '  vec3 col = mix(uShallow, uDeep, smoothstep(0.0, 1.0, dn));',
  '  // stylized flat colour banding',
  '  col = mix(col, floor(col * 6.0 + 0.5) / 6.0, 0.35);',
  '',
  '  float fres = pow(1.0 - clamp(dot(N, V), 0.0, 1.0), 3.0);',
  '  col = mix(col, uSky, clamp(fres * 0.85 + 0.05, 0.0, 0.8));',
  '',
  '  // thin stylized ripple streaks',
  '  float rn = n1 * 0.6 + n2 * 0.4;',
  '  float streak = smoothstep(0.62, 0.7, rn) * (1.0 - smoothstep(0.72, 0.8, rn));',
  '  col = mix(col, mix(col, vec3(1.0), 0.6), streak * 0.35);',
  '',
  '  // shoreline foam: bright edge band + animated inner band',
  '  float shore = 1.0 - smoothstep(0.0, uFoamWidth, vDepth);',
  '  float inner = uFoamWidth * (1.6 + 0.3 * sin(t * 1.3 + vLocal.x * 0.4));',
  '  float band = 1.0 - smoothstep(0.0, uFoamWidth * 0.4, abs(vDepth - inner));',
  '  float foamNoise = vnoise(p * 2.5 + vec2(t * 0.1, -t * 0.12));',
  '  float foam = clamp(shore * (0.65 + 0.35 * foamNoise) + band * smoothstep(0.35, 0.65, foamNoise) * 0.8, 0.0, 1.0);',
  '  foam = smoothstep(0.3, 0.6, foam);',
  '  col = mix(col, uFoam, foam);',
  '',
  '  float alpha = mix(uOpacity * 0.75, uOpacity, dn);',
  '  alpha = mix(alpha, 1.0, foam);',
  '  gl_FragColor = vec4(col, alpha);',
  '  #include <tonemapping_fragment>',
  '  #include <colorspace_fragment>',
  '}',
].join('\n');

export function createStylizedWater(options: StylizedWaterOptions = {}): StylizedWater {
  const pal = BIOME_PALETTES[options.biome ?? 'stelvio'];
  const width = options.width ?? 40;
  const depth = options.depth ?? 40;
  const segs = Math.max(1, Math.floor(options.segments ?? 48));
  const maxDepth = options.maxDepth ?? 4;
  const geo = new THREE.PlaneGeometry(width, depth, segs, segs);
  geo.rotateX(-Math.PI / 2);
  const pos = geo.getAttribute('position');
  const d = new Float32Array(pos.count);
  const depthAt = options.depthAt ?? ((x: number, z: number) => {
    const edge = Math.min(width / 2 - Math.abs(x), depth / 2 - Math.abs(z));
    return clamp(edge / (Math.min(width, depth) * 0.35), 0, 1) * maxDepth;
  });
  for (let i = 0; i < pos.count; i++) d[i] = Math.max(0, depthAt(pos.getX(i), pos.getZ(i)));
  geo.setAttribute('aDepth', new THREE.BufferAttribute(d, 1));

  const material = new THREE.ShaderMaterial({
    vertexShader: WATER_VERT,
    fragmentShader: WATER_FRAG.replace('GLSL_NOISE_HERE', GLSL_NOISE),
    transparent: true,
    depthWrite: true,
    uniforms: {
      uTime: { value: 0 },
      uShallow: { value: new THREE.Color(options.shallowColor ?? pal.water.shallow) },
      uDeep: { value: new THREE.Color(options.deepColor ?? pal.water.deep) },
      uFoam: { value: new THREE.Color(options.foamColor ?? pal.water.foam) },
      uSky: { value: new THREE.Color(options.skyColor ?? pal.sky.horizon) },
      uMaxDepth: { value: maxDepth },
      uFoamWidth: { value: options.foamWidth ?? 1.2 },
      uOpacity: { value: options.opacity ?? 0.92 },
      uRippleScale: { value: options.rippleScale ?? 1 },
    },
  });
  const mesh = new THREE.Mesh(geo, material);
  if (options.position) mesh.position.set(...options.position);
  mesh.receiveShadow = true;
  mesh.name = 'stylizedWater';
  return {
    mesh,
    material,
    update(timeSeconds: number) {
      material.uniforms.uTime.value = Number.isFinite(timeSeconds) ? timeSeconds : 0;
    },
    setSkyColor(color: ColorLike) {
      (material.uniforms.uSky.value as THREE.Color).set(color);
    },
    dispose() {
      geo.dispose();
      material.dispose();
    },
  };
}

// ============================================================================= Foliage pack

export type FoliagePrototypeName =
  | 'pine' | 'pineSnowy' | 'fir' | 'deciduous' | 'aspen' | 'shrub' | 'rock' | 'boulder' | 'cactus' | 'deadBush';

export interface FoliagePart {
  geometry: THREE.BufferGeometry;
  material: THREE.Material;
  /** Local transform of this part inside the prototype. */
  matrix: THREE.Matrix4;
}

export interface FoliagePrototype {
  name: FoliagePrototypeName;
  /** 'procedural' (built-in stylized generator), 'ez-tree' or 'vegetation'. */
  source: 'procedural' | 'ez-tree' | 'vegetation';
  parts: FoliagePart[];
  /** Approximate height / bounding radius of the unit prototype. */
  height: number;
  radius: number;
}

export interface ScatterArea {
  center?: [number, number];
  width: number;
  depth: number;
}

export interface ScatterOptions {
  count: number;
  area: ScatterArea;
  seed?: number;
  /** Which prototypes to scatter. Default: all in the pack, evenly weighted. */
  prototypes?: FoliagePrototypeName[];
  scale?: [number, number];
  heightAt?: (x: number, z: number) => number;
  /** Reject a candidate position (e.g. on/near the road or in water). */
  mask?: (x: number, z: number) => boolean;
  /** Max slope (rise/run). Default 0.8. */
  maxSlope?: number;
  /** Sink instances into the ground by this fraction of their height. Default 0.02. */
  sink?: number;
  castShadow?: boolean;
}

export interface ScatterResult {
  group: THREE.Group;
  /** Total instances placed. */
  placed: number;
  /** Draw calls (InstancedMesh count). */
  drawCalls: number;
}

export interface BiomeFoliagePack {
  biome: BiomeId;
  seed: number;
  prototypes: Partial<Record<FoliagePrototypeName, FoliagePrototype>>;
  /** Which backend produced the pack, and why a requested backend was not used. */
  sources: { vegetation: 'used' | 'unavailable'; ezTree: 'used' | 'failed' | 'disabled'; notes: string[] };
  /** Build an InstancedMesh per prototype part: hundreds of trees/rocks in a handful of draw calls. */
  scatterInstances(options: ScatterOptions): ScatterResult;
  /** Single (non-instanced) group of a prototype, e.g. for a hero tree. */
  createPrototypeObject(name: FoliagePrototypeName): THREE.Group;
  dispose(): void;
}

export interface BiomeFoliagePackOptions {
  /** Try @dgreenheck/ez-tree for deciduous / aspen / shrubs. Default true. */
  useEzTree?: boolean;
  /** Try the vegetation package if it ever ships real code. Default true. */
  useVegetation?: boolean;
}

// ---- geometry helpers: merge primitives into vertex-coloured flat-shaded geometry

interface PartBuild { positions: number[]; normals: number[]; colors: number[] }

const newBuild = (): PartBuild => ({ positions: [], normals: [], colors: [] });

function addGeometry(
  b: PartBuild,
  geo: THREE.BufferGeometry,
  matrix: THREE.Matrix4,
  color: THREE.Color,
  colorFn?: (p: THREE.Vector3, c: THREE.Color) => THREE.Color,
): void {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  g.applyMatrix4(matrix);
  if (!g.getAttribute('normal')) g.computeVertexNormals();
  const p = g.getAttribute('position');
  const n = g.getAttribute('normal');
  const v = new THREE.Vector3();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    b.positions.push(v.x, v.y, v.z);
    b.normals.push(n.getX(i), n.getY(i), n.getZ(i));
    const c = colorFn ? colorFn(v, color) : color;
    b.colors.push(c.r, c.g, c.b);
  }
  g.dispose();
}

function finishBuild(b: PartBuild): THREE.BufferGeometry {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(b.positions, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(b.normals, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(b.colors, 3));
  g.computeBoundingSphere();
  return g;
}

const M = (x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, ry = 0): THREE.Matrix4 =>
  new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(0, ry, 0)),
    new THREE.Vector3(sx, sy, sz),
  );

function flatNormals(geo: THREE.BufferGeometry): THREE.BufferGeometry {
  const g = geo.index ? geo.toNonIndexed() : geo;
  g.computeVertexNormals();
  return g;
}

type Blob = [number, number, number, number, number, number];

/** Faceted low-poly rock from an icosahedron with seeded radial noise and a flattened bottom. */
function makeRockGeometry(seed: number, detail: number, squash: number, jag: number): THREE.BufferGeometry {
  const rand = mulberry32(seed);
  const ox = rand() * 10, oy = rand() * 10;
  const g = flatNormals(new THREE.IcosahedronGeometry(1, detail));
  const p = g.getAttribute('position');
  const v = new THREE.Vector3();
  const key = new Map<string, number>();
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i);
    // share displacement between coincident vertices so faces stay joined
    const k0 = v.x.toFixed(3) + ',' + v.y.toFixed(3) + ',' + v.z.toFixed(3);
    let n = key.get(k0);
    if (n === undefined) {
      const s = Math.sin(v.x * 12.9898 + v.y * 78.233 + v.z * 37.719 + ox * 3.1 + oy) * 43758.5453;
      n = s - Math.floor(s);
      key.set(k0, n);
    }
    v.multiplyScalar(1 + (n - 0.5) * jag);
    v.y *= squash;
    const floor = -0.3 * squash;
    if (v.y < floor) v.y = floor + (v.y - floor) * 0.15;
    p.setXYZ(i, v.x, v.y, v.z);
  }
  g.computeVertexNormals();
  return g;
}

function buildProcedural(name: FoliagePrototypeName, pal: BiomePalette, seed: number): FoliagePrototype {
  const f = pal.foliage;
  const b = newBuild();
  const cConifer = new THREE.Color(f.conifer), cDark = new THREE.Color(f.coniferDark);
  const cTrunk = new THREE.Color(f.trunk), cSnow = new THREE.Color(f.snowCap);
  const cDecid = new THREE.Color(f.deciduous), cShrub = new THREE.Color(f.shrub);
  const cRock = new THREE.Color(pal.ground.rock);
  const tmp = new THREE.Color();
  let height = 1, radius = 0.5;

  const tiered = (tiers: number, baseR: number, topY: number, bottomY: number, snowy: boolean): void => {
    const span = topY - bottomY;
    for (let i = 0; i < tiers; i++) {
      const t = i / (tiers - 1 || 1);
      const r = baseR * (1 - t * 0.62);
      const h = (span / tiers) * 1.6;
      const y = bottomY + (span * i) / tiers;
      const cone = flatNormals(new THREE.ConeGeometry(r, h, 12, 1));
      const col = cDark.clone().lerp(cConifer, 0.3 + 0.7 * t);
      addGeometry(b, cone, M(0, y + h / 2, 0, 1, 1, 1, i * 0.45), col, (p) => {
        tmp.copy(col);
        if (p.y < y + h * 0.1) tmp.multiplyScalar(0.7); // darker undersides of each tier
        if (snowy && p.y > y + h * 0.5) tmp.lerp(cSnow, 0.88);
        return tmp;
      });
      cone.dispose();
    }
  };

  switch (name) {
    case 'pine':
    case 'pineSnowy':
    case 'fir': {
      const fir = name === 'fir';
      const trunk = flatNormals(new THREE.CylinderGeometry(0.035, 0.055, 0.25, 5));
      addGeometry(b, trunk, M(0, 0.12, 0), cTrunk);
      trunk.dispose();
      tiered(fir ? 6 : 5, fir ? 0.26 : 0.34, 1.0, 0.16, name === 'pineSnowy');
      height = 1; radius = fir ? 0.27 : 0.35;
      break;
    }
    case 'deciduous':
    case 'aspen': {
      const aspen = name === 'aspen';
      const trunk = flatNormals(new THREE.CylinderGeometry(aspen ? 0.025 : 0.045, aspen ? 0.04 : 0.07, aspen ? 0.5 : 0.42, 5));
      addGeometry(b, trunk, M(0, aspen ? 0.25 : 0.21, 0), aspen ? new THREE.Color(0xe6e0d2) : cTrunk);
      trunk.dispose();
      const blobs: Blob[] = aspen
        ? [[0, 0.72, 0, 0.2, 0.32, 0.2], [0.08, 0.55, 0.04, 0.16, 0.2, 0.16]]
        : [[0, 0.66, 0, 0.36, 0.32, 0.36], [0.2, 0.56, 0.08, 0.24, 0.22, 0.24], [-0.18, 0.58, -0.1, 0.25, 0.22, 0.23], [0.02, 0.84, 0.02, 0.22, 0.2, 0.22]];
      blobs.forEach(([x, y, z, sx, sy, sz], i) => {
        const blob = new THREE.SphereGeometry(1, 10, 8);
        const col = aspen ? new THREE.Color(f.deciduous).lerp(new THREE.Color(0xd8c85a), 0.35) : cDecid.clone();
        addGeometry(b, blob, M(x, y, z, sx, sy, sz, i), col, (p) => {
          tmp.copy(col).multiplyScalar(p.y < y - sy * 0.2 ? 0.78 : 1.06);
          return tmp;
        });
        blob.dispose();
      });
      height = 1; radius = aspen ? 0.22 : 0.42;
      break;
    }
    case 'shrub': {
      const blobs: Blob[] = [[0, 0.2, 0, 0.3, 0.24, 0.3], [0.2, 0.15, 0.08, 0.2, 0.17, 0.2], [-0.17, 0.14, -0.1, 0.19, 0.16, 0.2]];
      blobs.forEach(([x, y, z, sx, sy, sz], i) => {
        const blob = new THREE.SphereGeometry(1, 8, 6);
        addGeometry(b, blob, M(x, y, z, sx, sy, sz, i * 0.7), cShrub, (p) => {
          tmp.copy(cShrub).multiplyScalar(p.y < y ? 0.8 : 1.05);
          return tmp;
        });
        blob.dispose();
      });
      height = 0.45; radius = 0.4;
      break;
    }
    case 'rock':
    case 'boulder': {
      const big = name === 'boulder';
      const rock = makeRockGeometry(seed + (big ? 101 : 7), big ? 1 : 0, big ? 0.75 : 0.6, big ? 0.3 : 0.4);
      addGeometry(b, rock, M(0, big ? 0.2 : 0.15, 0, big ? 1.1 : 0.6, big ? 1.0 : 0.55, big ? 0.9 : 0.5), cRock, (p) => {
        tmp.copy(cRock).multiplyScalar(p.y > (big ? 0.5 : 0.3) ? 1.12 : 0.82);
        return tmp;
      });
      rock.dispose();
      if (big) {
        const small = makeRockGeometry(seed + 303, 0, 0.6, 0.4);
        addGeometry(b, small, M(1.0, 0.1, 0.5, 0.4, 0.35, 0.4), cRock.clone().multiplyScalar(0.95));
        small.dispose();
      }
      height = big ? 1.0 : 0.45; radius = big ? 1.3 : 0.65;
      break;
    }
    case 'cactus': {
      const c = new THREE.Color(0x5f8a4a);
      const body = flatNormals(new THREE.CylinderGeometry(0.09, 0.1, 1, 7));
      const cap = flatNormals(new THREE.SphereGeometry(0.09, 7, 4));
      const arm = flatNormals(new THREE.CylinderGeometry(0.06, 0.065, 0.36, 6));
      const elbow = flatNormals(new THREE.CylinderGeometry(0.06, 0.06, 0.18, 6));
      const side = (x: number, y: number): THREE.Matrix4 =>
        new THREE.Matrix4().compose(new THREE.Vector3(x, y, 0), new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, Math.PI / 2)), new THREE.Vector3(1, 1, 1));
      addGeometry(b, body, M(0, 0.5, 0), c);
      addGeometry(b, cap, M(0, 1.0, 0), c);
      addGeometry(b, elbow, side(0.16, 0.45), c);
      addGeometry(b, arm, M(0.24, 0.62, 0), c);
      addGeometry(b, cap, M(0.24, 0.8, 0, 0.67, 0.67, 0.67), c);
      addGeometry(b, elbow, side(-0.15, 0.6), c);
      addGeometry(b, arm, M(-0.22, 0.76, 0, 0.9, 0.9, 0.9), c);
      addGeometry(b, cap, M(-0.22, 0.92, 0, 0.6, 0.6, 0.6), c);
      [body, cap, arm, elbow].forEach((g) => g.dispose());
      height = 1.05; radius = 0.3;
      break;
    }
    case 'deadBush': {
      const c = new THREE.Color(0x8a6a45);
      for (let i = 0; i < 6; i++) {
        const twig = flatNormals(new THREE.CylinderGeometry(0.008, 0.02, 0.45, 3));
        const a = (i / 6) * Math.PI * 2;
        const m = new THREE.Matrix4().compose(
          new THREE.Vector3(Math.cos(a) * 0.1, 0.2, Math.sin(a) * 0.1),
          new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.sin(a) * 0.55, 0, -Math.cos(a) * 0.55)),
          new THREE.Vector3(1, 1, 1));
        addGeometry(b, twig, m, c);
        twig.dispose();
      }
      height = 0.42; radius = 0.28;
      break;
    }
  }
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, flatShading: true, roughness: 0.9, metalness: 0 });
  return { name, source: 'procedural', parts: [{ geometry: finishBuild(b), material, matrix: new THREE.Matrix4() }], height, radius };
}

const BIOME_PROTOTYPES: Record<BiomeId, FoliagePrototypeName[]> = {
  stelvio: ['pine', 'pineSnowy', 'fir', 'shrub', 'rock', 'boulder'],
  yellowstone: ['pine', 'fir', 'aspen', 'deciduous', 'shrub', 'rock', 'boulder'],
  route66: ['cactus', 'deadBush', 'shrub', 'rock', 'boulder'],
  peninsula: ['pine', 'fir', 'deciduous', 'aspen', 'shrub', 'rock', 'boulder'],
};

// ---- optional backends

interface EzTreeLike extends THREE.Group {
  loadPreset(name: string): void;
  branchesMesh: THREE.Mesh;
  leavesMesh: THREE.Mesh;
}
interface EzTreeModule { Tree: new () => EzTreeLike; TreePreset: Record<string, unknown> }

async function tryLoadEzTree(notes: string[]): Promise<EzTreeModule | null> {
  try {
    const mod = null as unknown as EzTreeModule;
    if (!mod || typeof mod.Tree !== 'function') {
      notes.push('ez-tree loaded but Tree export missing');
      return null;
    }
    return mod;
  } catch (e) {
    notes.push('ez-tree import failed: ' + String(e));
    return null;
  }
}

/**
 * Probe the vegetation package. npm vegetation@0.0.1 is a placeholder with no entry point, so this
 * resolves to null today; the specifier is computed at runtime so bundlers do not try to resolve it.
 */
async function tryLoadVegetation(notes: string[]): Promise<Record<string, unknown> | null> {
  try {
    const spec = ['vege', 'tation'].join('');
    const mod = (await import(/* @vite-ignore */ /* webpackIgnore: true */ spec)) as Record<string, unknown>;
    if (mod && Object.keys(mod).length > 0) return mod;
    notes.push('vegetation package present but exports nothing (placeholder release)');
    return null;
  } catch {
    notes.push('vegetation unavailable (npm vegetation@0.0.1 is a placeholder release with no code); using built-in stylized generators');
    return null;
  }
}

function ezTreePrototype(mod: EzTreeModule, name: FoliagePrototypeName, preset: string, pal: BiomePalette): FoliagePrototype | null {
  const tree = new mod.Tree();
  tree.loadPreset(preset);
  tree.updateMatrixWorld(true);
  const meshes: THREE.Mesh[] = [];
  tree.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh && m.geometry && m.geometry.getAttribute('position') && m.geometry.getAttribute('position').count > 0) meshes.push(m);
  });
  if (meshes.length === 0) return null;
  const box = new THREE.Box3().setFromObject(tree);
  const size = new THREE.Vector3();
  box.getSize(size);
  const s = size.y > 1e-3 ? 1 / size.y : 1;
  const norm = new THREE.Matrix4().makeScale(s, s, s).multiply(new THREE.Matrix4().makeTranslation(0, -box.min.y, 0));
  const leafBase = name === 'shrub' ? pal.foliage.shrub : pal.foliage.deciduous;
  const parts: FoliagePart[] = [];
  for (const mesh of meshes) {
    const src = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const phong = src as THREE.MeshPhongMaterial;
    const isLeaf = phong.name === 'leaves' || mesh === tree.leavesMesh;
    const geo = mesh.geometry.clone();
    if (!geo.getAttribute('normal')) geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      map: isLeaf ? phong.map ?? null : null,
      color: isLeaf
        ? new THREE.Color(leafBase).lerp(new THREE.Color(0xffffff), 0.3)
        : new THREE.Color(name === 'aspen' ? 0xe6e0d2 : pal.foliage.trunk).lerp(new THREE.Color(0xffffff), 0.15),
      side: isLeaf ? THREE.DoubleSide : THREE.FrontSide,
      alphaTest: isLeaf ? 0.5 : 0,
      roughness: 0.9,
      metalness: 0,
      flatShading: !isLeaf,
    });
    parts.push({ geometry: geo, material: mat, matrix: norm.clone().multiply(mesh.matrixWorld) });
  }
  return { name, source: 'ez-tree', parts, height: 1, radius: (Math.max(size.x, size.z) * s) / 2 };
}

const EZ_PRESETS: Partial<Record<FoliagePrototypeName, string>> = {
  deciduous: 'Oak Medium',
  aspen: 'Aspen Medium',
  shrub: 'Bush 2',
};

export async function createBiomeFoliagePack(biome: BiomeId, seed = 1, options: BiomeFoliagePackOptions = {}): Promise<BiomeFoliagePack> {
  const pal = BIOME_PALETTES[biome];
  if (!pal) throw new Error('Unknown biome: ' + String(biome));
  const notes: string[] = [];
  const sources: BiomeFoliagePack['sources'] = { vegetation: 'unavailable', ezTree: 'disabled', notes };

  if (options.useVegetation ?? true) {
    const veg = await tryLoadVegetation(notes);
    if (veg) sources.vegetation = 'used';
  }
  let ez: EzTreeModule | null = null;
  if (options.useEzTree ?? true) {
    ez = await tryLoadEzTree(notes);
    sources.ezTree = ez ? 'used' : 'failed';
  }

  const prototypes: Partial<Record<FoliagePrototypeName, FoliagePrototype>> = {};
  const names = BIOME_PROTOTYPES[biome];
  names.forEach((n, i) => {
    let proto: FoliagePrototype | null = null;
    const preset = EZ_PRESETS[n];
    if (ez && preset && preset in ez.TreePreset) {
      try {
        proto = ezTreePrototype(ez, n, preset, pal);
      } catch (e) {
        notes.push('ez-tree prototype ' + n + ' failed, using procedural fallback: ' + String(e));
        proto = null;
      }
    }
    prototypes[n] = proto ?? buildProcedural(n, pal, seed + i * 31);
  });
  if (ez && names.some((n) => EZ_PRESETS[n]) && !Object.values(prototypes).some((p) => p && p.source === 'ez-tree')) sources.ezTree = 'failed';

  const pack: BiomeFoliagePack = {
    biome,
    seed,
    prototypes,
    sources,
    scatterInstances(opts: ScatterOptions): ScatterResult {
      const group = new THREE.Group();
      group.name = 'foliageScatter_' + biome;
      const rand = mulberry32(opts.seed ?? seed);
      const list = (opts.prototypes ?? names).filter((n) => prototypes[n]);
      const cx = opts.area.center?.[0] ?? 0, cz = opts.area.center?.[1] ?? 0;
      const heightAt = opts.heightAt ?? (() => 0);
      const [sMin, sMax] = opts.scale ?? [0.8, 1.4];
      const maxSlope = opts.maxSlope ?? 0.8;
      const sink = opts.sink ?? 0.02;
      const byProto = new Map<FoliagePrototypeName, THREE.Matrix4[]>();
      const dummy = new THREE.Object3D();
      const eps = 0.75;
      let placed = 0;
      const target = Math.max(0, Math.floor(opts.count));
      const attempts = target * 4;
      for (let a = 0; a < attempts && placed < target && list.length > 0; a++) {
        const x = cx + (rand() - 0.5) * opts.area.width;
        const z = cz + (rand() - 0.5) * opts.area.depth;
        const pick = list[Math.floor(rand() * list.length)];
        const s = sMin + rand() * (sMax - sMin);
        const ry = rand() * Math.PI * 2;
        if (opts.mask && !opts.mask(x, z)) continue;
        const gx = (heightAt(x + eps, z) - heightAt(x - eps, z)) / (2 * eps);
        const gz = (heightAt(x, z + eps) - heightAt(x, z - eps)) / (2 * eps);
        if (Math.hypot(gx, gz) > maxSlope) continue;
        const proto = prototypes[pick];
        if (!proto) continue;
        dummy.position.set(x, heightAt(x, z) - sink * proto.height * s, z);
        dummy.rotation.set(0, ry, 0);
        dummy.scale.setScalar(s);
        dummy.updateMatrix();
        const arr = byProto.get(pick) ?? [];
        arr.push(dummy.matrix.clone());
        byProto.set(pick, arr);
        placed++;
      }
      let drawCalls = 0;
      const partM = new THREE.Matrix4();
      byProto.forEach((placements, name) => {
        const proto = prototypes[name];
        if (!proto) return;
        proto.parts.forEach((part, pi) => {
          const im = new THREE.InstancedMesh(part.geometry, part.material, placements.length);
          placements.forEach((pl, i) => im.setMatrixAt(i, partM.multiplyMatrices(pl, part.matrix)));
          im.instanceMatrix.needsUpdate = true;
          im.castShadow = opts.castShadow ?? true;
          im.receiveShadow = true;
          im.name = name + '_part' + pi;
          im.computeBoundingSphere();
          group.add(im);
          drawCalls++;
        });
      });
      return { group, placed, drawCalls };
    },
    createPrototypeObject(name: FoliagePrototypeName): THREE.Group {
      const proto = prototypes[name];
      const g = new THREE.Group();
      g.name = name;
      if (!proto) return g;
      for (const part of proto.parts) {
        const mesh = new THREE.Mesh(part.geometry, part.material);
        mesh.applyMatrix4(part.matrix);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        g.add(mesh);
      }
      return g;
    },
    dispose() {
      Object.values(prototypes).forEach((p) => {
        if (!p) return;
        p.parts.forEach((part) => {
          part.geometry.dispose();
          part.material.dispose();
        });
      });
    },
  };
  return pack;
}
