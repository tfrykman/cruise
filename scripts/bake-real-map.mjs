#!/usr/bin/env node
/**
 * bake-real-map.mjs — offline baker for 1:1 real-world driving maps.
 *
 * Sources (free / open):
 *   - OpenStreetMap via the Overpass API (roads, trails, water, forests, buildings)  © OpenStreetMap contributors, ODbL
 *   - AWS Terrain Tiles (Terrarium PNG, elevation = R*256 + G + B/256 - 32768)
 *
 * Usage:
 *   node bake-real-map.mjs --preset <peninsula|stelvio|yellowstone|route66> --out <dir>
 *        [--chunk-size 500] [--height-spacing 10] [--zoom 14] [--dry-run] [--sample-tiny]
 *        [--bbox south,west,north,east] [--cache <dir>] [--overpass <url>]
 *
 *   --dry-run      Print the bake plan (bbox, size, chunk grid, tile counts) without any network access.
 *   --sample-tiny  Bake only a ~300 m x 300 m box at the preset centre (end-to-end pipeline check).
 *
 * Output:
 *   <out>/manifest.json          map metadata, projection, chunk grid, attribution
 *   <out>/chunks/c<cx>_<cz>.json one streaming chunk: heightgrid + roads/trails/water/forests/buildings
 *                                 clipped to the chunk (+ margin), in local metres.
 *
 * Local coordinates: x = metres east of bbox centre, z = metres south of bbox centre (north = -z), y = metres elevation.
 * PNG decoding: uses sharp if resolvable, otherwise a built-in pure-Node PNG decoder (zlib).
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

// ------------------------------------------------------------------ presets
// bbox = [south, west, north, east] in degrees.
export const PRESETS = {
  peninsula: {
    name: 'Peninsula State Park, Door County, WI (free-roam)',
    bbox: [45.1370, -87.2470, 45.2260, -87.1730],
    bikeTrailsAsRally: true,
    notes: 'Skyline Rd, Shore Rd, Nicolet Bay, Eagle Tower; bike trails (Sunset Bike Trail etc.) become rally_gravel.',
  },
  stelvio: {
    name: 'Stelvio Pass, Italy (48 hairpins)',
    bbox: [46.4900, 10.3900, 46.5700, 10.5200],
    notes: 'Passo dello Stelvio between Trafoi/Prad side and Bormio side.',
  },
  yellowstone: {
    name: 'Yellowstone Grand Loop scenic section, WY',
    bbox: [44.5500, -110.8700, 44.7600, -110.4700],
    notes: 'Grand Loop: Canyon Village - Hayden Valley - Fishing Bridge - Lake / West Thumb scenic section.',
  },
  route66: {
    name: 'Oatman / Sitgreaves Pass historic Route 66, AZ',
    bbox: [35.0000, -114.4500, 35.0800, -114.2800],
    notes: 'Historic Route 66 through Oatman and the winding Sitgreaves Pass.',
  },
};

const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
];
const TERRARIUM = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
const USER_AGENT = 'gamedev-tools-bake-real-map/1.0 (offline map baker)';

// ------------------------------------------------------------------ args
function parseArgs(argv) {
  const a = { chunkSize: 500, heightSpacing: 10, zoom: 14, dryRun: false, sampleTiny: false, cache: null };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) throw new Error('missing value for ' + k); return v; };
    if (k === '--preset') a.preset = next();
    else if (k === '--out') a.out = next();
    else if (k === '--chunk-size') a.chunkSize = Number(next());
    else if (k === '--height-spacing') a.heightSpacing = Number(next());
    else if (k === '--zoom') a.zoom = Number(next());
    else if (k === '--bbox') a.bbox = next().split(',').map(Number);
    else if (k === '--cache') a.cache = next();
    else if (k === '--overpass') a.overpass = next();
    else if (k === '--dry-run') a.dryRun = true;
    else if (k === '--sample-tiny') a.sampleTiny = true;
    else if (k === '--help' || k === '-h') a.help = true;
    else throw new Error('unknown argument: ' + k);
  }
  return a;
}

// ------------------------------------------------------------------ geo helpers
const EARTH_R = 6378137;
const lon2tileX = (lon, z) => ((lon + 180) / 360) * 2 ** z;
const lat2tileY = (lat, z) => {
  const r = (lat * Math.PI) / 180;
  return ((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * 2 ** z;
};

function makeProjection(bbox) {
  const lat0 = (bbox[0] + bbox[2]) / 2;
  const lon0 = (bbox[1] + bbox[3]) / 2;
  const mPerDegLat = (Math.PI / 180) * EARTH_R;
  const mPerDegLon = mPerDegLat * Math.cos((lat0 * Math.PI) / 180);
  return {
    lat0, lon0,
    toLocal: (lat, lon) => [(lon - lon0) * mPerDegLon, -(lat - lat0) * mPerDegLat],
    toLatLon: (x, z) => [lat0 - z / mPerDegLat, lon0 + x / mPerDegLon],
  };
}

function bboxAround(lat, lon, halfMetres) {
  const mPerDegLat = (Math.PI / 180) * EARTH_R;
  const dLat = halfMetres / mPerDegLat;
  const dLon = halfMetres / (mPerDegLat * Math.cos((lat * Math.PI) / 180));
  return [lat - dLat, lon - dLon, lat + dLat, lon + dLon];
}

// ------------------------------------------------------------------ PNG decoding
function decodePngPure(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== sig[i]) throw new Error('not a PNG');
  let off = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  let palette = null, trns = null;
  const idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0); height = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9]; interlace = data[12];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  if (bitDepth !== 8) throw new Error('unsupported PNG bit depth ' + bitDepth);
  if (interlace !== 0) throw new Error('interlaced PNG not supported');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) throw new Error('unsupported PNG color type ' + colorType);
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(height * stride);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const row = y * stride, prev = (y - 1) * stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[p + x];
      const a = x >= channels ? out[row + x - channels] : 0;
      const b = y > 0 ? out[prev + x] : 0;
      const c = x >= channels && y > 0 ? out[prev + x - channels] : 0;
      let val;
      switch (filter) {
        case 0: val = v; break;
        case 1: val = v + a; break;
        case 2: val = v + b; break;
        case 3: val = v + ((a + b) >> 1); break;
        case 4: {
          const pp = a + b - c;
          const pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
          val = v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
          break;
        }
        default: throw new Error('bad PNG filter ' + filter);
      }
      out[row + x] = val & 0xff;
    }
    p += stride;
  }
  // normalize to RGB
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, n = width * height; i < n; i++) {
    if (colorType === 2 || colorType === 6) {
      rgb[i * 3] = out[i * channels]; rgb[i * 3 + 1] = out[i * channels + 1]; rgb[i * 3 + 2] = out[i * channels + 2];
    } else if (colorType === 3 && palette) {
      const idx = out[i];
      rgb[i * 3] = palette[idx * 3]; rgb[i * 3 + 1] = palette[idx * 3 + 1]; rgb[i * 3 + 2] = palette[idx * 3 + 2];
    } else {
      rgb[i * 3] = rgb[i * 3 + 1] = rgb[i * 3 + 2] = out[i * channels];
    }
  }
  void trns;
  return { width, height, rgb };
}

async function makePngDecoder() {
  try {
    const req = createRequire(import.meta.url);
    const sharp = req('sharp');
    return {
      name: 'sharp',
      decode: async (buf) => {
        const { data, info } = await sharp(buf).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
        if (info.channels !== 3) throw new Error('unexpected channel count ' + info.channels);
        return { width: info.width, height: info.height, rgb: new Uint8Array(data.buffer, data.byteOffset, data.length) };
      },
    };
  } catch {
    return { name: 'pure-node', decode: async (buf) => decodePngPure(buf) };
  }
}

// ------------------------------------------------------------------ fetching
async function fetchWithRetry(url, init = {}, tries = 5) {
  let lastErr;
  for (let t = 0; t < tries; t++) {
    try {
      const res = await fetch(url, { ...init, headers: { 'User-Agent': USER_AGENT, ...(init.headers || {}) }, signal: AbortSignal.timeout(120000) });
      if (res.ok) return res;
      lastErr = new Error('HTTP ' + res.status + ' for ' + url);
      if (res.status === 404) throw lastErr;
    } catch (e) {
      lastErr = e;
      if (String(e.message).includes('404')) throw e;
    }
    await new Promise((r) => setTimeout(r, 1000 * 2 ** t));
  }
  throw lastErr;
}

class Elevation {
  constructor(zoom, decoder, cacheDir) { this.zoom = zoom; this.decoder = decoder; this.cacheDir = cacheDir; this.tiles = new Map(); this.downloaded = 0; }
  key(tx, ty) { return this.zoom + '/' + tx + '/' + ty; }
  async loadTile(tx, ty) {
    const k = this.key(tx, ty);
    if (this.tiles.has(k)) return this.tiles.get(k);
    const promise = (async () => {
      let buf = null;
      const cacheFile = this.cacheDir ? path.join(this.cacheDir, this.zoom + '_' + tx + '_' + ty + '.png') : null;
      if (cacheFile && fs.existsSync(cacheFile)) buf = fs.readFileSync(cacheFile);
      else {
        const res = await fetchWithRetry(TERRARIUM + '/' + this.zoom + '/' + tx + '/' + ty + '.png');
        buf = Buffer.from(await res.arrayBuffer());
        this.downloaded++;
        if (cacheFile) { fs.mkdirSync(this.cacheDir, { recursive: true }); fs.writeFileSync(cacheFile, buf); }
      }
      const img = await this.decoder.decode(buf);
      const h = new Float32Array(img.width * img.height);
      for (let i = 0; i < h.length; i++) h[i] = img.rgb[i * 3] * 256 + img.rgb[i * 3 + 1] + img.rgb[i * 3 + 2] / 256 - 32768;
      return { w: img.width, h: img.height, data: h };
    })();
    this.tiles.set(k, promise);
    return promise;
  }
  async pixel(gx, gy) {
    const tx = Math.floor(gx / 256), ty = Math.floor(gy / 256);
    const t = await this.loadTile(tx, ty);
    const px = Math.min(t.w - 1, Math.max(0, Math.floor(gx - tx * 256)));
    const py = Math.min(t.h - 1, Math.max(0, Math.floor(gy - ty * 256)));
    return t.data[py * t.w + px];
  }
  /** Bilinear elevation sample at lat/lon. */
  async sample(lat, lon) {
    const gx = lon2tileX(lon, this.zoom) * 256 - 0.5;
    const gy = lat2tileY(lat, this.zoom) * 256 - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy);
    const fx = gx - x0, fy = gy - y0;
    const [h00, h10, h01, h11] = await Promise.all([this.pixel(x0, y0), this.pixel(x0 + 1, y0), this.pixel(x0, y0 + 1), this.pixel(x0 + 1, y0 + 1)]);
    return (h00 * (1 - fx) + h10 * fx) * (1 - fy) + (h01 * (1 - fx) + h11 * fx) * fy;
  }
}

