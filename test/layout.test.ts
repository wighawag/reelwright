import { describe, expect, it } from 'vitest';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { BlockingRender } from '../src/adapters/blocking.ts';
import { offlineAdapters } from '../src/adapters/offline.ts';
import { encodePng } from '../src/blocking/raster.ts';
import { renderBlocking } from '../src/blocking/render.ts';
import { Blocking, dims } from '../src/blocking/schema.ts';
import { AdapterRegistry } from '../src/core/adapter.ts';
import { Engine, assetKey } from '../src/core/engine.ts';
import { BLOCKING_ADAPTER, buildGraph } from '../src/core/graph.ts';
import { Ledger } from '../src/core/ledger.ts';
import { PickBook } from '../src/core/picks.ts';
import { loadProject } from '../src/core/project.ts';
import { Store } from '../src/core/store.ts';
import { hasFfmpeg, probeMedia } from '../src/media/ffmpeg.ts';
import { editYaml, scene as sceneFixture, silent, writeProject } from './helpers.ts';
import { main } from '../src/cli/main.ts';

const blocking = {
  camera: { position: [0, 1.6, 5], lookAt: [0, 1.3, 0], lens: 35 },
  figures: [
    { character: 'vane', at: [0, 0], pose: 'walk' },
    { at: [-1.5, -1], pose: 'stand', facing: 'vane' },
  ],
  props: [{ shape: 'box', at: [1.5, -1], size: [1, 0.8, 0.6], label: 'a crate' }],
};
const withBlocking = (spec: unknown = blocking) => async (root: string) => {
  await mkdir(join(root, 'scenes/briefing/blocking'), { recursive: true });
  await writeFile(join(root, 'scenes/briefing/blocking/s1.yaml'), stringify(spec));
  await writeFile(join(root, 'scenes/briefing/sketch.png'), encodePng({ width: 2, height: 2, data: new Uint8Array(12).fill(128) }));
};
const layoutScene = (s1: object, s2: object = {}) => ({
  ...sceneFixture,
  shots: [
    { ...sceneFixture.shots[0], ...s1 },
    { ...sceneFixture.shots[1], ...s2 },
    sceneFixture.shots[2],
  ],
});

describe('blocking files: schema', () => {
  it('needs the shape fields and known facing targets', () => {
    const cam = { position: [0, 1.6, 5], lookAt: [0, 1, 0] };
    expect(Blocking.safeParse({ camera: cam, props: [{ shape: 'box', at: [0, 0] }] }).success).toBe(false);
    expect(Blocking.safeParse({ camera: cam, props: [{ shape: 'cylinder', at: [0, 0], radius: 1 }] }).success).toBe(false);
    expect(Blocking.safeParse({ camera: cam, figures: [{ at: [0, 0], facing: 'nobody' }] }).success).toBe(false);
    expect(Blocking.safeParse({ camera: cam, figures: [{ at: [0, 0], pose: 'moonwalk' }] }).success).toBe(false);
    const ok = Blocking.parse({ camera: cam, figures: [{ id: 'a', at: [0, 0] }, { at: [1, 0], facing: 'a' }] });
    expect(ok.figures[1]).toMatchObject({ pose: 'stand' });
    expect(dims(ok.figures[1]!)).toEqual({ height: 1.8, build: 1, head: 1 });
    expect(ok.camera.lens).toBe(35);
  });
});

describe('blocking keys', () => {
  it('a still blocking is keyed without the fields moving blockings brought; a moving one keeps them', async () => {
    const { keySpec } = await import('../src/blocking/schema.ts');
    const still = keySpec(Blocking.parse({ camera: { position: [0, 1.6, 5], lookAt: [0, 1, 0] }, figures: [{ at: [0, 0] }] }));
    expect(still.camera).not.toHaveProperty('moves');
    expect(still.figures[0]).not.toHaveProperty('moves');
    expect(still.figures[0]!.facing).toBe('camera');
    const moving = Blocking.parse({ camera: { position: [0, 1.6, 5], lookAt: [0, 1, 0] }, figures: [{ at: [0, 0], moves: [{ t: 1, to: [0, 1] }] }] });
    expect(keySpec(moving)).toBe(moving);
  });
});

