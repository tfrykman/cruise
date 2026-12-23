import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { createDrivingGloves, type DrivingGloves } from './gloves';
import type { VehicleState } from './physics';

export interface MustangVisual {
  root: THREE.Group;
  model: THREE.Object3D;
  gloves: DrivingGloves;
  windshield: THREE.Mesh | null;
  mirrors: { rear: THREE.Mesh | null; left: THREE.Mesh | null };
  wipers: THREE.Object3D[];
  needles: { speed: THREE.Object3D; tach: THREE.Object3D };
  cbDisplay: THREE.Mesh;
  wheelSpin: THREE.Object3D[];
  brakeMats: THREE.MeshStandardMaterial[];
  lightMats: THREE.MeshStandardMaterial[];
  exhaust: THREE.Points;
  debris: THREE.Group;
  rainAmount: number;
  crackAmount: number;
  wiperPhase: number;
  lightState: { headlights: boolean; braking: boolean; tail: number; head: number };
  update: (state: VehicleState, dt: number, opts: VisualOpts) => void;
  setCrack: (v: number) => void;
  triggerBackfire: () => void;
  detachPart: (kind: 'hood' | 'bumper' | 'fender') => void;
}

export interface VisualOpts {
  steer: number;
  headlights: boolean;
  braking: boolean;
  raining: boolean;
  shifting: boolean;
  radioReach: boolean;
  cabin: boolean;
}