function tileRange(bbox, zoom) {
  const x0 = Math.floor(lon2tileX(bbox[1], zoom)), x1 = Math.floor(lon2tileX(bbox[3], zoom));
  const y0 = Math.floor(lat2tileY(bbox[2], zoom)), y1 = Math.floor(lat2tileY(bbox[0], zoom));
  return { x0, x1, y0, y1, count: (x1 - x0 + 1) * (y1 - y0 + 1) };
}

async function fetchOverpass(bbox, endpoints) {
  const b = bbox.map((v) => v.toFixed(6)).join(',');
  const q = '[out:json][timeout:180];(' +
    'way["highway"](' + b + ');' +
    'way["natural"="water"](' + b + ');relation["natural"="water"](' + b + ');' +
    'way["waterway"~"^(river|stream|canal)$"](' + b + ');' +
    'way["landuse"="reservoir"](' + b + ');' +
    'way["landuse"="forest"](' + b + ');relation["landuse"="forest"](' + b + ');' +
    'way["natural"="wood"](' + b + ');relation["natural"="wood"](' + b + ');' +
    'way["building"](' + b + ');' +
    ');out geom;';
  let lastErr;
  for (const ep of endpoints) {
    for (let t = 0; t < 3; t++) {
      try {
        const res = await fetch(ep, {
          method: 'POST',
          headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
          body: 'data=' + encodeURIComponent(q),
          signal: AbortSignal.timeout(240000),
        });
        const text = await res.text();
        if (res.ok && text.trim().startsWith('{')) {
          const json = JSON.parse(text);
          if (json.remark && /error|timed out/i.test(json.remark)) throw new Error('Overpass remark: ' + json.remark);
          return { endpoint: ep, elements: json.elements || [], timestamp: json.osm3s?.timestamp_osm_base };
        }
        lastErr = new Error('Overpass ' + ep + ' HTTP ' + res.status + ': ' + text.slice(0, 120).replace(/\s+/g, ' '));
      } catch (e) { lastErr = e; }
      console.log('  overpass retry (' + ep + '): ' + (lastErr && lastErr.message));
      await new Promise((r) => setTimeout(r, 2000 * 2 ** t));
    }
  }
  throw lastErr;
}

