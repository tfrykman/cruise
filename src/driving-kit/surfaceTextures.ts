import * as THREE from 'three';

/**
 * surfaceTextures.ts — procedural, seamless, stylized (Art of Rally-style) ground & road textures.
 *
 * Zero image files: every texel is generated from tileable noise into a DataTexture (or an
 * offscreen <canvas> when one is available and requested), so it works in any browser / Three.js app.
 *
 *   const set = createSurfaceTextureSet('asphalt_dry', { markings: 'yellow_dashed', repeat: [4, 40] });
 *   const road = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ ...set }));
 *
 * Conventions: U runs across the road, V along it (road markings are drawn along V).
 */

export type SurfaceKind =
  | 'asphalt_dry'
  | 'asphalt_wet'
  | 'gravel'
  | 'snow'
  | 'dirt'
  | 'desert_red'
  | 'meadow';

export const SURFACE_KINDS: readonly SurfaceKind[] = [
  'asphalt_dry', 'asphalt_wet', 'gravel', 'snow', 'dirt', 'desert_red', 'meadow',
];

export type RoadMarkings = 'none' | 'yellow_dashed' | 'white_dashed' | 'white_edges' | 'white_solid' | 'yellow_double';

export type BiomeId = 'stelvio' | 'yellowstone' | 'route66' | 'peninsula';

export interface BiomePalette {
  id: BiomeId;
  name: string;
  /** Sky gradient: horizon -> zenith (hex, sRGB). */
  sky: { horizon: number; zenith: number };
  fog: number;
  sun: number;
  /** Terrain colours. */
  ground: { base: number; accent: number; rock: number };
  road: SurfaceKind;
  shoulder: SurfaceKind;
  foliage: { conifer: number; coniferDark: number; deciduous: number; shrub: number; trunk: number; snowCap: number };
  grass: { base: number; tip: number };
  water: { shallow: number; deep: number; foam: number };
  snow: number;
}

export const BIOME_PALETTES: Record<BiomeId, BiomePalette> = {
  stelvio: {
    id: 'stelvio',
    name: 'Stelvio Pass (alpine)',
    sky: { horizon: 0xdfeaf2, zenith: 0x6fa8dc },
    fog: 0xd3e0ea,
    sun: 0xfff4e0,
    ground: { base: 0x7fae62, accent: 0xa8c77a, rock: 0x9a9a96 },
    road: 'asphalt_dry',
    shoulder: 'gravel',
    foliage: { conifer: 0x2f6b4a, coniferDark: 0x1f4d36, deciduous: 0x6aa04f, shrub: 0x4f7f45, trunk: 0x6b4a33, snowCap: 0xf4f7fb },
    grass: { base: 0x4e8a45, tip: 0xa6cf6a },
    water: { shallow: 0x7fd0cf, deep: 0x2a6f8f, foam: 0xf2fbfb },
    snow: 0xf2f5f8,
  },
  yellowstone: {
    id: 'yellowstone',
    name: 'Yellowstone (meadow & lodgepole forest)',
    sky: { horizon: 0xf3e6c8, zenith: 0x5f9fd6 },
    fog: 0xe6dcc2,
    sun: 0xfff1d0,
    ground: { base: 0xb9b062, accent: 0xd8c77a, rock: 0xa89a86 },
    road: 'asphalt_dry',
    shoulder: 'dirt',
    foliage: { conifer: 0x3d6b3a, coniferDark: 0x274a2b, deciduous: 0x9fb24e, shrub: 0x8a9a48, trunk: 0x7a5638, snowCap: 0xeef2f4 },
    grass: { base: 0x8a8f3e, tip: 0xd9c96a },
    water: { shallow: 0x6fd3c8, deep: 0x1f5f86, foam: 0xf4fbf8 },
    snow: 0xeef1f3,
  },
  route66: {
    id: 'route66',
    name: 'Route 66 (red-rock desert)',
    sky: { horizon: 0xf8cfa0, zenith: 0x4f93cf },
    fog: 0xf0c9a4,
    sun: 0xffe2b0,
    ground: { base: 0xc4623c, accent: 0xe08a55, rock: 0xa8452f },
    road: 'asphalt_dry',
    shoulder: 'desert_red',
    foliage: { conifer: 0x4f6b3c, coniferDark: 0x364d2c, deciduous: 0x7f8c45, shrub: 0x8c8448, trunk: 0x7a4b32, snowCap: 0xf4f4f0 },
    grass: { base: 0xa07a3e, tip: 0xd6b46a },
    water: { shallow: 0x6cc4b8, deep: 0x2b6c86, foam: 0xfbf6ec },
    snow: 0xf4f1ec,
  },
  peninsula: {
    id: 'peninsula',
    name: 'Peninsula State Park (Door County)',
    sky: { horizon: 0xf0c49a, zenith: 0x8eafc8 },
    fog: 0xe4c4a0,
    sun: 0xffc48a,
    ground: { base: 0x8d9470, accent: 0xa3a67c, rock: 0x9a8f7c },
    road: 'asphalt_dry',
    shoulder: 'gravel',
    foliage: { conifer: 0x3f5a45, coniferDark: 0x2a3c32, deciduous: 0xc46a3a, shrub: 0x8d7a4e, trunk: 0xd8cbb6, snowCap: 0xf3f7fb },
    grass: { base: 0x6f7d52, tip: 0xa3ad72 },
    water: { shallow: 0x6ec9c8, deep: 0x1e5f86, foam: 0xf3fbfb },
    snow: 0xf2f6f8,
  },
};

