#!/usr/bin/env node
// Cut a trailer (or any film made of several scenes) from reelwright takes, offline and free. A trailer is an ordered list of clips played back to back (generated video
// takes, keyframe stills with a push-in, ranges of exported scenes, title cards), plus audio events placed on the
// same timeline (music cues, voice-over lines, ranges of exported scenes). Media comes from the picks in
// reelwright.lock.json, so the trailer follows `reel pick`; nothing here calls a paid model.
//
// Run it from the root of a reelwright project (where reelwright.yaml is); paths in the file are relative to it.
//
// Usage: node <reelwright>/tools/trailer.mjs <trailer.yaml> [--out <dir>] [--labels] [--animatic] [--only-first N]
//   writes <out>/<id>.mp4 (H.264 + AAC), <out>/<id>.webm (AV1 + Opus) and <out>/<id>.poster.jpg;
//   default <out> is dist/trailer-<id>. --labels burns each clip's id and time into the picture (a review copy,
//   written as <id>.labels.mp4 only). --animatic: a clip whose take is not picked or not cached yet becomes a slate
//   (its id and `note` on dark grey, same duration), and audio from missing nodes is skipped; written as
//   <id>.animatic.mp4 only, with labels.
//
// Trailer file (YAML):
//   id, title, size "1280x720", fps 24, font (path; default: the system's), loudnessLufs -16,
//     poster (seconds or "<clip id>+1.2"; default: the middle)
//   clips: list, each one of
//     { card: "TEXT", dur, size?, color?, sub?: "smaller second line", fadeIn?, fadeOut? }
//     { image: "path/to/logo.png", dur, width? (760), sub?: "line under it", subSize? (30), subColor? (0x9fe8ff),
//       glow? (default true: a cyan glow behind the image), fadeIn?, fadeOut? }   (a PNG on black)
//     { video: "<scene>/video:<shot>", from?, dur, audio?: gainDb (omitted = muted), zoom?, speed?, ... }
//     { still: "<scene>/keyframe:<shot>", dur, zoom?, ... }
//     { file: "path/to/clip.mp4", from?, dur, audio?, zoom?, ... }
//     { flash: dur }                                      (white frames)
//   any clip may carry note: "what the shot is", shown on its slate in --animatic
//   common clip fields: id (label, for audio `at` references and --labels), fadeIn, fadeOut,
//     zoom: { from: 1, to: 1.1, x: 0.5, y: 0.5 }   (centre of the zoom as fractions of the frame; push-in if to > from)
//     captions: [{ text, at (s from clip start), dur, size?, y? (fraction), style?: "broadcast"|"plain" }]
//     tint: { at, dur, r, g, b }   (ramp the colour channels to these multipliers from `at` over `dur`, then hold:
//       e.g. r 1.3, g 0.6, b 0.6 floods a shot with red light)
//   audio: list of { node: "<scene>/music" | "<scene>/line:<id>" | file: path, from?, dur? | until?, at, gain?, fadeIn?, fadeOut? }
//     at, until: seconds on the trailer timeline, or "<clip id>" / "<clip id>+1.2" / "<clip id>-0.5" (from that clip's start)
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import YAML from 'yaml';

const root = process.cwd();

const argv = process.argv.slice(2);
const flag = (n) => {
  const i = argv.indexOf(n);
  if (i < 0) return false;
  argv.splice(i, 1);
  return true;
};
const opt = (n) => {
  const i = argv.indexOf(n);
  if (i < 0) return undefined;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
};
const animatic = flag('--animatic');
const labels = flag('--labels') || animatic;
const onlyFirst = opt('--only-first');
const outOpt = opt('--out');
const [specPath] = argv;
if (!specPath) {
  console.error('usage: node tools/trailer.mjs <trailer.yaml> [--out <dir>] [--labels] [--animatic] [--only-first N]');
  process.exit(2);
}
const spec = YAML.parse(readFileSync(specPath, 'utf8'));
const [W, H] = (spec.size ?? '1280x720').split('x').map(Number);
const FPS = spec.fps ?? 24;
const fontOpt = spec.font ? `fontfile='${resolve(root, spec.font)}':` : ''; // without one, FFmpeg asks fontconfig
const outDir = resolve(root, outOpt ?? `dist/trailer-${spec.id}`);
const work = resolve(root, `.reelwright/trailer/${spec.id}`);
rmSync(join(work, 'seg'), { recursive: true, force: true });
mkdirSync(join(work, 'seg'), { recursive: true });
mkdirSync(outDir, { recursive: true });

