import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { buildTimeline, cutPointS, talkingShotS, type ShotMedia } from '../src/assemble/timeline.ts';
import { roughCut, roughCutArgs } from '../src/assemble/assemble.ts';
import { omniClipS, omniExtendDurationS, omniExtendPrompt, omniTalkingDurationS } from '../src/adapters/google/adapters.ts';
import { offlineAdapters } from '../src/adapters/offline.ts';
import { CutFrame } from '../src/adapters/cutframe.ts';
import { AdapterRegistry } from '../src/core/adapter.ts';
import { Engine } from '../src/core/engine.ts';
import { buildGraph, CUT_FRAME_ADAPTER } from '../src/core/graph.ts';
import { Ledger } from '../src/core/ledger.ts';
import { PickBook } from '../src/core/picks.ts';
import { loadProject } from '../src/core/project.ts';
import { Scene } from '../src/core/schema.ts';
import { Store } from '../src/core/store.ts';
import { hasFfmpeg, probeMedia } from '../src/media/ffmpeg.ts';
import { talkingContinuousPrompt, talkingPrompt } from '../src/prompts/templates.ts';
import { scene as sceneFixture, silent, writeProject } from './helpers.ts';

/** One unbroken take: s1 from a keyframe, s2 extends it, s3 starts on s2's cut frame, s4 extends s3. */
const oneTake = {
  ...sceneFixture,
  lines: [
    { id: 'l1', speaker: 'vane', text: 'Commander. Sit, please.', direction: 'warm' },
    { id: 'l2', speaker: 'vane', text: 'The orcs are a savage threat to our frontier.', direction: 'grave' },
    { id: 'l3', speaker: 'vane', text: 'Every settlement is a family.', direction: 'heartfelt' },
    { id: 'l4', speaker: 'vane', text: 'Take your company north.', direction: 'rousing' },
  ],
  shots: [
    { id: 's1', kind: 'talking', line: 'l1', framing: 'medium', continuity: 'keyframe' },
    { id: 's2', kind: 'talking', line: 'l2', framing: 'medium', continuity: 'extend' },
    { id: 's3', kind: 'talking', line: 'l3', framing: 'medium', continuity: 'cut-frame' },
    { id: 's4', kind: 'talking', line: 'l4', framing: 'medium', continuity: 'extend' },
  ],
};
const offlineConfig = { adapters: { image: 'offline/image', 'video.talking': 'offline/video.talking', 'video.motion': 'offline/video.motion', tts: 'offline/tts', music: 'offline/music' } };

describe('continuity: pure helpers', () => {
  it('a talking shot plays its speech plus the tail; the cut frame is the first frame after it, held at the end of a short file', () => {
    expect(talkingShotS(4.2)).toBe(4.55);
    expect(cutPointS({ offsetS: 0, lengthS: 4.55, videoDurationS: 8, fps: 24 })).toBe(4.55);
    expect(cutPointS({ offsetS: 8, lengthS: 4.55, videoDurationS: 18, fps: 24 })).toBe(12.55);
    expect(cutPointS({ offsetS: 8, lengthS: 4.55, videoDurationS: 12, fps: 24 })).toBe(11.958);
  });

  it('a held shot plays its whole segment; segments start inside the file', () => {
    const scene = Scene.parse(oneTake);
    const shots: ShotMedia[] = [
      { shotId: 's1', kind: 'talking', hold: true, video: { path: 'chain', key: 'c@0', durationS: 8, hasAudio: true }, dialogue: { path: 'chain', key: 'c@0', durationS: 8, text: 'a', lineId: 'l1', speaker: 'V' } },
      { shotId: 's2', kind: 'talking', video: { path: 'chain', key: 'c', durationS: 10, hasAudio: true, startS: 8 }, dialogue: { path: 'own', key: 'd', durationS: 6.2, text: 'b', lineId: 'l2', speaker: 'V' } },
    ];
    const tl = buildTimeline(scene, shots);
    expect(tl.clips.map((c) => [c.shotId, c.start, c.durationS])).toEqual([
      ['s1', 0, 8],
      ['s2', 8, 6.55],
    ]);
    const args = roughCutArgs(tl, [], { width: 1280, height: 720, fps: 24, out: 'o.mkv' }).join(' ');
    expect(args).toContain('[2:v]trim=start=8,setpts=PTS-STARTPTS');
    expect(args).toContain('atrim=duration=8,');
    expect(args).not.toContain('[0:v]trim=start');
  });

  it('an extension turn asks for at most 10 s and tells the model to continue the same take and voice', () => {
    expect(omniExtendDurationS(9.16)).toBe(10);
    expect(omniExtendDurationS(5.48)).toBe(omniTalkingDurationS(5.48));
    const p = omniExtendPrompt({ prompt: 'He leans in.', text: 'Three days ago.', voice: 'a warm baritone' }, 7);
    expect(p).toMatch(/^Extend this video: continue the same unbroken take/);
    expect(p).toContain('"Three days ago."');
    expect(p).toContain('Voice: a warm baritone.');
    expect(p).toContain('7 seconds');
  });

  it('a shot clipS overrides the length rule (a chain head without dead air), clamped to what Omni accepts', () => {
    expect(omniClipS(5.48)).toBe(8);
    expect(omniClipS(5.48, 6)).toBe(6);
    expect(omniClipS(5.48, 20)).toBe(15);
    expect(omniExtendDurationS(9.16, 8)).toBe(8);
    expect(omniExtendDurationS(9.16, 14)).toBe(10);
  });

  it('the continuous talking prompt leaves the set description out', () => {
    const scene = Scene.parse(oneTake);
    const shot = scene.shots[0] as Extract<(typeof scene.shots)[number], { kind: 'talking' }>;
    const args = { style: { id: 'fmv', era: '1990s FMV', visual: { palette: [] }, negative: [], look: { preset: 'x', params: {} }, audio: {} }, shot, speaker: { id: 'vane', name: 'V', description: 'A man.', sheet: { views: ['front'] }, voice: { mode: 'design' as const, description: 'warm', language: 'en-GB', gender: 'male' }, realPerson: false, publicFigure: false }, line: scene.lines[0]! };
    const set = { id: 'war-room', name: 'War room', description: 'An empty room with nobody in it.', plates: {} };
    expect(talkingPrompt({ ...args, set })).toContain('An empty room');
    expect(talkingContinuousPrompt(args)).not.toContain('An empty room');
    expect(talkingContinuousPrompt(args)).toContain('He speaks directly to camera, warm.');
  });
});

