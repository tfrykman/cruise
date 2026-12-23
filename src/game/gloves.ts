import * as THREE from 'three';

export interface DrivingGloves {
  left: THREE.Group;
  right: THREE.Group;
  setSteer: (angle: number) => void;
  setRightAction: (kind: 'wheel' | 'shift' | 'radio', t: number) => void;
  update: (dt: number) => void;
}

// Wooden rim centerline of the extracted Mustang wheel (outer radius ~0.235).
const GRIP_R = 0.198;
const CLOCK_10 = THREE.MathUtils.degToRad(120);
const CLOCK_2 = THREE.MathUtils.degToRad(60);

export function createDrivingGloves(): DrivingGloves {
  const leather = makeLeatherMaps();
  const left = buildArm(leather, -1);
  const right = buildArm(leather, 1);

  let rightMode: 'wheel' | 'shift' | 'radio' = 'wheel';
  let rightBlend = 0;
  const rightHome = right.position.clone();
  const rightHomeQuat = right.quaternion.clone();

  return {
    left,
    right,
    setSteer() {
      // Hands are parented to the wheel hub, so they rotate with the rim.
    },
    setRightAction(kind) {
      rightMode = kind;
    },
    update(dt: number) {
      const target = rightMode === 'wheel' ? 0 : 1;
      rightBlend += (target - rightBlend) * Math.min(1, dt * 8);
      if (rightMode === 'shift') {
        right.position.set(
          rightHome.x + rightBlend * 0.30,
          rightHome.y - rightBlend * 0.34,
          rightHome.z + rightBlend * 0.16,
        );
        right.quaternion.copy(rightHomeQuat);
        right.rotateX(rightBlend * 0.55);
        right.rotateZ(rightBlend * 0.35);
      } else if (rightMode === 'radio') {
        right.position.set(rightHome.x - rightBlend * 0.04, rightHome.y + rightBlend * 0.12, rightHome.z + rightBlend * 0.04);
        right.quaternion.copy(rightHomeQuat);
        right.rotateX(-rightBlend * 0.25);
      } else {
        right.position.copy(rightHome);
        right.quaternion.copy(rightHomeQuat);
      }
    },
  };
}

function gripAngle(side: number): number {
  return side < 0 ? CLOCK_10 : CLOCK_2;
}

function gripQuaternion(side: number): THREE.Quaternion {
  const ang = gripAngle(side);
  const radial = new THREE.Vector3(Math.cos(ang), Math.sin(ang), 0).normalize();
  const towardDriver = new THREE.Vector3(0, 0, 1);
  // Right-handed frame: +X radial out, +Z toward driver, +Y = Z × X along the rim.
  const alongRim = new THREE.Vector3().crossVectors(towardDriver, radial).normalize();
  const z = new THREE.Vector3().crossVectors(radial, alongRim).normalize();
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(radial, alongRim, z));
}

function buildArm(maps: { map: THREE.Texture; rough: THREE.Texture }, side: number): THREE.Group {
  const g = new THREE.Group();
  g.name = side < 0 ? 'gloveL' : 'gloveR';

  const leather = new THREE.MeshStandardMaterial({
    map: maps.map,
    roughnessMap: maps.rough,
    color: 0xc99258,
    roughness: 0.5,
    metalness: 0.04,
  });
  const skin = new THREE.MeshStandardMaterial({ color: 0xc49672, roughness: 0.64, metalness: 0.0 });
  const strapMat = new THREE.MeshStandardMaterial({ color: 0x6b3a18, roughness: 0.52 });
  const holeMat = new THREE.MeshStandardMaterial({ color: 0x5a321c, roughness: 0.74 });
  const snapMat = new THREE.MeshStandardMaterial({ color: 0xc6a45c, metalness: 0.75, roughness: 0.28 });

  const ang = gripAngle(side);
  g.position.set(Math.cos(ang) * GRIP_R, Math.sin(ang) * GRIP_R, 0.008);

  const hand = new THREE.Group();
  hand.quaternion.copy(gripQuaternion(side));
  // Mirror the left glove so the thumb stays on the 12-o'clock side of each hand.
  if (side < 0) hand.scale.y = -1;
  g.add(hand);

  // Hand local: +X radial out, +Y toward 12, +Z toward the driver.
  const palm = new THREE.Mesh(new THREE.SphereGeometry(0.022, 18, 14), leather);
  palm.scale.set(0.55, 1.7, 0.34);
  palm.position.set(-0.012, -0.002, 0.021);

  const heel = new THREE.Mesh(new THREE.SphereGeometry(0.014, 14, 12), leather);
  heel.scale.set(0.72, 1.0, 0.42);
  heel.position.set(-0.016, -0.034, 0.017);

  const keyhole = new THREE.Mesh(new THREE.CircleGeometry(0.009, 16), holeMat);
  keyhole.position.set(-0.012, -0.006, 0.029);
  keyhole.scale.set(0.68, 1.12, 1);

  const fingerScale = [0.92, 1.08, 1.02, 0.86];
  for (let i = 0; i < 4; i++) {
    const finger = makeFinger(leather, fingerScale[i]);
    const along = (i - 1.5) * 0.0142;
    finger.position.set(0.0, along, 0.0);
    hand.add(finger);

    const knuckle = new THREE.Mesh(new THREE.CircleGeometry(0.0044, 12), holeMat);
    knuckle.position.set(-0.012, along, 0.029);
    hand.add(knuckle);
  }

  // Thumb hooks inside the rim, toward the wheel center and slightly toward 12.
  const thumb = new THREE.Group();
  const thumbA = new THREE.Mesh(new THREE.CapsuleGeometry(0.0074, 0.024, 5, 10), leather);
  thumbA.rotation.z = Math.PI / 2;
  thumbA.position.set(-0.02, 0.002, 0.01);
  const thumbB = new THREE.Mesh(new THREE.CapsuleGeometry(0.0065, 0.018, 5, 10), leather);
  thumbB.rotation.set(0.2, 0.1, Math.PI / 2 + 0.7);
  thumbB.position.set(-0.042, 0.01, 0.004);
  const thumbTip = new THREE.Mesh(new THREE.SphereGeometry(0.0062, 10, 8), leather);
  thumbTip.position.set(-0.054, 0.014, -0.002);
  thumb.add(thumbA, thumbB, thumbTip);
  thumb.position.set(-0.004, 0.03, 0.01);
  hand.add(palm, heel, keyhole, thumb);

  const wrist = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.018, 0.04, 14), skin);
  wrist.position.set(-0.012, -0.046, 0.02);
  wrist.rotation.x = 0.35;
  hand.add(wrist);

  const cuff = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.023, 0.024, 16), leather);
  cuff.position.set(-0.014, -0.062, 0.028);
  cuff.rotation.x = 0.45;
  hand.add(cuff);

  const strap = new THREE.Mesh(new THREE.TorusGeometry(0.023, 0.0044, 8, 18), strapMat);
  strap.position.set(-0.014, -0.068, 0.032);
  strap.rotation.x = Math.PI / 2 + 0.45;
  hand.add(strap);

  const snap = new THREE.Mesh(new THREE.CylinderGeometry(0.0052, 0.0052, 0.0036, 12), snapMat);
  snap.position.set(0.006, -0.06, 0.046);
  snap.rotation.x = Math.PI / 2;
  hand.add(snap);

  // Forearm stays in hub space so it always drops toward the driver and out of frame.
  const wristLocal = new THREE.Vector3(-0.012, side < 0 ? 0.05 : -0.05, 0.03);
  const wristHub = wristLocal.applyQuaternion(hand.quaternion);
  const elbowHub = new THREE.Vector3(
    Math.cos(ang) * 0.28,
    Math.sin(ang) * GRIP_R - 0.42,
    0.30,
  );
  addLimb(g, wristHub, elbowHub, 0.017, 0.027, skin);
  const sleeveEnd = wristHub.clone().lerp(elbowHub, 0.38);
  addLimb(g, wristHub, sleeveEnd, 0.021, 0.026, leather);

  g.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) {
      o.castShadow = true;
      o.receiveShadow = true;
    }
  });
  return g;
}