// ------------------------------------------------------------------ OSM classification
const ROAD_WIDTH = {
  motorway: 11, trunk: 10, primary: 8, secondary: 7.5, tertiary: 6.5, unclassified: 5.5, residential: 5.5,
  service: 3.5, living_street: 5, road: 5.5, track: 3, path: 2.2, cycleway: 2.5, footway: 1.8, bridleway: 2,
};
const SKIP_HIGHWAY = new Set(['construction', 'proposed', 'raceway', 'platform', 'corridor', 'elevator', 'bus_stop', 'steps']);

function classify(el, preset) {
  const t = el.tags || {};
  if (t.highway) {
    if (SKIP_HIGHWAY.has(t.highway)) return null;
    const bike = ['cycleway', 'path', 'track', 'bridleway'].includes(t.highway);
    let surface;
    if (preset.bikeTrailsAsRally && bike) surface = 'rally_gravel';
    else if (t.surface) {
      const s = t.surface;
      if (/asphalt|paved|concrete|paving_stones|chipseal/.test(s)) surface = 'asphalt';
      else if (/gravel|fine_gravel|compacted|pebblestone/.test(s)) surface = bike ? 'rally_gravel' : 'gravel';
      else if (/dirt|ground|earth|mud|sand|grass/.test(s)) surface = 'dirt';
      else if (/snow|ice/.test(s)) surface = 'snow';
      else surface = s;
    } else if (bike) surface = t.highway === 'track' ? 'gravel' : 'dirt';
    else if (['footway'].includes(t.highway)) surface = 'paved';
    else surface = 'asphalt';
    const width = t.width && Number.parseFloat(t.width) > 0 ? Number.parseFloat(t.width) : (ROAD_WIDTH[t.highway] ?? 4);
    return {
      layer: 'roads',
      props: {
        highway: t.highway, surface, width,
        name: t.name, lanes: t.lanes ? Number(t.lanes) : undefined,
        bridge: t.bridge && t.bridge !== 'no' ? true : undefined,
        tunnel: t.tunnel && t.tunnel !== 'no' ? true : undefined,
        oneway: t.oneway === 'yes' ? true : undefined,
        rallyTrail: surface === 'rally_gravel' ? true : undefined,
      },
    };
  }
  if (t.natural === 'water' || t.landuse === 'reservoir') return { layer: 'water', props: { kind: t.water || (t.landuse === 'reservoir' ? 'reservoir' : 'water'), name: t.name, area: true } };
  if (t.waterway) return { layer: 'water', props: { kind: t.waterway, name: t.name, area: false, width: t.width ? Number.parseFloat(t.width) : (t.waterway === 'river' ? 8 : 2) } };
  if (t.landuse === 'forest' || t.natural === 'wood') return { layer: 'forests', props: { kind: t.natural === 'wood' ? 'wood' : 'forest', leafType: t.leaf_type } };
  if (t.building) return { layer: 'buildings', props: { kind: t.building, name: t.name } };
  return null;
}

