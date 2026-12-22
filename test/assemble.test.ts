import { describe, expect, it } from 'vitest';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { buildTimeline, splitCue, toWebVtt } from '../src/assemble/timeline.ts';
import { roughCutArgs, roughCut, exportScene } from '../src/assemble/assemble.ts';
import { lookFilters, PRESETS } from '../src/look/presets.ts';
import { ffmpeg, hasFfmpeg, probe, probeMedia, speechEndS, speechTrimFilter } from '../src/media/ffmpeg.ts';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { AdapterRegistry } from '../src/core/adapter.ts';
import { Engine } from '../src/core/engine.ts';
import { Ledger } from '../src/core/ledger.ts';
import { PickBook } from '../src/core/picks.ts';
import { loadProject } from '../src/core/project.ts';
import { Store } from '../src/core/store.ts';
import { offlineAdapters } from '../src/adapters/offline.ts';
import { Scene } from '../src/core/schema.ts';
import { scene as sceneFixture, silent, writeProject } from './helpers.ts';

const scene = Scene.parse(sceneFixture);

describe('timeline', () => {
  const shots = [
    { shotId: 's1', kind: 'talking' as const, video: { path: 'v1', key: 'k1', durationS: 2, hasAudio: true }, dialogue: { path: 'a1', key: 'd1', durationS: 2, text: 'Commander. Sit, please.', lineId: 'l1', speaker: 'Vane' } },
    { shotId: 's2', kind: 'talking' as const, video: { path: 'v2', key: 'k2', durationS: 3, hasAudio: true }, dialogue: { path: 'a2', key: 'd2', durationS: 3, text: 'The orcs are a savage threat to our frontier.', lineId: 'l2', speaker: 'Vane' } },
    { shotId: 's3', kind: 'motion' as const, video: { path: 'v3', key: 'k3', durationS: 5, hasAudio: true } },
  ];

  it('derives talking shot length from the line, motion length from the shot list, and places the end sting', () => {
    const tl = buildTimeline(scene, shots, { path: 'm', key: 'mk', durationS: 5 });
    expect(tl.clips.map((c) => [c.shotId, c.start, c.durationS])).toEqual([
      ['s1', 0, 2.35],
      ['s2', 2.35, 3.35],
      ['s3', 5.7, 3],
    ]);
    expect(tl.totalS).toBe(8.7);
    expect(tl.music).toMatchObject({ start: 3.7, durationS: 5 });
    expect(tl.clips[2]!.ambienceGainDb).toBe(-18);
    expect(tl.cues).toEqual([
      { start: 0, end: 2, text: 'Commander. Sit, please.', speaker: 'Vane' },
      { start: 2.35, end: 5.35, text: 'The orcs are a savage threat to our\nfrontier.', speaker: 'Vane' },
    ]);
  });

  it('cuts a music take longer than the cue to the cue length, playing the end of the take for an end sting', () => {
    const tl = buildTimeline(scene, shots, { path: 'm', key: 'mk', durationS: 30 });
    // scene.music: at end, durationS 5
    expect(tl.music).toMatchObject({ start: 3.7, durationS: 5, offsetS: 25 });
    const args = roughCutArgs(tl, [], { width: 1280, height: 720, fps: 24, out: 'o.mov' }).join(' ');
    expect(args).toContain('atrim=start=25:duration=5');
    const startCue = buildTimeline(Scene.parse({ ...sceneFixture, music: { ...sceneFixture.music, at: 'start' } }), shots, { path: 'm', key: 'mk', durationS: 30 });
    expect(startCue.music).toMatchObject({ start: 0, durationS: 5, offsetS: 0 });
  });

  it('cuts each dialogue track at its line length', () => {
    const tl = buildTimeline(scene, shots);
    const args = roughCutArgs(tl, [], { width: 1280, height: 720, fps: 24, out: 'o.mov' }).join(' ');
    expect(args).toContain('atrim=duration=2,');
    expect(args).toContain('atrim=duration=3,');
  });

  it('trims trailing quiet by RMS at -35 dB, keeping a breath', () => {
    expect(speechTrimFilter()).toBe('areverse,silenceremove=start_periods=1:start_threshold=-35dB:start_silence=0.3:detection=rms:window=0.05,areverse');
  });

  it('breaks cues at sentence ends rather than mid-sentence', () => {
    const cues = splitCue('The stone remembers us. We dug this gold before your kingdom had a name for it. We take only what feeds the village.', 0, 10, 'U');
    // whole sentences share a cue when they fit in two lines; no cue ends mid-sentence
    expect(cues.map((c) => c.text)).toEqual(['The stone remembers us. We dug this gold\nbefore your kingdom had a name for it.', 'We take only what feeds the village.']);
    expect(cues.at(-1)!.end).toBe(10);
  });

  it('splits long lines into readable cues timed by length', () => {
    const cues = splitCue('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty', 10, 20, 'X');
    expect(cues.length).toBe(2);
    expect(cues[0]!.start).toBe(10);
    expect(cues.at(-1)!.end).toBe(20);
    for (const c of cues) for (const l of c.text.split('\n')) expect(l.length).toBeLessThanOrEqual(42);
  });

  it('writes valid WebVTT', () => {
    expect(toWebVtt([{ start: 0, end: 1.5, text: 'Hi <there> & you', speaker: 'A' }], { speakers: true })).toBe('WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.500\n<v A>Hi &lt;there&gt; &amp; you\n');
  });

  it('builds an ffmpeg graph that ducks music under dialogue and keeps motion-shot ambience', () => {
    const tl = buildTimeline(scene, shots, { path: 'm', key: 'mk', durationS: 5 });
    const args = roughCutArgs(tl, ['fps=24'], { width: 1280, height: 720, fps: 24, out: 'o.mkv' });
    const fc = args[args.indexOf('-filter_complex') + 1]!;
    expect(fc).toContain('concat=n=3:v=1:a=0[vc]');
    expect(fc).toContain('sidechaincompress');
    // inputs: v1(0) a1(1) v2(2) a2(3) v3(4) music(5); talking-shot video audio is not used
    expect(fc).toContain('[1:a]');
    expect(fc).toContain('[3:a]');
    expect(fc).not.toContain('[0:a]');
    expect(fc).toMatch(/\[4:a\].*volume=-18dB/);
    expect(args).toContain('8.7');
  });
});

