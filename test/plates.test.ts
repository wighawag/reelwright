import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { offlineAdapters } from '../src/adapters/offline.ts';
import { plateRect, SetPlate } from '../src/adapters/setplate.ts';
import { AdapterRegistry } from '../src/core/adapter.ts';
import { Engine, assetKey } from '../src/core/engine.ts';
import { buildGraph, SET_PLATE_ADAPTER } from '../src/core/graph.ts';
import { Ledger } from '../src/core/ledger.ts';
import { PickBook } from '../src/core/picks.ts';
import { loadProject } from '../src/core/project.ts';
import { SetDef } from '../src/core/schema.ts';
import { Store } from '../src/core/store.ts';
import { hasFfmpeg, probe, probeMedia } from '../src/media/ffmpeg.ts';
import { editYaml, scene as sceneFixture, silent, writeProject } from './helpers.ts';

const plates = {
  'back-wall': { description: 'its back wall: two sunburst banners and an arched window', crop: { x: 0.15, y: 0, w: 0.7, h: 0.5 } },
  'table-top': { description: 'the painted map on the table top', crop: { x: 0.25, y: 0.5, w: 0.5, h: 0.4 } },
};
const withPlates = (root: string) => editYaml(root, 'sets/war-room/set.yaml', (d) => (d.plates = plates));
const plateScene = {
  ...sceneFixture,
  shots: [
    { id: 's1', kind: 'talking', line: 'l1', framing: 'medium' },
    { id: 's2', kind: 'talking', line: 'l2', framing: 'close-up', plate: 'back-wall' },
    { id: 's3', kind: 'motion', durationS: 3, framing: 'insert', subject: 'a gloved hand moves a figurine on a map', plate: 'table-top' },
  ],
};
const offlineConfig = { adapters: { image: 'offline/image', 'video.talking': 'offline/video.talking', 'video.motion': 'offline/video.motion', tts: 'offline/tts', music: 'offline/music' } };

