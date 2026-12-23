export interface MapManifest {
  name: string;
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
  cols: number;
  rows: number;
  spacing: number;
  elevation: { min: number; max: number };
}

export interface RoadFeature {
  name: string;
  highway: string;
  surface: string;
  width: number;
  rallyTrail: boolean;
  points: [number, number, number][];
}

export interface AreaPack {
  water: { name: string; area: boolean; points: [number, number, number][] }[];
  forests: { points: [number, number, number][] }[];
}

export interface SurfaceHit {
  surface: 'asphalt' | 'wet_asphalt' | 'gravel' | 'dirt' | 'snow';
  roadName: string;
  onRoad: boolean;
  dist: number;
}

export class PeninsulaMap {
  readonly manifest: MapManifest;
  readonly heights: Float32Array;
  readonly roads: RoadFeature[];
  readonly areas: AreaPack;
  readonly waterLevel: number;
  spawn = { x: 0, y: 180, z: 0, yaw: 0 };
  repair = { x: 0, z: 0, yaw: 0 };

  constructor(manifest: MapManifest, heights: Float32Array, roads: RoadFeature[], areas: AreaPack) {
    this.manifest = manifest;
    this.heights = heights;
    this.roads = roads;
    this.areas = areas;
    this.waterLevel = manifest.elevation.min + 0.55;
    this.pickSpawnAndRepair();
  }

  heightAt(x: number, z: number): number {
    const { minX, minZ, cols, rows, spacing } = this.manifest;
    const fx = (x - minX) / spacing;
    const fz = (z - minZ) / spacing;
    const x0 = Math.max(0, Math.min(cols - 2, Math.floor(fx)));
    const z0 = Math.max(0, Math.min(rows - 2, Math.floor(fz)));
    const tx = Math.max(0, Math.min(1, fx - x0));
    const tz = Math.max(0, Math.min(1, fz - z0));
    const i00 = z0 * cols + x0;
    const h00 = this.heights[i00];
    const h10 = this.heights[i00 + 1];
    const h01 = this.heights[i00 + cols];
    const h11 = this.heights[i00 + cols + 1];
    return (h00 * (1 - tx) + h10 * tx) * (1 - tz) + (h01 * (1 - tx) + h11 * tx) * tz;
  }

  normalAt(x: number, z: number): { x: number; y: number; z: number } {
    const e = 2.2;
    const dx = this.heightAt(x + e, z) - this.heightAt(x - e, z);
    const dz = this.heightAt(x, z + e) - this.heightAt(x, z - e);
    const nx = -dx;
    const ny = 2 * e;
    const nz = -dz;
    const len = Math.hypot(nx, ny, nz) || 1;
    return { x: nx / len, y: ny / len, z: nz / len };
  }

  inBounds(x: number, z: number, pad = 20): boolean {
    const m = this.manifest;
    return x > m.minX + pad && x < m.maxX - pad && z > m.minZ + pad && z < m.maxZ - pad;
  }

  isWater(x: number, z: number): boolean {
    return this.heightAt(x, z) < this.waterLevel + 0.15;
  }

  surfaceAt(x: number, z: number, wet: boolean, snow: boolean): SurfaceHit {
    let best: SurfaceHit = {
      surface: snow ? 'snow' : 'dirt',
      roadName: '',
      onRoad: false,
      dist: 999,
    };
    for (const road of this.roads) {
      const half = Math.max(1.1, road.width * 0.5 + (road.rallyTrail ? 0.4 : 0.8));
      const d = distToPolyline(x, z, road.points);
      if (d < best.dist) {
        best.dist = d;
        best.roadName = road.name;
        if (d <= half) {
          best.onRoad = true;
          if (snow) best.surface = 'snow';
          else if (road.rallyTrail || road.surface === 'rally_gravel' || road.surface === 'gravel') best.surface = 'gravel';
          else if (road.surface === 'dirt') best.surface = 'dirt';
          else best.surface = wet ? 'wet_asphalt' : 'asphalt';
        }
      }
    }
    if (!best.onRoad && this.isWater(x, z)) {
      best.surface = wet ? 'wet_asphalt' : 'dirt';
    }
    return best;
  }

  nearestRoadPoint(prefer: string[]): { x: number; y: number; z: number; yaw: number; name: string } | null {
    const named = this.roads.filter((r) => prefer.includes(r.name) && r.points.length >= 2);
    const pool = named.length ? named : this.roads.filter((r) => r.surface === 'asphalt' && r.points.length >= 2);
    let best: { x: number; y: number; z: number; yaw: number; name: string } | null = null;
    let bestScore = -Infinity;
    for (const road of pool) {
      for (let i = 1; i < road.points.length; i++) {
        const a = road.points[i - 1];
        const b = road.points[i];
        const x = (a[0] + b[0]) * 0.5;
        const z = (a[2] + b[2]) * 0.5;
        if (this.isWater(x, z) || !this.inBounds(x, z, 40)) continue;
        const yaw = Math.atan2(b[0] - a[0], b[2] - a[2]);
        const score = (road.name === 'Shore Road' ? 50 : 0) + road.width - Math.abs(this.heightAt(x, z) - 182) * 0.05;
        if (score > bestScore) {
          bestScore = score;
          best = { x, y: this.heightAt(x, z), z, yaw, name: road.name };
        }
      }
    }
    return best;
  }

  private pickSpawnAndRepair(): void {
    const spawn = this.nearestRoadPoint(['Shore Road', 'Skyline Road', 'Middle Road']);
    if (spawn) this.spawn = spawn;
    const repair = this.nearestRoadPoint(['Skyline Road', 'Shore Road', 'Highland Road']);
    if (repair) {
      // Place the bay farther along Shore Road so spawn is not already inside it.
      const along = 90;
      this.repair = {
        x: repair.x + Math.sin(repair.yaw) * along + Math.cos(repair.yaw) * 8,
        z: repair.z + Math.cos(repair.yaw) * along - Math.sin(repair.yaw) * 8,
        yaw: repair.yaw,
      };
    }
  }
}

export async function loadPeninsulaMap(): Promise<PeninsulaMap> {
  const [manifest, roads, areas, heightBuf] = await Promise.all([
    fetch('./maps/peninsula/manifest.json').then((r) => r.json()),
    fetch('./maps/peninsula/roads.json').then((r) => r.json()),
    fetch('./maps/peninsula/areas.json').then((r) => r.json()),
    fetch('./maps/peninsula/height.f32').then((r) => r.arrayBuffer()),
  ]);
  return new PeninsulaMap(manifest, new Float32Array(heightBuf), roads, areas);
}

function distToPolyline(x: number, z: number, pts: [number, number, number][]): number {
  let best = Infinity;
  for (let i = 1; i < pts.length; i++) {
    const ax = pts[i - 1][0], az = pts[i - 1][2];
    const bx = pts[i][0], bz = pts[i][2];
    const dx = bx - ax, dz = bz - az;
    const len2 = dx * dx + dz * dz || 1;
    let t = ((x - ax) * dx + (z - az) * dz) / len2;
    t = Math.max(0, Math.min(1, t));
    const px = ax + dx * t, pz = az + dz * t;
    const d = Math.hypot(x - px, z - pz);
    if (d < best) best = d;
  }
  return best;
}
