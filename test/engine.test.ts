import { describe, expect, it } from 'vitest';
import { cp, mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editYaml, makeEngine, makeFakes, totalCalls, writeProject } from './helpers.ts';
import { ReelError } from '../src/core/errors.ts';

const S = ['briefing'];

describe('engine: planning and cost estimate', () => {
  it('dry-run estimates the whole scene without spending, marking downstream estimates provisional', async () => {
    const { engine, fakes, ledger } = await makeEngine(await writeProject());
    const r = await engine.generate({ scenes: S, dryRun: true });
    expect(totalCalls(fakes)).toBe(0);
    expect(await ledger.read()).toEqual([]);
    // cast 1 + set 1 + 2 lines + keyframes 3x2 + videos 3x1 + music 1 = 14 takes
    expect(r.totals.wouldGenerate).toBe(14);
    // images: (1+1+6)*0.05 = 0.4; tts 2*0.001; motion 3s*0.1 = 0.3; music 0.08; talking 0
    expect(r.totals.estimatedUsd).toBeCloseTo(0.4 + 0.002 + 0.3 + 0.08);
    expect(r.totals.provisionalUsd).toBeGreaterThan(0);
    expect(r.blocked).toEqual([]);
  });

  it('stops at a review gate when a multi-take node has no pick', async () => {
    const { engine } = await makeEngine(await writeProject());
    const r = await engine.generate({ scenes: S });
    // keyframes have 2 takes and no pick, so videos are blocked waiting for a pick
    expect(r.blocked.map((b) => b.nodeId).sort()).toEqual(['briefing/video:s1', 'briefing/video:s2', 'briefing/video:s3']);
    expect(r.blocked[0]!.waitingOn).toContainEqual({ nodeId: 'briefing/keyframe:s1', reason: 'needs-pick' });
  });
});

describe('engine: caching', () => {
  it('a second run with no changes costs nothing and calls no adapter', async () => {
    const root = await writeProject();
    const first = await makeEngine(root);
    const r1 = await first.engine.generate({ scenes: S, autoPick: true });
    expect(r1.blocked).toEqual([]);
    expect(r1.totals.spentUsd).toBeGreaterThan(0);
    const spent1 = (await first.ledger.summary()).totalUsd;

    const second = await makeEngine(root); // fresh adapters, same cache
    const r2 = await second.engine.generate({ scenes: S, autoPick: true });
    expect(totalCalls(second.fakes)).toBe(0);
    expect(r2.totals.spentUsd).toBe(0);
    expect(r2.totals.generated).toBe(0);
    expect(r2.totals.cached).toBe(r1.totals.generated);
    expect((await second.ledger.summary()).totalUsd).toBe(spent1);
  });

  it('changing one dialogue line regenerates only that line and its shot', async () => {
    const root = await writeProject();
    await (await makeEngine(root)).engine.generate({ scenes: S, autoPick: true });
    await editYaml(root, 'scenes/briefing/scene.yaml', (d) => {
      d.lines[1].text = 'The orcs threaten every settlement on the frontier.';
    });
    const { engine, fakes } = await makeEngine(root);
    const r = await engine.generate({ scenes: S, autoPick: true });
    const regenerated = r.outcomes.filter((o) => o.status === 'generated').map((o) => o.nodeId).sort();
    expect(regenerated).toEqual(['briefing/line:l2', 'briefing/video:s2']);
    expect(fakes.tts.calls).toHaveLength(1);
    expect(fakes.talking.calls).toHaveLength(1);
    expect(fakes.image.calls).toHaveLength(0);
    expect(fakes.motion.calls).toHaveLength(0);
  });

  it('YAML formatting, key order and comments do not change keys', async () => {
    const root = await writeProject();
    const a = await (await makeEngine(root)).engine.resolve(S);
    await editYaml(root, 'scenes/briefing/scene.yaml', (d) => {
      const { shots, ...rest } = d;
      for (const k of Object.keys(d)) delete d[k];
      Object.assign(d, { shots, ...rest });
    });
    const b = await (await makeEngine(root)).engine.resolve(S);
    for (const [id, st] of a) expect(b.get(id)!.takes.map((t) => t.key)).toEqual(st.takes.map((t) => t.key));
  });

  it('keys do not depend on where the project lives', async () => {
    const refs = async (root: string) => {
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(join(root, 'cast/vane/refs'), { recursive: true });
      await writeFile(join(root, 'cast/vane/refs/face.png'), 'png-bytes');
    };
    const root = await writeProject({ extra: refs });
    const moved = join(await mkdtemp(join(tmpdir(), 'reel-moved-')), 'p');
    await cp(root, moved, { recursive: true });
    const a = await (await makeEngine(root)).engine.resolve(S);
    const b = await (await makeEngine(moved)).engine.resolve(S);
    expect(b.get('cast:vane')!.takes[0]!.key).toBe(a.get('cast:vane')!.takes[0]!.key);
  });

  it('swapping the adapter for a capability changes only that capability\'s assets', async () => {
    const root = await writeProject();
    await (await makeEngine(root)).engine.generate({ scenes: S, autoPick: true });
    const fakes = makeFakes({ motion: { id: 'fake/video.motion', version: '2' } });
    const { engine } = await makeEngine(root, fakes);
    const r = await engine.generate({ scenes: S, autoPick: true });
    expect(r.outcomes.filter((o) => o.status === 'generated').map((o) => o.nodeId)).toEqual(['briefing/video:s3']);
  });
});