describe('continuity: graph and validation', () => {
  it('an extension has no keyframe and depends on the previous take; a cut-frame shot gets a free frame node', async () => {
    const root = await writeProject({ config: offlineConfig, scene: oneTake });
    const g = buildGraph(await loadProject(root), ['briefing']);
    const ids = g.map((n) => n.id);
    expect(ids).toContain('briefing/keyframe:s1');
    expect(ids).not.toContain('briefing/keyframe:s2');
    expect(ids).not.toContain('briefing/keyframe:s4');
    const s2 = g.find((n) => n.id === 'briefing/video:s2')!;
    expect(s2.deps).toEqual(['briefing/video:s1', 'briefing/line:l2']);
    expect(s2.template).toBe('talking-continuous@1');
    expect((s2.placeholder() as { image?: unknown; extend?: unknown }).image).toBeUndefined();
    const f3 = g.find((n) => n.id === 'briefing/keyframe:s3')!;
    expect(f3).toMatchObject({ capability: 'frame', adapter: CUT_FRAME_ADAPTER, defaultTakes: 1, deps: ['briefing/video:s2', 'briefing/line:l2'] });
  });

  it('clipS reaches the request only when set, so other shots keep their keys', async () => {
    const root = await writeProject({ config: offlineConfig, scene: { ...oneTake, shots: oneTake.shots.map((s, i) => (i === 0 ? { ...s, clipS: 6 } : s)) } });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect((g.find((n) => n.id === 'briefing/video:s1')!.placeholder() as { clipS?: number }).clipS).toBe(6);
    expect('clipS' in (g.find((n) => n.id === 'briefing/video:s2')!.placeholder() as object)).toBe(false);
  });

  it('classic shots keep the classic template', async () => {
    const root = await writeProject({ config: offlineConfig });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect(g.find((n) => n.id === 'briefing/video:s1')!.template).toBe('talking@2');
  });

  it('refuses continuity on the first shot, and extension with an adapter that cannot extend', async () => {
    const first = await writeProject({ config: offlineConfig, scene: { ...oneTake, shots: [{ ...oneTake.shots[0], continuity: 'cut-frame' }] } });
    await expect(loadProject(first)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.0.continuity' })] });
    const fake = await writeProject({ scene: oneTake });
    await expect(loadProject(fake)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.1.continuity', message: expect.stringMatching(/can extend/) }), expect.objectContaining({ path: 'shots.3.continuity' })] });
  });
});

describe.runIf(await hasFfmpeg())('continuity end to end with offline adapters (needs ffmpeg)', () => {
  it('chains, cuts and assembles one unbroken take whose joins land on the cut frame', async () => {
    const root = await writeProject({ config: offlineConfig, scene: { ...oneTake, music: undefined } });
    const registry = new AdapterRegistry();
    for (const a of [...offlineAdapters(), new CutFrame()]) registry.register(a);
    const store = new Store(join(root, '.reelwright/cache'));
    const engine = new Engine({ project: await loadProject(root), store, ledger: new Ledger(join(root, '.reelwright/ledger.jsonl')), picks: await PickBook.load(root), registry, env: {}, log: silent, tmpDir: join(root, '.reelwright/tmp'), probe: probeMedia, reelwrightVersion: 'test' });
    const gen = await engine.generate({ scenes: ['briefing'], autoPick: true });
    expect(gen.totals.failed).toBe(0);
    expect(gen.blocked).toEqual([]);

    const rc = await roughCut(engine, 'briefing');
    const [c1, c2, c3, c4] = rc.timeline.clips;
    const states = await engine.resolve(['briefing']);
    const m = async (id: string) => (await store.getManifest(states.get(id)!.selected!.key))!;
    const v2 = await m('briefing/video:s2');
    const v4 = await m('briefing/video:s4');
    // s1 is held to where s2's part starts, and is played from s2's take (the chain's last render).
    expect(c1!.durationS).toBe(v2.media!.segmentStartS);
    expect(c1!.video.path).toBe(c2!.video.path);
    expect(c2!.video.startS).toBe(v2.media!.segmentStartS);
    // s3's first frame is s2's take at the point s2 is cut (its last frame here: the offline take is shorter).
    const f3 = await m('briefing/keyframe:s3');
    expect(f3.media!.atS).toBeCloseTo(Math.min(v2.media!.segmentStartS! + c2!.durationS, v2.media!.durationS! - 1 / 24), 2);
    expect(c3!.video.path).toBe(c4!.video.path);
    expect(c4!.video.startS).toBe(v4.media!.segmentStartS);
    expect(rc.timeline.totalS).toBeCloseTo(c1!.durationS + c2!.durationS + c3!.durationS + c4!.durationS, 2);
  });
});