export interface SurfaceTextureOptions {
  /** Texture resolution (power of two recommended). Default 256. */
  size?: number;
  /** Deterministic seed. Default 1. */
  seed?: number;
  /** Road markings (asphalt only). Default 'none'. */
  markings?: RoadMarkings;
  /** Optional palette tint / override for the base colour (hex). */
  tint?: number;
  /** texture.repeat for all maps. Default [1, 1]. */
  repeat?: [number, number];
  /** Anisotropy for all maps. Default 4. */
  anisotropy?: number;
  /** 'data' (default, works headless) or 'canvas' (draws into an offscreen <canvas> when available). */
  backend?: 'data' | 'canvas';
}

export interface SurfaceTextureSet {
  kind: SurfaceKind;
  map: THREE.Texture;
  roughnessMap: THREE.Texture;
  bumpMap: THREE.Texture;
  /** Suggested material params for the surface. */
  roughness: number;
  metalness: number;
  bumpScale: number;
  /** Dispose all three textures. */
  dispose(): void;
}

// ----------------------------------------------------------------------------- deterministic RNG / tileable noise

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

function hash2(ix: number, iy: number, seed: number): number {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const wrap = (i: number, p: number): number => ((i % p) + p) % p;
const fade = (t: number): number => t * t * t * (t * (t * 6 - 15) + 10);
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const smoothstep = (e0: number, e1: number, x: number): number => {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
};

/** Tileable value noise. u,v in [0,1); px,py = integer lattice periods. Returns [0,1]. */
function vnoise(u: number, v: number, px: number, py: number, seed: number): number {
  const x = u * px, y = v * py;
  const ix = Math.floor(x), iy = Math.floor(y);
  const fx = fade(x - ix), fy = fade(y - iy);
  const a = hash2(wrap(ix, px), wrap(iy, py), seed);
  const b = hash2(wrap(ix + 1, px), wrap(iy, py), seed);
  const c = hash2(wrap(ix, px), wrap(iy + 1, py), seed);
  const d = hash2(wrap(ix + 1, px), wrap(iy + 1, py), seed);
  return lerp(lerp(a, b, fx), lerp(c, d, fx), fy);
}

/** Tileable fbm (periods double each octave). */
function fbm(u: number, v: number, px: number, py: number, seed: number, octaves = 4): number {
  let sum = 0, amp = 0.5, norm = 0, x = px, y = py;
  for (let o = 0; o < octaves; o++) {
    sum += amp * vnoise(u, v, x, y, seed + o * 101);
    norm += amp;
    amp *= 0.5;
    x *= 2; y *= 2;
  }
  return sum / norm;
}

interface CellHit { f1: number; f2: number; id: number; cx: number; cy: number }

/** Tileable Worley (cellular) noise on a px * py lattice; distances in cell units. */
function worley(u: number, v: number, px: number, py: number, seed: number): CellHit {
  const x = u * px, y = v * py;
  const ix = Math.floor(x), iy = Math.floor(y);
  let f1 = 9, f2 = 9, id = 0, cx = 0, cy = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const gx = ix + ox, gy = iy + oy;
      const wx = wrap(gx, px), wy = wrap(gy, py);
      const jx = gx + 0.15 + 0.7 * hash2(wx, wy, seed);
      const jy = gy + 0.15 + 0.7 * hash2(wx, wy, seed + 7919);
      const dx = jx - x, dy = jy - y;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < f1) { f2 = f1; f1 = d; id = hash2(wx, wy, seed + 31337); cx = jx; cy = jy; }
      else if (d < f2) f2 = d;
    }
  }
  return { f1, f2, id, cx, cy };
}

