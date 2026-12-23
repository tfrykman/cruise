import * as THREE from 'three';
import { createBiomeFoliagePack, createStylizedGrassField, createStylizedWater, type BiomeFoliagePack, type StylizedGrassField, type StylizedWater } from '../driving-kit/foliageWater';
import { createSurfaceMaterial, createSurfaceTextureSet } from '../driving-kit/surfaceTextures';
import type { PeninsulaMap, RoadFeature } from './map';

export interface WorldHandle {
  group: THREE.Group;
  grass: StylizedGrassField | null;
  water: StylizedWater;
  pack: BiomeFoliagePack;
  sun: THREE.DirectionalLight;
  hemi: THREE.HemisphereLight;
  ambient: THREE.AmbientLight;
  repairBay: THREE.Object3D;
  update: (time: number, carPos: THREE.Vector3, weather: WeatherVisual) => void;
  setHeadlightCones: (on: boolean, intensity: number) => void;
  placeHeadlightBeams: (origin: THREE.Vector3, forward: THREE.Vector3, on: boolean) => void;
  headlightL: THREE.SpotLight;
  headlightR: THREE.SpotLight;
}

export interface WeatherVisual {
  rain: number;
  snow: number;
  overcast: number;
  todHours: number;
}

export async function buildWorld(scene: THREE.Scene, map: PeninsulaMap, mobile: boolean): Promise<WorldHandle> {
  const group = new THREE.Group();
  group.name = 'peninsulaWorld';
  scene.add(group);

  const hemi = new THREE.HemisphereLight(0xffd7b0, 0x8a8460, 0.82);
  const ambient = new THREE.AmbientLight(0xffe6cc, 0.46);
  const sun = new THREE.DirectionalLight(0xffc48a, 1.35);
  sun.castShadow = true;
  sun.shadow.mapSize.set(mobile ? 1024 : 2048, mobile ? 1024 : 2048);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 180;
  sun.shadow.camera.left = -50;
  sun.shadow.camera.right = 50;
  sun.shadow.camera.top = 50;
  sun.shadow.camera.bottom = -50;
  sun.shadow.bias = -0.00025;
  sun.shadow.radius = 3;
  if ('intensity' in sun.shadow) (sun.shadow as THREE.DirectionalLightShadow & { intensity: number }).intensity = 0.48;
  scene.add(hemi, ambient, sun, sun.target);

  const sky = makeSky();
  scene.add(sky);

  const groundMat = createSurfaceMaterial('meadow', { tint: 0x8d9470, size: mobile ? 128 : 256, repeat: [18, 18] });
  groundMat.vertexColors = true;
  const terrain = buildTerrainChunks(map, groundMat, mobile);
  group.add(terrain);

  const asphalt = createSurfaceMaterial('asphalt_dry', { markings: 'yellow_double', size: 256, repeat: [1, 8] });
  asphalt.polygonOffset = true;
  asphalt.polygonOffsetFactor = -2;
  asphalt.polygonOffsetUnits = -2;
  asphalt.side = THREE.DoubleSide;
  const gravel = createSurfaceMaterial('gravel', { size: 256, repeat: [2, 10] });
  const paved = createSurfaceMaterial('asphalt_dry', { markings: 'none', size: 128, repeat: [1, 6], tint: 0x8a8d90 });
  for (const m of [gravel, paved]) {
    m.polygonOffset = true;
    m.polygonOffsetFactor = -2;
    m.polygonOffsetUnits = -2;
    m.side = THREE.DoubleSide;
  }
  group.add(buildShoulders(map));
  group.add(buildRoads(map, asphalt, gravel, paved));
  group.add(buildLakesideCliffs(map, mobile));

  const water = createStylizedWater({
    biome: 'peninsula',
    width: map.manifest.maxX - map.manifest.minX + 400,
    depth: map.manifest.maxZ - map.manifest.minZ + 400,
    segments: mobile ? 24 : 48,
    position: [(map.manifest.minX + map.manifest.maxX) / 2, map.waterLevel, (map.manifest.minZ + map.manifest.maxZ) / 2],
    maxDepth: 8,
    opacity: 0.9,
  });
  group.add(water.mesh);

  const pack = await createBiomeFoliagePack('peninsula', 19, { useEzTree: false, useVegetation: false });
  const scatter = pack.scatterInstances({
    count: mobile ? 1600 : 2800,
    area: {
      center: [(map.manifest.minX + map.manifest.maxX) / 2, (map.manifest.minZ + map.manifest.maxZ) / 2],
      width: map.manifest.maxX - map.manifest.minX - 80,
      depth: map.manifest.maxZ - map.manifest.minZ - 80,
    },
    seed: 21,
    prototypes: ['pine', 'fir', 'deciduous', 'aspen', 'shrub'],
    scale: [7.5, 13.5],
    heightAt: (x, z) => map.heightAt(x, z),
    mask: (x, z) => !map.isWater(x, z) && map.surfaceAt(x, z, false, false).dist > 7.5,
    castShadow: !mobile,
  });
  group.add(scatter.group);
  const localForest = pack.scatterInstances({
    count: mobile ? 420 : 640,
    area: { center: [map.spawn.x, map.spawn.z], width: 260, depth: 260 },
    seed: 44,
    prototypes: ['pine', 'fir', 'deciduous', 'aspen'],
    scale: [8, 14],
    heightAt: (x, z) => map.heightAt(x, z),
    mask: (x, z) => !map.isWater(x, z) && map.surfaceAt(x, z, false, false).dist > 8,
    castShadow: !mobile,
  });
  group.add(localForest.group);
  const roadside = pack.scatterInstances({
    count: mobile ? 700 : 1100,
    area: { center: [map.spawn.x, map.spawn.z], width: 420, depth: 420 },
    seed: 71,
    prototypes: ['pine', 'fir', 'deciduous', 'aspen'],
    scale: [7, 12],
    heightAt: (x, z) => map.heightAt(x, z),
    mask: (x, z) => {
      const d = map.surfaceAt(x, z, false, false).dist;
      return !map.isWater(x, z) && d > 7.2 && d < 26;
    },
    castShadow: !mobile,
  });
  group.add(roadside.group);
  group.add(buildGuardrails(map));

  const grass = createStylizedGrassField({
    biome: 'peninsula',
    count: mobile ? 5200 : 14000,
    area: { width: mobile ? 78 : 120, depth: mobile ? 78 : 120, center: [map.spawn.x, map.spawn.z] },
    heightAt: (x, z) => map.heightAt(x, z),
    mask: (x, z) => !map.isWater(x, z) && map.surfaceAt(x, z, false, false).dist > 3.3,
    bladeHeight: 0.48,
    heightVariation: 0.48,
    baseColor: 0x6f7d52,
    tipColor: 0xa3ad72,
    windStrength: 0.7,
  });
  group.add(grass.mesh);

  const repairBay = buildRepairBay(map);
  group.add(repairBay);

  const headlightL = new THREE.SpotLight(0xffe2b0, 0, 55, 0.48, 0.45, 1.1);
  const headlightR = new THREE.SpotLight(0xffe2b0, 0, 55, 0.48, 0.45, 1.1);
  scene.add(headlightL, headlightR, headlightL.target, headlightR.target);
  const beamMat = new THREE.MeshBasicMaterial({
    color: 0xffd7a0,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    side: THREE.DoubleSide,
  });
  const beamL = new THREE.Mesh(new THREE.ConeGeometry(1.7, 9, 18, 1, true), beamMat);
  const beamR = new THREE.Mesh(new THREE.ConeGeometry(1.7, 9, 18, 1, true), beamMat.clone());
  beamL.name = 'headBeamL';
  beamR.name = 'headBeamR';
  const pool = new THREE.Mesh(
    new THREE.CircleGeometry(3.4, 24),
    new THREE.MeshBasicMaterial({ color: 0xffe0b0, transparent: true, opacity: 0, depthWrite: false }),
  );
  pool.rotation.x = -Math.PI / 2;
  pool.name = 'headPool';
  scene.add(beamL, beamR, pool);

  const rain = makePrecip(mobile ? 700 : 1600, 0xa8c4d8, 0.08);
  const snow = makePrecip(mobile ? 500 : 1100, 0xf4f7fb, 0.16);
  scene.add(rain, snow);

  const pmrem = new THREE.PMREMGenerator(new THREE.WebGLRenderer({ antialias: false }));
  // Environment is assigned by Game after renderer exists; keep sky mesh for backdrop.

  const handle: WorldHandle = {
    group, grass, water, pack, sun, hemi, ambient, repairBay, headlightL, headlightR,
    setHeadlightCones(on, intensity) {
      headlightL.intensity = on ? intensity : 0;
      headlightR.intensity = on ? intensity : 0;
      (beamL.material as THREE.MeshBasicMaterial).opacity = on ? 0.16 : 0;
      (beamR.material as THREE.MeshBasicMaterial).opacity = on ? 0.16 : 0;
      (pool.material as THREE.MeshBasicMaterial).opacity = on ? 0.28 : 0;
      beamL.visible = on;
      beamR.visible = on;
      pool.visible = on;
    },
    placeHeadlightBeams(origin, forward, on) {
      if (!on) return;
      const place = (beam: THREE.Mesh, side: number) => {
        const right = new THREE.Vector3(forward.z, 0, -forward.x);
        beam.position.copy(origin).addScaledVector(forward, 4.6).addScaledVector(right, side * 0.55);
        beam.position.y = origin.y + 0.15;
        beam.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), forward.clone().negate());
      };
      place(beamL, -1);
      place(beamR, 1);
      pool.position.copy(origin).addScaledVector(forward, 6.2);
      pool.position.y = origin.y - 0.42;
    },
    update(time, carPos, weather) {
      water.update(time);
      grass.update(time);
      grass.mesh.position.set(carPos.x - map.spawn.x, 0, carPos.z - map.spawn.z);
      // Recenter grass field around the car by moving the instanced mesh origin.
      grass.mesh.position.set(0, 0, 0);
      updateSky(sky, sun, hemi, ambient, weather, carPos);
      updatePrecip(rain, carPos, weather.rain, time, 9);
      updatePrecip(snow, carPos, weather.snow, time, 2.2);
      sun.target.position.copy(carPos);
      sun.target.updateMatrixWorld();
    },
  };
  void pmrem;
  return handle;
}

