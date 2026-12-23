import * as THREE from 'three';

export interface RoadConfig {
  width: number;
  segmentLength: number;
  maxCurvature: number;
  maxSlope: number;
  bankFactor: number;
}

export function generateProceduralSpline(seed: number, controlPoints = 80, cfg: RoadConfig): THREE.CatmullRomCurve3 {
  let s = seed >>> 0;
  const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pts: THREE.Vector3[] = [];
  let x = 0, y = 0, z = 0, heading = 0;
  for (let i = 0; i < controlPoints; i++) {
    pts.push(new THREE.Vector3(x, y, z));
    heading += (rand() - 0.5) * cfg.maxCurvature;
    y += (rand() - 0.5) * cfg.maxSlope * cfg.segmentLength;
    x += Math.sin(heading) * cfg.segmentLength;
    z -= Math.cos(heading) * cfg.segmentLength;
  }
  return new THREE.CatmullRomCurve3(pts, false, 'catmullrom', 0.5);
}
