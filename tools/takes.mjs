#!/usr/bin/env node
// Contact sheet of the cached takes of reelwright nodes, for an agent (or a human in a terminal) to judge takes
// without the HTML review pages. Images are shown as they are; videos as a strip of frames (start, middle, end).
// For each take index only the newest manifest counts (older ones are stale inputs).
//
// Run it from the root of a reelwright project. Needs ImageMagick 7 (magick, montage) and FFmpeg.
//
// Usage: node <reelwright>/tools/takes.mjs <out.jpg> <nodeId>... [--frames N] [--width PX] [--cols N]
//   node <reelwright>/tools/takes.mjs /tmp/cast.jpg cast:hero cast:rival
//   node <reelwright>/tools/takes.mjs /tmp/kf.jpg intro/keyframe:s1 intro/keyframe:s2
// Prints, per node, the takes found with their object paths.
import { readdirSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  if (i < 0) return dflt;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const frames = Number(opt('--frames', '3'));
const width = Number(opt('--width', '480'));
const cols = opt('--cols', '1');
const [out, ...nodes] = args;
if (!out || nodes.length === 0) {
  console.error('usage: node tools/takes.mjs <out.jpg> <nodeId>... [--frames N] [--width PX]');
  process.exit(2);
}
const cache = resolve(process.env.REELWRIGHT_CACHE ?? '.reelwright/cache');
const manifests = readdirSync(join(cache, 'assets'))
  .filter((f) => f.endsWith('.json'))
  .map((f) => JSON.parse(readFileSync(join(cache, 'assets', f), 'utf8')));

function takesOf(nodeId) {
  const byTake = new Map();
  for (const m of manifests) {
    if (m.nodeId !== nodeId) continue;
    const prev = byTake.get(m.take);
    if (!prev || prev.createdAt < m.createdAt) byTake.set(m.take, m);
  }
  return [...byTake.values()].sort((a, b) => a.take - b.take);
}
const objectPath = (o) => join(cache, 'objects', o.sha256.slice(0, 2), `${o.sha256}.${o.ext}`);
const duration = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());

const tmp = mkdtempSync(join(tmpdir(), 'takes-'));
const tiles = [];
try {
  for (const node of nodes) {
    const takes = takesOf(node);
    if (takes.length === 0) console.log(`${node}: no takes`);
    for (const m of takes) {
      const o = m.outputs.find((x) => x.mime?.startsWith('video/')) ?? m.outputs.find((x) => x.mime?.startsWith('image/')) ?? m.outputs[0];
      const f = objectPath(o);
      const label = `${node} #${m.take}`;
      console.log(`${label}: ${f}`);
      const tile = join(tmp, `${tiles.length}.png`);
      if (o.mime?.startsWith('video/')) {
        const d = duration(f);
        const parts = [];
        for (let i = 0; i < frames; i++) {
          const t = frames === 1 ? d / 2 : Math.min(d - 0.25, (d * i) / (frames - 1));
          const p = join(tmp, `${tiles.length}-${i}.png`);
          execFileSync('ffmpeg', ['-v', 'error', '-ss', String(t), '-i', f, '-frames:v', '1', '-vf', `scale=${width}:-2`, p]);
          parts.push(p);
        }
        execFileSync('magick', [...parts, '+append', tile]);
      } else if (o.mime?.startsWith('image/')) {
        execFileSync('magick', [f, '-resize', `${width * frames}x${width}>`, tile]);
      } else continue;
      tiles.push({ tile, label });
    }
  }
  if (tiles.length === 0) process.exit(1);
  execFileSync('montage', [...tiles.flatMap((t) => ['-label', t.label, t.tile]), '-tile', `${cols}x`, '-geometry', '+4+4', '-pointsize', '18', out]);
  console.log(`wrote ${out}`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
