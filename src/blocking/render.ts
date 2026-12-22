import { dims, figureColours, type Blocking, type BlockingFigure, type BlockingProp } from './schema.ts';
import { mannequin } from './mannequin.ts';
import { blockingAt, blockingDuration, isMoving } from './motion.ts';
import { box, cylinder, drawLine, fovFromLens, hstack, lookAtCamera, render, rotY, sphere, worldToPixel, type Image, type Mesh, type Scene3D, type Shadow, type V3 } from './raster.ts';

/** Bump when the drawing changes: it is part of the blocking adapter's version, so every layout key changes with it. */
export const BLOCKING_RENDERER_VERSION = '1';

const at3 = (a: [number, number] | [number, number, number]): V3 => (a.length === 2 ? [a[0], 0, a[1]] : [a[0], a[1], a[2]]);
const TONES = { light: 205, mid: 150, dark: 95 } as const;

/** The facing of each figure in degrees (0 = +z, 90 = +x). */
function facings(b: Blocking): number[] {
  const pos = new Map<string, V3>();
  for (const f of b.figures) {
    const id = f.id ?? f.character;
    if (id) pos.set(id, at3(f.at));
  }
  const towards = (from: V3, to: V3) => (Math.atan2(to[0] - from[0], to[2] - from[2]) * 180) / Math.PI;
  return b.figures.map((f: BlockingFigure) => {
    const here = at3(f.at);
    if (typeof f.facing === 'number') return f.facing;
    if (f.facing === undefined || f.facing === 'camera') return towards(here, b.camera.position as V3);
    if (Array.isArray(f.facing)) return towards(here, [f.facing[0], 0, f.facing[1]]);
    return towards(here, pos.get(f.facing)!);
  });
}

function propMesh(p: BlockingProp): { mesh: Mesh; shadow?: Shadow } {
  const g = TONES[p.tone];
  const mesh: Mesh = { pos: [], nrm: [], mat: { kind: 'solid', rgb: [g, g, g * 0.97] } };
  const base = at3(p.at);
  let footprint = p.radius ?? 0.5;
  if (p.shape === 'box') {
    const [w, h, d] = p.size!;
    box(mesh, [base[0], base[1] + h / 2, base[2]], [w / 2, h / 2, d / 2], rotY([1, 0, 0], p.yaw), [0, 1, 0], rotY([0, 0, 1], p.yaw));
    // A long thin box (a wall, a fence) casts no blob: it would darken a wide area that is not under it.
    footprint = Math.max(w, d) / Math.min(w, d) > 2.5 ? 0 : Math.hypot(w, d) / 2.4;
  } else if (p.shape === 'sphere') sphere(mesh, [base[0], base[1] + p.radius!, base[2]], p.radius!, 24, 16);
  else cylinder(mesh, base, [base[0], base[1] + p.height!, base[2]], p.radius!, p.shape === 'cone' ? 0 : p.radius!, 24);
  return { mesh, ...(base[1] < 0.05 && footprint > 0 ? { shadow: { x: base[0], z: base[2], radius: footprint, strength: 0.3 } } : {}) };
}

function build(b: Blocking): Scene3D & { heads: V3[] } {
  const meshes: Mesh[] = [];
  const shadows: Shadow[] = [];
  const heads: V3[] = [];
  const colours = figureColours(b);
  const face = facings(b);
  b.figures.forEach((f, i) => {
    const d = dims(f);
    const m = mannequin(at3(f.at), face[i]!, d.height, d.build, f.pose, f.joints, colours[i]!.rgb, d.head);
    meshes.push(...m.meshes);
    heads.push(m.head);
    if (at3(f.at)[1] < 0.05) shadows.push({ x: m.ground[0], z: m.ground[1], radius: m.radius, strength: 0.4 });
  });
  for (const p of b.props) {
    const r = propMesh(p);
    meshes.push(r.mesh);
    if (r.shadow) shadows.push(r.shadow);
  }
  return { meshes, shadows, floor: b.floor, heads };
}

/** The shot camera's view of a still blocking (already resolved at an instant). */
function shotOf(b: Blocking, width: number, height: number, ss: number, depth?: { near: number; far: number }) {
  const scene = build(b);
  const fovY = fovFromLens(b.camera.lens, width / height);
  const cam = lookAtCamera(b.camera.position as V3, b.camera.lookAt as V3, b.camera.roll, { kind: 'perspective', fovY });
  return { shot: render(scene, cam, width, height, ss, depth ? { depth } : {}), scene, cam, fovY };
}

export interface BlockingRender {
  /** The frame through the shot camera: the layout reference. */
  shot: Image;
  /** Top-down plan with the camera's position and field of view, for checking the blocking. */
  plan: Image;
  /** Where the plan looks: its centre (x, z) and the metres its side spans; +x right, +z down. */
  planView: { cx: number; cz: number; span: number };
}