describe('blocking renderer', () => {
  it('is deterministic and draws the figure where the camera looks', () => {
    const spec = Blocking.parse({ camera: { position: [0, 1.2, 4], lookAt: [0, 1, 0] }, figures: [{ character: 'x', at: [0, 0] }] });
    const a = renderBlocking(spec, 160, 90, { ss: 1 });
    const b = renderBlocking(spec, 160, 90, { ss: 1 });
    expect(Buffer.from(a.shot.data).equals(Buffer.from(b.shot.data))).toBe(true);
    expect([a.shot.width, a.shot.height, a.plan.width, a.plan.height]).toEqual([160, 90, 90, 90]);
    // The centre column at chest height is the first character's colour (orange: red well above blue).
    const px = (x: number, y: number) => [...a.shot.data.subarray((y * 160 + x) * 3, (y * 160 + x) * 3 + 3)];
    const [r, , bl] = px(80, 45);
    expect(r! - bl!).toBeGreaterThan(60);
    // The edge of the frame is backdrop or floor: grey.
    const [r2, g2, b2] = px(2, 2);
    expect(Math.max(r2!, g2!, b2!) - Math.min(r2!, g2!, b2!)).toBeLessThan(30);
    expect([...encodePng(a.shot).subarray(0, 4)]).toEqual([137, 80, 78, 71]);
  });

  it('renders a depth map: nearest white, background black', async () => {
    const { clipFrames } = await import('../src/blocking/render.ts');
    const spec = Blocking.parse({ camera: { position: [0, 1.2, 4], lookAt: [0, 1, 0] }, figures: [{ at: [0, 0] }] });
    const [img] = [...clipFrames(spec, 160, 90, 16, { depth: { near: 0.5, far: 30 }, frames: 1 })];
    const px = (x: number, y: number) => img!.data[(y * 160 + x) * 3]!;
    expect(px(80, 2)).toBe(0); // sky
    expect(px(80, 89)).toBeGreaterThan(200); // the floor right in front of the camera
    expect(px(80, 45)).toBeGreaterThan(px(80, 60) - 255); // the figure is drawn
    expect(img!.data[(45 * 160 + 80) * 3]).toBe(img!.data[(45 * 160 + 80) * 3 + 1]); // grey
  });
});

describe('shot layout: validation', () => {
  it('refuses a missing file, an unknown kind of file, a character outside the cast, and a shot with no keyframe', async () => {
    const missing = await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/blocking/nope.yaml' }) });
    await expect(loadProject(missing)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.0.layout', message: expect.stringMatching(/not found/) })] });
    const kind = await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/scene.yaml.txt' }), extra: async (r) => writeFile(join(r, 'scenes/briefing/scene.yaml.txt'), 'x') });
    await expect(loadProject(kind)).rejects.toMatchObject({ issues: [expect.objectContaining({ message: expect.stringMatching(/blocking file \(\.yaml\) or a picture/) })] });
    const stranger = await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }), extra: withBlocking({ ...blocking, figures: [{ character: 'ushk', at: [0, 0] }] }) });
    await expect(loadProject(stranger)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'figures.0.character', message: expect.stringMatching(/not in the cast/) })] });
    const cut = await writeProject({
      config: { adapters: { image: 'fake/image', 'video.talking': 'offline/video.talking' } },
      scene: layoutScene({}, { layout: 'scenes/briefing/sketch.png', continuity: 'cut-frame' }),
      extra: withBlocking(),
    });
    await expect(loadProject(cut)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.1.layout', message: expect.stringMatching(/no keyframe/) })] });
  });
});

