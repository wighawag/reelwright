import type { PoseName, PoseOverrides } from './schema.ts';
import { add, box, capsule, cylinder, norm, rad, rotY, scale, sphere, sub, type Mesh, type RGB, type V3 } from './raster.ts';

type Arm = { pitch: number; roll: number; elbow: number };
type Leg = { pitch: number; roll: number; knee: number };
interface Pose {
  leftArm: Arm;
  rightArm: Arm;
  leftLeg: Leg;
  rightLeg: Leg;
  lean: number;
  headYaw: number;
  headPitch: number;
}

const A = (pitch: number, roll: number, elbow: number): Arm => ({ pitch, roll, elbow });
const L = (pitch: number, roll: number, knee: number): Leg => ({ pitch, roll, knee });

/**
 * Named poses. Pitch swings a limb forward (negative: back), roll out to the side, elbow and knee bend the lower
 * limb (elbows forward, knees back). Walk and run are mid-stride with the left leg forward.
 */
export const POSE_TABLE: Record<PoseName, Pose> = {
  stand: { leftArm: A(0, 6, 8), rightArm: A(0, 6, 8), leftLeg: L(0, 2, 0), rightLeg: L(0, 2, 0), lean: 0, headYaw: 0, headPitch: 0 },
  walk: { leftArm: A(-22, 6, 15), rightArm: A(24, 6, 25), leftLeg: L(24, 0, 6), rightLeg: L(-18, 0, 28), lean: 3, headYaw: 0, headPitch: 0 },
  run: { leftArm: A(-40, 8, 90), rightArm: A(55, 8, 90), leftLeg: L(55, 0, 40), rightLeg: L(-30, 0, 90), lean: 14, headYaw: 0, headPitch: -8 },
  sit: { leftArm: A(25, 8, 50), rightArm: A(25, 8, 50), leftLeg: L(90, 4, 90), rightLeg: L(90, 4, 90), lean: -4, headYaw: 0, headPitch: 0 },
  kneel: { leftArm: A(10, 6, 20), rightArm: A(10, 6, 20), leftLeg: L(90, 2, 90), rightLeg: L(0, 2, 90), lean: 4, headYaw: 0, headPitch: 0 },
  point: { leftArm: A(0, 6, 8), rightArm: A(88, 4, 0), leftLeg: L(0, 2, 0), rightLeg: L(0, 2, 0), lean: 0, headYaw: 0, headPitch: 0 },
  'raise-hand': { leftArm: A(0, 6, 8), rightArm: A(165, 10, 15), leftLeg: L(0, 2, 0), rightLeg: L(0, 2, 0), lean: 0, headYaw: 0, headPitch: -5 },
  'arms-raised': { leftArm: A(160, 25, 10), rightArm: A(160, 25, 10), leftLeg: L(0, 4, 0), rightLeg: L(0, 4, 0), lean: -5, headYaw: 0, headPitch: -15 },
  reach: { leftArm: A(80, 10, 5), rightArm: A(80, 10, 5), leftLeg: L(10, 2, 5), rightLeg: L(-10, 2, 15), lean: 10, headYaw: 0, headPitch: 0 },
  'arms-crossed': { leftArm: A(15, -10, 115), rightArm: A(20, -10, 115), leftLeg: L(0, 4, 0), rightLeg: L(0, 4, 0), lean: 0, headYaw: 0, headPitch: 0 },
  lie: { leftArm: A(0, 10, 5), rightArm: A(0, 10, 5), leftLeg: L(0, 2, 0), rightLeg: L(0, 2, 0), lean: 0, headYaw: 0, headPitch: 0 },
};

export function resolvePose(name: PoseName, o: PoseOverrides | undefined): Pose {
  const p = POSE_TABLE[name];
  return {
    leftArm: { ...p.leftArm, ...strip(o?.leftArm) },
    rightArm: { ...p.rightArm, ...strip(o?.rightArm) },
    leftLeg: { ...p.leftLeg, ...strip(o?.leftLeg) },
    rightLeg: { ...p.rightLeg, ...strip(o?.rightLeg) },
    lean: o?.lean ?? p.lean,
    headYaw: o?.headYaw ?? p.headYaw,
    headPitch: o?.headPitch ?? p.headPitch,
  };
}
const strip = <T extends object>(o: T | undefined): Partial<T> => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;