function buildTerrainChunks(map: PeninsulaMap, material: THREE.MeshStandardMaterial, mobile: boolean): THREE.Group {
  const group = new THREE.Group();
  const step = mobile ? 16 : 8;
  const chunk = 320;
  const m = map.manifest;
  for (let z0 = m.minZ; z0 < m.maxZ; z0 += chunk) {
    for (let x0 = m.minX; x0 < m.maxX; x0 += chunk) {
      const x1 = Math.min(m.maxX, x0 + chunk);
      const z1 = Math.min(m.maxZ, z0 + chunk);
      const cols = Math.max(2, Math.round((x1 - x0) / step) + 1);
      const rows = Math.max(2, Math.round((z1 - z0) / step) + 1);
      const geo = new THREE.PlaneGeometry(x1 - x0, z1 - z0, cols - 1, rows - 1);
      geo.rotateX(-Math.PI / 2);
      const pos = geo.attributes.position;
      const colors = new Float32Array(pos.count * 3);
      const c = new THREE.Color();
      for (let i = 0; i < pos.count; i++) {
        const x = x0 + (x1 - x0) * 0.5 + pos.getX(i);
        const z = z0 + (z1 - z0) * 0.5 + pos.getZ(i);
        const y = map.heightAt(x, z);
        pos.setY(i, y);
        const shore = THREE.MathUtils.smoothstep(y, map.waterLevel, map.waterLevel + 3.2);
        const h = THREE.MathUtils.clamp((y - 178) / 50, 0, 1);
        const slope = Math.hypot(
          map.heightAt(x + 6, z) - map.heightAt(x - 6, z),
          map.heightAt(x, z + 6) - map.heightAt(x, z - 6),
        ) / 12;
        const grassVar = ((Math.sin(x * 0.17) + Math.cos(z * 0.13)) * 0.5 + 0.5) * 0.06;
        c.setRGB(0.50 + h * 0.05 + grassVar, 0.54 + shore * 0.04 + grassVar, 0.36 + shore * 0.03);
        if (y < map.waterLevel + 0.8) c.setRGB(0.76, 0.7, 0.48);
        if (slope > 0.42 && y < map.waterLevel + 22) c.setRGB(0.62, 0.58, 0.5);
        colors[i * 3] = c.r; colors[i * 3 + 1] = c.g; colors[i * 3 + 2] = c.b;
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, material);
      mesh.position.set((x0 + x1) * 0.5, 0, (z0 + z1) * 0.5);
      mesh.receiveShadow = true;
      group.add(mesh);
    }
  }
  return group;
}

