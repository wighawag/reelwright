import { crc32, deflateSync } from 'node:zlib';

/**
 * A tiny deterministic software renderer for blocking frames: triangles with smooth normals, a z-buffer, Lambert
 * light, a procedural floor grid with soft contact shadows, distance haze, and supersampling. No GPU, no browser,
 * no dependency: the same file renders the same pixels everywhere, so a blocking render can be cached by content.
 */

export type V3 = [number, number, number];
export type RGB = [number, number, number];

export const add = (a: V3, b: V3): V3 => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
export const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
export const len = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const norm = (a: V3): V3 => {
  const l = len(a) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
};
export const rad = (deg: number) => (deg * Math.PI) / 180;
/** Rotate about the vertical axis; positive turns +z towards +x. */
export const rotY = (v: V3, deg: number): V3 => {
  const c = Math.cos(rad(deg));
  const s = Math.sin(rad(deg));
  return [v[0] * c + v[2] * s, v[1], -v[0] * s + v[2] * c];
};

export type Material = { kind: 'solid'; rgb: RGB } | { kind: 'floor' };

export interface Mesh {
  /** Flat arrays: 9 numbers (3 vertices) per triangle. */
  pos: number[];
  nrm: number[];
  mat: Material;
}

const tri = (m: Mesh, a: V3, b: V3, c: V3, na: V3, nb: V3, nc: V3) => {
  m.pos.push(...a, ...b, ...c);
  m.nrm.push(...na, ...nb, ...nc);
};
const quad = (m: Mesh, a: V3, b: V3, c: V3, d: V3, n: V3) => {
  tri(m, a, b, c, n, n, n);
  tri(m, a, c, d, n, n, n);
};

/** An oriented box: centre, half extents along its own axes ux, uy, uz (unit vectors). */
export function box(m: Mesh, c: V3, half: V3, ux: V3 = [1, 0, 0], uy: V3 = [0, 1, 0], uz: V3 = [0, 0, 1]) {
  const P = (sx: number, sy: number, sz: number): V3 => add(add(add(c, scale(ux, sx * half[0])), scale(uy, sy * half[1])), scale(uz, sz * half[2]));
  quad(m, P(1, -1, -1), P(1, 1, -1), P(1, 1, 1), P(1, -1, 1), ux);
  quad(m, P(-1, -1, 1), P(-1, 1, 1), P(-1, 1, -1), P(-1, -1, -1), scale(ux, -1));
  quad(m, P(-1, 1, -1), P(-1, 1, 1), P(1, 1, 1), P(1, 1, -1), uy);
  quad(m, P(-1, -1, 1), P(-1, -1, -1), P(1, -1, -1), P(1, -1, 1), scale(uy, -1));
  quad(m, P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1), uz);
  quad(m, P(1, -1, -1), P(-1, -1, -1), P(-1, 1, -1), P(1, 1, -1), scale(uz, -1));
}

export function sphere(m: Mesh, c: V3, r: number, seg = 14, rings = 9) {
  const pt = (i: number, j: number): V3 => {
    const th = (i / seg) * Math.PI * 2;
    const ph = (j / rings) * Math.PI;
    return [Math.sin(ph) * Math.cos(th), Math.cos(ph), Math.sin(ph) * Math.sin(th)];
  };
  for (let j = 0; j < rings; j++)
    for (let i = 0; i < seg; i++) {
      const a = pt(i, j), b = pt(i + 1, j), cc = pt(i + 1, j + 1), d = pt(i, j + 1);
      const P = (n: V3) => add(c, scale(n, r));
      if (j > 0) tri(m, P(a), P(b), P(cc), a, b, cc);
      if (j < rings - 1) tri(m, P(a), P(cc), P(d), a, cc, d);
    }
}

