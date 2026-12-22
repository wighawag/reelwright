import { describe, expect, it } from 'vitest';
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { blockingAt, blockingDuration, describeMotion, isMoving } from '../src/blocking/motion.ts';
import { Blocking } from '../src/blocking/schema.ts';
import { buildGraph } from '../src/core/graph.ts';
import { loadProject } from '../src/core/project.ts';
import { hasFfmpeg } from '../src/media/ffmpeg.ts';
import { main } from '../src/cli/main.ts';
import { scene as sceneFixture, writeProject } from './helpers.ts';

const walk = {
  duration: 4,
  camera: { position: [0, 1.6, 5], lookAt: [0, 1.5, 0], moves: [{ t: 4, position: [1, 1.6, 4], ease: 'linear' }] },
  figures: [{ character: 'vane', at: [0, -3], moves: [{ t: 2, to: [0, -1], ease: 'linear' }, { t: 3, pose: 'point' }] }],
};

describe('moving blockings', () => {
  it('checks key times', () => {
    const cam = { position: [0, 1.6, 5], lookAt: [0, 1, 0] };
    expect(Blocking.safeParse({ camera: cam, figures: [{ at: [0, 0], moves: [{ t: 2, to: [0, 1] }, { t: 1, to: [0, 2] }] }] }).success).toBe(false);
    expect(Blocking.safeParse({ camera: cam, duration: 1, figures: [{ at: [0, 0], moves: [{ t: 2, to: [0, 1] }] }] }).success).toBe(false);
    const still = Blocking.parse({ camera: cam, figures: [{ at: [0, 0] }] });
    expect([isMoving(still), blockingDuration(still)]).toEqual([false, 0]);
  });

  it('interpolates figures and camera; a traveller walks facing its way, then takes the key pose', () => {
    const b = Blocking.parse(walk);
    expect(blockingDuration(b)).toBe(4);
    const mid = blockingAt(b, 1);
    expect(mid.figures[0]!.at).toEqual([0, 0, -2]);
    expect(mid.figures[0]!.facing).toBeCloseTo(0); // walking towards +z
    expect(mid.figures[0]!.pose).toBe('stand');
    const j = mid.figures[0]!.joints!;
    expect(Math.abs(j.leftLeg!.pitch! + j.rightLeg!.pitch!)).toBeLessThan(1e-9); // legs swing opposite
    expect(mid.camera.position).toEqual([0.25, 1.6, 4.75]);
    expect(mid.camera.moves).toEqual([]);
    const end = blockingAt(b, 3.5);
    expect(end.figures[0]).toMatchObject({ at: [0, 0, -1], pose: 'point' });
    expect(end.figures[0]!.facing).toBeCloseTo(0); // keeps the last way it went
    expect(describeMotion(b, ['Vane'], 4)).toEqual([
      '[0s-2s] Vane walks towards the camera, about 2 m, and stops.',
      '[0s-4s] The camera pushes in and tracks right.',
      '[2s-3s] Vane stays in place.',
      '[3s-4s] Vane points ahead.',
    ]);
    const still = Blocking.parse({ ...walk, camera: { position: [0, 1.6, 5], lookAt: [0, 1.5, 0] } });
    expect(describeMotion(still, ['Vane'], 4)[0]).toBe('The camera stays still throughout: no pan, no zoom, no camera move.');
    const start = blockingAt(b, 0);
    expect(start.figures[0]!.at).toEqual([0, 0, -3]);
  });
});

const motionScene = (layout: string) => ({
  ...sceneFixture,
  shots: [sceneFixture.shots[0], { ...sceneFixture.shots[2], characters: ['vane'], durationS: 4, layout, endFrame: 'He stands close, pointing.' }],
});
const withWalk = async (root: string) => {
  await mkdir(join(root, 'scenes/briefing/blocking'), { recursive: true });
  await writeFile(join(root, 'scenes/briefing/blocking/walk.yaml'), stringify(walk));
};