function buildShoulders(map: PeninsulaMap): THREE.Mesh {
  const material = new THREE.MeshStandardMaterial({ color: 0x8a8a62, roughness: 0.95, metalness: 0 });
  const positions: number[] = [];
  const indices: number[] = [];
  let v = 0;
  for (const road of map.roads) {
    if (road.highway === 'footway' || road.highway === 'pedestrian') continue;
    const pts = road.points;
    if (pts.length < 2) continue;
    const half = Math.max(1.05, road.width * 0.5) + 1.35;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next[0] - prev[0];
      const dz = next[2] - prev[2];
      const len = Math.hypot(dx, dz) || 1;
      const rx = dz / len, rz = -dx / len;
      const y = Math.max(map.heightAt(p[0], p[2]), p[1] || 0) + 0.035;
      positions.push(p[0] - rx * half, y, p[2] - rz * half, p[0] + rx * half, y, p[2] + rz * half);
      if (i > 0) {
        const a = v - 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      v += 2;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  mesh.name = 'roadShoulders';
  return mesh;
}

function buildLakesideCliffs(map: PeninsulaMap, mobile: boolean): THREE.Group {
  const group = new THREE.Group();
  group.name = 'lakesideCliffs';
  const mat = new THREE.MeshStandardMaterial({ color: 0x8d8474, roughness: 0.88, metalness: 0.02, flatShading: false });
  const m = map.manifest;
  const step = mobile ? 48 : 32;
  let placed = 0;
  const limit = mobile ? 18 : 36;
  for (let z = m.minZ + 40; z < m.maxZ - 40 && placed < limit; z += step) {
    for (let x = m.minX + 40; x < m.maxX - 40 && placed < limit; x += step) {
      const y = map.heightAt(x, z);
      if (y < map.waterLevel + 2 || y > map.waterLevel + 16) continue;
      const slope = Math.hypot(map.heightAt(x + 8, z) - map.heightAt(x - 8, z), map.heightAt(x, z + 8) - map.heightAt(x, z - 8)) / 16;
      if (slope < 0.38) continue;
      if (!map.isWater(x + 18, z) && !map.isWater(x - 18, z) && !map.isWater(x, z + 18) && !map.isWater(x, z - 18)) continue;
      const cliff = new THREE.Mesh(new THREE.SphereGeometry(1, 10, 8), mat);
      const h = 3.2 + slope * 6;
      cliff.scale.set(7 + slope * 4, h, 4.5);
      cliff.position.set(x, y - h * 0.35, z);
      cliff.rotation.y = Math.atan2(map.heightAt(x + 8, z) - map.heightAt(x - 8, z), map.heightAt(x, z + 8) - map.heightAt(x, z - 8));
      cliff.receiveShadow = true;
      cliff.castShadow = !mobile;
      group.add(cliff);
      placed++;
    }
  }
  return group;
}

function buildRoads(map: PeninsulaMap, asphalt: THREE.Material, gravel: THREE.Material, paved: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  const buckets: Record<string, RoadFeature[]> = { asphalt: [], gravel: [], paved: [] };
  for (const road of map.roads) {
    if (road.highway === 'footway' || road.highway === 'pedestrian') continue;
    if (road.rallyTrail || road.surface === 'rally_gravel' || road.surface === 'gravel') buckets.gravel.push(road);
    else if (road.surface === 'paved') buckets.paved.push(road);
    else buckets.asphalt.push(road);
  }
  group.add(mergeRoadMeshes(buckets.asphalt, map, asphalt, 0.06));
  group.add(mergeRoadMeshes(buckets.gravel, map, gravel, 0.05));
  group.add(mergeRoadMeshes(buckets.paved, map, paved, 0.045));
  return group;
}

function mergeRoadMeshes(roads: RoadFeature[], map: PeninsulaMap, material: THREE.Material, lift: number): THREE.Mesh {
  const positions: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  let v = 0;
  for (const road of roads) {
    const pts = road.points;
    if (pts.length < 2) continue;
    const half = Math.max(1.05, road.width * 0.5);
    let dist = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const prev = pts[Math.max(0, i - 1)];
      const next = pts[Math.min(pts.length - 1, i + 1)];
      const dx = next[0] - prev[0];
      const dz = next[2] - prev[2];
      const len = Math.hypot(dx, dz) || 1;
      const rx = dz / len, rz = -dx / len;
      const y = Math.max(map.heightAt(p[0], p[2]), p[1] || 0) + lift + 0.04;
      positions.push(p[0] - rx * half, y, p[2] - rz * half, p[0] + rx * half, y, p[2] + rz * half);
      if (i > 0) dist += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
      uvs.push(0, dist * 0.08, 1, dist * 0.08);
      if (i > 0) {
        const a = v - 2;
        indices.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      v += 2;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  const mesh = new THREE.Mesh(geo, material);
  mesh.receiveShadow = true;
  return mesh;
}

function buildGuardrails(map: PeninsulaMap): THREE.Group {
  const group = new THREE.Group();
  group.name = 'guardrails';
  const postMat = new THREE.MeshStandardMaterial({ color: 0xcbb89a, roughness: 0.82, metalness: 0.02 });
  const railMat = new THREE.MeshStandardMaterial({ color: 0xb08958, roughness: 0.7, metalness: 0.04 });
  for (const road of map.roads) {
    if (road.name !== 'Shore Road' && road.name !== 'Skyline Road') continue;
    const pts = road.points;
    for (let i = 2; i < pts.length - 2; i += 2) {
      const a = pts[i - 1], b = pts[i], c = pts[i + 1];
      const ax = b[0] - a[0], az = b[2] - a[2];
      const bx = c[0] - b[0], bz = c[2] - b[2];
      const cross = ax * bz - az * bx;
      if (Math.abs(cross) < 4) continue;
      const len = Math.hypot(ax, az) || 1;
      const side = cross > 0 ? 1 : -1;
      const rx = (az / len) * side, rz = (-ax / len) * side;
      const x = b[0] + rx * (road.width * 0.5 + 1.3);
      const z = b[2] + rz * (road.width * 0.5 + 1.3);
      const y = map.heightAt(x, z);
      const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.85, 0.12), postMat);
      post.position.set(x, y + 0.42, z);
      const rail = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 1.6), railMat);
      rail.position.set(x, y + 0.72, z);
      rail.rotation.y = Math.atan2(ax, az);
      group.add(post, rail);
    }
  }
  return group;
}

