import { dims, type Blocking, type BlockingFigure, type PoseName, type PoseOverrides } from './schema.ts';

/**
 * Blocking over time (ADR 0012): camera and figure keys interpolated into a still blocking per instant, so the
 * same renderer draws every frame of a motion reference clip. Figures that travel walk or run automatically.
 */

type V2 = [number, number];
type V3 = [number, number, number];
type Ease = 'linear' | 'in' | 'out' | 'inout';

const easeFn = (e: Ease, u: number) => (e === 'linear' ? u : e === 'in' ? u * u : e === 'out' ? 1 - (1 - u) * (1 - u) : u * u * (3 - 2 * u));
const lerp = (a: number, b: number, u: number) => a + (b - a) * u;
const lerp3 = (a: V3, b: V3, u: number): V3 => [lerp(a[0], b[0], u), lerp(a[1], b[1], u), lerp(a[2], b[2], u)];
const at3 = (a: V2 | V3): V3 => (a.length === 2 ? [a[0], 0, a[1]] : [a[0], a[1], a[2]]);

/** The clip length: `duration`, else the last key; 0 for a still. */
export function blockingDuration(b: Blocking): number {
  if (b.duration !== undefined) return b.duration;
  return Math.max(0, ...b.camera.moves.map((m) => m.t), ...b.figures.flatMap((f) => f.moves.map((m) => m.t)));
}

/** True when anything moves: the blocking makes a motion reference clip, not just a layout. */
export const isMoving = (b: Blocking) => b.camera.moves.length > 0 || b.figures.some((f) => f.moves.length > 0);

/** Find the segment of `ts` (key times, the first 0) holding t: index of its start and the eased progress. */
function segment(ts: number[], eases: Ease[], t: number): { i: number; u: number } {
  if (t <= 0 || ts.length < 2) return { i: 0, u: 0 };
  for (let i = 0; i + 1 < ts.length; i++) if (t < ts[i + 1]!) return { i, u: easeFn(eases[i + 1]!, (t - ts[i]!) / (ts[i + 1]! - ts[i]!)) };
  return { i: ts.length - 1, u: 0 };
}

function cameraAt(b: Blocking, t: number): Blocking['camera'] {
  const c = b.camera;
  type State = { position: V3; lookAt: V3; lens: number; roll: number };
  const keys: State[] = [{ position: c.position as V3, lookAt: c.lookAt as V3, lens: c.lens, roll: c.roll }];
  for (const m of c.moves) {
    const p = keys.at(-1)!;
    keys.push({ position: (m.position as V3) ?? p.position, lookAt: (m.lookAt as V3) ?? p.lookAt, lens: m.lens ?? p.lens, roll: m.roll ?? p.roll });
  }
  const { i, u } = segment([0, ...c.moves.map((m) => m.t)], ['linear', ...c.moves.map((m) => m.ease)], t);
  const a = keys[i]!, z = keys[Math.min(i + 1, keys.length - 1)]!;
  return { position: lerp3(a.position, z.position, u), lookAt: lerp3(a.lookAt, z.lookAt, u), lens: lerp(a.lens, z.lens, u), roll: lerp(a.roll, z.roll, u), moves: [] };
}

interface FigureKeys {
  ts: number[];
  eases: Ease[];
  pos: V3[];
  pose: PoseName[];
  joints: Array<PoseOverrides | undefined>;
}

function figureKeys(f: BlockingFigure): FigureKeys {
  const k: FigureKeys = { ts: [0], eases: ['linear'], pos: [at3(f.at)], pose: [f.pose], joints: [f.joints] };
  for (const m of f.moves) {
    k.ts.push(m.t);
    k.eases.push(m.ease);
    k.pos.push(m.to ? at3(m.to) : k.pos.at(-1)!);
    k.pose.push(m.pose ?? k.pose.at(-1)!);
    k.joints.push(m.joints ?? (m.pose ? undefined : k.joints.at(-1)));
  }
  return k;
}

function posAt(k: FigureKeys, t: number): V3 {
  const { i, u } = segment(k.ts, k.eases, t);
  return lerp3(k.pos[i]!, k.pos[Math.min(i + 1, k.pos.length - 1)]!, u);
}

const DT = 1 / 60;

/** Distance walked from 0 to t (for the gait phase) and the speed at t, by sampling the path. */
function travel(k: FigureKeys, t: number): { dist: number; speed: number; dir?: V2 } {
  let dist = 0;
  let prev = posAt(k, 0);
  for (let s = DT; s <= t + 1e-9; s += DT) {
    const p = posAt(k, s);
    dist += Math.hypot(p[0] - prev[0], p[2] - prev[2]);
    prev = p;
  }
  const a = posAt(k, Math.max(0, t - DT)), b = posAt(k, t + DT);
  const dx = b[0] - a[0], dz = b[2] - a[2];
  const span = t + DT - Math.max(0, t - DT);
  const speed = Math.hypot(dx, dz) / span;
  return { dist, speed, ...(speed > 0.05 ? { dir: [dx, dz] as V2 } : {}) };
}