export async function loadMustang(): Promise<MustangVisual> {
  const loader = new GLTFLoader();
  loader.setMeshoptDecoder(MeshoptDecoder);
  const gltf = await loader.loadAsync('./models/mustang69_optimized.glb');
  const model = gltf.scene;
  model.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      if (std.isMeshStandardMaterial) {
        std.envMapIntensity = 1.7;
        if (std.color && std.color.getHex() < 0x222222) std.color.offsetHSL(0, 0, 0.08);
        if ((std.name || '').includes('1210060001') || mesh.name.includes('1210060001')) {
          const paint = new THREE.MeshPhysicalMaterial({
            color: 0x3f5c46,
            metalness: 0.22,
            roughness: 0.52,
            clearcoat: 0.18,
            clearcoatRoughness: 0.55,
            envMapIntensity: 1.15,
          });
          mesh.material = paint;
        }
        if (mesh.name.includes('Gloss_Black') || mesh.name.includes('Exhaust') || mesh.name.includes('Rim') || mesh.name.includes('Bumper')) {
          std.metalness = 0.92;
          std.roughness = 0.16;
          std.envMapIntensity = 2.4;
          if (mesh.name.includes('Bumper') || mesh.name.includes('Exhaust')) std.color = new THREE.Color(0xd5d8dc);
        }
        if (mesh.name === 'WindshieldGlass') {
          std.transparent = true;
          std.opacity = 0.22;
          std.roughness = 0.05;
          std.metalness = 0.05;
          std.depthWrite = false;
        } else if (mesh.name.includes('Glass')) {
          std.transparent = true;
          std.opacity = 0.84;
          std.color = new THREE.Color(0x0b1210);
          std.roughness = 0.08;
          std.metalness = 0.18;
          std.depthWrite = false;
        }
      }
    }
  });

  // Hide placeholder blob hands from the starter GLB; custom leather gloves replace them.
  model.traverse((o) => {
    if (/^(DriverHand_|Finger_|Palm_|Sleeve_|Thumb_|Wrist_)/.test(o.name)) o.visible = false;
  });

  const root = new THREE.Group();
  const visual = new THREE.Group();
  visual.rotation.y = Math.PI; // GLB nose is -Z; physics forward is +Z.

  // Extract the GLB leather wheel before the visual yaw so model space stays intact.
  const wheelHub = extractSteeringWheel(model);
  const gloves = createDrivingGloves();
  wheelHub.add(gloves.left, gloves.right);

  visual.add(model);
  visual.add(wheelHub);
  const cabinLight = new THREE.PointLight(0xffe6c8, 0.42, 1.35, 1.8);
  cabinLight.position.set(-0.22, 1.05, 0.02);
  visual.add(cabinLight);
  const tailL = makeTailLight();
  const tailR = makeTailLight();
  tailL.position.set(-0.58, 0.74, 2.22);
  tailR.position.set(0.58, 0.74, 2.22);
  const tailGlow = new THREE.PointLight(0xff2a18, 0.15, 4.5, 1.6);
  tailGlow.position.set(0, 0.7, 2.35);
  tailGlow.name = 'tailGlowLight';
  const lampL = makeHeadLamp();
  const lampR = makeHeadLamp();
  lampL.position.set(-0.62, 0.66, -2.18);
  lampR.position.set(0.62, 0.66, -2.18);
  lampL.rotation.y = Math.PI;
  lampR.rotation.y = Math.PI;
  visual.add(tailL, tailR, tailGlow, lampL, lampR, makeCenterStripe(), makeChromeRear());
  root.add(visual);
  root.add(makeContactShadow());

  const windshield = model.getObjectByName('WindshieldGlass') as THREE.Mesh | null;
  const rainCanvas = document.createElement('canvas');
  rainCanvas.width = 1024; rainCanvas.height = 512;
  const rainTex = new THREE.CanvasTexture(rainCanvas);
  rainTex.colorSpace = THREE.SRGBColorSpace;
  rainTex.wrapS = rainTex.wrapT = THREE.ClampToEdgeWrapping;
  if (windshield) {
    windshield.renderOrder = 1;
    windshield.updateMatrix();
    const overlayGeo = windshield.geometry.clone();
    assignWorldPlanarUVs(overlayGeo, windshield);
    const overlay = new THREE.Mesh(
      overlayGeo,
      new THREE.MeshBasicMaterial({
        map: rainTex,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        opacity: 1,
        side: THREE.DoubleSide,
      }),
    );
    overlay.name = 'WindshieldFx';
    overlay.position.copy(windshield.position);
    overlay.quaternion.copy(windshield.quaternion);
    overlay.scale.copy(windshield.scale);
    // Keep FX on the outer face of the glass so the interior mirror stays in front.
    overlay.translateZ(-0.004);
    overlay.renderOrder = 1;
    overlay.material.depthTest = true;
    windshield.parent?.add(overlay);
    windshield.userData.overlay = overlay;
    windshield.userData.rainCanvas = rainCanvas;
    windshield.userData.rainTex = rainTex;
  }

  prepareMirrorMesh(model.getObjectByName('MirrorRearview') as THREE.Mesh | null);
  prepareMirrorMesh(model.getObjectByName('MirrorLeft') as THREE.Mesh | null);
  prepareMirrorMesh(model.getObjectByName('MirrorRight') as THREE.Mesh | null);

  const needles = makeNeedles();
  visual.add(needles.group);

  const cbDisplay = makeCbDisplay();
  const cb = model.getObjectByName('CBRadio');
  if (cb) cb.add(cbDisplay);
  else {
    cbDisplay.position.set(-0.15, 1.23, -0.03);
    visual.add(cbDisplay);
  }

  const mirrors = {
    rear: model.getObjectByName('MirrorRearview') as THREE.Mesh | null,
    left: model.getObjectByName('MirrorLeft') as THREE.Mesh | null,
  };

  const wipers = [model.getObjectByName('WiperLeft'), model.getObjectByName('WiperRight')].filter(Boolean) as THREE.Object3D[];

  const brakeMats: THREE.MeshStandardMaterial[] = [];
  const lightMats: THREE.MeshStandardMaterial[] = [];
  model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      if (!std.isMeshStandardMaterial) continue;
      if ((std.name || '').includes('Brake') || mesh.name.includes('Brake')) brakeMats.push(std);
      if ((std.name || '').includes('Light') || mesh.name.includes('Light')) lightMats.push(std);
    }
  });

  const wheelSpin = splitWheels(model, visual);

  const exhaust = makeExhaust();
  exhaust.position.set(0.35, 0.28, 2.15);
  visual.add(exhaust);

  const debris = new THREE.Group();
  root.add(debris);

  const stateVis: MustangVisual = {
    root, model, gloves, windshield, mirrors, wipers,
    needles: { speed: needles.speed, tach: needles.tach },
    cbDisplay, wheelSpin, brakeMats, lightMats, exhaust, debris,
    rainAmount: 0, crackAmount: 0, wiperPhase: 0,
    lightState: { headlights: false, braking: false, tail: 0.35, head: 0.08 },
    setCrack(v: number) { stateVis.crackAmount = v; },
    triggerBackfire() {
      const mat = exhaust.material as THREE.PointsMaterial;
      mat.opacity = 1;
      exhaust.userData.life = 0.18;
    },
    detachPart(kind) {
      const geo = kind === 'hood' ? new THREE.BoxGeometry(1.3, 0.06, 1.1)
        : kind === 'bumper' ? new THREE.BoxGeometry(1.6, 0.16, 0.22)
        : new THREE.BoxGeometry(0.18, 0.45, 0.9);
      const mesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0x1a1c1e, metalness: 0.6, roughness: 0.35 }));
      mesh.position.copy(root.position);
      mesh.position.y += 0.7;
      mesh.userData.vel = new THREE.Vector3((Math.random() - 0.5) * 6, 3 + Math.random() * 3, (Math.random() - 0.5) * 6);
      mesh.userData.spin = new THREE.Vector3(Math.random() * 6, Math.random() * 6, Math.random() * 6);
      debris.add(mesh);
    },
    update(st, dt, opts) {
      root.position.set(st.x, st.y, st.z);
      root.rotation.set(st.pitch, st.yaw, st.roll);
      // Match the flipped drivetrain steer: a left command turns the wheel counter-clockwise.
      wheelHub.rotation.z = opts.steer * 0.85;
      gloves.setSteer(opts.steer);
      if (opts.shifting) gloves.setRightAction('shift', 1);
      else if (opts.radioReach) gloves.setRightAction('radio', 1);
      else gloves.setRightAction('wheel', 0);
      gloves.update(dt);

      const mph = st.speed * 2.236936;
      needles.speed.rotation.z = THREE.MathUtils.degToRad(120 - (mph / 140) * 240);
      needles.tach.rotation.z = THREE.MathUtils.degToRad(120 - (st.rpm / 7000) * 240);

      for (let i = 0; i < wheelSpin.length; i++) {
        wheelSpin[i].rotation.x = st.wheels[Math.min(i, st.wheels.length - 1)]?.spin ?? 0;
      }
      for (const m of brakeMats) {
        m.emissive = new THREE.Color(opts.braking ? 0xff2200 : 0x220000);
        m.emissiveIntensity = opts.braking ? 1.4 : 0.15;
      }
      for (const m of lightMats) {
        m.emissive = new THREE.Color(opts.headlights ? 0xfff1c8 : 0x111111);
        m.emissiveIntensity = opts.headlights ? 2.4 : 0.12;
      }
      for (const lamp of [lampL, lampR]) {
        const mat = lamp.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity = opts.headlights ? 3.2 : 0.08;
        mat.color = new THREE.Color(opts.headlights ? 0xfff4d2 : 0x3a3a36);
      }
      const tailLevel = opts.braking ? 4.6 : opts.headlights ? 2.8 : 0.35;
      for (const lamp of [tailL, tailR]) {
        lamp.traverse((o) => {
          const mesh = o as THREE.Mesh;
          if (!mesh.isMesh) return;
          const mat = mesh.material as THREE.MeshStandardMaterial;
          mat.emissiveIntensity = tailLevel;
        });
      }
      tailGlow.intensity = opts.braking ? 2.8 : opts.headlights ? 1.5 : 0.12;
      stateVis.lightState = {
        headlights: opts.headlights,
        braking: opts.braking,
        tail: tailLevel,
        head: opts.headlights ? 3.2 : 0.08,
      };

      const raining = opts.raining;
      stateVis.rainAmount += ((raining ? 1 : 0) - stateVis.rainAmount) * Math.min(1, dt * 0.6);
      if (raining) stateVis.wiperPhase += dt * 2.4;
      else stateVis.wiperPhase += (0 - (stateVis.wiperPhase % (Math.PI * 2))) * dt;
      const sweep = Math.sin(stateVis.wiperPhase) * 0.9;
      if (wipers[0]) wipers[0].rotation.z = sweep;
      if (wipers[1]) wipers[1].rotation.z = sweep;
      paintWindshield(windshield, stateVis.rainAmount, stateVis.crackAmount, raining ? sweep : 0);

      const exMat = exhaust.material as THREE.PointsMaterial;
      exhaust.userData.life = Math.max(0, (exhaust.userData.life || 0) - dt);
      exMat.opacity = exhaust.userData.life > 0 ? 0.9 : 0;
      exhaust.visible = exMat.opacity > 0.02;

      for (const child of [...debris.children]) {
        const mesh = child as THREE.Mesh;
        const vel = mesh.userData.vel as THREE.Vector3;
        const spin = mesh.userData.spin as THREE.Vector3;
        vel.y -= 9.81 * dt;
        mesh.position.addScaledVector(vel, dt);
        mesh.rotation.x += spin.x * dt;
        mesh.rotation.y += spin.y * dt;
        if (mesh.position.y < 0) {
          mesh.position.y = 0;
          vel.multiplyScalar(0.4);
          vel.y *= -0.2;
        }
      }
    },
  };
  return stateVis;
}