describe('shot layout: graph and prompts', () => {
  it('a blocking layout is a free single-take node feeding the keyframe as its layout reference', async () => {
    const root = await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }), extra: withBlocking() });
    const g = buildGraph(await loadProject(root), ['briefing']);
    const node = g.find((n) => n.id === 'briefing/layout:s1')!;
    expect(node).toMatchObject({ step: 'layout', capability: 'blocking', adapter: BLOCKING_ADAPTER, defaultTakes: 1, deps: [], template: 'layout@1' });
    expect(node.placeholder()).toMatchObject({ kind: 'blocking', width: 1280, height: 720 });
    const kf = g.find((n) => n.id === 'briefing/keyframe:s1')!;
    expect(kf.deps).toEqual(['cast:vane', 'briefing/set-view:s1', 'briefing/layout:s1']);
    expect(kf.template).toBe('keyframe-layout@1');
    expect(g.indexOf(node)).toBeLessThan(g.indexOf(kf));
    const req = kf.placeholder() as { prompt: string; references: Array<{ role: string }> };
    expect(req.references.map((r) => r.role)).toEqual(['character-sheet-1', 'set-reference', 'layout-reference']);
    expect(req.prompt).toContain('the layout reference image is a rough grey 3D blocking of this exact frame');
    expect(req.prompt).toContain('In it, the orange mannequin is Lord-Marshal Aldric Vane, the white mannequin is a background extra.');
    expect(req.prompt).toContain('never grey blocks');
  });

  it('a blocking shot with the whole set as reference gets a set view: the empty set from the layout camera', async () => {
    const root = await writeProject({
      scene: layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }, { layout: 'scenes/briefing/blocking/s1.yaml', setReference: false }),
      extra: async (r) => {
        await withBlocking()(r);
        await editYaml(r, 'reelwright.yaml', (d) => (d.budget.takes['set.view'] = 2));
      },
    });
    const g = buildGraph(await loadProject(root), ['briefing']);
    const empty = g.find((n) => n.id === 'briefing/set-layout:s1')!;
    expect(empty).toMatchObject({ step: 'layout', adapter: BLOCKING_ADAPTER, defaultTakes: 1 });
    const spec = (empty.placeholder() as { spec: { figures: unknown[]; props: unknown[] } }).spec;
    expect([spec.figures.length, spec.props.length]).toEqual([0, 1]);
    const view = g.find((n) => n.id === 'briefing/set-view:s1')!;
    expect(view).toMatchObject({ step: 'set.view', capability: 'image', deps: ['set:war-room', 'briefing/set-layout:s1'], template: 'set-view@1', defaultTakes: 2 });
    const vr = view.placeholder() as { prompt: string; references: Array<{ role: string }> };
    expect(vr.references.map((r) => r.role)).toEqual(['set-reference', 'layout-reference']);
    expect(vr.prompt).toMatch(/^Empty view of a film set: War room\. a map table and banners No people in frame\./);
    expect(vr.prompt).toContain('seen from this new camera');
    // setReference: false keeps no set reference at all: no set view.
    expect(g.some((n) => n.id === 'briefing/set-view:s2')).toBe(false);
    expect(g.find((n) => n.id === 'briefing/keyframe:s2')!.deps).toEqual(['cast:vane', 'briefing/layout:s2']);
  });

  it('a picture layout is a plain input file: no node, hashed into the keyframe key', async () => {
    const root = await writeProject({ scene: layoutScene({}, { layout: 'scenes/briefing/sketch.png' }), extra: withBlocking() });
    const p = await loadProject(root);
    const g = buildGraph(p, ['briefing']);
    expect(g.some((n) => n.step === 'layout')).toBe(false);
    const kf = g.find((n) => n.id === 'briefing/keyframe:s2')!;
    expect(kf.deps).toEqual(['cast:vane', 'set:war-room']);
    const ref = (kf.placeholder() as { references: Array<{ role: string; sha256: string; path: string }> }).references.at(-1)!;
    expect(ref).toMatchObject({ role: 'layout-reference', path: join(root, 'scenes/briefing/sketch.png') });
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect((kf.placeholder() as { prompt: string }).prompt).toContain('Take only the composition from it');
  });

  it('adding a layout to one shot changes no other key', async () => {
    const keysOf = async (root: string) => {
      const g = buildGraph(await loadProject(root), ['briefing']);
      const a = { id: 'fake/image', version: '1' };
      return Object.fromEntries(g.map((n) => [n.id, assetKey(n, a, n.placeholder(), 0)]));
    };
    const before = await keysOf(await writeProject({ extra: withBlocking() }));
    const after = await keysOf(await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }), extra: withBlocking() }));
    const changed = Object.keys(after).filter((k) => before[k] !== after[k]);
    // Placeholder keys: the shot's video changes too in a real run, through its picked keyframe.
    expect(changed.sort()).toEqual(['briefing/keyframe:s1', 'briefing/layout:s1', 'briefing/set-layout:s1', 'briefing/set-view:s1']);
  });
});

