import * as THREE from 'three';

export type TimeOfDay = 'day' | 'sunset' | 'night';

export const SKY_PRESETS: Record<TimeOfDay, { bg: number; fog: number; sun: number; sunIntensity: number; ambient: number }> = {
  day:    { bg: 0x87ceeb, fog: 0xaad8f0, sun: 0xfff6e5, sunIntensity: 1.4, ambient: 0.65 },
  sunset: { bg: 0xf48c5b, fog: 0xe87a5d, sun: 0xffb36b, sunIntensity: 1.1, ambient: 0.5 },
  night:  { bg: 0x0b132b, fog: 0x111d3a, sun: 0x7ea8ff, sunIntensity: 0.35, ambient: 0.25 },
};

export function applyAtmosphere(scene: THREE.Scene, sun: THREE.DirectionalLight, ambient: THREE.AmbientLight, tod: TimeOfDay) {
  const p = SKY_PRESETS[tod];
  scene.background = new THREE.Color(p.bg);
  scene.fog = new THREE.FogExp2(p.fog, 0.0022);
  sun.color.setHex(p.sun);
  sun.intensity = p.sunIntensity;
  ambient.intensity = p.ambient;
}