function makeTailLight(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'tailGlow';
  for (let i = 0; i < 3; i++) {
    const bar = new THREE.Mesh(
      new THREE.BoxGeometry(0.045, 0.16, 0.035),
      new THREE.MeshStandardMaterial({
        color: 0x7a1210,
        emissive: 0xff2418,
        emissiveIntensity: 0.35,
        roughness: 0.28,
        metalness: 0.15,
      }),
    );
    bar.position.x = (i - 1) * 0.058;
    group.add(bar);
  }
  return group;
}

function makeHeadLamp(): THREE.Mesh {
  const mesh = new THREE.Mesh(
    new THREE.CircleGeometry(0.11, 18),
    new THREE.MeshStandardMaterial({
      color: 0x3a3a36,
      emissive: 0xfff1c4,
      emissiveIntensity: 0.08,
      roughness: 0.22,
      metalness: 0.35,
    }),
  );
  mesh.name = 'headLamp';
  return mesh;
}

function makeCenterStripe(): THREE.Group {
  const group = new THREE.Group();
  group.name = 'deckStripe';
  const mat = new THREE.MeshStandardMaterial({ color: 0x121412, roughness: 0.72, metalness: 0.08 });
  const hood = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.016, 1.25), mat);
  hood.position.set(0, 0.98, -1.2);
  const roof = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.016, 0.95), mat);
  roof.position.set(0, 1.32, 0.12);
  const deck = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.016, 0.85), mat);
  deck.position.set(0, 1.06, 1.42);
  group.add(hood, roof, deck);
  return group;
}