describe('set plates: schema and validation', () => {
  it('a crop must stay inside the sheet', () => {
    const bad = SetDef.safeParse({ id: 'r', name: 'R', description: 'd', plates: { w: { description: 'x', crop: { x: 0.6, y: 0, w: 0.5, h: 1 } } } });
    expect(bad.success).toBe(false);
    expect(SetDef.parse({ id: 'r', name: 'R', description: 'd' }).plates).toEqual({});
  });

  it('refuses an unknown plate, a plate without a set, a plate with setReference: false, and a plate on a shot with no keyframe', async () => {
    const unknown = await writeProject({ scene: { ...plateScene, shots: [{ ...plateScene.shots[1], plate: 'ceiling' }] }, extra: withPlates });
    await expect(loadProject(unknown)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.0.plate', message: expect.stringMatching(/no plate 'ceiling'.*back-wall, table-top/) })] });
    const noSet = await writeProject({ scene: { ...plateScene, set: undefined }, extra: withPlates });
    await expect(loadProject(noSet)).rejects.toMatchObject({ issues: expect.arrayContaining([expect.objectContaining({ path: 'shots.1.plate', message: expect.stringMatching(/needs the scene to have a set/) })]) });
    const noRef = await writeProject({ scene: { ...plateScene, shots: [{ ...plateScene.shots[1], setReference: false }] }, extra: withPlates });
    await expect(loadProject(noRef)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.0.plate', message: expect.stringMatching(/setReference: false/) })] });
    const cut = await writeProject({
      config: { adapters: { ...offlineConfig.adapters } },
      scene: { ...plateScene, shots: [plateScene.shots[0], { ...plateScene.shots[1], continuity: 'cut-frame' }] },
      extra: withPlates,
    });
    await expect(loadProject(cut)).rejects.toMatchObject({ issues: [expect.objectContaining({ path: 'shots.1.plate', message: expect.stringMatching(/no keyframe/) })] });
  });
});

describe('set plates: graph and prompts', () => {
  it('each plate is a free, single-take node cut from the set sheet; a plate shot uses it as its set reference', async () => {
    const root = await writeProject({ scene: plateScene, extra: withPlates });
    const g = buildGraph(await loadProject(root), ['briefing']);
    const plate = g.find((n) => n.id === 'set:war-room/plate:back-wall')!;
    expect(plate).toMatchObject({ step: 'set.plate', capability: 'crop', adapter: SET_PLATE_ADAPTER, defaultTakes: 1, deps: ['set:war-room'], template: 'set-plate@1' });
    expect(plate.placeholder()).toMatchObject({ kind: 'crop', rect: plates['back-wall'].crop });
    expect(g.findIndex((n) => n.id === 'set:war-room')).toBeLessThan(g.indexOf(plate));

    const kf2 = g.find((n) => n.id === 'briefing/keyframe:s2')!;
    expect(kf2.deps).toEqual(['cast:vane', 'set:war-room/plate:back-wall']);
    expect(kf2.template).toBe('keyframe-plate@1');
    const req2 = kf2.placeholder() as { prompt: string; references: Array<{ role: string }> };
    expect(req2.references.map((r) => r.role)).toEqual(['character-sheet-1', 'set-reference']);
    expect(req2.prompt).toContain('Location: War room; behind them is its back wall: two sunburst banners and an arched window, exactly as in the set reference image.');
    expect(req2.prompt).not.toContain('a map table and banners'); // the whole set's description stays out

    const req3 = g.find((n) => n.id === 'briefing/keyframe:s3')!.placeholder() as { prompt: string };
    expect(req3.prompt).toContain('Location: War room; in frame: the painted map on the table top, exactly as in the set reference image.');

    const kf1 = g.find((n) => n.id === 'briefing/keyframe:s1')!;
    expect(kf1.deps).toEqual(['cast:vane', 'set:war-room']);
    expect(kf1.template).toBe('keyframe@2');
  });

  it('a shot location overrides the plate description; a male speaker is "him"', async () => {
    const root = await writeProject({
      scene: { ...plateScene, shots: [{ ...plateScene.shots[1], location: 'the arched window between two banners' }] },
      character: { voice: { mode: 'design', description: 'warm baritone', gender: 'male' } },
      extra: withPlates,
    });
    const req = buildGraph(await loadProject(root), ['briefing']).find((n) => n.id === 'briefing/keyframe:s2')!.placeholder() as { prompt: string };
    expect(req.prompt).toContain('behind him is the arched window between two banners, exactly as in the set reference image.');
  });

  it('adding plates to a set changes no existing key: shots without a plate keep theirs', async () => {
    const keysOf = async (root: string) => {
      const g = buildGraph(await loadProject(root), ['briefing']);
      const a = { id: 'fake/image', version: '1' };
      return Object.fromEntries(g.filter((n) => !n.id.includes('/plate:')).map((n) => [n.id, assetKey(n, a, n.placeholder(), 0)]));
    };
    const before = await keysOf(await writeProject());
    const after = await keysOf(await writeProject({ extra: withPlates }));
    expect(after).toEqual(before);
  });

  it('plateRect snaps to even pixels and stays inside the image', () => {
    expect(plateRect({ x: 0.15, y: 0, w: 0.7, h: 0.5 }, 1664, 896)).toEqual({ x: 250, y: 0, w: 1164, h: 448 });
    expect(plateRect({ x: 0.999, y: 0.999, w: 1, h: 1 }, 101, 99)).toEqual({ x: 99, y: 97, w: 2, h: 2 });
  });
});

describe.runIf(await hasFfmpeg())('set plates end to end with offline adapters (needs ffmpeg)', () => {
  it('cuts the plate from the picked sheet without a pick, and the plate shot gets it as its set reference', async () => {
    const root = await writeProject({ config: offlineConfig, scene: { ...plateScene, music: undefined }, extra: withPlates });
    const registry = new AdapterRegistry();
    for (const a of [...offlineAdapters(), new SetPlate()]) registry.register(a);
    const store = new Store(join(root, '.reelwright/cache'));
    const engine = new Engine({ project: await loadProject(root), store, ledger: new Ledger(join(root, '.reelwright/ledger.jsonl')), picks: await PickBook.load(root), registry, env: {}, log: silent, tmpDir: join(root, '.reelwright/tmp'), probe: probeMedia, reelwrightVersion: 'test' });
    const gen = await engine.generate({ scenes: ['briefing'], steps: ['cast.sheet', 'set.sheet', 'set.plate', 'keyframe'], autoPick: true });
    expect(gen.totals.failed).toBe(0);
    expect(gen.autoPicked).not.toContain('set:war-room/plate:back-wall'); // single take: selected without a pick

    const states = await engine.resolve(['briefing']);
    const plateSt = states.get('set:war-room/plate:back-wall')!;
    expect(plateSt.selected?.source).toBe('single-take');
    const plate = (await store.getManifest(plateSt.selected!.key))!;
    const sheet = (await store.getManifest(states.get('set:war-room')!.selected!.key))!;
    const sp = await probe(store.blobPath(sheet.outputs[0]!));
    const r = plateRect(plates['back-wall'].crop, sp.width!, sp.height!);
    expect(plate.media).toEqual({ width: r.w, height: r.h });
    const pp = await probe(store.blobPath(plate.outputs[0]!));
    expect([pp.width, pp.height]).toEqual([r.w, r.h]);
    expect(plate.cost.actualUsd).toBe(0);

    const kf = (await store.getManifest(states.get('briefing/keyframe:s2')!.takes[0]!.key))!;
    const refs = (kf.request as { references: Array<{ role: string; sha256: string }> }).references;
    expect(refs.find((r) => r.role === 'set-reference')!.sha256).toBe(plate.outputs[0]!.sha256);
  });
});