describe('closing keyframes (ADR 0012)', () => {
  it('a moving blocking on a motion shot gets an end layout and a closing keyframe, and the video ends on it', async () => {
    const root = await writeProject({ config: { adapters: { image: 'fake/image', 'video.talking': 'fake/video.talking', 'video.motion': 'google/omni-flash-1.2', tts: 'fake/tts', music: 'fake/music' } }, scene: motionScene('scenes/briefing/blocking/walk.yaml'), extra: withWalk });
    const g = buildGraph(await loadProject(root), ['briefing']);
    const lend = g.find((n) => n.id === 'briefing/layout-end:s3')!;
    expect(lend.placeholder()).toMatchObject({ kind: 'blocking', t: 4 });
    const kend = g.find((n) => n.id === 'briefing/keyframe-end:s3')!;
    expect(kend).toMatchObject({ step: 'keyframe', template: 'keyframe-end@1', deps: ['cast:vane', 'briefing/keyframe:s3', 'briefing/layout-end:s3'] });
    const req = kend.placeholder() as { prompt: string; references: Array<{ role: string }> };
    expect(req.references.map((r) => r.role)).toEqual(['character-sheet-1', 'opening-frame', 'layout-reference']);
    expect(req.prompt).toContain('He stands close, pointing.');
    expect(req.prompt).toContain('Only the camera and the positions and poses of the figures change');
    const v = g.find((n) => n.id === 'briefing/video:s3')!;
    expect(v.deps).toEqual(['briefing/keyframe:s3', 'briefing/keyframe-end:s3', 'cast:vane']);
    expect((v.placeholder() as { lastFrame?: { role: string } }).lastFrame?.role).toBe('last-frame');
    expect(v.template).toBe('motion-timed@1');
    expect((v.placeholder() as { prompt: string }).prompt).toContain('Timing, follow it exactly: [0s-2s] Lord-Marshal Aldric Vane walks towards the camera, about 2 m, and stops.');
    expect(g.indexOf(kend)).toBeGreaterThan(g.findIndex((n) => n.id === 'briefing/keyframe:s3'));
  });

  it('for a motion adapter that follows a reference video, the blocking becomes a clip instead of a closing keyframe', async () => {
    const root = await writeProject({ config: { adapters: { image: 'fake/image', 'video.talking': 'fake/video.talking', 'video.motion': 'byteplus/seedance-2.5', tts: 'fake/tts', music: 'fake/music' } }, scene: motionScene('scenes/briefing/blocking/walk.yaml'), extra: withWalk });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect(g.some((n) => n.id === 'briefing/keyframe-end:s3')).toBe(false);
    const clip = g.find((n) => n.id === 'briefing/motion-ref:s3')!;
    expect(clip.placeholder()).toMatchObject({ kind: 'blocking', clip: { fps: 24, durationS: 4 } });
    const v = g.find((n) => n.id === 'briefing/video:s3')!;
    expect(v.deps).toEqual(['briefing/keyframe:s3', 'briefing/motion-ref:s3', 'cast:vane']);
    const req = v.placeholder() as { motionReference?: { role: string }; lastFrame?: unknown; prompt: string };
    expect(req.motionReference?.role).toBe('motion-reference');
    expect(req.lastFrame).toBeUndefined();
    expect(req.prompt).toContain('Timing, follow it exactly');
  });

  it('Wan VACE gets the blocking as a depth clip at 16 fps', async () => {
    const sc = motionScene('scenes/briefing/blocking/walk.yaml');
    (sc.shots[1] as Record<string, unknown>).adapter = 'local/wan22-vace-fun';
    const root = await writeProject({ config: { adapters: { image: 'fake/image', 'video.talking': 'fake/video.talking', 'video.motion': 'google/omni-flash-1.2', tts: 'fake/tts', music: 'fake/music' } }, scene: sc, extra: withWalk });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect(g.find((n) => n.id === 'briefing/motion-ref:s3')!.placeholder()).toMatchObject({ clip: { fps: 16, durationS: 4, depth: true } });
  });

  it('a shot can name its own motion adapter', async () => {
    const sc = motionScene('scenes/briefing/blocking/walk.yaml');
    (sc.shots[1] as Record<string, unknown>).adapter = 'byteplus/seedance-2.5';
    const root = await writeProject({ config: { adapters: { image: 'fake/image', 'video.talking': 'fake/video.talking', 'video.motion': 'google/omni-flash-1.2', tts: 'fake/tts', music: 'fake/music' } }, scene: sc, extra: withWalk });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect(g.find((n) => n.id === 'briefing/video:s3')!.adapter).toBe('byteplus/seedance-2.5');
    expect(g.some((n) => n.id === 'briefing/motion-ref:s3')).toBe(true);
    expect(g.some((n) => n.id === 'briefing/keyframe-end:s3')).toBe(false);
  });

  it('a talking shot with a moving blocking gets a closing keyframe too, and Omni talking ends on it', async () => {
    const away = { ...walk, figures: [{ ...walk.figures[0], facing: 90 }] };
    const root = await writeProject({
      config: { adapters: { image: 'fake/image', 'video.talking': 'google/omni-flash-1.2-talking', 'video.motion': 'fake/video.motion', tts: 'fake/tts', music: 'fake/music' } },
      scene: { ...sceneFixture, shots: [{ ...sceneFixture.shots[0], layout: 'scenes/briefing/blocking/walk.yaml', action: 'he walks up to the camera while he speaks and stops close', startFrame: 'He stands far back, his whole figure in frame.' }, { ...sceneFixture.shots[1], layout: 'scenes/briefing/blocking/away.yaml' }] },
      extra: async (r) => {
        await withWalk(r);
        await writeFile(join(r, 'scenes/briefing/blocking/away.yaml'), stringify(away));
      },
    });
    const g = buildGraph(await loadProject(root), ['briefing']);
    expect(g.find((n) => n.id === 'briefing/layout-end:s1')!.placeholder()).toMatchObject({ t: 4 });
    const v = g.find((n) => n.id === 'briefing/video:s1')!;
    expect(v.deps).toEqual(['briefing/keyframe:s1', 'briefing/keyframe-end:s1', 'briefing/line:l1']);
    const req = v.placeholder() as { lastFrame?: { role: string }; prompt: string };
    expect(req.lastFrame?.role).toBe('last-frame');
    expect(req.prompt).toContain('directly to camera'); // the walk ends facing the camera's way... it starts towards it
    expect(req.prompt).toContain('Timing, follow it exactly');
    expect(req.prompt).toContain('He walks up to the camera'); // the video gets the action...
    const kf1 = g.find((n) => n.id === 'briefing/keyframe:s1')!.placeholder() as { prompt: string };
    expect(kf1.prompt).toContain('He stands far back, his whole figure in frame.'); // ...the opening keyframe the start frame instead
    expect(kf1.prompt).not.toContain('stops close');
    // s2: turned 90 degrees away: the keyframe and the video stop asking for the lens.
    const kf2 = g.find((n) => n.id === 'briefing/keyframe:s2')!.placeholder() as { prompt: string };
    expect(kf2.prompt).toContain('is about to speak, facing and posed as in the layout reference image.');
    expect(kf2.prompt).not.toContain('looks straight into the camera lens');
    expect((g.find((n) => n.id === 'briefing/video:s2')!.placeholder() as { prompt: string }).prompt).toContain('facing as in the opening frame, not to the camera');
  });

  it('the Omni talking prompt names the closing frame when there is one', async () => {
    const { omniTalkingPrompt } = await import('../src/adapters/google/adapters.ts');
    const base = { prompt: 'p', text: 'Hello.', audioDurationS: 2 };
    expect(omniTalkingPrompt(base)).toMatch(/^The image is the exact opening frame/);
    expect(omniTalkingPrompt({ ...base, lastFrame: { role: 'last-frame', path: '', sha256: '', mime: 'image/png' } })).toMatch(/^The first image is the exact opening frame of the shot and the second image its exact closing frame/);
  });

  it('refuses moves on a talking shot or a motion shot whose adapter can neither end on a frame nor follow a clip', async () => {
    const talk = await writeProject({ config: { adapters: { image: 'fake/image', 'video.motion': 'google/omni-flash-1.2' } }, scene: { ...sceneFixture, shots: [{ ...sceneFixture.shots[0], layout: 'scenes/briefing/blocking/walk.yaml' }] }, extra: withWalk });
    await expect(loadProject(talk)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.0.layout', message: expect.stringMatching(/talking adapter that can end on a frame/) })] });
    const wan = await writeProject({ config: { adapters: { image: 'fake/image', 'video.motion': 'local/wan22-i2v' } }, scene: motionScene('scenes/briefing/blocking/walk.yaml'), extra: withWalk });
    await expect(loadProject(wan)).rejects.toMatchObject({ issues: [expect.objectContaining({ message: expect.stringMatching(/can end on a frame/) })] });
  });
});

describe.runIf(await hasFfmpeg())('reel block on a moving blocking (needs ffmpeg)', () => {
  it('the blocking adapter renders a clip request as an MP4 of the given length', async () => {
    const { BlockingRender } = await import('../src/adapters/blocking.ts');
    const { mkdtemp } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const dir = await mkdtemp(join(tmpdir(), 'reel-clip-'));
    const spec = Blocking.parse({ duration: 0.5, camera: { position: [0, 1.6, 5], lookAt: [0, 1.5, 0] }, figures: [{ at: [0, -3], moves: [{ t: 0.5, to: [0, -2.5] }] }] });
    const ctx = { signal: new AbortController().signal, secret: () => '', log: { info() {}, warn() {}, debug() {} }, tmpDir: dir, job: { get: async () => undefined, set: async () => {}, clear: async () => {} }, options: {}, workers: {}, memo: { get: async () => undefined, set: async () => {} } };
    const r = await new BlockingRender().run({ kind: 'blocking', spec, width: 320, height: 180, clip: { fps: 24, durationS: 0.5 }, seed: 0 }, ctx);
    expect(r.files[0]).toMatchObject({ ext: 'mp4', mime: 'video/mp4' });
    expect(r.media).toMatchObject({ width: 320, height: 180, durationS: 0.5 });
  }, 60000);

  it('also writes a frame strip and the clip', async () => {
    const root = await writeProject();
    const file = join(root, 'walk.yaml');
    await writeFile(file, stringify({ ...walk, duration: 0.5, camera: { ...walk.camera, moves: [] }, figures: [{ ...walk.figures[0], moves: [{ t: 0.5, to: [0, -2.5] }] }] }));
    const out: string[] = [];
    const w = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
    try {
      expect(await main(['block', file, '-C', root, '--json'])).toBe(0);
    } finally {
      process.stdout.write = w;
    }
    const sheet = (JSON.parse(out[0]!) as { sheets: Array<{ strip: string; clip: string; durationS: number }> }).sheets[0]!;
    expect(sheet.durationS).toBe(0.5);
    expect((await stat(sheet.strip)).size).toBeGreaterThan(1000);
    expect((await stat(sheet.clip)).size).toBeGreaterThan(1000);
  }, 120000);
});