function makeChromeRear(): THREE.Group {
  const group = new THREE.Group();
  const chrome = new THREE.MeshStandardMaterial({ color: 0xe4e7ea, metalness: 0.95, roughness: 0.14 });
  const bumper = new THREE.Mesh(new THREE.BoxGeometry(1.72, 0.08, 0.08), chrome);
  bumper.position.set(0, 0.46, 2.36);
  const tipL = new THREE.Mesh(new THREE.CylinderGeometry(0.035, 0.035, 0.12, 12), chrome);
  const tipR = tipL.clone();
  tipL.rotation.x = Math.PI / 2;
  tipR.rotation.x = Math.PI / 2;
  tipL.position.set(-0.28, 0.3, 2.32);
  tipR.position.set(0.28, 0.3, 2.32);
  group.add(bumper, tipL, tipR);
  return group;
}

function makeContactShadow(): THREE.Mesh {
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(64, 64, 8, 64, 64, 62);
  grad.addColorStop(0, 'rgba(0,0,0,0.62)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0.28)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 128, 128);
  const tex = new THREE.CanvasTexture(canvas);
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(2.3, 4.6),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.9 }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = 0.018;
  mesh.renderOrder = 2;
  mesh.name = 'contactShadow';
  return mesh;
}

function assignWorldPlanarUVs(geo: THREE.BufferGeometry, mesh: THREE.Mesh): void {
  const pos = geo.attributes.position;
  const v = new THREE.Vector3();
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrix);
    minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
    minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
  }
  const uv = new Float32Array(pos.count * 2);
  const dx = Math.max(1e-5, maxX - minX);
  const dy = Math.max(1e-5, maxY - minY);
  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrix);
    uv[i * 2] = (v.x - minX) / dx;
    uv[i * 2 + 1] = (v.y - minY) / dy;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