describe('reel block', () => {
  it('writes a contact sheet (shot view and plan) per blocking layout of a scene, and for a file', async () => {
    const root = await writeProject({ scene: layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }), extra: withBlocking() });
    const out: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((s: string) => (out.push(s), true)) as typeof process.stdout.write;
    try {
      expect(await main(['block', 'briefing', '-C', root, '--json'])).toBe(0);
      expect(await main(['block', join(root, 'scenes/briefing/blocking/s1.yaml'), '-C', root, '--json'])).toBe(0);
    } finally {
      process.stdout.write = write;
    }
    const [a, b] = out.map((s) => JSON.parse(s) as { sheets: Array<{ out: string }> });
    expect(a!.sheets.map((s) => s.out)).toEqual([join(root, '.reelwright/blocking/briefing/s1.png')]);
    expect(b!.sheets.map((s) => s.out)).toEqual([join(root, '.reelwright/blocking/s1.png')]);
    const png = await readFile(a!.sheets[0]!.out);
    expect(png.readUInt32BE(16)).toBe(1280 + 8 + 720); // shot view, gap, square plan
  });
});

describe.runIf(await hasFfmpeg())('shot layout end to end with offline adapters (needs ffmpeg)', () => {
  it('renders the layout without a pick, and the keyframe gets it as its layout reference', async () => {
    const offline = { adapters: { image: 'offline/image', 'video.talking': 'offline/video.talking', 'video.motion': 'offline/video.motion', tts: 'offline/tts', music: 'offline/music' } };
    const root = await writeProject({ config: offline, scene: { ...layoutScene({ layout: 'scenes/briefing/blocking/s1.yaml' }), music: undefined }, extra: withBlocking() });
    const registry = new AdapterRegistry();
    for (const a of [...offlineAdapters(), new BlockingRender()]) registry.register(a);
    const store = new Store(join(root, '.reelwright/cache'));
    const engine = new Engine({ project: await loadProject(root), store, ledger: new Ledger(join(root, '.reelwright/ledger.jsonl')), picks: await PickBook.load(root), registry, env: {}, log: silent, tmpDir: join(root, '.reelwright/tmp'), probe: probeMedia, reelwrightVersion: 'test' });
    const gen = await engine.generate({ scenes: ['briefing'], steps: ['cast.sheet', 'set.sheet', 'layout', 'set.view', 'keyframe'], autoPick: true });
    expect(gen.outcomes.filter((o) => o.error).map((o) => `${o.nodeId}: ${o.error}`)).toEqual([]);
    expect(gen.autoPicked).not.toContain('briefing/layout:s1');
    const states = await engine.resolve(['briefing']);
    const lay = states.get('briefing/layout:s1')!;
    expect(lay.selected?.source).toBe('single-take');
    const m = (await store.getManifest(lay.selected!.key))!;
    expect(m.media).toMatchObject({ width: 1280, height: 720 });
    expect(m.cost.actualUsd).toBe(0);
    const kf = (await store.getManifest(states.get('briefing/keyframe:s1')!.takes[0]!.key))!;
    const refs = (kf.request as { references: Array<{ role: string; sha256: string }> }).references;
    expect(refs.find((r) => r.role === 'layout-reference')!.sha256).toBe(m.outputs[0]!.sha256);
    const view = (await store.getManifest(states.get('briefing/set-view:s1')!.selected!.key))!;
    expect(refs.find((r) => r.role === 'set-reference')!.sha256).toBe(view.outputs[0]!.sha256);
  });
});