/** Two unit vectors perpendicular to axis. */
function basis(axis: V3): [V3, V3] {
  const t: V3 = Math.abs(axis[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0];
  const u = norm(cross(axis, t));
  return [u, cross(axis, u)];
}

/** A tapered cylinder from a (radius ra) to b (radius rb), with caps. */
export function cylinder(m: Mesh, a: V3, b: V3, ra: number, rb: number, seg = 14, caps = true) {
  const axis = norm(sub(b, a));
  const [u, v] = basis(axis);
  const ring = (i: number): V3 => {
    const th = (i / seg) * Math.PI * 2;
    return add(scale(u, Math.cos(th)), scale(v, Math.sin(th)));
  };
  const slope = (ra - rb) / (len(sub(b, a)) || 1);
  for (let i = 0; i < seg; i++) {
    const d0 = ring(i), d1 = ring(i + 1);
    const n0 = norm(add(d0, scale(axis, slope))), n1 = norm(add(d1, scale(axis, slope)));
    const a0 = add(a, scale(d0, ra)), a1 = add(a, scale(d1, ra)), b0 = add(b, scale(d0, rb)), b1 = add(b, scale(d1, rb));
    tri(m, a0, a1, b1, n0, n1, n1);
    tri(m, a0, b1, b0, n0, n1, n0);
    if (caps) {
      const na = scale(axis, -1);
      if (ra > 0) tri(m, a, a1, a0, na, na, na);
      if (rb > 0) tri(m, b, b0, b1, axis, axis, axis);
    }
  }
}

/** A limb: a tapered cylinder with a ball at each end. */
export function capsule(m: Mesh, a: V3, b: V3, ra: number, rb = ra) {
  cylinder(m, a, b, ra, rb, 12, false);
  sphere(m, a, ra, 12, 7);
  sphere(m, b, rb, 12, 7);
}

export interface Camera {
  position: V3;
  /** Unit vectors: right, up, and the viewing direction. */
  right: V3;
  up: V3;
  forward: V3;
  /** Perspective: vertical field of view in degrees. Orthographic: the height of the view in metres. */
  projection: { kind: 'perspective'; fovY: number } | { kind: 'ortho'; height: number };
}

export function lookAtCamera(position: V3, target: V3, rollDeg: number, projection: Camera['projection']): Camera {
  const forward = norm(sub(target, position));
  const worldUp: V3 = Math.abs(forward[1]) > 0.999 ? [0, 0, -1] : [0, 1, 0];
  let right = norm(cross(forward, worldUp));
  let up = cross(right, forward);
  if (rollDeg) {
    const c = Math.cos(rad(rollDeg)), s = Math.sin(rad(rollDeg));
    [right, up] = [add(scale(right, c), scale(up, -s)), add(scale(right, s), scale(up, c))];
  }
  return { position, right, up, forward, projection };
}

/** Vertical field of view of a full-frame lens, in degrees, for a frame of the given aspect (24 mm tall at 3:2). */
export function fovFromLens(mm: number, aspect: number): number {
  // Fit a 36 mm wide sensor to the frame's width (film framing): sensor height = 36 / aspect.
  return (2 * Math.atan(36 / aspect / 2 / mm) * 180) / Math.PI;
}

export interface Shadow {
  x: number;
  z: number;
  radius: number;
  strength: number;
}

export interface Scene3D {
  meshes: Mesh[];
  shadows: Shadow[];
  floor: boolean;
}

export interface Image {
  width: number;
  height: number;
  /** RGB, row-major. */
  data: Uint8Array;
}

const SKY_TOP: RGB = [150, 160, 172];
const SKY_HORIZON: RGB = [196, 200, 205];
const FLOOR: RGB = [176, 174, 168];
const LIGHT = norm([-0.45, 0.8, 0.4]);

/** Project a view-space point (x right, y up, d = depth along forward) to pixel coordinates. */
function projector(cam: Camera, W: number, H: number) {
  if (cam.projection.kind === 'perspective') {
    const f = 1 / Math.tan(rad(cam.projection.fovY) / 2);
    return (x: number, y: number, d: number): [number, number] => [(1 + (f * x) / d / (W / H)) * 0.5 * W, (1 - (f * y) / d) * 0.5 * H];
  }
  const h = cam.projection.height;
  return (x: number, y: number): [number, number] => [(0.5 + x / (h * (W / H))) * W, (0.5 - y / h) * H];
}

/** Pixel to world, for drawing overlays (the plan view's camera frustum). */
export function worldToPixel(cam: Camera, W: number, H: number, p: V3): [number, number] {
  const r = sub(p, cam.position);
  return projector(cam, W, H)(dot(r, cam.right), dot(r, cam.up), dot(r, cam.forward));
}

/**
 * Render at `ss` times the size and box-filter down. Floor and haze are computed per pixel from the interpolated
 * world position.
 */
export function render(scene: Scene3D, cam: Camera, width: number, height: number, ss = 2, opts: { depth?: { near: number; far: number } } = {}): Image {
  const W = width * ss, H = height * ss;
  const color = new Float32Array(W * H * 3);
  const depth = new Float32Array(W * H).fill(Infinity);
  const persp = cam.projection.kind === 'perspective';
  const near = 0.05;
  const proj = projector(cam, W, H);

  // Background: a vertical gradient (sky), so the horizon reads.
  for (let y = 0; y < H; y++) {
    const t = y / (H - 1);
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 3;
      for (let k = 0; k < 3; k++) color[i + k] = SKY_TOP[k]! + (SKY_HORIZON[k]! - SKY_TOP[k]!) * t;
    }
  }

  const meshes = [...scene.meshes];
  if (scene.floor) {
    const fm: Mesh = { pos: [], nrm: [], mat: { kind: 'floor' } };
    const S = 200, step = 20;
    for (let x = -S; x < S; x += step) for (let z = -S; z < S; z += step) quad(fm, [x, 0, z], [x, 0, z + step], [x + step, 0, z + step], [x + step, 0, z], [0, 1, 0]);
    meshes.unshift(fm);
  }

  type Vert = { v: V3; n: V3; w: V3 }; // view-space position, normal, world position
  for (const m of meshes) {
    for (let t = 0; t < m.pos.length; t += 9) {
      let poly: Vert[] = [0, 1, 2].map((k) => {
        const w: V3 = [m.pos[t + k * 3]!, m.pos[t + k * 3 + 1]!, m.pos[t + k * 3 + 2]!];
        const r = sub(w, cam.position);
        return { v: [dot(r, cam.right), dot(r, cam.up), dot(r, cam.forward)] as V3, n: [m.nrm[t + k * 3]!, m.nrm[t + k * 3 + 1]!, m.nrm[t + k * 3 + 2]!] as V3, w };
      });
      if (persp) {
        // Clip against the near plane (Sutherland-Hodgman, one plane).
        const out: Vert[] = [];
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i]!, b = poly[(i + 1) % poly.length]!;
          const ia = a.v[2] >= near, ib = b.v[2] >= near;
          if (ia) out.push(a);
          if (ia !== ib) {
            const s = (near - a.v[2]) / (b.v[2] - a.v[2]);
            const L = (p: V3, q: V3): V3 => add(p, scale(sub(q, p), s));
            out.push({ v: L(a.v, b.v), n: L(a.n, b.n), w: L(a.w, b.w) });
          }
        }
        poly = out;
        if (poly.length < 3) continue;
      }
      for (let i = 1; i + 1 < poly.length; i++) rasterTri(poly[0]!, poly[i]!, poly[i + 1]!, m.mat);
    }
  }

  function rasterTri(a: Vert, b: Vert, c: Vert, mat: Material) {
    const pa = proj(a.v[0], a.v[1], a.v[2]), pb = proj(b.v[0], b.v[1], b.v[2]), pc = proj(c.v[0], c.v[1], c.v[2]);
    const area = (pb[0] - pa[0]) * (pc[1] - pa[1]) - (pb[1] - pa[1]) * (pc[0] - pa[0]);
    if (Math.abs(area) < 1e-9) return;
    const x0 = Math.max(0, Math.floor(Math.min(pa[0], pb[0], pc[0]))), x1 = Math.min(W - 1, Math.ceil(Math.max(pa[0], pb[0], pc[0])));
    const y0 = Math.max(0, Math.floor(Math.min(pa[1], pb[1], pc[1]))), y1 = Math.min(H - 1, Math.ceil(Math.max(pa[1], pb[1], pc[1])));
    if (x0 > x1 || y0 > y1) return;
    // Perspective-correct interpolation: weights over depth.
    const ia = persp ? 1 / a.v[2] : 1, ib = persp ? 1 / b.v[2] : 1, ic = persp ? 1 / c.v[2] : 1;
    for (let y = y0; y <= y1; y++) {
      const py = y + 0.5;
      for (let x = x0; x <= x1; x++) {
        const px = x + 0.5;
        let w0 = ((pb[0] - px) * (pc[1] - py) - (pb[1] - py) * (pc[0] - px)) / area;
        let w1 = ((pc[0] - px) * (pa[1] - py) - (pc[1] - py) * (pa[0] - px)) / area;
        let w2 = 1 - w0 - w1;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        w0 *= ia;
        w1 *= ib;
        w2 *= ic;
        const sum = w0 + w1 + w2;
        w0 /= sum;
        w1 /= sum;
        w2 /= sum;
        const d = w0 * a.v[2] + w1 * b.v[2] + w2 * c.v[2];
        const pi = y * W + x;
        if (d >= depth[pi]!) continue;
        depth[pi] = d;
        const wp: V3 = [w0 * a.w[0] + w1 * b.w[0] + w2 * c.w[0], w0 * a.w[1] + w1 * b.w[1] + w2 * c.w[1], w0 * a.w[2] + w1 * b.w[2] + w2 * c.w[2]];
        let rgb: RGB;
        if (mat.kind === 'floor') rgb = floorColour(wp, persp ? d : 0);
        else {
          let n = norm([w0 * a.n[0] + w1 * b.n[0] + w2 * c.n[0], w0 * a.n[1] + w1 * b.n[1] + w2 * c.n[1], w0 * a.n[2] + w1 * b.n[2] + w2 * c.n[2]]);
          const toCam = persp ? norm(sub(cam.position, wp)) : scale(cam.forward, -1);
          if (dot(n, toCam) < 0) n = scale(n, -1);
          const lambert = Math.max(0, dot(n, LIGHT));
          const sky = 0.5 + 0.5 * n[1];
          const rim = Math.pow(1 - Math.max(0, dot(n, toCam)), 3) * 0.25;
          const k = 0.28 + 0.62 * lambert + 0.12 * sky + rim;
          rgb = [mat.rgb[0] * k, mat.rgb[1] * k, mat.rgb[2] * k];
        }
        if (persp) {
          const haze = 1 - Math.exp(-d / 60);
          for (let k = 0; k < 3; k++) rgb[k] = rgb[k]! + (SKY_HORIZON[k]! - rgb[k]!) * haze;
        }
        const ci = pi * 3;
        color[ci] = rgb[0];
        color[ci + 1] = rgb[1];
        color[ci + 2] = rgb[2];
      }
    }
  }

  function floorColour(p: V3, dist: number): RGB {
    // Grid lines every metre, stronger every 5 m, fading with distance (no derivatives: fade by distance).
    const line = (v: number, period: number, width: number) => {
      const f = Math.abs(((v / period) % 1 + 1) % 1 - 0.5) * period; // distance to cell centre
      return f > period / 2 - width ? 1 : 0;
    };
    const fade = Math.max(0, 1 - dist / 40);
    const w1 = 0.012 + dist * 0.0015, w5 = 0.03 + dist * 0.002;
    const g = Math.max(line(p[0], 1, w1), line(p[2], 1, w1)) * 0.12 * fade + Math.max(line(p[0], 5, w5), line(p[2], 5, w5)) * 0.2 * Math.max(fade, 0.3);
    let shade = 1 - g;
    for (const s of scene.shadows) {
      const r = Math.hypot(p[0] - s.x, p[2] - s.z) / s.radius;
      if (r < 1.6) shade *= 1 - s.strength * Math.exp(-r * r * 2);
    }
    return [FLOOR[0] * shade, FLOOR[1] * shade, FLOOR[2] * shade];
  }

  if (opts.depth) {
    // A depth map instead of the shaded picture (control signal for video models, like a MiDaS / Depth Anything
    // map): inverse depth normalised over the frame, nearest white, farthest and background black. near/far clamp
    // the range (metres).
    let lo = Infinity, hi = 0;
    for (let i = 0; i < W * H; i++) {
      const d = depth[i]!;
      if (d === Infinity) continue;
      const inv = 1 / Math.min(Math.max(d, opts.depth.near), opts.depth.far);
      lo = Math.min(lo, inv);
      hi = Math.max(hi, inv);
    }
    for (let i = 0; i < W * H; i++) {
      const d = depth[i]!;
      const inv = 1 / Math.min(Math.max(d, opts.depth.near), opts.depth.far);
      const v = d === Infinity || hi <= lo ? 0 : ((inv - lo) / (hi - lo)) * 255;
      color[i * 3] = color[i * 3 + 1] = color[i * 3 + 2] = v;
    }
  }
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      for (let k = 0; k < 3; k++) {
        let s = 0;
        for (let sy = 0; sy < ss; sy++) for (let sx = 0; sx < ss; sx++) s += color[((y * ss + sy) * W + x * ss + sx) * 3 + k]!;
        out[(y * width + x) * 3 + k] = Math.max(0, Math.min(255, Math.round(s / (ss * ss))));
      }
  return { width, height, data: out };
}