function prepareMirrorMesh(mesh: THREE.Mesh | null): void {
  if (!mesh) return;
  const geo = mesh.geometry.clone();
  const pos = geo.attributes.position;
  const nrm = geo.attributes.normal;
  const normal = new THREE.Vector3();
  if (nrm) {
    for (let i = 0; i < nrm.count; i++) normal.add(new THREE.Vector3().fromBufferAttribute(nrm, i));
    normal.normalize();
  } else {
    normal.set(0, 0, 1);
  }
  const tangent = new THREE.Vector3(0, 1, 0).cross(normal);
  if (tangent.lengthSq() < 1e-4) tangent.set(1, 0, 0).cross(normal);
  tangent.normalize();
  const bitangent = new THREE.Vector3().crossVectors(normal, tangent).normalize();
  const p = new THREE.Vector3();
  let minT = Infinity, maxT = -Infinity, minB = Infinity, maxB = -Infinity;
  const ts: number[] = [];
  const bs: number[] = [];
  for (let i = 0; i < pos.count; i++) {
    p.fromBufferAttribute(pos, i);
    const t = p.dot(tangent);
    const b = p.dot(bitangent);
    ts.push(t); bs.push(b);
    minT = Math.min(minT, t); maxT = Math.max(maxT, t);
    minB = Math.min(minB, b); maxB = Math.max(maxB, b);
  }
  const uv = new Float32Array(pos.count * 2);
  const dt = Math.max(1e-5, maxT - minT);
  const db = Math.max(1e-5, maxB - minB);
  for (let i = 0; i < pos.count; i++) {
    uv[i * 2] = (ts[i] - minT) / dt;
    uv[i * 2 + 1] = (bs[i] - minB) / db;
  }
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  mesh.geometry = geo;
}

function extractSteeringWheel(model: THREE.Object3D): THREE.Group {
  const pivot = new THREE.Group();
  pivot.name = 'steerHub';
  const center = new THREE.Vector3(-0.40, 0.845, -0.16);
  pivot.position.copy(center);

  const src = model.getObjectByName('MustangMI_Cabin1') as THREE.Mesh | undefined;
  if (!src || !(src as THREE.Mesh).isMesh) return pivot;

  model.updateMatrixWorld(true);
  src.updateMatrix();
  const toModel = src.matrix.clone();
  const geo = src.geometry.index ? src.geometry.toNonIndexed() : src.geometry.clone();
  const pos = geo.attributes.position;
  const wheelIds: number[] = [];
  const keepIds: number[] = [];
  const v = new THREE.Vector3();
  const axisC = new THREE.Vector3(-0.40, 0.845, -0.16);
  for (let i = 0; i < pos.count; i += 3) {
    let wheel = true;
    for (let k = 0; k < 3; k++) {
      v.fromBufferAttribute(pos, i + k).applyMatrix4(toModel);
      const r = Math.hypot(v.x - axisC.x, v.y - axisC.y);
      if (!(v.x < -0.15 && r < 0.235 && v.y > 0.68 && v.y < 1.01 && v.z > -0.30 && v.z < -0.05)) wheel = false;
    }
    const bucket = wheel ? wheelIds : keepIds;
    bucket.push(i, i + 1, i + 2);
  }
  // Keep the leftover cabin shell in the source mesh's local space.
  src.geometry = bakeGeometry(geo, keepIds, new THREE.Matrix4(), null);
  if (wheelIds.length) {
    const wheelGeo = bakeGeometry(geo, wheelIds, toModel, center);
    const wheel = new THREE.Mesh(wheelGeo, src.material);
    wheel.name = 'SteeringWheel';
    wheel.castShadow = true;
    wheel.receiveShadow = true;
    pivot.add(wheel);
  }
  return pivot;
}