// ----------------------------------------------------------------------------- colour helpers (sRGB bytes)

type RGB = [number, number, number];

function hexToRgb(hex: number): RGB {
  return [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
}
function mixRgb(a: RGB, b: RGB, t: number): RGB {
  return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}
function scaleRgb(a: RGB, s: number): RGB {
  return [a[0] * s, a[1] * s, a[2] * s];
}

interface Pixel { albedo: RGB; rough: number; height: number }

// ----------------------------------------------------------------------------- per-surface shading

interface SurfaceShader {
  base: number;
  roughness: number;
  metalness: number;
  bumpScale: number;
  shade(u: number, v: number, seed: number, base: RGB, markings: RoadMarkings): Pixel;
}

function grain(u: number, v: number, seed: number, size: number): number {
  // high-frequency tileable speckle (period close to texel grid -> "grain")
  return hash2(Math.floor(u * size), Math.floor(v * size), seed);
}

function roadMarkings(u: number, v: number, m: RoadMarkings): number {
  // returns paint coverage 0..1
  const edge = 0.012;
  switch (m) {
    case 'yellow_dashed': {
      const inLine = Math.abs(u - 0.5) < 0.012;
      const dash = (v * 4) % 1 < 0.55; // 4 dashes per tile, seamless
      return inLine && dash ? 1 - smoothstep(0.009, 0.012 + edge * 0.3, Math.abs(u - 0.5)) : 0;
    }
    case 'white_dashed': {
      const inLine = Math.abs(u - 0.5) < 0.01;
      const dash = (v * 4) % 1 < 0.5;
      return inLine && dash ? 1 - smoothstep(0.007, 0.011, Math.abs(u - 0.5)) : 0;
    }
    case 'white_solid':
      return 1 - smoothstep(0.008, 0.012, Math.abs(u - 0.5));
    case 'yellow_double': {
      const d = Math.min(Math.abs(u - 0.488), Math.abs(u - 0.512));
      return 1 - smoothstep(0.004, 0.007, d);
    }
    case 'white_edges': {
      const d = Math.min(Math.abs(u - 0.06), Math.abs(u - 0.94));
      return 1 - smoothstep(0.008, 0.012, d);
    }
    default:
      return 0;
  }
}

const PAINT_YELLOW: RGB = [222, 184, 62];
const PAINT_WHITE: RGB = [226, 226, 218];

function asphalt(wet: boolean): SurfaceShader {
  return {
    base: wet ? 0x3a3f47 : 0x55585e,
    roughness: wet ? 0.38 : 0.92,
    metalness: 0,
    bumpScale: wet ? 0.015 : 0.03,
    shade(u, v, seed, base, markings) {
      const g = grain(u, v, seed + 5, 256);
      const fine = fbm(u, v, 32, 32, seed + 11, 3);
      const broad = fbm(u, v, 4, 4, seed + 23, 3);
      let col = scaleRgb(base, 0.9 + 0.12 * fine + 0.08 * (g - 0.5) + 0.08 * (broad - 0.5));
      // subtle tar seams: thin dark winding lines
      const seamN = fbm(u, v, 6, 6, seed + 41, 3);
      const seam = 1 - smoothstep(0.0, 0.018, Math.abs(seamN - 0.5));
      col = mixRgb(col, scaleRgb(col, 0.72), seam * 0.8);
      // faint wheel-wear lanes (slightly lighter strips)
      const lane = Math.exp(-Math.pow((u - 0.27) / 0.07, 2)) + Math.exp(-Math.pow((u - 0.73) / 0.07, 2));
      col = scaleRgb(col, 1 + 0.05 * lane);
      let rough = wet ? 0.42 : 0.9;
      rough += (fine - 0.5) * 0.08 + (g - 0.5) * 0.05;
      let height = fine * 0.6 + g * 0.4 - seam * 0.3;
      if (wet) {
        // puddles: broad low areas become darker, glossy mirrors of sky
        const pud = fbm(u, v, 3, 3, seed + 77, 4);
        const puddle = smoothstep(0.52, 0.64, pud);
        col = mixRgb(col, scaleRgb(col, 0.7), puddle);
        col = mixRgb(col, [70, 86, 104], puddle * 0.25);
        rough = lerp(rough, 0.08, puddle);
        height = lerp(height, 0.5, puddle);
        // damp sheen overall
        rough = lerp(rough, rough * 0.8, 0.5);
      }
      const centerPaint = roadMarkings(u, v, markings);
      const edgePaint = markings === 'yellow_double' ? roadMarkings(u, v, 'white_edges') : 0;
      let paint = Math.max(centerPaint, edgePaint);
      if (paint > 0) {
        const yellow = centerPaint >= edgePaint && (markings === 'yellow_dashed' || markings === 'yellow_double');
        const wear = 0.75 + 0.25 * fine; // worn, slightly patchy vintage paint
        const pc = scaleRgb(yellow ? PAINT_YELLOW : PAINT_WHITE, wear * (wet ? 0.85 : 1));
        col = mixRgb(col, pc, paint * 0.92);
        rough = lerp(rough, wet ? 0.3 : 0.75, paint);
        height += paint * 0.1;
      }
      return { albedo: col, rough: clamp01(rough), height };
    },
  };
}

const SURFACES: Record<SurfaceKind, SurfaceShader> = {
  asphalt_dry: asphalt(false),
  asphalt_wet: asphalt(true),
  gravel: {
    base: 0xb39a78,
    roughness: 0.95,
    metalness: 0,
    bumpScale: 0.08,
    shade(u, v, seed, base) {
      const peb = worley(u, v, 28, 28, seed + 3);
      const small = worley(u, v, 64, 64, seed + 9);
      const dome = 1 - smoothstep(0.15, 0.55, peb.f1);
      const tone = 0.78 + 0.4 * peb.id;
      let col = scaleRgb(base, tone * (0.82 + 0.25 * dome));
      // grey / warm pebble variety
      col = mixRgb(col, mixRgb(col, [150, 146, 138], 0.6), smoothstep(0.7, 0.95, peb.id));
      const gap = smoothstep(0.0, 0.08, peb.f2 - peb.f1);
      col = scaleRgb(col, 0.72 + 0.28 * gap); // darker crevices between pebbles
      const micro = 1 - smoothstep(0.2, 0.6, small.f1);
      col = scaleRgb(col, 0.95 + 0.08 * micro);
      // two soft wheel ruts running along V
      const rut = Math.exp(-Math.pow((u - 0.3) / 0.06, 2)) + Math.exp(-Math.pow((u - 0.7) / 0.06, 2));
      const rutWobble = 0.8 + 0.2 * fbm(u, v, 4, 8, seed + 55, 2);
      col = scaleRgb(col, 1 - 0.12 * rut * rutWobble);
      const height = dome * 0.8 + micro * 0.2 - rut * 0.25;
      return { albedo: col, rough: clamp01(0.93 + 0.05 * (peb.id - 0.5)), height };
    },
  },
  snow: {
    base: 0xeef2f7,
    roughness: 0.6,
    metalness: 0,
    bumpScale: 0.035,
    shade(u, v, seed, base) {
      // wind-drift ripples: stretched, slightly wavy bands along U, drifting along V
      const warp = fbm(u, v, 3, 3, seed + 17, 3) - 0.5;
      const ripple = 0.5 + 0.5 * Math.sin((v * 14 + warp * 2.2 + 0.35 * Math.sin(u * Math.PI * 2 * 2)) * Math.PI * 2);
      const soft = fbm(u, v, 4, 4, seed + 29, 3);
      let col = scaleRgb(base, 0.95 + 0.05 * soft);
      // ripple troughs pick up a cool blue shadow tint (stylized)
      const trough = 1 - smoothstep(0.25, 0.75, ripple);
      col = mixRgb(col, [196, 212, 234], trough * 0.55);
      col = mixRgb(col, [255, 255, 255], smoothstep(0.7, 1, ripple) * 0.5);
      // sparkle: sparse bright flecks with low roughness
      const sp = grain(u, v, seed + 91, 256);
      const sparkle = sp > 0.985 ? 1 : 0;
      col = mixRgb(col, [255, 255, 255], sparkle);
      const rough = clamp01(0.62 + 0.12 * trough - 0.45 * sparkle + (soft - 0.5) * 0.06);
      return { albedo: col, rough, height: ripple * 0.7 + soft * 0.3 };
    },
  },
  dirt: {
    base: 0x9a7049,
    roughness: 0.97,
    metalness: 0,
    bumpScale: 0.05,
    shade(u, v, seed, base) {
      const broad = fbm(u, v, 4, 4, seed + 7, 4);
      const fine = fbm(u, v, 24, 24, seed + 13, 3);
      const stones = worley(u, v, 40, 40, seed + 21);
      let col = mixRgb(scaleRgb(base, 0.86), scaleRgb(base, 1.12), broad);
      col = scaleRgb(col, 0.94 + 0.12 * fine);
      const stone = (1 - smoothstep(0.1, 0.4, stones.f1)) * smoothstep(0.55, 0.8, stones.id);
      col = mixRgb(col, [168, 156, 140], stone * 0.8);
      // faint trail ruts
      const rut = Math.exp(-Math.pow((u - 0.32) / 0.07, 2)) + Math.exp(-Math.pow((u - 0.68) / 0.07, 2));
      col = scaleRgb(col, 1 - 0.1 * rut);
      return { albedo: col, rough: 0.97, height: broad * 0.5 + fine * 0.3 + stone * 0.4 - rut * 0.2 };
    },
  },
  desert_red: {
    base: 0xc4623c,
    roughness: 0.96,
    metalness: 0,
    bumpScale: 0.045,
    shade(u, v, seed, base) {
      // wind ripples in sand, diagonal-ish, warped
      const warp = fbm(u, v, 3, 6, seed + 31, 3) - 0.5;
      const ripple = 0.5 + 0.5 * Math.sin((v * 22 + u * 3 + warp * 3) * Math.PI * 2);
      const broad = fbm(u, v, 3, 3, seed + 37, 4);
      const grit = grain(u, v, seed + 43, 256);
      let col = mixRgb(scaleRgb(base, 0.85), mixRgb(base, [232, 150, 96], 0.6), broad);
      col = scaleRgb(col, 0.94 + 0.1 * ripple + 0.06 * (grit - 0.5));
      // sun-baked darker scrub-earth patches & small stones
      const baked = smoothstep(0.58, 0.72, fbm(u, v, 5, 5, seed + 47, 3));
      col = mixRgb(col, scaleRgb(base, 0.7), baked * 0.6);
      const st = worley(u, v, 36, 36, seed + 53);
      const stone = (1 - smoothstep(0.1, 0.35, st.f1)) * smoothstep(0.75, 0.9, st.id);
      col = mixRgb(col, [120, 70, 58], stone * 0.7);
      return { albedo: col, rough: 0.96, height: ripple * 0.5 + broad * 0.3 + stone * 0.3 };
    },
  },
  meadow: {
    base: 0x7fae62,
    roughness: 0.95,
    metalness: 0,
    bumpScale: 0.03,
    shade(u, v, seed, base) {
      const patch = fbm(u, v, 3, 3, seed + 61, 4);
      const tuft = worley(u, v, 18, 18, seed + 67);
      const blades = fbm(u, v, 48, 16, seed + 71, 2); // stretched -> little blade strokes
      let col = mixRgb(scaleRgb(base, 0.88), mixRgb(base, [190, 210, 120], 0.45), smoothstep(0.35, 0.7, patch));
      const tuftShade = 1 - smoothstep(0.2, 0.7, tuft.f1);
      col = scaleRgb(col, 0.93 + 0.12 * tuftShade * (0.6 + 0.4 * tuft.id));
      col = scaleRgb(col, 0.95 + 0.1 * blades);
      // occasional tiny wildflower specks (pale yellow / white)
      const fl = grain(u, v, seed + 83, 128);
      if (fl > 0.9965) col = mixRgb(col, fl > 0.9985 ? [246, 244, 226] : [240, 214, 96], 0.85);
      return { albedo: col, rough: 0.95, height: tuftShade * 0.6 + blades * 0.4 };
    },
  },
};

// ----------------------------------------------------------------------------- texture creation

function makeTexture(data: Uint8Array, size: number, srgb: boolean, opts: SurfaceTextureOptions): THREE.Texture {
  let tex: THREE.Texture;
  const wantCanvas = opts.backend === 'canvas' && typeof document !== 'undefined';
  if (wantCanvas) {
    const canvas = document.createElement('canvas');
    canvas.width = size; canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      img.data.set(data);
      ctx.putImageData(img, 0, 0);
      tex = new THREE.CanvasTexture(canvas);
    } else {
      tex = new THREE.DataTexture(data as unknown as BufferSource, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    }
  } else {
    tex = new THREE.DataTexture(data as unknown as BufferSource, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  }
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = opts.anisotropy ?? 4;
  const rep = opts.repeat ?? [1, 1];
  tex.repeat.set(rep[0], rep[1]);
  tex.needsUpdate = true;
  return tex;
}

const cache = new Map<string, SurfaceTextureSet>();

/**
 * Generate a stylized seamless PBR texture set for a surface. Results are cached per option set;
 * call set.dispose() (which also evicts it from the cache) when done.
 */
export function createSurfaceTextureSet(kind: SurfaceKind, options: SurfaceTextureOptions = {}): SurfaceTextureSet {
  const shader = SURFACES[kind];
  if (!shader) throw new Error('Unknown surface kind: ' + String(kind));
  const size = Math.max(16, Math.min(2048, Math.floor(options.size ?? 256)));
  const seed = (options.seed ?? 1) >>> 0;
  const markings: RoadMarkings = kind === 'asphalt_dry' || kind === 'asphalt_wet' ? options.markings ?? 'none' : 'none';
  const key = JSON.stringify([kind, size, seed, markings, options.tint ?? null, options.repeat ?? null, options.anisotropy ?? null, options.backend ?? 'data']);
  const hit = cache.get(key);
  if (hit) return hit;

  const base = hexToRgb(options.tint ?? shader.base);
  const albedo = new Uint8Array(size * size * 4);
  const rough = new Uint8Array(size * size * 4);
  const bump = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const p = shader.shade(u, v, seed, base, markings);
      const i = (y * size + x) * 4;
      albedo[i] = Math.round(Math.max(0, Math.min(255, p.albedo[0])));
      albedo[i + 1] = Math.round(Math.max(0, Math.min(255, p.albedo[1])));
      albedo[i + 2] = Math.round(Math.max(0, Math.min(255, p.albedo[2])));
      albedo[i + 3] = 255;
      const r = Math.round(clamp01(p.rough) * 255);
      rough[i] = r; rough[i + 1] = r; rough[i + 2] = r; rough[i + 3] = 255;
      const h = Math.round(clamp01(p.height) * 255);
      bump[i] = h; bump[i + 1] = h; bump[i + 2] = h; bump[i + 3] = 255;
    }
  }
  const map = makeTexture(albedo, size, true, options);
  const roughnessMap = makeTexture(rough, size, false, options);
  const bumpMap = makeTexture(bump, size, false, options);
  map.name = kind + '_albedo';
  roughnessMap.name = kind + '_roughness';
  bumpMap.name = kind + '_bump';
  const set: SurfaceTextureSet = {
    kind, map, roughnessMap, bumpMap,
    roughness: 1, // roughness comes from the map (values already authored per surface)
    metalness: shader.metalness,
    bumpScale: shader.bumpScale,
    dispose() {
      map.dispose(); roughnessMap.dispose(); bumpMap.dispose();
      cache.delete(key);
    },
  };
  cache.set(key, set);
  return set;
}

