import { mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import type { Engine, NodeState } from '../core/engine.ts';
import { ReelError } from '../core/errors.ts';
import { nodeId } from '../core/graph.ts';
import { hashCanonical, seedFromHex } from '../core/hash.ts';
import type { AssetManifest, BlobRef } from '../core/store.ts';
import { lookFilters } from '../look/presets.ts';
import { ffmpeg, measureLoudness, loudnormSecondPass, probe, speechEndS } from '../media/ffmpeg.ts';
import { tmpdir } from 'node:os';
import { buildTimeline, toAss, toWebVtt, type ShotMedia, type Timeline } from './timeline.ts';

export const ASSEMBLER_VERSION = 'assemble@1';
export const EXPORTER_VERSION = 'export@1';

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export interface Missing {
  nodeId: string;
  reason: string;
}

async function selectedManifest(engine: Engine, st: NodeState | undefined): Promise<AssetManifest | undefined> {
  if (!st?.selected) return undefined;
  return engine.d.store.getManifest(st.selected.key);
}

/** Gather picked media for every shot of a scene, or list what is missing. */
export async function collectScene(engine: Engine, sceneId: string) {
  const scene = engine.d.project.scenes.get(sceneId);
  if (!scene) throw new ReelError('invalidInput', `unknown scene '${sceneId}'`);
  const states = await engine.resolve([sceneId]);
  const store = engine.d.store;
  const missing: Missing[] = [];
  const shots: ShotMedia[] = [];
  const picked = new Map<string, AssetManifest>();
  for (const shot of scene.shots) {
    const vm = await selectedManifest(engine, states.get(nodeId.video(sceneId, shot.id)));
    if (vm) picked.set(shot.id, vm);
  }
  const extendsPrev = (i: number) => {
    const s = scene.shots[i];
    return s?.kind === 'talking' && s.continuity === 'extend';
  };
  const segStart = (m: AssetManifest) => m.media?.segmentStartS ?? 0;
  for (const [i, shot] of scene.shots.entries()) {
    const vId = nodeId.video(sceneId, shot.id);
    const vm = picked.get(shot.id);
    if (!vm) {
      missing.push({ nodeId: vId, reason: states.get(vId)?.status === 'blocked' ? 'inputs not picked yet' : 'no picked take' });
      continue;
    }
    // Inside an extension chain every take re-renders the whole chain, so a shot that the next shot extends plays
    // its segment from the chain's last take (one render: no seam) and is held to the segment's end.
    let end = i;
    while (extendsPrev(end + 1) && picked.has(scene.shots[end + 1]!.id)) end++;
    if (extendsPrev(i + 1) && end === i) continue; // the next shot is missing and reported as such
    const src = picked.get(scene.shots[end]!.id)!;
    const start = segStart(vm);
    const vPath = store.blobPath(src.outputs[0]!);
    const vp = await probe(vPath);
    const fileS = vp.durationS ?? src.media?.durationS ?? 0;
    const hold = end > i;
    const lengthS = hold ? r3(segStart(picked.get(scene.shots[i + 1]!.id)!) - start) : r3(fileS - start);
    const vKey = end === i ? vm.key : `${src.key}@${start}`;
    const media: ShotMedia = { shotId: shot.id, kind: shot.kind, video: { path: vPath, key: vKey, durationS: lengthS, hasAudio: vp.hasAudio === 1, ...(start > 0 ? { startS: start } : {}) }, ...(hold ? { hold } : {}) };
    if (shot.kind === 'talking' && hold) {
      const line = scene.lines.find((l) => l.id === shot.line)!;
      media.dialogue = { path: vPath, key: vKey, durationS: lengthS, text: line.subtitle ?? line.text, lineId: line.id, speaker: engine.d.project.characters.get(line.speaker)!.def.name, ...(start > 0 ? { startS: start } : {}) };
    } else if (shot.kind === 'talking') {
      const lId = nodeId.line(sceneId, shot.line);
      const lm = await selectedManifest(engine, states.get(lId));
      if (!lm) {
        missing.push({ nodeId: lId, reason: 'no picked take' });
        continue;
      }
      const line = scene.lines.find((l) => l.id === shot.line)!;
      // A talking model that speaks the line itself ships its own 'dialogue' track; use it instead of the line take.
      const own = vm.outputs.find((o) => o.role === 'dialogue');
      const aPath = store.blobPath(own ?? lm.outputs[0]!);
      const ap = await probe(aPath);
      // A model's own speech track runs to the end of its clip with room tone after the line: the shot ends where
      // the speech does (the adapter's own trim can miss it). A TTS take is already exactly the line.
      const ownEnd = own ? await speechEndS(aPath, join(tmpdir(), `reel-speech-${vm.key.slice(0, 16)}-${process.pid}.wav`)) : undefined;
      media.dialogue = { path: aPath, key: own ? `${vm.key}:dialogue` : lm.key, durationS: ownEnd ?? ap.durationS ?? (own ? 0 : lm.media?.durationS ?? 0), text: line.subtitle ?? line.text, lineId: line.id, speaker: engine.d.project.characters.get(line.speaker)!.def.name };
    }
    shots.push(media);
  }
  let music: { path: string; key: string; durationS: number } | undefined;
  if (scene.music) {
    const mId = nodeId.music(sceneId);
    const mm = await selectedManifest(engine, states.get(mId));
    if (!mm) missing.push({ nodeId: mId, reason: 'no picked take' });
    else {
      const p = store.blobPath(mm.outputs[0]!);
      music = { path: p, key: mm.key, durationS: (await probe(p)).durationS ?? mm.media?.durationS ?? 0 };
    }
  }
  return { scene, states, shots, music, missing };
}

const AFMT = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';
const ms = (s: number) => Math.round(s * 1000);

/** Pure: the ffmpeg arguments that render a timeline (picture, look, dialogue, ambience, ducked music) to an intermediate master. */
export function roughCutArgs(tl: Timeline, look: string[], o: { width: number; height: number; fps: number; out: string }): string[] {
  const inputs: string[] = [];
  const add = (p: string) => inputs.push(p) - 1;
  const fc: string[] = [];
  const vlabels: string[] = [];
  const dialogue: string[] = [];
  const ambience: string[] = [];
  tl.clips.forEach((c, i) => {
    const vi = add(c.video.path);
    const pad = r3(Math.max(0, c.durationS - c.video.durationS) + 0.1);
    fc.push(
      `[${vi}:v]${c.video.startS ? `trim=start=${c.video.startS},` : ''}setpts=PTS-STARTPTS,tpad=stop_mode=clone:stop_duration=${pad},trim=duration=${c.durationS},setpts=PTS-STARTPTS,` +
        `scale=${o.width}:${o.height}:force_original_aspect_ratio=increase,crop=${o.width}:${o.height},fps=${o.fps},setsar=1,format=yuv420p[v${i}]`,
    );
    vlabels.push(`[v${i}]`);
    if (c.dialogue) {
      const ai = add(c.dialogue.path);
      // Cut at the line's length, so a model's own track does not carry its trailing room tone into the next shot.
      fc.push(`[${ai}:a]${AFMT},atrim=${c.dialogue.startS ? `start=${c.dialogue.startS}:` : ''}duration=${c.dialogue.durationS},asetpts=PTS-STARTPTS,afade=t=out:st=${r3(Math.max(0, c.dialogue.durationS - 0.05))}:d=0.05,adelay=delays=${ms(c.dialogue.start)}:all=1[d${i}]`);
      dialogue.push(`[d${i}]`);
    }
    if (c.ambienceGainDb !== undefined) {
      fc.push(`[${vi}:a]${AFMT},atrim=duration=${c.durationS},asetpts=PTS-STARTPTS,afade=t=in:d=0.08,afade=t=out:st=${r3(Math.max(0, c.durationS - 0.12))}:d=0.12,volume=${c.ambienceGainDb}dB,adelay=delays=${ms(c.start)}:all=1[a${i}]`);
      ambience.push(`[a${i}]`);
    }
  });
  fc.push(`${vlabels.join('')}concat=n=${vlabels.length}:v=1:a=0[vc]`);
  fc.push(`[vc]${look.join(',')}[vout]`);

  const buses: string[] = [];
  let dlg: string | undefined;
  if (dialogue.length) {
    fc.push(dialogue.length === 1 ? `${dialogue[0]}anull[dlg]` : `${dialogue.join('')}amix=inputs=${dialogue.length}:normalize=0:duration=longest[dlg]`);
    dlg = '[dlg]';
  }
  if (tl.music) {
    const mi = add(tl.music.path);
    const d = tl.music.durationS;
    const off = tl.music.offsetS ?? 0;
    // Cut into a longer take: fade in over a second instead of starting mid-phrase with a click.
    fc.push(`[${mi}:a]${AFMT},atrim=${off > 0 ? `start=${off}:` : ''}duration=${d},asetpts=PTS-STARTPTS,afade=t=in:d=${off > 0 ? 1 : 0.05},afade=t=out:st=${r3(Math.max(0, d - 0.6))}:d=0.6,volume=${tl.music.gainDb}dB,adelay=delays=${ms(tl.music.start)}:all=1[mus]`);
    if (dlg) {
      fc.push(`[dlg]asplit=2[dlg1][dlgsc]`, `[mus][dlgsc]sidechaincompress=threshold=0.03:ratio=6:attack=20:release=400[musd]`);
      buses.push('[dlg1]', '[musd]');
    } else buses.push('[mus]');
  } else if (dlg) buses.push(dlg);
  buses.push(...ambience);
  if (buses.length === 0) {
    const si = add('anullsrc=r=48000:cl=stereo');
    fc.push(`[${si}:a]atrim=duration=${tl.totalS}[aout]`);
  } else {
    fc.push(`${buses.join('')}amix=inputs=${buses.length}:normalize=0:duration=longest,apad=whole_dur=${tl.totalS},atrim=duration=${tl.totalS}[aout]`);
  }
  const inArgs = inputs.flatMap((p) => (p.startsWith('anullsrc') ? ['-f', 'lavfi', '-i', p] : ['-i', p]));
  return [...inArgs, '-filter_complex', fc.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', String(tl.totalS), '-c:v', 'libx264', '-preset', 'medium', '-crf', '14', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-ar', '48000', o.out];
}

export interface RoughCutResult {
  key: string;
  cached: boolean;
  manifest: AssetManifest;
  timeline: Timeline;
  previewPath: string;
}

/** Build (or reuse) the scene's rough cut: a loudness-normalised master plus a labelled preview. */
export async function roughCut(engine: Engine, sceneId: string): Promise<RoughCutResult> {
  const { scene, shots, music, missing } = await collectScene(engine, sceneId);
  if (missing.length) throw new ReelError('awaitingReview', `cannot assemble '${sceneId}': ${missing.length} input(s) not picked`, { details: { missing } });
  const p = engine.d.project;
  const style = p.styles.get(scene.style)!;
  const [W, H] = p.config.delivery.resolution.split('x').map(Number) as [number, number];
  const fps = p.config.delivery.fps;
  const tl = buildTimeline(scene, shots, music);
  const loud = { i: p.config.delivery.loudness.integratedLufs, tp: p.config.delivery.loudness.truePeakDb, lra: p.config.delivery.loudness.lra };
  const keyBasis = {
    schema: 'reelwright/roughcut@1',
    assembler: ASSEMBLER_VERSION,
    look: { preset: style.look.preset, params: style.look.params },
    delivery: { W, H, fps, loud },
    timeline: { ...tl, clips: tl.clips.map(({ video, dialogue, ...c }) => ({ ...c, video: video.key, dialogue: dialogue?.key })), music: tl.music && { ...tl.music, path: undefined } },
  };
  const key = hashCanonical(keyBasis);
  const look = lookFilters(style.look.preset, style.look.params, { width: W, height: H, fps, seed: seedFromHex(key) });
  const fullKey = hashCanonical({ ...keyBasis, lookVersion: look.version });
  const store = engine.d.store;
  const existing = await store.getManifest(fullKey);
  const previewOf = (m: AssetManifest) => store.blobPath(m.outputs.find((o) => o.role === 'preview')!);
  if (existing) return { key: fullKey, cached: true, manifest: existing, timeline: tl, previewPath: previewOf(existing) };

  const tmp = join(engine.d.tmpDir, `roughcut-${fullKey.slice(0, 12)}`);
  await mkdir(tmp, { recursive: true });
  const raw = join(tmp, 'raw.mkv');
  const master = join(tmp, 'master.mkv');
  const preview = join(tmp, 'preview.mp4');
  engine.d.log.info(`assembling ${sceneId} (${tl.clips.length} shots, ${tl.totalS}s)`);
  await ffmpeg(roughCutArgs(tl, look.filters, { width: W, height: H, fps, out: raw }));
  const measured = await measureLoudness(raw, loud);
  await ffmpeg(['-i', raw, '-c:v', 'copy', '-af', `${loudnormSecondPass(measured, loud)},${AFMT}`, '-c:a', 'pcm_s16le', '-ar', '48000', master]);
  await writeFile(join(tmp, 'preview.ass'), toAss(tl, W, H));
  await ffmpeg(['-i', master, '-vf', 'subtitles=preview.ass', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '24', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', preview], { cwd: tmp });
  await writeFile(join(tmp, 'timeline.json'), JSON.stringify(tl, null, 2));

  const outputs: BlobRef[] = [
    await store.putFile(master, 'mkv', 'video/x-matroska', 'master'),
    await store.putFile(preview, 'mp4', 'video/mp4', 'preview'),
    await store.putFile(join(tmp, 'timeline.json'), 'json', 'application/json', 'timeline'),
  ];
  const manifest: AssetManifest = {
    schema: 'reelwright/asset@1',
    key: fullKey,
    nodeId: `${sceneId}/roughcut`,
    step: 'roughcut',
    scene: sceneId,
    take: 0,
    adapter: { id: 'reelwright/assemble', version: ASSEMBLER_VERSION },
    request: keyBasis,
    outputs,
    media: { durationS: tl.totalS, inputLufs: Number(measured.input_i) },
    cost: { estimatedUsd: 0, actualUsd: 0, basis: 'local ffmpeg' },
    licence: { termsUrl: 'https://ffmpeg.org/legal.html', checked: '2026-10-29', outputOwnership: 'user', flags: [] },
    createdAt: (engine.d.now?.() ?? new Date()).toISOString(),
    reelwrightVersion: engine.d.reelwrightVersion,
  };
  await store.putManifest(manifest);
  await rm(tmp, { recursive: true, force: true });
  return { key: fullKey, cached: false, manifest, timeline: tl, previewPath: previewOf(manifest) };
}

export interface ExportResult {
  dir: string;
  files: Record<string, string>;
  clip: Record<string, unknown>;
}

const VENDOR: Array<[RegExp, string]> = [
  [/^google\//, 'Google Gemini API'],
  [/^openai\//, 'OpenAI API'],
  [/^elevenlabs\//, 'ElevenLabs'],
  [/^local\/longcat/, 'LongCat-Video-Avatar (Meituan, MIT licence)'],
  [/^fake\//, 'test fixtures'],
];

/** Encode the approved rough cut into web deliverables plus subtitles, poster, clip.json and provenance. */
export async function exportScene(engine: Engine, sceneId: string): Promise<ExportResult> {
  const rc = await roughCut(engine, sceneId);
  const approval = engine.d.picks.get(`${sceneId}/roughcut`);
  if (!approval || approval.key !== rc.key)
    throw new ReelError('awaitingReview', `rough cut for '${sceneId}' is not approved: review it, then run 'reel pick ${sceneId}/roughcut 0'`, { details: { roughcutKey: rc.key } });
  const p = engine.d.project;
  const d = p.config.delivery;
  const [W, H] = d.resolution.split('x').map(Number) as [number, number];
  const store = engine.d.store;
  const master = store.blobPath(rc.manifest.outputs.find((o) => o.role === 'master')!);
  const timeline = JSON.parse(await readFile(store.blobPath(rc.manifest.outputs.find((o) => o.role === 'timeline')!), 'utf8')) as Timeline;
  const dir = join(p.root, 'dist', sceneId);
  await mkdir(dir, { recursive: true });
  const f = (ext: string) => join(dir, `${sceneId}.${ext}`);

  const encKey = hashCanonical({ exporter: EXPORTER_VERSION, roughcut: rc.key, delivery: d });
  const cached = await store.getManifest(encKey);
  let webmRef: BlobRef, mp4Ref: BlobRef, jpgRef: BlobRef, webpRef: BlobRef;
  if (cached) {
    [webmRef, mp4Ref, jpgRef, webpRef] = cached.outputs as [BlobRef, BlobRef, BlobRef, BlobRef];
  } else {
    const tmp = join(engine.d.tmpDir, `export-${encKey.slice(0, 12)}`);
    await mkdir(tmp, { recursive: true });
    const vk = `${d.webm.targetKbps}k`;
    const webmVideo =
      d.webm.video === 'av1'
        ? ['-c:v', 'libsvtav1', '-preset', '6', '-b:v', vk, '-g', String(d.fps * 10)]
        : ['-c:v', 'libvpx-vp9', '-b:v', vk, '-deadline', 'good', '-cpu-used', '2', '-row-mt', '1'];
    await ffmpeg(['-i', master, ...webmVideo, '-pix_fmt', 'yuv420p', '-c:a', 'libopus', '-b:a', `${d.webm.audioKbps}k`, join(tmp, 'out.webm')]);
    const mk = d.mp4.targetKbps;
    await ffmpeg(['-i', master, '-c:v', 'libx264', '-preset', 'slow', '-b:v', `${mk}k`, '-maxrate', `${Math.round(mk * 1.5)}k`, '-bufsize', `${mk * 2}k`, '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', `${d.mp4.audioKbps}k`, '-movflags', '+faststart', join(tmp, 'out.mp4')]);
    const firstTalk = timeline.clips.find((c) => c.kind === 'talking');
    const at = firstTalk ? firstTalk.start + firstTalk.durationS / 2 : Math.min(1, timeline.totalS / 2);
    await ffmpeg(['-ss', String(r3(at)), '-i', master, '-frames:v', '1', '-q:v', '3', join(tmp, 'poster.jpg')]);
    await ffmpeg(['-ss', String(r3(at)), '-i', master, '-frames:v', '1', '-c:v', 'libwebp', '-quality', '80', join(tmp, 'poster.webp')]);
    webmRef = await store.putFile(join(tmp, 'out.webm'), 'webm', 'video/webm', 'webm');
    mp4Ref = await store.putFile(join(tmp, 'out.mp4'), 'mp4', 'video/mp4', 'mp4');
    jpgRef = await store.putFile(join(tmp, 'poster.jpg'), 'jpg', 'image/jpeg', 'poster');
    webpRef = await store.putFile(join(tmp, 'poster.webp'), 'webp', 'image/webp', 'poster');
    await store.putManifest({
      schema: 'reelwright/asset@1',
      key: encKey,
      nodeId: `${sceneId}/export`,
      step: 'export',
      scene: sceneId,
      take: 0,
      adapter: { id: 'reelwright/export', version: EXPORTER_VERSION },
      request: { roughcut: rc.key, delivery: d },
      outputs: [webmRef, mp4Ref, jpgRef, webpRef],
      cost: { estimatedUsd: 0, actualUsd: 0, basis: 'local ffmpeg' },
      licence: { termsUrl: 'https://ffmpeg.org/legal.html', checked: '2026-10-29', outputOwnership: 'user', flags: [] },
      createdAt: new Date().toISOString(),
      reelwrightVersion: engine.d.reelwrightVersion,
    });
    await rm(tmp, { recursive: true, force: true });
  }
  await copyFile(store.blobPath(webmRef), f('webm'));
  await copyFile(store.blobPath(mp4Ref), f('mp4'));
  await copyFile(store.blobPath(jpgRef), f('poster.jpg'));
  await copyFile(store.blobPath(webpRef), f('poster.webp'));
  const lang = d.subtitles[0] ?? 'en';
  await writeFile(f(`${lang}.vtt`), toWebVtt(timeline.cues));

  // Provenance: every picked asset that fed this clip.
  const states = await engine.resolve([sceneId]);
  const assets: unknown[] = [];
  const adapters = new Set<string>();
  const kinds = new Set<string>();
  const KIND: Record<string, string> = { 'cast.sheet': 'imagery', 'set.sheet': 'imagery', 'set.plate': 'imagery', layout: 'imagery', 'set.view': 'imagery', keyframe: 'imagery', video: 'video', tts: 'voice', music: 'music' };
  for (const [id, st] of states) {
    if (!st.selected) continue;
    const m = (await store.getManifest(st.selected.key))!;
    // Built-in steps (cut frame, set plate, blocking render) are local processing, not AI generation: no credit.
    const builtIn = m.adapter.id.startsWith('reelwright/');
    if (!builtIn) {
      adapters.add(m.adapter.id);
      kinds.add(KIND[m.step] ?? m.step);
    }
    assets.push({ nodeId: id, step: m.step, take: m.take, key: m.key, aiGenerated: !builtIn, adapter: m.adapter, licence: m.licence, licenceOverride: m.licenceOverride ?? false, consents: m.consents ?? [], costUsd: m.cost.actualUsd, createdAt: m.createdAt });
  }
  const vendors = [...new Set([...adapters].map((a) => VENDOR.find(([r]) => r.test(a))?.[1] ?? a))].sort();
  const kindList = [...kinds].sort();
  const credits = `Contains AI-generated ${kindList.join(', ')}, made with ${vendors.join('; ')}. Assembled with reelwright.`;
  const provenance = {
    schema: 'reelwright/provenance@1',
    clip: sceneId,
    generatedAt: new Date().toISOString(),
    disclosure: credits,
    publicFigures: [...p.characters.values()].filter((c) => c.def.publicFigure).map((c) => c.def.name),
    roughcut: rc.key,
    assets,
  };
  await writeFile(f('provenance.json'), JSON.stringify(provenance, null, 2) + '\n');
  await writeFile(join(dir, 'CREDITS.txt'), credits + '\n');
  const rel = (x: string) => relative(dir, x);
  const clip = {
    schema: 'reelwright/clip@1',
    id: sceneId,
    ...(engine.d.project.scenes.get(sceneId)!.title ? { title: engine.d.project.scenes.get(sceneId)!.title } : {}),
    durationS: timeline.totalS,
    width: W,
    height: H,
    fps: d.fps,
    loudnessLufs: d.loudness.integratedLufs,
    sources: [
      { src: rel(f('webm')), type: `video/webm; codecs="${d.webm.video === 'av1' ? 'av01.0.05M.08' : 'vp09.00.31.08'}, opus"`, bytes: webmRef.size },
      { src: rel(f('mp4')), type: 'video/mp4; codecs="avc1.640020, mp4a.40.2"', bytes: mp4Ref.size },
    ],
    subtitles: [{ src: rel(f(`${lang}.vtt`)), lang, kind: 'subtitles' }],
    poster: { webp: rel(f('poster.webp')), jpg: rel(f('poster.jpg')) },
    provenance: rel(f('provenance.json')),
  };
  await writeFile(join(dir, 'clip.json'), JSON.stringify(clip, null, 2) + '\n');
  return { dir, files: { webm: f('webm'), mp4: f('mp4'), vtt: f(`${lang}.vtt`), posterJpg: f('poster.jpg'), posterWebp: f('poster.webp'), clip: join(dir, 'clip.json'), provenance: f('provenance.json'), credits: join(dir, 'CREDITS.txt') }, clip };
}