// --- media lookup: picked takes from the lockfile, objects in the cache ---
const lockPath = join(root, 'reelwright.lock.json');
if (!existsSync(lockPath) && !animatic) {
  console.error(`no reelwright.lock.json in ${root}: run this from the project root, after picking takes (or use --animatic)`);
  process.exit(2);
}
const lock = existsSync(lockPath) ? JSON.parse(readFileSync(lockPath, 'utf8')) : { picks: {} };
const cache = resolve(root, process.env.REELWRIGHT_CACHE ?? '.reelwright/cache');
function media(node) {
  const p = lock.picks[node];
  if (!p) throw new Error(`no pick for ${node} (reel pick ${node} <take>)`);
  const f = p.outputs[0];
  const path = join(cache, 'objects', f.slice(0, 2), f);
  if (!existsSync(path)) throw new Error(`${node}: ${path} is not in the cache`);
  return path;
}
/** In --animatic, a missing take is null (the caller draws a slate); otherwise it is an error. */
function maybeMedia(node) {
  if (!animatic) return media(node);
  try {
    return media(node);
  } catch {
    return null;
  }
}
const maybeFile = (f) => (animatic && !existsSync(resolve(root, f)) ? null : resolve(root, f));
const ff = (args) => execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { stdio: ['ignore', 'inherit', 'inherit'] });
const probeDur = (f) => Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim());
const hasAudio = (f) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries', 'stream=index', '-of', 'csv=p=0', f]).toString().trim() !== '';
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, '\u2019').replace(/%/g, '\\%').replace(/,/g, '\\,');