function bakeGeometry(
  src: THREE.BufferGeometry,
  ids: number[],
  toModel: THREE.Matrix4,
  origin: THREE.Vector3 | null,
): THREE.BufferGeometry {
  const srcPos = src.attributes.position;
  const srcN = src.attributes.normal;
  const srcUv = src.attributes.uv;
  const p = new Float32Array(ids.length * 3);
  const n = srcN ? new Float32Array(ids.length * 3) : null;
  const uv = srcUv ? new Float32Array(ids.length * 2) : null;
  const tmp = new THREE.Vector3();
  const nrm = new THREE.Vector3();
  const normalMat = new THREE.Matrix3().getNormalMatrix(toModel);
  ids.forEach((vi, k) => {
    tmp.fromBufferAttribute(srcPos, vi).applyMatrix4(toModel);
    if (origin) tmp.sub(origin);
    p[k * 3] = tmp.x; p[k * 3 + 1] = tmp.y; p[k * 3 + 2] = tmp.z;
    if (n && srcN) {
      nrm.fromBufferAttribute(srcN, vi).applyMatrix3(normalMat).normalize();
      n[k * 3] = nrm.x; n[k * 3 + 1] = nrm.y; n[k * 3 + 2] = nrm.z;
    }
    if (uv && srcUv) {
      uv[k * 2] = srcUv.getX(vi);
      uv[k * 2 + 1] = srcUv.getY(vi);
    }
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(p, 3));
  if (n) geo.setAttribute('normal', new THREE.BufferAttribute(n, 3));
  else geo.computeVertexNormals();
  if (uv) geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return geo;
}

function makeNeedles(): { group: THREE.Group; speed: THREE.Object3D; tach: THREE.Object3D } {
  const group = new THREE.Group();
  const make = (x: number) => {
    const pivot = new THREE.Group();
    const needle = new THREE.Mesh(
      new THREE.BoxGeometry(0.006, 0.038, 0.004),
      new THREE.MeshBasicMaterial({ color: 0xff5533 }),
    );
    needle.position.y = 0.016;
    pivot.add(needle);
    pivot.position.set(x, 0.86, -0.30);
    pivot.rotation.x = -0.35;
    return pivot;
  };
  const tach = make(-0.40);
  const speed = make(-0.31);
  group.add(tach, speed);
  return { group, speed, tach };
}

function makeCbDisplay(): THREE.Mesh {
  const c = document.createElement('canvas');
  c.width = 128; c.height = 48;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#1a0c04';
  ctx.fillRect(0, 0, 128, 48);
  ctx.fillStyle = '#ff9a2a';
  ctx.font = 'bold 28px monospace';
  ctx.fillText('CH 19', 18, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(0.07, 0.026),
    new THREE.MeshBasicMaterial({ map: tex }),
  );
  mesh.position.set(-0.03, 0.0, 0.06);
  return mesh;
}

function splitWheels(model: THREE.Object3D, visual: THREE.Object3D): THREE.Object3D[] {
  const sources: THREE.Mesh[] = [];
  model.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh && (mesh.name.includes('Tyre') || mesh.name.includes('Rim') || mesh.name.includes('Brake'))) sources.push(mesh);
  });
  if (!sources.length) return [];

  visual.updateMatrixWorld(true);
  const corners = [
    { x: 0.78, z: 1.32 },
    { x: -0.78, z: 1.32 },
    { x: 0.78, z: -1.28 },
    { x: -0.78, z: -1.28 },
  ];
  const pivots = corners.map((c, i) => {
    const g = new THREE.Group();
    g.name = 'wheelPivot' + i;
    g.position.set(c.x, 0.33, c.z);
    visual.add(g);
    return g;
  });
  visual.updateMatrixWorld(true);

  for (const mesh of sources) {
    mesh.updateWorldMatrix(true, false);
    const geo = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
    const pos = geo.attributes.position;
    const buckets: number[][] = [[], [], [], []];
    const v = new THREE.Vector3();
    for (let i = 0; i < pos.count; i += 3) {
      v.fromBufferAttribute(pos, i).applyMatrix4(mesh.matrixWorld);
      let best = 0;
      let bestD = Infinity;
      for (let c = 0; c < 4; c++) {
        const d = (v.x - corners[c].x) ** 2 + (v.z - corners[c].z) ** 2;
        if (d < bestD) { bestD = d; best = c; }
      }
      buckets[best].push(i, i + 1, i + 2);
    }
    mesh.visible = false;
    buckets.forEach((ids, c) => {
      if (!ids.length) return;
      const part = new THREE.BufferGeometry();
      const srcPos = geo.attributes.position;
      const srcN = geo.attributes.normal;
      const srcUv = geo.attributes.uv;
      const p = new Float32Array(ids.length * 3);
      const n = srcN ? new Float32Array(ids.length * 3) : null;
      const uv = srcUv ? new Float32Array(ids.length * 2) : null;
      const tmp = new THREE.Vector3();
      const nrm = new THREE.Vector3();
      const normalMat = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
      ids.forEach((vi, k) => {
        tmp.fromBufferAttribute(srcPos, vi).applyMatrix4(mesh.matrixWorld);
        tmp.x -= corners[c].x;
        tmp.y -= 0.33;
        tmp.z -= corners[c].z;
        p[k * 3] = tmp.x; p[k * 3 + 1] = tmp.y; p[k * 3 + 2] = tmp.z;
        if (n && srcN) {
          nrm.fromBufferAttribute(srcN, vi).applyMatrix3(normalMat).normalize();
          n[k * 3] = nrm.x; n[k * 3 + 1] = nrm.y; n[k * 3 + 2] = nrm.z;
        }
        if (uv && srcUv) {
          uv[k * 2] = srcUv.getX(vi);
          uv[k * 2 + 1] = srcUv.getY(vi);
        }
      });
      part.setAttribute('position', new THREE.BufferAttribute(p, 3));
      if (n) part.setAttribute('normal', new THREE.BufferAttribute(n, 3));
      else part.computeVertexNormals();
      if (uv) part.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      const cloned = new THREE.Mesh(part, mesh.material);
      cloned.castShadow = true;
      pivots[c].add(cloned);
    });
  }
  return pivots;
}