/** A limb direction in body space (facing +z, the figure's left is +x): down, swung forward by pitch and out by roll. */
function limbDir(pitch: number, roll: number, side: 1 | -1): V3 {
  const p = rad(pitch), r = rad(roll);
  return [side * Math.sin(r), -Math.cos(r) * Math.cos(p), Math.cos(r) * Math.sin(p)];
}

/** Rotate about the x axis through `pivot` (positive tips +y towards +z: a forward lean). */
function pitchAbout(v: V3, pivot: V3, deg: number): V3 {
  const c = Math.cos(rad(deg)), s = Math.sin(rad(deg));
  const r = sub(v, pivot);
  return add(pivot, [r[0], r[1] * c - r[2] * s, r[1] * s + r[2] * c]);
}

export interface FigureOut {
  meshes: Mesh[];
  /** World positions, for shadows and checks. */
  head: V3;
  ground: [number, number];
  radius: number;
}

/**
 * A mannequin of height H standing at `at` (its lowest point on the floor, or on at[1]), facing `facingDeg`
 * (0 = +z). Body proportions are a generic adult's; `build` widens the shoulders and limbs.
 */
export function mannequin(at: V3, facingDeg: number, H: number, build: number, poseName: PoseName, overrides: PoseOverrides | undefined, rgb: RGB, head = 1): FigureOut {
  const pose = resolvePose(poseName, overrides);
  const body: Mesh = { pos: [], nrm: [], mat: { kind: 'solid', rgb } };
  const dark: Mesh = { pos: [], nrm: [], mat: { kind: 'solid', rgb: [rgb[0] * 0.45, rgb[1] * 0.45, rgb[2] * 0.45] } };

  // Body space: origin between the feet at standing height, facing +z.
  // A bigger head sits on the same neck: its centre rises with its radius.
  const hipY = 0.53 * H, shoulderY = 0.815 * H, neckY = 0.86 * H, headR = 0.062 * H * head, headY = 0.868 * H + headR;
  const hipW = 0.085 * H, shW = 0.125 * H * build;
  const thigh = 0.245 * H, shin = 0.245 * H, upper = 0.17 * H, fore = 0.155 * H;
  const hip: V3 = [0, hipY, 0];
  const lean = (v: V3) => pitchAbout(v, hip, pose.lean);

  type Seg = [V3, V3, number, number];
  const segs: Seg[] = [];
  const points: V3[] = [];
  const legs: Array<[Leg, 1 | -1]> = [[pose.leftLeg, 1], [pose.rightLeg, -1]];
  const feet: Array<{ ankle: V3; dir: V3 }> = [];
  for (const [leg, side] of legs) {
    const top: V3 = [side * hipW, hipY, 0];
    const knee = add(top, scale(limbDir(leg.pitch, leg.roll, side), thigh));
    const ankle = add(knee, scale(limbDir(leg.pitch - leg.knee, leg.roll, side), shin));
    segs.push([top, knee, 0.058 * H * build, 0.042 * H * build], [knee, ankle, 0.042 * H * build, 0.03 * H * build]);
    // The foot points forward, along the body's facing, turned with the shin.
    const fdir = norm(limbDir(leg.pitch - leg.knee + 90, 0, side));
    feet.push({ ankle, dir: fdir });
    points.push(knee, ankle, add(ankle, [0, -0.04 * H, 0]));
  }
  const arms: Array<[Arm, 1 | -1]> = [[pose.leftArm, 1], [pose.rightArm, -1]];
  const hands: V3[] = [];
  for (const [arm, side] of arms) {
    const top = lean([side * shW, shoulderY - 0.02 * H, 0]);
    const elbow = add(top, scale(limbDir(arm.pitch, arm.roll, side), upper));
    const wrist = add(elbow, scale(limbDir(arm.pitch + arm.elbow, arm.roll, side), fore));
    segs.push([top, elbow, 0.036 * H * build, 0.029 * H * build], [elbow, wrist, 0.029 * H * build, 0.024 * H * build]);
    hands.push(wrist);
  }
  const neck = lean([0, neckY, 0]);
  const headC = lean([0, headY, 0]);

  // A lying figure is posed standing, then laid on its back along its facing direction.
  const lie = poseName === 'lie';
  // Ground the figure: shift so the lowest of feet and knees touches y = 0 (kneeling puts a knee down).
  const minY = lie ? 0 : Math.min(...points.map((p) => p[1]));
  const toWorld = (v: V3): V3 => {
    let b: V3 = [v[0], v[1] - minY, v[2]];
    if (lie) b = [b[0], 0.1 * H * build + b[2], hipY - b[1]]; // on its back, feet towards the facing direction
    return add(at, rotY(b, facingDeg));
  };
  const dirWorld = (d: V3): V3 => rotY(lie ? [d[0], d[2], -d[1]] : d, facingDeg);
  const U = (v: V3) => toWorld(v);

  for (const [a, b, ra, rb] of segs) capsule(body, U(a), U(b), ra, rb);
  for (const h of hands) sphere(body, U(h), 0.032 * H * build);
  for (const f of feet) {
    const c = add(f.ankle, add(scale(f.dir, 0.05 * H), [0, -0.025 * H, 0]));
    box(dark, U(c), [0.035 * H, 0.022 * H, 0.075 * H], dirWorld([1, 0, 0]), dirWorld(norm(sub([0, 1, 0], scale(f.dir, f.dir[1])))), dirWorld(f.dir));
  }
  // Torso: pelvis, waist and chest, shoulder bar; bent with the lean.
  const up = dirWorld(norm(sub(lean([0, 1, 0]), lean([0, 0, 0]))));
  capsule(body, U([hipW, hipY + 0.01 * H, 0]), U([-hipW, hipY + 0.01 * H, 0]), 0.062 * H * build);
  cylinder(body, U(lean([0, hipY + 0.02 * H, 0])), U(lean([0, hipY + 0.13 * H, 0])), 0.09 * H * build, 0.08 * H * build, 18);
  cylinder(body, U(lean([0, hipY + 0.13 * H, 0])), U(lean([0, shoulderY - 0.035 * H, 0])), 0.08 * H * build, 0.105 * H * build, 18);
  capsule(body, U(lean([shW, shoulderY - 0.03 * H, 0])), U(lean([-shW, shoulderY - 0.03 * H, 0])), 0.045 * H * build);
  capsule(body, U(neck), U(lean([0, headY - headR, 0])), 0.028 * H * build);

  // Head: a sphere with a dark visor and nose on the front, so its facing reads in every view.
  const hc = U(headC);
  sphere(body, hc, headR, 18, 12);
  const hy = pose.headYaw, hp = pose.headPitch;
  const fwdLocal = pitchAbout(rotY([0, 0, 1], hy), [0, 0, 0], hp); // look direction in body space
  const look = dirWorld(norm(pitchAbout(fwdLocal, [0, 0, 0], pose.lean)));
  const lookSide = norm(dirWorld(pitchAbout(rotY([1, 0, 0], hy), [0, 0, 0], pose.lean)));
  const lookUp = norm(sub(scale(up, 1), scale(look, up[0] * look[0] + up[1] * look[1] + up[2] * look[2])));
  box(dark, add(hc, add(scale(look, headR * 0.82), scale(lookUp, headR * 0.18))), [headR * 0.62, headR * 0.16, headR * 0.22], lookSide, lookUp, look);
  box(body, add(hc, add(scale(look, headR * 1.0), scale(lookUp, -headR * 0.1))), [headR * 0.12, headR * 0.2, headR * 0.18], lookSide, lookUp, look);

  return { meshes: [body, dark], head: hc, ground: [at[0], at[2]], radius: lie ? 0.5 * H : 0.22 * H * build };
}