// --- filters ---
const frames = (dur) => Math.max(1, Math.round(dur * FPS));
/** Scale to cover the frame (2x for a smooth zoompan), then zoom from `from` to `to` around (x, y) over n frames. */
function zoomChain(zoom, n) {
  const z = { from: 1, to: 1, x: 0.5, y: 0.5, ...(zoom ?? {}) };
  const cover = `scale=${2 * W}:${2 * H}:force_original_aspect_ratio=increase,crop=${2 * W}:${2 * H}`;
  const zf = `${z.from}+(${z.to}-${z.from})*min(on/${Math.max(1, n - 1)},1)`;
  const zx = `max(0,min(iw-iw/zoom,${z.x}*iw-iw/zoom/2))`;
  const zy = `max(0,min(ih-ih/zoom,${z.y}*ih-ih/zoom/2))`;
  return `${cover},zoompan=z='${zf}':x='${zx}':y='${zy}':d=1:s=${W}x${H}:fps=${FPS}`;
}
function captionChain(captions = []) {
  return captions.map((c) => {
    const size = c.size ?? 34;
    const y = c.y ?? 0.82;
    const style = c.style ?? 'plain';
    const enable = `enable='between(t,${c.at ?? 0},${(c.at ?? 0) + (c.dur ?? 99)})'`;
    const box = style === 'broadcast' ? `:box=1:boxcolor=0x0b1a3a@0.85:boxborderw=18:fontcolor=0xf2d27a` : `:fontcolor=white:shadowcolor=black@0.8:shadowx=2:shadowy=2`;
    return `drawtext=${fontOpt}text='${esc(c.text)}':fontsize=${size}:x=(w-text_w)/2:y=${y}*h-text_h/2${box}:${enable}`;
  });
}
function tintChain(tint) {
  if (!tint) return [];
  const k = `min(max((T-${tint.at ?? 0})/${tint.dur ?? 0.5},0),1)`;
  const ch = (c, m) => `'min(255,${c}(X,Y)*(1+(${m ?? 1}-1)*${k}))'`;
  return ['format=gbrp', `geq=r=${ch('r', tint.r)}:g=${ch('g', tint.g)}:b=${ch('b', tint.b)}`];
}
function fades(clip, dur) {
  const f = [];
  if (clip.fadeIn) f.push(`fade=t=in:st=0:d=${clip.fadeIn}`);
  if (clip.fadeOut) f.push(`fade=t=out:st=${Math.max(0, dur - clip.fadeOut)}:d=${clip.fadeOut}`);
  return f;
}
function labelChain(clip, start) {
  if (!labels) return [];
  const t = `${clip.id ?? ''} ${start.toFixed(2)}s`;
  return [`drawtext=${fontOpt}text='${esc(t)}':fontsize=20:x=10:y=10:fontcolor=yellow:box=1:boxcolor=black@0.6`];
}
// Every segment and both outputs are tagged and converted alike, or players shift the colours of mixed sources.
const colour = ['-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709'];
const encode = [...colour, '-an', '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(FPS)];

// --- render the clips ---
let clips = spec.clips;
if (onlyFirst) clips = clips.slice(0, Number(onlyFirst));
const timeline = [];
const audioEvents = [];
let t = 0;
clips.forEach((clip, i) => {
  const seg = join(work, 'seg', `${String(i).padStart(3, '0')}.mp4`);
  const start = t;
  let dur = clip.dur ?? clip.flash;
  const n = frames(dur);
  dur = n / FPS;
  const tail = [...tintChain(clip.tint), ...captionChain(clip.captions), ...fades(clip, dur), ...labelChain(clip, start), 'scale=out_range=tv:out_color_matrix=bt709', 'format=yuv420p'];
  const src = clip.still ? maybeMedia(clip.still) : clip.video ? maybeMedia(clip.video) : clip.file ? maybeFile(clip.file) : undefined;
  if (src === null) {
    // animatic slate for a shot not generated yet
    const words = String(clip.note ?? '').split(/\s+/);
    const lines = [''];
    for (const w of words) (lines[lines.length - 1] + ' ' + w).length > 58 ? lines.push(w) : (lines[lines.length - 1] = (lines[lines.length - 1] + ' ' + w).trim());
    const kind = clip.still ? 'still' : clip.video ? 'video' : 'file';
    const text = [
      `drawtext=${fontOpt}text='${esc(`${clip.id} (${kind}, to generate)`)}':fontsize=30:fontcolor=0x46d3e6:x=(w-text_w)/2:y=h*0.34`,
      ...lines.map((ln, j) => `drawtext=${fontOpt}text='${esc(ln)}':fontsize=26:fontcolor=white:x=(w-text_w)/2:y=h*0.46+${j * 38}`),
    ];
    ff(['-f', 'lavfi', '-i', `color=c=0x1a1d2e:s=${W}x${H}:r=${FPS}:d=${dur}`, '-vf', [...text, ...tail].join(','), '-frames:v', String(n), ...encode, seg]);
  } else if (clip.image !== undefined) {
    // A transparent PNG (the logo) centred on black, with an optional cyan glow and a line of text under it.
    const img = resolve(root, clip.image);
    const [iw, ih] = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', img]).toString().trim().split(',').map(Number);
    const lw = clip.width ?? 760;
    const lh = Math.round((lw / iw) * ih / 2) * 2;
    const subSize = clip.subSize ?? 30;
    const gap = Math.round(subSize * 1.2);
    const block = lh + (clip.sub ? gap + subSize : 0);
    const top = Math.round((H - block) / 2);
    const pad = 80;
    const parts = [`[1:v]scale=${lw}:${lh},format=rgba,split[logo][g]`];
    let base = '[0:v]';
    if (clip.glow !== false) {
      parts.push(`[g]pad=${lw + 2 * pad}:${lh + 2 * pad}:${pad}:${pad}:color=black@0,geq=r=70:g=211:b=230:a='0.6*alpha(X,Y)',gblur=sigma=14[glow]`);
      parts.push(`[0:v][glow]overlay=${(W - lw) / 2 - pad}:${top - pad}[bg]`);
      base = '[bg]';
    } else parts.push('[g]nullsink');
    const sub = clip.sub ? `,drawtext=${fontOpt}text='${esc(clip.sub)}':fontsize=${subSize}:fontcolor=${clip.subColor ?? '0x9fe8ff'}:x=(w-text_w)/2:y=${top + lh + gap}` : '';
    parts.push(`${base}[logo]overlay=${(W - lw) / 2}:${top}${sub},${tail.join(',')}[v]`);
    ff(['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${FPS}:d=${dur}`, '-loop', '1', '-i', img, '-filter_complex', parts.join(';'), '-map', '[v]', '-frames:v', String(n), ...encode, seg]);
  } else if (clip.card !== undefined || clip.flash !== undefined) {
    const color = clip.flash !== undefined ? 'white' : 'black';
    const text = [];
    if (clip.card) {
      const size = clip.size ?? 54;
      const y = clip.sub ? `(h-text_h)/2-${Math.round(size * 0.6)}` : '(h-text_h)/2';
      text.push(`drawtext=${fontOpt}text='${esc(clip.card)}':fontsize=${size}:fontcolor=${clip.color ?? 'white'}:x=(w-text_w)/2:y=${y}`);
      if (clip.sub) text.push(`drawtext=${fontOpt}text='${esc(clip.sub)}':fontsize=${Math.round(size * 0.42)}:fontcolor=0xc9a227:x=(w-text_w)/2:y=(h/2)+${Math.round(size * 0.5)}`);
    }
    ff(['-f', 'lavfi', '-i', `color=c=${color}:s=${W}x${H}:r=${FPS}:d=${dur}`, '-vf', [...text, ...tail].join(','), '-frames:v', String(n), ...encode, seg]);
  } else if (clip.still) {
    ff(['-loop', '1', '-i', src, '-vf', [zoomChain(clip.zoom, n), ...tail].join(','), '-frames:v', String(n), ...encode, seg]);
  } else {
    const from = clip.from ?? 0;
    const speed = clip.speed ?? 1;
    const srcDur = dur * speed;
    const vf = [`setpts=(PTS-STARTPTS)/${speed}`, `fps=${FPS}`, `tpad=stop_mode=clone:stop_duration=${dur}`, zoomChain(clip.zoom, n), ...tail];
    ff(['-ss', String(from), '-t', String(srcDur + 0.5), '-i', src, '-vf', vf.join(','), '-frames:v', String(n), ...encode, seg]);
    if (clip.audio !== undefined && hasAudio(src)) audioEvents.push({ src, from, dur: srcDur, at: start, gain: clip.audio, fadeIn: 0.03, fadeOut: 0.06, tempo: speed });
  }
  timeline.push({ id: clip.id, start, dur, seg });
  t += dur;
  process.stderr.write(`  ${String(i).padStart(2)} ${start.toFixed(2).padStart(6)}s ${dur.toFixed(2)}s ${clip.id ?? clip.card ?? ''}\n`);
});
const total = t;

// --- audio events placed on the timeline ---
function resolveAt(at) {
  if (typeof at === 'number') return at;
  const m = /^([\w-]+)\s*([+-]\s*[\d.]+)?$/.exec(String(at));
  const c = m && timeline.find((x) => x.id === m[1]);
  if (!c) throw new Error(`audio at: unknown clip '${at}'`);
  return c.start + (m[2] ? Number(m[2].replace(/\s/g, '')) : 0);
}
for (const a of spec.audio ?? []) {
  const src = a.node ? maybeMedia(a.node) : maybeFile(a.file);
  if (src === null) {
    process.stderr.write(`  (animatic: no audio yet for ${a.node ?? a.file})\n`);
    continue;
  }
  let at = resolveAt(a.at);
  if (at >= total) continue;
  let from = a.from ?? 0;
  if (at < 0) {
    // starts before the trailer: skip into the source instead
    from -= at;
    at = 0;
  }
  const dur = Math.min(a.until !== undefined ? resolveAt(a.until) - at : (a.dur ?? probeDur(src) - from), total - at);
  audioEvents.push({ src, from, dur, at, gain: a.gain ?? 0, fadeIn: a.fadeIn ?? 0.02, fadeOut: a.fadeOut ?? 0.05 });
}

// --- concat video, mix audio, loudness, encode ---
const list = join(work, 'concat.txt');
writeFileSync(list, timeline.map((x) => `file '${x.seg}'`).join('\n') + '\n');
const video = join(work, 'video.mp4');
ff(['-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', video]);

const inputs = ['-i', video];
const parts = [];
audioEvents.forEach((e, i) => {
  inputs.push('-ss', String(e.from), '-t', String(e.dur + 0.1), '-i', e.src);
  const ms = Math.round(e.at * 1000);
  const chain = [
    'aresample=48000',
    'aformat=channel_layouts=stereo',
    ...(e.tempo && e.tempo !== 1 ? [`atempo=${1 / e.tempo}`] : []),
    `atrim=0:${(e.dur / (e.tempo ?? 1)).toFixed(3)}`,
    'asetpts=PTS-STARTPTS',
    `afade=t=in:st=0:d=${e.fadeIn}`,
    `afade=t=out:st=${Math.max(0, e.dur / (e.tempo ?? 1) - e.fadeOut).toFixed(3)}:d=${e.fadeOut}`,
    `volume=${e.gain}dB`,
    `adelay=${ms}|${ms}`,
  ];
  parts.push(`[${i + 1}:a]${chain.join(',')}[a${i}]`);
});
const lufs = spec.loudnessLufs ?? -16;
const silence = `anullsrc=r=48000:cl=stereo,atrim=0:${total.toFixed(3)}[sil]`;
const mix = `${silence};${parts.join(';')}${parts.length ? ';' : ''}[sil]${audioEvents.map((_, i) => `[a${i}]`).join('')}amix=inputs=${audioEvents.length + 1}:normalize=0:duration=first,loudnorm=I=${lufs}:TP=-1:LRA=11,aresample=48000[aout]`;
const mixed = join(work, 'mix.wav');
ff([...inputs, '-filter_complex', mix, '-map', '[aout]', '-t', total.toFixed(3), mixed]);

const base = join(outDir, spec.id);
if (labels) {
  const out = `${base}.${animatic ? 'animatic' : 'labels'}.mp4`;
  ff(['-i', video, '-i', mixed, '-map', '0:v', '-map', '1:a', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '160k', '-shortest', '-movflags', '+faststart', out]);
  console.log(`wrote ${out} (${total.toFixed(2)} s)`);
} else {
  ff(['-i', video, '-i', mixed, '-map', '0:v', '-map', '1:a', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18', '-pix_fmt', 'yuv420p', ...colour, '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', `${base}.mp4`]);
  ff(['-i', video, '-i', mixed, '-map', '0:v', '-map', '1:a', '-c:v', 'libsvtav1', '-crf', '32', '-preset', '6', '-pix_fmt', 'yuv420p', ...colour, '-c:a', 'libopus', '-b:a', '128k', '-shortest', `${base}.webm`]);
  const poster = spec.poster ?? total / 2;
  ff(['-ss', String(typeof poster === 'number' ? poster : resolveAt(poster)), '-i', video, '-frames:v', '1', '-q:v', '3', `${base}.poster.jpg`]);
  console.log(`wrote ${base}.mp4, ${base}.webm, ${base}.poster.jpg (${total.toFixed(2)} s)`);
}