function buildRepairBay(map: PeninsulaMap): THREE.Group {
  const g = new THREE.Group();
  const y = map.heightAt(map.repair.x, map.repair.z) + 0.04;
  const pad = new THREE.Mesh(
    new THREE.PlaneGeometry(8.5, 14),
    new THREE.MeshStandardMaterial({ color: 0x3d4650, roughness: 0.9 }),
  );
  pad.rotation.x = -Math.PI / 2;
  pad.rotation.z = -map.repair.yaw;
  pad.position.set(map.repair.x, y, map.repair.z);
  const ring = new THREE.Mesh(
    new THREE.RingGeometry(3.4, 4.1, 28),
    new THREE.MeshBasicMaterial({ color: 0x7dffa3, side: THREE.DoubleSide }),
  );
  ring.rotation.x = -Math.PI / 2;
  ring.position.set(map.repair.x, y + 0.03, map.repair.z);
  const sign = new THREE.Mesh(
    new THREE.BoxGeometry(0.12, 1.6, 0.12),
    new THREE.MeshStandardMaterial({ color: 0x2b2b2b }),
  );
  sign.position.set(map.repair.x + 4.2, y + 0.8, map.repair.z);
  const board = new THREE.Mesh(
    new THREE.BoxGeometry(1.8, 0.7, 0.08),
    new THREE.MeshStandardMaterial({ color: 0x1f6a3a }),
  );
  board.position.set(map.repair.x + 4.2, y + 1.7, map.repair.z);
  g.add(pad, ring, sign, board);
  g.name = 'repairBay';
  return g;
}