/** Convenience: MeshStandardMaterial using a surface texture set. */
export function createSurfaceMaterial(kind: SurfaceKind, options: SurfaceTextureOptions = {}, extra: THREE.MeshStandardMaterialParameters = {}): THREE.MeshStandardMaterial {
  const set = createSurfaceTextureSet(kind, options);
  return new THREE.MeshStandardMaterial({
    map: set.map,
    roughnessMap: set.roughnessMap,
    bumpMap: set.bumpMap,
    bumpScale: set.bumpScale,
    roughness: set.roughness,
    metalness: set.metalness,
    ...extra,
  });
}

/** Default ground / shoulder / road surfaces for a biome, with palette tints applied. */
export function createBiomeSurfaceSets(biome: BiomeId, options: SurfaceTextureOptions = {}): {
  ground: SurfaceTextureSet; road: SurfaceTextureSet; shoulder: SurfaceTextureSet; snow: SurfaceTextureSet;
} {
  const p = BIOME_PALETTES[biome];
  const groundKind: SurfaceKind = biome === 'route66' ? 'desert_red' : 'meadow';
  return {
    ground: createSurfaceTextureSet(groundKind, { tint: p.ground.base, ...options }),
    road: createSurfaceTextureSet(p.road, { markings: biome === 'route66' ? 'yellow_dashed' : 'white_dashed', ...options }),
    shoulder: createSurfaceTextureSet(p.shoulder, { ...options }),
    snow: createSurfaceTextureSet('snow', { tint: p.snow, ...options }),
  };
}