function makeFinger(mat: THREE.Material, scale: number): THREE.Group {
  const finger = new THREE.Group();
  // Wrap around the rim tube: driver crown -> outer rim -> dash side.
  const tube = 0.02;
  const segs = [
    { a0: 0.18, a1: 0.95, r: 0.0065 },
    { a0: 0.95, a1: 1.85, r: 0.0058 },
    { a0: 1.85, a1: 2.55, r: 0.0052 },
  ];
  for (const seg of segs) {
    const mid = (seg.a0 + seg.a1) * 0.5;
    const span = (seg.a1 - seg.a0) * tube * scale;
    const mesh = new THREE.Mesh(new THREE.CapsuleGeometry(seg.r * scale, Math.max(0.006, span - seg.r), 4, 8), mat);
    const x = Math.sin(mid) * tube;
    const z = Math.cos(mid) * tube;
    mesh.position.set(x, 0, z);
    // Capsule axis follows the arc tangent in the XZ plane.
    mesh.quaternion.setFromUnitVectors(
      new THREE.Vector3(0, 1, 0),
      new THREE.Vector3(Math.cos(mid), 0, -Math.sin(mid)).normalize(),
    );
    finger.add(mesh);
  }
  const tipA = 2.62;
  const tip = new THREE.Mesh(new THREE.SphereGeometry(0.005 * scale, 10, 8), mat);
  tip.position.set(Math.sin(tipA) * tube, 0, Math.cos(tipA) * tube);
  finger.add(tip);
  return finger;
}

function addLimb(
  parent: THREE.Group,
  from: THREE.Vector3,
  to: THREE.Vector3,
  r0: number,
  r1: number,
  mat: THREE.Material,
): void {
  const dir = to.clone().sub(from);
  const len = dir.length();
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(r1, r0, len, 14), mat);
  mesh.position.copy(from).add(to).multiplyScalar(0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  parent.add(mesh);

  const capA = new THREE.Mesh(new THREE.SphereGeometry(r0, 12, 10), mat);
  capA.position.copy(from);
  const capB = new THREE.Mesh(new THREE.SphereGeometry(r1, 12, 10), mat);
  capB.position.copy(to);
  parent.add(capA, capB);
}

function makeLeatherMaps(): { map: THREE.Texture; rough: THREE.Texture } {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#c99258';
  ctx.fillRect(0, 0, size, size);
  for (let i = 0; i < 2400; i++) {
    ctx.fillStyle = `rgba(120,70,32,${0.03 + Math.random() * 0.06})`;
    ctx.fillRect(Math.random() * size, Math.random() * size, 1.3, 1.3);
  }
  ctx.fillStyle = 'rgba(84,46,20,0.7)';
  for (let y = 8; y < size; y += 11) {
    for (let x = 8; x < size; x += 11) {
      ctx.beginPath();
      ctx.arc(x + ((y / 11) % 2) * 5.5, y, 1.35, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  const map = new THREE.CanvasTexture(canvas);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(2.4, 2.4);

  const rcan = document.createElement('canvas');
  rcan.width = rcan.height = size;
  const rctx = rcan.getContext('2d')!;
  rctx.fillStyle = '#8a8a8a';
  rctx.fillRect(0, 0, size, size);
  const rough = new THREE.CanvasTexture(rcan);
  return { map, rough };
}