// stitch relation outer members into closed rings
function stitchRings(members) {
  const segs = members.filter((m) => m.type === 'way' && (m.role === 'outer' || m.role === '') && m.geometry).map((m) => m.geometry.map((g) => [g.lat, g.lon]));
  const rings = [];
  const same = (a, b) => Math.abs(a[0] - b[0]) < 1e-9 && Math.abs(a[1] - b[1]) < 1e-9;
  while (segs.length) {
    let ring = segs.shift();
    let changed = true;
    while (changed && !same(ring[0], ring[ring.length - 1])) {
      changed = false;
      for (let i = 0; i < segs.length; i++) {
        const s = segs[i];
        const end = ring[ring.length - 1];
        if (same(end, s[0])) ring = ring.concat(s.slice(1));
        else if (same(end, s[s.length - 1])) ring = ring.concat(s.slice(0, -1).reverse());
        else continue;
        segs.splice(i, 1); changed = true; break;
      }
    }
    rings.push(ring);
  }
  return rings;
}

// ------------------------------------------------------------------ clipping (Liang–Barsky) in local metres
function clipSegment(ax, az, bx, bz, minX, minZ, maxX, maxZ) {
  let t0 = 0, t1 = 1;
  const dx = bx - ax, dz = bz - az;
  const p = [-dx, dx, -dz, dz];
  const q = [ax - minX, maxX - ax, az - minZ, maxZ - az];
  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) { if (q[i] < 0) return null; }
    else {
      const r = q[i] / p[i];
      if (p[i] < 0) { if (r > t1) return null; if (r > t0) t0 = r; }
      else { if (r < t0) return null; if (r < t1) t1 = r; }
    }
  }
  return [t0, t1];
}