describe('look presets', () => {
  it('are deterministic and versioned', () => {
    const ctx = { width: 1280, height: 720, fps: 24, seed: 42 };
    for (const name of Object.keys(PRESETS)) {
      expect(lookFilters(name, {}, ctx)).toEqual(lookFilters(name, {}, ctx));
      expect(lookFilters(name, {}, ctx).version).toMatch(/@\d+$/);
    }
    expect(lookFilters('found-footage', {}, ctx).filters).not.toEqual(lookFilters('found-footage', {}, { ...ctx, seed: 43 }).filters);
    expect(() => lookFilters('nope', {}, ctx)).toThrow(/unknown look preset/);
  });
});

const ffmpegOk = await hasFfmpeg();

describe.skipIf(!ffmpegOk)('end to end with offline adapters (needs ffmpeg)', () => {
  async function setup(root: string) {
    const project = await loadProject(root);
    const registry = new AdapterRegistry();
    for (const a of offlineAdapters()) registry.register(a);
    return new Engine({
      project,
      store: new Store(join(root, '.reelwright/cache')),
      ledger: new Ledger(join(root, '.reelwright/ledger.jsonl')),
      picks: await PickBook.load(root),
      registry,
      env: {},
      log: silent,
      tmpDir: join(root, '.reelwright/tmp'),
      probe: probeMedia,
      reelwrightVersion: 'test',
    });
  }

  it('goes from text inputs to exported WebM, MP4, VTT, poster and clip.json', async () => {
    const root = await writeProject({
      config: { adapters: { image: 'offline/image', 'video.talking': 'offline/video.talking', 'video.motion': 'offline/video.motion', tts: 'offline/tts', music: 'offline/music' } },
    });
    const engine = await setup(root);
    const gen = await engine.generate({ scenes: ['briefing'], autoPick: true });
    expect(gen.blocked).toEqual([]);
    expect(gen.totals.failed).toBe(0);

    await expect(exportScene(engine, 'briefing')).rejects.toThrow(/not approved/);
    const rc = await roughCut(engine, 'briefing'); // built by the refused export above, so cached now
    engine.d.picks.set('briefing/roughcut', 0, rc.key);
    const out = await exportScene(engine, 'briefing');

    const webm = await probe(out.files.webm!);
    expect(webm.width).toBe(1280);
    expect(webm.hasAudio).toBe(1);
    expect(Math.abs(webm.durationS! - rc.timeline.totalS)).toBeLessThan(0.2);
    expect((await stat(out.files.mp4!)).size).toBeGreaterThan(1000);
    expect(await readFile(out.files.vtt!, 'utf8')).toContain('Commander. Sit, please.');
    const clip = JSON.parse(await readFile(out.files.clip!, 'utf8'));
    expect(clip.sources).toHaveLength(2);
    const prov = JSON.parse(await readFile(out.files.provenance!, 'utf8'));
    expect(prov.assets.length).toBeGreaterThan(5);
    expect(prov.disclosure).toMatch(/AI-generated/);

    // Re-assembling with nothing changed is a cache hit.
    const engine2 = await setup(root);
    expect((await roughCut(engine2, 'briefing')).cached).toBe(true);
  });
});

describe.runIf(await hasFfmpeg())('speech end (ffmpeg)', () => {
  it('finds the end of speech under room tone that a -45 dB cut-off misses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'reel-speech-'));
    const f = join(dir, 'line.wav');
    // 1.5 s of loud "speech" (a tone), then 2.5 s of room tone around -40 dB RMS.
    await ffmpeg(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=1.5', '-f', 'lavfi', '-i', 'anoisesrc=d=2.5:a=0.014:c=pink', '-filter_complex', '[0:a]volume=0.5[s];[s][1:a]concat=n=2:v=0:a=1', '-ar', '48000', f]);
    const end = (await speechEndS(f, join(dir, 'tmp.wav')))!;
    expect(end).toBeGreaterThan(1.5);
    expect(end).toBeLessThan(2.0);
  });
});