function makeExhaust(): THREE.Points {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(18);
  for (let i = 0; i < 6; i++) {
    pos[i * 3] = (Math.random() - 0.5) * 0.08;
    pos[i * 3 + 1] = Math.random() * 0.08;
    pos[i * 3 + 2] = Math.random() * 0.2;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const mat = new THREE.PointsMaterial({ color: 0xffaa55, size: 0.12, transparent: true, opacity: 0, depthWrite: false });
  const pts = new THREE.Points(geo, mat);
  pts.userData.life = 0;
  return pts;
}

function paintWindshield(glass: THREE.Mesh | null, rain: number, crack: number, sweep: number): void {
  if (!glass) return;
  const canvas = glass.userData.rainCanvas as HTMLCanvasElement | undefined;
  const tex = glass.userData.rainTex as THREE.CanvasTexture | undefined;
  if (!canvas || !tex) return;
  const ctx = canvas.getContext('2d')!;
  const w = canvas.width, h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  if (rain > 0.02) {
    ctx.fillStyle = `rgba(168,190,206,${0.10 + rain * 0.22})`;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 220; i++) {
      const x = (i * 97 + (i % 7) * 13) % w;
      const y = (i * 53 + (i % 5) * 29) % h;
      const rw = 1.6 + (i % 4) * 0.7;
      const rh = 2.4 + (i % 5) * 0.9;
      ctx.fillStyle = `rgba(236,244,250,${0.28 + rain * 0.45})`;
      ctx.beginPath();
      ctx.ellipse(x, y, rw, rh, 0.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = `rgba(255,255,255,${0.18 + rain * 0.2})`;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x, y + rh);
      ctx.lineTo(x + ((i % 3) - 1) * 1.5, y + rh + 8 + (i % 6));
      ctx.stroke();
    }
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.strokeStyle = 'rgba(0,0,0,0.96)';
    ctx.lineCap = 'round';
    ctx.lineWidth = 78;
    ctx.beginPath();
    ctx.arc(w * 0.30, h * 1.02, h * 0.78, -2.55 + sweep * 0.35, -0.55 + sweep * 0.35);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(w * 0.70, h * 1.02, h * 0.78, -2.60 + sweep * 0.35, -0.62 + sweep * 0.35);
    ctx.stroke();
    ctx.restore();
  }
  if (crack > 0.02) drawOrganicCrack(ctx, w * 0.74, h * 0.34, crack);
  tex.needsUpdate = true;
}

function drawOrganicCrack(ctx: CanvasRenderingContext2D, cx: number, cy: number, crack: number): void {
  ctx.save();
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  const branches = 11;
  for (let i = 0; i < branches; i++) {
    let x = cx, y = cy;
    let ang = (i / branches) * Math.PI * 2 + 0.41;
    ctx.beginPath();
    ctx.moveTo(x, y);
    const segs = 6 + Math.floor(crack * 5);
    ctx.strokeStyle = `rgba(250,253,255,${0.82 + crack * 0.16})`;
    ctx.lineWidth = 2.1 + (i % 3) * 0.45;
    for (let s = 0; s < segs; s++) {
      ang += Math.sin(i * 9.7 + s * 2.9) * 0.62 + Math.cos(i * 3.1 + s) * 0.18;
      const step = 11 + crack * 18 + (s % 4) * 2.4;
      x += Math.cos(ang) * step;
      y += Math.sin(ang) * step * 0.78;
      ctx.lineTo(x, y);
      if (s === 2 || s === 4) {
        const bx = x, by = y;
        ctx.moveTo(bx, by);
        const bang = ang + (s === 2 ? 0.95 : -1.05);
        ctx.lineTo(bx + Math.cos(bang) * (16 + crack * 22), by + Math.sin(bang) * (12 + crack * 16));
        ctx.moveTo(bx, by);
      }
    }
    ctx.stroke();
  }
  ctx.restore();
}