/** Clip a polyline to a rect; returns array of polyline parts (each >= 2 points). */
function clipPolyline(pts, rect) {
  const parts = [];
  let cur = null;
  for (let i = 0; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    const c = clipSegment(a[0], a[2], b[0], b[2], rect.minX, rect.minZ, rect.maxX, rect.maxZ);
    if (!c) { if (cur) { parts.push(cur); cur = null; } continue; }
    const [t0, t1] = c;
    const lerp = (t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    const p0 = t0 <= 0 ? a : lerp(t0);
    const p1 = t1 >= 1 ? b : lerp(t1);
    if (!cur || t0 > 0) { if (cur) parts.push(cur); cur = [p0]; }
    cur.push(p1);
    if (t1 < 1) { parts.push(cur); cur = null; }
  }
  if (cur) parts.push(cur);
  return parts.filter((pp) => pp.length >= 2);
}

/** Sutherland–Hodgman polygon clip against a rect. pts = [[x,y,z],...] (closed or open). */
function clipPolygon(pts, rect) {
  let poly = pts.slice();
  if (poly.length > 1 && poly[0][0] === poly[poly.length - 1][0] && poly[0][2] === poly[poly.length - 1][2]) poly.pop();
  const edges = [
    (p) => p[0] >= rect.minX, (p) => p[0] <= rect.maxX, (p) => p[2] >= rect.minZ, (p) => p[2] <= rect.maxZ,
  ];
  const intersect = (a, b, e) => {
    let t;
    if (e === 0) t = (rect.minX - a[0]) / (b[0] - a[0]);
    else if (e === 1) t = (rect.maxX - a[0]) / (b[0] - a[0]);
    else if (e === 2) t = (rect.minZ - a[2]) / (b[2] - a[2]);
    else t = (rect.maxZ - a[2]) / (b[2] - a[2]);
    return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  };
  for (let e = 0; e < 4; e++) {
    if (!poly.length) break;
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const cur = poly[i], prev = poly[(i + poly.length - 1) % poly.length];
      const cin = edges[e](cur), pin = edges[e](prev);
      if (cin) { if (!pin) out.push(intersect(prev, cur, e)); out.push(cur); }
      else if (pin) out.push(intersect(prev, cur, e));
    }
    poly = out;
  }
  return poly.length >= 3 ? poly : null;
}