describe('engine: takes and picks', () => {
  it('a pick selects the take that feeds downstream; more takes never re-generate existing ones', async () => {
    const root = await writeProject();
    const e1 = await makeEngine(root);
    await e1.engine.generate({ scenes: S, steps: ['cast.sheet', 'set.sheet', 'keyframe'], autoPick: true });
    const st = (await e1.engine.resolve(S)).get('briefing/keyframe:s1')!;
    expect(st.takes.filter((t) => t.cached)).toHaveLength(2);

    e1.picks.set('briefing/keyframe:s1', 1, st.takes[1]!.key);
    await e1.picks.save();
    const e2 = await makeEngine(root);
    const states = await e2.engine.resolve(S);
    expect(states.get('briefing/keyframe:s1')!.selected).toEqual({ take: 1, key: st.takes[1]!.key, source: 'pick' });

    const r = await e2.engine.generate({ scenes: S, steps: ['keyframe'], only: ['s1'], takes: 4 });
    expect(r.outcomes.map((o) => o.status)).toEqual(['cached', 'cached', 'generated', 'generated']);
  });

  it('a pick goes stale when the shot\'s inputs change, reopening only that shot', async () => {
    const root = await writeProject();
    const e1 = await makeEngine(root);
    await e1.engine.generate({ scenes: S, autoPick: true });
    await editYaml(root, 'scenes/briefing/scene.yaml', (d) => {
      d.shots[2].subject = 'a gloved hand knocks a figurine over';
    });
    const states = await (await makeEngine(root)).engine.resolve(S);
    expect(states.get('briefing/keyframe:s3')!.stalePick).toBe(true);
    expect(states.get('briefing/keyframe:s1')!.stalePick).toBe(false);
    expect(states.get('briefing/video:s3')!.status).toBe('blocked');
    expect(states.get('briefing/video:s1')!.status).toBe('ready');
  });

  it('changing the character description invalidates the cast sheet and everything downstream of it', async () => {
    const root = await writeProject();
    await (await makeEngine(root)).engine.generate({ scenes: S, autoPick: true });
    await editYaml(root, 'cast/vane/character.yaml', (d) => {
      d.description = 'clean-shaven fatherly commander';
    });
    const states = await (await makeEngine(root)).engine.resolve(S);
    // the sheet was a single take (auto-selected), so it simply needs regenerating
    expect(states.get('cast:vane')!.selected).toBeUndefined();
    expect(states.get('cast:vane')!.takes[0]!.cached).toBe(false);
    expect(states.get('set:war-room')!.selected).toBeTruthy();
    expect(states.get('briefing/line:l1')!.selected).toBeTruthy();
    expect(states.get('briefing/keyframe:s1')!.status).toBe('blocked');
  });
});

