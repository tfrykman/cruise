#!/usr/bin/env node
/**
 * Compact bake-real-map chunks into a single runtime pack:
 *   manifest.json, height.f32, roads.json, areas.json
 */
import fs from 'node:fs';
import path from 'node:path';

const src = path.resolve(process.argv[2] || 'public/maps/peninsula-raw');
const dst = path.resolve(process.argv[3] || 'public/maps/peninsula');
const man = JSON.parse(fs.readFileSync(path.join(src, 'manifest.json'), 'utf8'));

const spacing = 8;
const minX = Math.floor(man.boundsLocal.minX / spacing) * spacing;
const minZ = Math.floor(man.boundsLocal.minZ / spacing) * spacing;
const maxX = Math.ceil(man.boundsLocal.maxX / spacing) * spacing;
const maxZ = Math.ceil(man.boundsLocal.maxZ / spacing) * spacing;
const cols = Math.round((maxX - minX) / spacing) + 1;
const rows = Math.round((maxZ - minZ) / spacing) + 1;
const heights = new Float32Array(cols * rows);
heights.fill(Number.NaN);

const roads = [];
const water = [];
const forests = [];
const seenRoad = new Set();
const seenWater = new Set();
const seenForest = new Set();

function keyOf(f) {
  return (f.id || '') + ':' + (f.part ?? 0) + ':' + (f.points?.[0]?.join(',') || '');
}

for (const c of man.chunks) {
  const chunk = JSON.parse(fs.readFileSync(path.join(src, c.file), 'utf8'));
  const hg = chunk.heightgrid;
  for (let j = 0; j < hg.rows; j++) {
    for (let i = 0; i < hg.cols; i++) {
      const x = chunk.origin[0] + i * hg.spacing;
      const z = chunk.origin[1] + j * hg.spacing;
      const ix = Math.round((x - minX) / spacing);
      const iz = Math.round((z - minZ) / spacing);
      if (ix < 0 || iz < 0 || ix >= cols || iz >= rows) continue;
      heights[iz * cols + ix] = hg.heights[j * hg.cols + i];
    }
  }
  for (const r of chunk.roads || []) {
    const k = keyOf(r);
    if (seenRoad.has(k)) continue;
    seenRoad.add(k);
    roads.push({
      name: r.name || '',
      highway: r.highway,
      surface: r.surface,
      width: r.width,
      rallyTrail: !!r.rallyTrail,
      points: r.points,
    });
  }
  for (const w of chunk.water || []) {
    const k = keyOf(w);
    if (seenWater.has(k)) continue;
    seenWater.add(k);
    water.push({ name: w.name || '', area: !!w.area, points: w.points });
  }
  for (const f of chunk.forests || []) {
    const k = keyOf(f);
    if (seenForest.has(k)) continue;
    seenForest.add(k);
    forests.push({ points: f.points });
  }
}

// Fill any holes from nearest valid sample.
for (let iz = 0; iz < rows; iz++) {
  for (let ix = 0; ix < cols; ix++) {
    const i = iz * cols + ix;
    if (Number.isFinite(heights[i])) continue;
    let best = 180;
    let found = false;
    for (let r = 1; r < 12 && !found; r++) {
      for (let dz = -r; dz <= r && !found; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          const x = ix + dx, z = iz + dz;
          if (x < 0 || z < 0 || x >= cols || z >= rows) continue;
          const h = heights[z * cols + x];
          if (Number.isFinite(h)) { best = h; found = true; break; }
        }
      }
    }
    heights[i] = best;
  }
}

fs.mkdirSync(dst, { recursive: true });
fs.writeFileSync(path.join(dst, 'height.f32'), Buffer.from(heights.buffer));
fs.writeFileSync(path.join(dst, 'roads.json'), JSON.stringify(roads));
fs.writeFileSync(path.join(dst, 'areas.json'), JSON.stringify({ water, forests }));
const outMan = {
  name: man.name,
  scale: '1:1',
  origin: man.origin,
  bbox: man.bbox,
  minX, minZ, maxX, maxZ, cols, rows, spacing,
  elevation: man.elevation,
  roadCount: roads.length,
  waterCount: water.length,
  forestCount: forests.length,
  attribution: man.attribution,
};
fs.writeFileSync(path.join(dst, 'manifest.json'), JSON.stringify(outMan, null, 2));
console.log('Compacted', roads.length, 'roads,', water.length, 'water,', forests.length, 'forests');
console.log('Height grid', cols, 'x', rows, 'spacing', spacing, 'elev', man.elevation);