/** Render the shot view (width x height) and a square plan view of the same height. */
export function renderBlocking(full: Blocking, width: number, height: number, opts: { ss?: number; t?: number } = {}): BlockingRender {
  const ss = opts.ss ?? 2;
  const b = blockingAt(full, opts.t ?? 0);
  const { shot, scene, cam, fovY } = shotOf(b, width, height, ss);

  // Plan: everything that matters, the camera included, seen from straight above (+z, the default camera side, at the bottom).
  // Paths over the whole clip, sampled, so the plan frames them and draws them.
  const T = blockingDuration(full);
  const samples = isMoving(full) ? Array.from({ length: 41 }, (_, i) => blockingAt(full, (T * i) / 40)) : [b];
  const xs = [...samples.flatMap((s) => [s.camera.position[0], s.camera.lookAt[0], ...s.figures.map((f) => at3(f.at)[0])]), ...b.props.map((p) => at3(p.at)[0])];
  const zs = [...samples.flatMap((s) => [s.camera.position[2], s.camera.lookAt[2], ...s.figures.map((f) => at3(f.at)[2])]), ...b.props.map((p) => at3(p.at)[2])];
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2, cz = (Math.min(...zs) + Math.max(...zs)) / 2;
  const span = Math.max(4, Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) * 1.25 + 2;
  const top = lookAtCamera([cx, 200, cz], [cx, 0, cz], 0, { kind: 'ortho', height: span });
  const plan = render({ ...scene, floor: true }, top, height, height, ss);

  // Overlay: the camera's horizontal field of view as two red rays, and its look-at point.
  const hfov = 2 * Math.atan(Math.tan(((fovY / 2) * Math.PI) / 180) * (width / height));
  const f2 = [cam.forward[0], cam.forward[2]];
  const fl = Math.hypot(f2[0]!, f2[1]!) || 1;
  const yaw = Math.atan2(f2[0]! / fl, f2[1]! / fl);
  const P = (p: V3) => worldToPixel(top, height, height, p);
  const c0 = P(cam.position);
  const red: [number, number, number] = [210, 40, 40];
  for (const s of [-1, 1]) {
    const a = yaw + (s * hfov) / 2;
    drawLine(plan, c0, P([cam.position[0] + Math.sin(a) * span, 0, cam.position[2] + Math.cos(a) * span]), red, Math.max(2, height / 360));
  }
  // Paths: each moving figure's in its colour, the camera's in red.
  if (samples.length > 1) {
    const colours0 = figureColours(b);
    const w = Math.max(2, height / 360);
    for (let k = 1; k < samples.length; k++) {
      const a = samples[k - 1]!, z = samples[k]!;
      drawLine(plan, P(a.camera.position as V3), P(z.camera.position as V3), red, w);
      a.figures.forEach((f, i) => drawLine(plan, P(at3(f.at)), P(at3(z.figures[i]!.at)), colours0[i]!.rgb, w));
    }
  }
  // Each figure's facing as a short tick in its colour, so the plan reads who looks where.
  const colours = figureColours(b);
  const face = facings(b);
  b.figures.forEach((f, i) => {
    const p = at3(f.at);
    const a = (face[i]! * Math.PI) / 180;
    const L = dims(f).height * 0.45;
    const dark = colours[i]!.rgb.map((c) => c * 0.6) as [number, number, number];
    drawLine(plan, P(p), P([p[0] + Math.sin(a) * L, 0, p[2] + Math.cos(a) * L]), dark, Math.max(3, height / 240));
  });
  const la = P(b.camera.lookAt as V3);
  const k = height / 90;
  drawLine(plan, [la[0] - k, la[1] - k], [la[0] + k, la[1] + k], red, 2);
  drawLine(plan, [la[0] - k, la[1] + k], [la[0] + k, la[1] - k], red, 2);
  drawLine(plan, c0, c0, red, k * 1.6); // the camera: a dot
  return { shot, plan, planView: { cx, cz, span } };
}

/** Shot view and plan side by side, for a person or an agent to check the blocking at a glance. */
export function contactSheet(r: BlockingRender): Image {
  return hstack([r.shot, r.plan]);
}

/** The frames of a motion reference clip: the shot view at `fps` from t = 0 to the end, inclusive. */
export function* clipFrames(b: Blocking, width: number, height: number, fps: number, opts: { ss?: number; depth?: { near: number; far: number }; frames?: number } = {}): Generator<Image> {
  const n = opts.frames ?? Math.max(1, Math.round(blockingDuration(b) * fps) + 1);
  for (let i = 0; i < n; i++) yield shotOf(blockingAt(b, i / fps), width, height, opts.ss ?? 1, opts.depth).shot;
}

/** Frames of the clip at evenly spaced instants, tiled in a grid: a motion blocking at a glance. */
export function clipStrip(b: Blocking, width: number, height: number, count = 6, cols = 3): Image {
  const T = blockingDuration(b);
  const w = Math.round(width / cols / 2) * 2, h = Math.round((w * height) / width / 2) * 2;
  const tiles = Array.from({ length: count }, (_, i) => shotOf(blockingAt(b, (T * i) / (count - 1)), w, h, 2).shot);
  const rows: Image[] = [];
  for (let r = 0; r < Math.ceil(count / cols); r++) rows.push(hstack(tiles.slice(r * cols, r * cols + cols), 4));
  const W = Math.max(...rows.map((r) => r.width));
  const data = new Uint8Array(W * (rows.length * (h + 4) - 4) * 3).fill(30);
  rows.forEach((row, r) => {
    for (let y = 0; y < row.height; y++) data.set(row.data.subarray(y * row.width * 3, (y + 1) * row.width * 3), ((r * (h + 4) + y) * W) * 3);
  });
  return { width: W, height: rows.length * (h + 4) - 4, data };
}