describe('engine: cost control, failures and policy', () => {
  it('never exceeds the run budget', async () => {
    const { engine, ledger } = await makeEngine(await writeProject());
    const r = await engine.generate({ scenes: S, steps: ['cast.sheet', 'set.sheet', 'keyframe'], budgetUsd: 0.12, autoPick: true });
    expect(r.totals.spentUsd).toBeLessThanOrEqual(0.12);
    expect(r.totals.skippedBudget).toBeGreaterThan(0);
    expect((await ledger.summary()).totalUsd).toBeLessThanOrEqual(0.12);
  });

  it('records failures without charging, and a re-run retries only the failed take', async () => {
    const root = await writeProject();
    const fakes = makeFakes({ music: { failTimes: 1 } });
    const r1 = await (await makeEngine(root, fakes)).engine.generate({ scenes: S, steps: ['music'] });
    expect(r1.totals.failed).toBe(1);
    expect(r1.totals.spentUsd).toBe(0);
    const r2 = await (await makeEngine(root)).engine.generate({ scenes: S, steps: ['music'] });
    expect(r2.totals.generated).toBe(1);
  });

  it('refuses adapters with licence flags under the clean policy, before spending anything', async () => {
    const fakes = makeFakes({ motion: { flags: ['branding'] } });
    const { engine } = await makeEngine(await writeProject(), fakes);
    const err = await engine.generate({ scenes: S }).catch((e) => e as ReelError);
    expect(err).toBeInstanceOf(ReelError);
    expect((err as ReelError).exitCode).toBe(6);
    expect(totalCalls(fakes)).toBe(0);
  });

  it('an explicit override allows a flagged adapter and is recorded in the manifest', async () => {
    const fakes = makeFakes({ music: { flags: ['attribution'] } });
    const root = await writeProject({ config: { overrides: { allowAdapters: ['fake/music'] } } });
    const { engine, store } = await makeEngine(root, fakes);
    const r = await engine.generate({ scenes: S, steps: ['music'] });
    const m = await store.getManifest(r.outcomes[0]!.key);
    expect(m?.licenceOverride).toBe(true);
    expect(m?.licence.flags).toEqual(['attribution']);
  });

  it('writes a complete manifest and a ledger line per paid call, with no secrets', async () => {
    const root = await writeProject();
    const { engine, store, ledger } = await makeEngine(root);
    const r = await engine.generate({ scenes: S, steps: ['cast.sheet'] });
    const m = (await store.getManifest(r.outcomes[0]!.key))!;
    expect(m).toMatchObject({ schema: 'reelwright/asset@1', nodeId: 'cast:vane', step: 'cast.sheet', take: 0, adapter: { id: 'fake/image', version: '1' }, promptTemplate: 'cast-sheet@1' });
    expect(m.cost).toEqual({ estimatedUsd: 0.05, actualUsd: 0.05, basis: 'fake image' });
    expect(JSON.stringify(m.request)).toContain('Lord-Marshal Aldric Vane');
    expect((m.request as { seed: number }).seed).toBeTypeOf('number');
    const l = await ledger.read();
    expect(l).toHaveLength(1);
    expect(l[0]).toMatchObject({ key: m.key, actualUsd: 0.05, step: 'cast.sheet' });
  });
});

describe('engine: adapter options', () => {
  it('output-affecting adapter options are part of the key; operational ones are not', async () => {
    const root = await writeProject();
    const base = await (await makeEngine(root)).engine.resolve(S);
    await editYaml(root, 'reelwright.yaml', (d) => {
      d.adapterOptions = { 'fake/music': { pollMs: 999 } };
    });
    const poll = await (await makeEngine(root)).engine.resolve(S);
    expect(poll.get('briefing/music')!.takes[0]!.key).toBe(base.get('briefing/music')!.takes[0]!.key);
    await editYaml(root, 'reelwright.yaml', (d) => {
      d.adapterOptions = { 'fake/music': { model: 'other' } };
    });
    const model = await (await makeEngine(root)).engine.resolve(S);
    expect(model.get('briefing/music')!.takes[0]!.key).not.toBe(base.get('briefing/music')!.takes[0]!.key);
    expect(model.get('briefing/line:l1')!.takes[0]!.key).toBe(base.get('briefing/line:l1')!.takes[0]!.key);
  });
});