/** The last direction the figure travelled in before t, if it has moved. */
function lastDir(k: FigureKeys, t: number): V2 | undefined {
  for (let s = t; s > 0; s -= DT) {
    const a = posAt(k, Math.max(0, s - DT)), b = posAt(k, s);
    if (Math.hypot(b[0] - a[0], b[2] - a[2]) > 1e-4) return [b[0] - a[0], b[2] - a[2]];
  }
  return undefined;
}

/** Joint angles of a walk or run cycle at `phase` (radians), scaled by `k` (0 standing, 1 full stride). */
function gait(phase: number, k: number, run: boolean): PoseOverrides {
  const s = Math.sin(phase), c = Math.cos(phase);
  const [leg, knee, arm, elbow] = run ? [42, 85, 45, 90] : [24, 38, 20, 15];
  return {
    leftLeg: { pitch: leg * k * s, roll: 0, knee: knee * k * Math.max(0, c) + 4 * k },
    rightLeg: { pitch: -leg * k * s, roll: 0, knee: knee * k * Math.max(0, -c) + 4 * k },
    leftArm: { pitch: -arm * k * s, roll: 6, elbow: elbow + 10 * k },
    rightArm: { pitch: arm * k * s, roll: 6, elbow: elbow + 10 * k },
    lean: run ? 12 * k : 3 * k,
  };
}

const deg = (d: V2) => (Math.atan2(d[0], d[1]) * 180) / Math.PI;

/** The still blocking at time t (seconds): camera and figures where their keys put them, walkers mid-stride. */
export function blockingAt(b: Blocking, t: number): Blocking {
  const keys = b.figures.map(figureKeys);
  const positions = keys.map((k) => posAt(k, t));
  const byId = new Map<string, V3>();
  b.figures.forEach((f, i) => {
    const id = f.id ?? f.character;
    if (id) byId.set(id, positions[i]!);
  });
  const camera = cameraAt(b, t);
  const figures = b.figures.map((f, i): BlockingFigure => {
    const k = keys[i]!;
    const here = positions[i]!;
    const tr = travel(k, t);
    const { i: seg } = segment(k.ts, k.eases, t);
    const moving = tr.speed > 0.15;
    // Facing: a fixed facing (resolved at this instant), else the way it travels, else the last way it went, else the camera.
    let facing: number;
    if (typeof f.facing === 'number') facing = f.facing;
    else if (f.facing !== undefined && f.facing !== 'camera') {
      const target = Array.isArray(f.facing) ? [f.facing[0], 0, f.facing[1]] : byId.get(f.facing)!;
      facing = deg([target[0]! - here[0], target[2]! - here[2]]);
    } else if (f.facing === undefined && moving && tr.dir) facing = deg(tr.dir);
    else {
      const ld = f.facing === undefined ? lastDir(k, t) : undefined;
      facing = ld ? deg(ld) : deg([camera.position[0] - here[0], camera.position[2] - here[2]]);
    }
    // Pose: walking between keys while moving, otherwise the pose of the last key reached.
    let pose = k.pose[seg]!;
    let joints = k.joints[seg];
    if (moving) {
      const run = tr.speed > 2.5;
      const stride = dims(f).height * (run ? 1.6 : 0.85); // one full cycle: two steps
      const amp = Math.min(1, tr.speed / (run ? 3 : 1.1));
      pose = 'stand';
      joints = { ...gait((tr.dist / stride) * Math.PI * 2, amp, run), ...k.joints[seg] }; // explicit joints (hands behind the back) hold while walking
    }
    return { ...f, at: here, facing, pose, ...(joints ? { joints } : {}), moves: [] };
  });
  return { ...b, camera, figures };
}

const POSE_WORDS: Record<PoseName, string> = {
  stand: 'stands still',
  walk: 'stands mid-stride',
  run: 'stands mid-stride',
  sit: 'sits',
  kneel: 'kneels',
  point: 'points ahead',
  'raise-hand': 'raises one hand',
  'arms-raised': 'raises both arms',
  reach: 'reaches forward with both hands',
  'arms-crossed': 'crosses the arms',
  lie: 'lies on the ground',
};

const fmt = (s: number) => `${Math.round(s * 10) / 10}s`;

/**
 * The blocking's motion as timecoded sentences for the video prompt ("[0s-2.6s] Varrak walks towards the camera,
 * about 3.3 m."), from the camera's point of view at each moment. `names` maps a figure index to what the prompt
 * calls it. Empty when nothing moves.
 */