function bboxOf(pts) {
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (const p of pts) { if (p[0] < minX) minX = p[0]; if (p[0] > maxX) maxX = p[0]; if (p[2] < minZ) minZ = p[2]; if (p[2] > maxZ) maxZ = p[2]; }
  return { minX, minZ, maxX, maxZ };
}

const round2 = (v) => Math.round(v * 100) / 100;
const compactPts = (pts) => pts.map((p) => [round2(p[0]), round2(p[1]), round2(p[2])]);

// ------------------------------------------------------------------ main
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.preset && !args.bbox)) {
    console.log('Usage: node bake-real-map.mjs --preset <' + Object.keys(PRESETS).join('|') + '> --out <dir> [--chunk-size 500] [--height-spacing 10] [--zoom 14] [--dry-run] [--sample-tiny] [--bbox s,w,n,e]');
    console.log('Presets:'); for (const [k, v] of Object.entries(PRESETS)) console.log('  ' + k.padEnd(12) + v.name + '  bbox=' + v.bbox.join(','));
    process.exit(args.help ? 0 : 1);
  }
  const preset = args.preset ? PRESETS[args.preset] : { name: 'custom bbox', bbox: args.bbox };
  if (!preset) throw new Error('unknown preset ' + args.preset + ' (choose ' + Object.keys(PRESETS).join(', ') + ')');
  let bbox = args.bbox && args.preset ? args.bbox : preset.bbox;
  if (args.bbox && !args.preset) bbox = args.bbox;
  if (bbox.length !== 4 || bbox.some((v) => !Number.isFinite(v)) || bbox[0] >= bbox[2] || bbox[1] >= bbox[3]) throw new Error('invalid bbox');
  if (args.sampleTiny) bbox = bboxAround((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2, 150);

  const proj = makeProjection(bbox);
  const [minX, maxZ] = proj.toLocal(bbox[0], bbox[1]);
  const [maxX, minZ] = proj.toLocal(bbox[2], bbox[3]);
  const width = maxX - minX, depth = maxZ - minZ;
  const cs = args.chunkSize;
  const cx0 = Math.floor(minX / cs), cx1 = Math.floor((maxX - 1e-6) / cs);
  const cz0 = Math.floor(minZ / cs), cz1 = Math.floor((maxZ - 1e-6) / cs);
  const tiles = tileRange(bbox, args.zoom);
  const hSpacing = args.heightSpacing;
  const decoder = await makePngDecoder();

  console.log('Map: ' + preset.name + (args.sampleTiny ? '  [sample-tiny ~300 m box]' : ''));
  console.log('  bbox (s,w,n,e): ' + bbox.map((v) => v.toFixed(6)).join(', '));
  console.log('  size: ' + (width / 1000).toFixed(2) + ' km x ' + (depth / 1000).toFixed(2) + ' km (1:1 scale)');
  console.log('  chunks: ' + (cx1 - cx0 + 1) + ' x ' + (cz1 - cz0 + 1) + ' = ' + ((cx1 - cx0 + 1) * (cz1 - cz0 + 1)) + ' @ ' + cs + ' m');
  console.log('  terrarium z' + args.zoom + ' tiles: ' + tiles.count + ' (x ' + tiles.x0 + '..' + tiles.x1 + ', y ' + tiles.y0 + '..' + tiles.y1 + '), PNG decoder: ' + decoder.name);
  console.log('  height spacing: ' + hSpacing + ' m');
  if (args.dryRun) { console.log('Dry run: no network requests made, nothing written.'); return; }
  if (!args.out) throw new Error('--out <dir> is required (unless --dry-run)');

  const t0 = Date.now();
  console.log('Fetching OpenStreetMap data via Overpass...');
  const osm = await fetchOverpass(bbox, args.overpass ? [args.overpass] : OVERPASS_ENDPOINTS);
  console.log('  ' + osm.elements.length + ' elements from ' + osm.endpoint);

  const elev = new Elevation(args.zoom, decoder, args.cache);
  // preload tiles
  for (let tx = tiles.x0 - 1; tx <= tiles.x1 + 1; tx++) for (let ty = tiles.y0 - 1; ty <= tiles.y1 + 1; ty++) await elev.loadTile(tx, ty);
  console.log('Elevation tiles loaded: ' + elev.tiles.size + ' (' + elev.downloaded + ' downloaded)');

  const elevAt = async (x, z) => { const [lat, lon] = proj.toLatLon(x, z); return elev.sample(lat, lon); };

  // Convert OSM elements -> local features
  const features = { roads: [], water: [], forests: [], buildings: [] };
  const toLocalPts = async (geom) => {
    const pts = [];
    for (const g of geom) {
      const [x, z] = proj.toLocal(g.lat, g.lon);
      pts.push([x, await elevAt(x, z), z]);
    }
    return pts;
  };
  for (const el of osm.elements) {
    const c = classify(el, preset);
    if (!c) continue;
    if (el.type === 'way' && el.geometry) {
      const pts = await toLocalPts(el.geometry);
      if (pts.length < 2) continue;
      const closed = pts.length > 3 && pts[0][0] === pts[pts.length - 1][0] && pts[0][2] === pts[pts.length - 1][2];
      const area = c.layer === 'roads' ? false : c.layer === 'water' ? !!c.props.area && closed : closed;
      features[c.layer].push({ id: 'w' + el.id, area, pts, ...c.props });
    } else if (el.type === 'relation' && el.members) {
      const rings = stitchRings(el.members);
      let ri = 0;
      for (const ring of rings) {
        const pts = await toLocalPts(ring.map(([lat, lon]) => ({ lat, lon })));
        if (pts.length >= 3) features[c.layer].push({ id: 'r' + el.id + '_' + ri++, area: true, pts, ...c.props });
      }
    }
  }
  const counts = Object.fromEntries(Object.entries(features).map(([k, v]) => [k, v.length]));
  const rally = features.roads.filter((r) => r.rallyTrail).length;
  console.log('Features: ' + JSON.stringify(counts) + (preset.bikeTrailsAsRally ? '  (rally_gravel trails: ' + rally + ')' : ''));

  // Chunks
  const outDir = path.resolve(args.out);
  fs.rmSync(path.join(outDir, 'chunks'), { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'chunks'), { recursive: true });
  const margin = 20;
  const chunkList = [];
  let minH = Infinity, maxH = -Infinity;
  let totalBytes = 0;
  for (let cz = cz0; cz <= cz1; cz++) {
    for (let cx = cx0; cx <= cx1; cx++) {
      const ox = cx * cs, oz = cz * cs;
      const rect = { minX: ox - margin, minZ: oz - margin, maxX: ox + cs + margin, maxZ: oz + cs + margin };
      // heightgrid covering the chunk exactly, (n+1) x (n+1) samples
      const n = Math.max(1, Math.round(cs / hSpacing));
      const step = cs / n;
      const heights = [];
      for (let j = 0; j <= n; j++) {
        for (let i = 0; i <= n; i++) {
          const h = await elevAt(ox + i * step, oz + j * step);
          if (h < minH) minH = h; if (h > maxH) maxH = h;
          heights.push(Math.round(h * 10) / 10);
        }
      }
      const chunk = {
        cx, cz, origin: [ox, oz], size: cs,
        heightgrid: { cols: n + 1, rows: n + 1, spacing: step, order: 'row-major, rows advance +z (south), columns advance +x (east)', heights },
        roads: [], water: [], forests: [], buildings: [],
      };
      for (const layer of ['roads', 'water', 'forests', 'buildings']) {
        for (const f of features[layer]) {
          const fb = bboxOf(f.pts);
          if (fb.maxX < rect.minX || fb.minX > rect.maxX || fb.maxZ < rect.minZ || fb.minZ > rect.maxZ) continue;
          const { pts, ...props } = f;
          if (f.area) {
            const clipped = clipPolygon(pts, rect);
            if (clipped) chunk[layer].push({ ...props, points: compactPts(clipped) });
          } else {
            const parts = clipPolyline(pts, rect);
            parts.forEach((pp, pi) => chunk[layer].push({ ...props, part: parts.length > 1 ? pi : undefined, points: compactPts(pp) }));
          }
        }
      }
      const file = 'chunks/c' + cx + '_' + cz + '.json';
      const json = JSON.stringify(chunk);
      fs.writeFileSync(path.join(outDir, file), json);
      totalBytes += json.length;
      chunkList.push({ cx, cz, file, roads: chunk.roads.length, water: chunk.water.length, forests: chunk.forests.length, buildings: chunk.buildings.length });
    }
  }

  const manifest = {
    format: 'gamedev-tools/real-map-chunks@1',
    preset: args.preset ?? null,
    name: preset.name,
    sampleTiny: args.sampleTiny,
    bbox: { south: bbox[0], west: bbox[1], north: bbox[2], east: bbox[3] },
    origin: { lat: proj.lat0, lon: proj.lon0 },
    coordinates: 'local metres: x east, z south (north = -z), y elevation metres; chunk (cx,cz) covers [cx*size,(cx+1)*size] x [cz*size,(cz+1)*size]',
    scale: '1:1',
    boundsLocal: { minX: round2(minX), minZ: round2(minZ), maxX: round2(maxX), maxZ: round2(maxZ) },
    sizeMetres: { width: round2(width), depth: round2(depth) },
    chunkSize: cs,
    chunkGrid: { cx0, cx1, cz0, cz1 },
    chunkMargin: margin,
    elevation: { source: 'AWS Terrain Tiles (Terrarium)', zoom: args.zoom, min: Math.round(minH * 10) / 10, max: Math.round(maxH * 10) / 10 },
    osm: { source: osm.endpoint, timestamp: osm.timestamp, features: counts, rallyGravelTrails: rally },
    chunks: chunkList,
    attribution: ['© OpenStreetMap contributors (ODbL)', 'Terrain tiles: Mapzen/AWS Terrain Tiles (sources include USGS 3DEP, SRTM and others)'],
    bakedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 1));
  console.log('Wrote ' + chunkList.length + ' chunks (' + (totalBytes / 1024).toFixed(1) + ' KB) + manifest.json to ' + outDir);
  console.log('Elevation range: ' + manifest.elevation.min + ' .. ' + manifest.elevation.max + ' m; done in ' + ((Date.now() - t0) / 1000).toFixed(1) + ' s');
}

main().catch((e) => { console.error('ERROR: ' + (e && e.stack || e)); process.exit(1); });