function makeSky(): THREE.Mesh {
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uHorizon: { value: new THREE.Color(0xf6d2b0) },
      uZenith: { value: new THREE.Color(0xc5c0dc) },
      uSunDir: { value: new THREE.Vector3(0.3, 0.8, 0.2) },
    },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      varying vec3 vP;
      uniform vec3 uHorizon; uniform vec3 uZenith; uniform vec3 uSunDir;
      void main(){
        float h = clamp(normalize(vP).y * 0.5 + 0.5, 0.0, 1.0);
        vec3 col = mix(uHorizon, uZenith, pow(smoothstep(0.28, 0.92, h), 0.9));
        float sun = pow(max(dot(normalize(vP), normalize(uSunDir)), 0.0), 180.0);
        col += vec3(1.0, 0.92, 0.75) * sun * 1.4;
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(2400, 24, 16), mat);
  mesh.name = 'sky';
  return mesh;
}

function updateSky(
  sky: THREE.Mesh,
  sun: THREE.DirectionalLight,
  hemi: THREE.HemisphereLight,
  ambient: THREE.AmbientLight,
  weather: WeatherVisual,
  carPos: THREE.Vector3,
): void {
  const hours = weather.todHours;
  const ang = ((hours - 6) / 24) * Math.PI * 2;
  const elev = Math.sin(ang);
  const sunDir = new THREE.Vector3(Math.cos(ang) * 0.7, Math.max(-0.15, elev), Math.sin(ang) * 0.45).normalize();
  sun.position.copy(carPos).addScaledVector(sunDir, 80);
  const day = THREE.MathUtils.clamp(elev * 1.4, 0, 1);
  const dusk = THREE.MathUtils.clamp(1 - Math.abs(elev) * 2.2, 0, 1);
  const night = 1 - THREE.MathUtils.clamp(elev + 0.15, 0, 1);
  const over = weather.overcast;
  sun.intensity = (0.18 + day * 1.45) * (1 - over * 0.45) * (1 - weather.rain * 0.25);
  sun.color.setHSL(0.11, 0.35 + dusk * 0.3, 0.72 - night * 0.25);
  hemi.intensity = 0.42 + day * 0.62;
  ambient.intensity = 0.18 + night * 0.08 + over * 0.08;
  const mat = sky.material as THREE.ShaderMaterial;
  const horizon = new THREE.Color(0xf6d2b0).lerp(new THREE.Color(0xf3c2a4), dusk * 0.35);
  const zenith = new THREE.Color(0xc9c4e0).lerp(new THREE.Color(0xb7c6de), 0.35);
  if (night > 0.72) {
    horizon.multiplyScalar(0.35);
    zenith.multiplyScalar(0.28);
  }
  void day;
  void over;
  mat.uniforms.uHorizon.value.copy(horizon);
  mat.uniforms.uZenith.value.copy(zenith);
  mat.uniforms.uSunDir.value.copy(sunDir);
  sky.position.copy(carPos);
}