export function describeMotion(b: Blocking, names: string[], endS: number): string[] {
  if (!isMoving(b)) return [];
  const out: Array<{ t0: number; text: string }> = [];
  const camAt = (t: number) => blockingAt(b, t).camera;
  b.figures.forEach((f, i) => {
    if (f.moves.length === 0) return;
    const k = figureKeys(f);
    const ts = [...k.ts, endS].filter((t, j, a) => t <= endS && (j === 0 || t > a[j - 1]!));
    for (let j = 0; j + 1 < ts.length; j++) {
      const t0 = ts[j]!, t1 = ts[j + 1]!;
      const a = posAt(k, t0), z = posAt(k, t1);
      const d: V2 = [z[0] - a[0], z[2] - a[2]];
      const dist = Math.hypot(d[0], d[1]);
      const keyIdx = k.ts.indexOf(t0);
      if (dist > 0.1) {
        const c = camAt((t0 + t1) / 2);
        const fx = c.lookAt[0] - c.position[0], fz = c.lookAt[2] - c.position[2];
        const fl = Math.hypot(fx, fz) || 1;
        const along = (d[0] * fx + d[1] * fz) / fl; // + away from the camera
        const side = (d[0] * -fz + d[1] * fx) / fl; // + to the right of the frame
        const dir =
          Math.abs(along) > 2 * Math.abs(side)
            ? along < 0 ? 'towards the camera' : 'away from the camera'
            : Math.abs(side) > 2 * Math.abs(along)
              ? side > 0 ? 'across the frame from left to right' : 'across the frame from right to left'
              : `${along < 0 ? 'towards the camera' : 'away from the camera'} and to the ${side > 0 ? 'right' : 'left'} of the frame`;
        const speed = dist / (t1 - t0);
        const verb = speed > 2.5 ? 'runs' : speed < 0.7 ? 'walks slowly' : 'walks';
        out.push({ t0, text: `[${fmt(t0)}-${fmt(t1)}] ${names[i]} ${verb} ${dir}, about ${Math.round(dist * 10) / 10} m, and stops.` });
      } else if (keyIdx > 0 && (k.pose[keyIdx] !== k.pose[keyIdx - 1] || k.joints[keyIdx] !== k.joints[keyIdx - 1])) {
        out.push({ t0, text: `[${fmt(t0)}-${fmt(t1)}] ${names[i]} ${POSE_WORDS[k.pose[keyIdx]!]}.` });
      } else out.push({ t0, text: `[${fmt(t0)}-${fmt(t1)}] ${names[i]} stays in place.` });
    }
  });
  if (b.camera.moves.length === 0) out.push({ t0: -1, text: 'The camera stays still throughout: no pan, no zoom, no camera move.' });
  else {
    const ts = [0, ...b.camera.moves.map((m) => m.t)].filter((t) => t <= endS);
    for (let j = 0; j + 1 < ts.length; j++) {
      const a = camAt(ts[j]!), z = camAt(ts[j + 1]!);
      const fx = a.lookAt[0] - a.position[0], fy = a.lookAt[1] - a.position[1], fz = a.lookAt[2] - a.position[2];
      const fl = Math.hypot(fx, fy, fz) || 1;
      const dp = [z.position[0] - a.position[0], z.position[1] - a.position[1], z.position[2] - a.position[2]];
      const fwd = (dp[0]! * fx + dp[1]! * fy + dp[2]! * fz) / fl;
      const right = (dp[0]! * -fz + dp[2]! * fx) / (Math.hypot(fx, fz) || 1);
      const up = dp[1]!;
      const parts: string[] = [];
      if (Math.abs(fwd) > 0.2) parts.push(fwd > 0 ? 'pushes in' : 'pulls back');
      if (Math.abs(right) > 0.2) parts.push(`tracks ${right > 0 ? 'right' : 'left'}`);
      if (Math.abs(up) > 0.2) parts.push(up > 0 ? 'rises' : 'lowers');
      if (Math.abs(z.lens - a.lens) > 2) parts.push(z.lens > a.lens ? 'zooms in' : 'zooms out');
      const look = Math.hypot(z.lookAt[0] - a.lookAt[0], z.lookAt[1] - a.lookAt[1], z.lookAt[2] - a.lookAt[2]);
      if (look > 0.3 && parts.length === 0) parts.push('pans to follow the action');
      out.push({ t0: ts[j]!, text: `[${fmt(ts[j]!)}-${fmt(ts[j + 1]!)}] The camera ${parts.length ? parts.join(' and ') : 'holds still'}.` });
    }
  }
  return out.sort((x, y) => x.t0 - y.t0).map((o) => o.text);
}