/** Draw a line of the given width (pixels) onto an image. */
export function drawLine(img: Image, a: [number, number], b: [number, number], rgb: RGB, width = 2) {
  const steps = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1])) + 1;
  const r = width / 2;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const cx = a[0] + (b[0] - a[0]) * t, cy = a[1] + (b[1] - a[1]) * t;
    for (let y = Math.floor(cy - r); y <= Math.ceil(cy + r); y++)
      for (let x = Math.floor(cx - r); x <= Math.ceil(cx + r); x++) {
        if (x < 0 || y < 0 || x >= img.width || y >= img.height || Math.hypot(x - cx, y - cy) > r) continue;
        img.data.set(rgb, (y * img.width + x) * 3);
      }
  }
}

/** Place images side by side, top-aligned, on a dark background. */
export function hstack(images: Image[], gap = 8): Image {
  const width = images.reduce((s, i) => s + i.width, 0) + gap * (images.length - 1);
  const height = Math.max(...images.map((i) => i.height));
  const data = new Uint8Array(width * height * 3).fill(30);
  let ox = 0;
  for (const im of images) {
    for (let y = 0; y < im.height; y++) data.set(im.data.subarray(y * im.width * 3, (y + 1) * im.width * 3), (y * width + ox) * 3);
    ox += im.width + gap;
  }
  return { width, height, data };
}

/** Encode as an 8-bit RGB PNG. */
export function encodePng(img: Image): Uint8Array {
  const raw = new Uint8Array((img.width * 3 + 1) * img.height);
  for (let y = 0; y < img.height; y++) raw.set(img.data.subarray(y * img.width * 3, (y + 1) * img.width * 3), y * (img.width * 3 + 1) + 1);
  const chunk = (type: string, body: Uint8Array) => {
    const b = Buffer.alloc(12 + body.length);
    b.writeUInt32BE(body.length, 0);
    b.write(type, 4, 'latin1');
    Buffer.from(body).copy(b, 8);
    b.writeUInt32BE(crc32(b.subarray(4, 8 + body.length)), 8 + body.length);
    return b;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return new Uint8Array(Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', new Uint8Array(0))]));
}