function makePrecip(count: number, color: number, size: number): THREE.Points {
  const pos = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 50;
    pos[i * 3 + 1] = Math.random() * 22;
    pos[i * 3 + 2] = (Math.random() - 0.5) * 50;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color, size, transparent: true, opacity: 0, depthWrite: false });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  return pts;
}

function updatePrecip(pts: THREE.Points, car: THREE.Vector3, amount: number, time: number, fall: number): void {
  const mat = pts.material as THREE.PointsMaterial;
  mat.opacity = amount * 0.75;
  pts.visible = amount > 0.02;
  if (!pts.visible) return;
  pts.position.set(car.x, car.y, car.z);
  const pos = pts.geometry.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    let y = pos.getY(i) - fall * 0.016 * (0.7 + amount);
    if (y < 0) y = 18 + Math.random() * 4;
    pos.setY(i, y);
    pos.setX(i, pos.getX(i) + Math.sin(time + i) * 0.01);
  }
  pos.needsUpdate = true;
}

export function applyPmrem(renderer: THREE.WebGLRenderer, scene: THREE.Scene): void {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.add(new THREE.HemisphereLight(0xd7ecff, 0x8aa56a, 1.35));
  const key = new THREE.DirectionalLight(0xfff4e0, 1.4);
  key.position.set(4, 8, 6);
  const fill = new THREE.DirectionalLight(0xc5d8ee, 0.7);
  fill.position.set(-6, 3, -4);
  envScene.add(key, fill);
  const sky = makeSky();
  envScene.add(sky);
  const rt = pmrem.fromScene(envScene, 0.04);
  scene.environment = rt.texture;
  pmrem.dispose();
}

void createSurfaceTextureSet;
