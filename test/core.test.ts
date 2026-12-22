import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJson, hashCanonical, seedFromHex } from '../src/core/hash.ts';
import { Store } from '../src/core/store.ts';
import { Budget, Ledger } from '../src/core/ledger.ts';
import { loadProject } from '../src/core/project.ts';
import { ReelError } from '../src/core/errors.ts';
import { writeProject } from './helpers.ts';

describe('canonical hashing', () => {
  it('ignores key order and undefined members', () => {
    expect(canonicalJson({ b: 1, a: { d: [1, 2], c: undefined } })).toBe(canonicalJson({ a: { d: [1, 2] }, b: 1 }));
    expect(hashCanonical({ x: 1, y: 2 })).toBe(hashCanonical({ y: 2, x: 1 }));
  });
  it('distinguishes array order and values', () => {
    expect(hashCanonical([1, 2])).not.toBe(hashCanonical([2, 1]));
    expect(hashCanonical({ a: '1' })).not.toBe(hashCanonical({ a: 1 }));
  });
  it('rejects non-finite numbers and raw bytes', () => {
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(/non-finite/);
    expect(() => canonicalJson({ a: new Uint8Array(2) })).toThrow(/raw bytes/);
  });
  it('derives a stable 31-bit seed', () => {
    const s = seedFromHex('ffffffff00');
    expect(s).toBe(0x7fffffff);
    expect(seedFromHex('00000010')).toBe(16);
  });
});

describe('content-addressed store', () => {
  it('stores blobs by content and treats a manifest with a missing blob as absent', async () => {
    const root = await mkdtemp(join(tmpdir(), 'reel-store-'));
    const store = new Store(root);
    const a = await store.putBytes(new TextEncoder().encode('hello'), 'txt', 'text/plain');
    const b = await store.putBytes(new TextEncoder().encode('hello'), 'txt', 'text/plain');
    expect(a.sha256).toBe(b.sha256);
    expect(store.blobPath(a)).toContain(`/objects/${a.sha256.slice(0, 2)}/`);
    const m = {
      schema: 'reelwright/asset@1' as const,
      key: 'k1',
      nodeId: 'n',
      step: 'tts',
      take: 0,
      adapter: { id: 'x', version: '1' },
      request: {},
      outputs: [a],
      cost: { estimatedUsd: 0, actualUsd: 0, basis: '' },
      licence: { termsUrl: '', checked: '', outputOwnership: 'user' as const, flags: [] },
      createdAt: '',
      reelwrightVersion: 't',
    };
    await store.putManifest(m);
    expect((await store.getManifest('k1'))?.key).toBe('k1');
    await rm(store.blobPath(a));
    expect(await store.getManifest('k1')).toBeUndefined();
  });

  it('journals provider job ids for resume', async () => {
    const store = new Store(await mkdtemp(join(tmpdir(), 'reel-store-')));
    const j = store.journal('abc');
    expect(await j.get()).toBeUndefined();
    await j.set('job-42');
    expect(await store.journal('abc').get()).toBe('job-42');
    await j.clear();
    expect(await j.get()).toBeUndefined();
  });
});

describe('ledger and budget', () => {
  it('appends and summarises spend', async () => {
    const l = new Ledger(join(await mkdtemp(join(tmpdir(), 'reel-ledger-')), 'l.jsonl'));
    expect(await l.read()).toEqual([]);
    const base = { at: '2026-11-01T00:00:00Z', runId: 'r1', nodeId: 'n', step: 'keyframe', adapter: 'a', estimatedUsd: 0.05 };
    await l.append({ ...base, key: 'k1', actualUsd: 0.05, scene: 's' });
    await l.append({ ...base, key: 'k2', actualUsd: 0.1, runId: 'r2', step: 'video' });
    const s = await l.summary();
    expect(s.calls).toBe(2);
    expect(s.totalUsd).toBeCloseTo(0.15);
    expect(s.byStep.video!.usd).toBeCloseTo(0.1);
    expect((await l.summary({ runId: 'r1' })).calls).toBe(1);
  });

  it('reserves before committing so concurrent jobs cannot overshoot', () => {
    const b = new Budget(1);
    expect(b.reserve(0.6)).toBe(true);
    expect(b.reserve(0.6)).toBe(false);
    b.commit(0.6, 0.5);
    expect(b.spentUsd).toBe(0.5);
    expect(b.reserve(0.5)).toBe(true);
    expect(b.reserve(0.01)).toBe(false);
    expect(new Budget(undefined).reserve(1e9)).toBe(true);
  });
});

describe('project validation', () => {
  it('loads a valid project', async () => {
    const p = await loadProject(await writeProject());
    expect([...p.scenes.keys()]).toEqual(['briefing']);
    expect(p.config.delivery.loudness.integratedLufs).toBe(-16);
  });

  it('reports every cross-reference problem at once', async () => {
    const root = await writeProject({
      scene: {
        id: 'briefing',
        style: 'nope',
        cast: ['vane'],
        lines: [{ id: 'l1', speaker: 'ghost', text: 'hi' }],
        shots: [
          { id: 's1', kind: 'talking', line: 'l9', framing: 'medium' },
          { id: 's1', kind: 'motion', durationS: 2, framing: 'wide', subject: 'x', characters: ['ghost'] },
        ],
      },
    });
    const err = await loadProject(root).catch((e) => e as ReelError);
    expect(err).toBeInstanceOf(ReelError);
    expect((err as ReelError).exitCode).toBe(2);
    const msgs = (err as ReelError).issues.map((i) => i.message).join('\n');
    expect(msgs).toMatch(/unknown style 'nope'/);
    expect(msgs).toMatch(/speaker 'ghost'/);
    expect(msgs).toMatch(/unknown line 'l9'/);
    expect(msgs).toMatch(/duplicate shot id 's1'/);
    expect(msgs).toMatch(/character 'ghost' is not in the scene cast/);
  });

  it('requires consent for real people and voice replication, and refuses public figures', async () => {
    const real = await writeProject({ character: { realPerson: true } });
    await expect(loadProject(real)).rejects.toMatchObject({ issues: [expect.objectContaining({ message: expect.stringMatching(/consent/) })] });
    const repl = await writeProject({ character: { voice: { mode: 'replicate', description: 'x', voiceId: 'v1' } } });
    await expect(loadProject(repl)).rejects.toThrow(/problem/);
    const pf = await writeProject({ character: { publicFigure: true } });
    await expect(loadProject(pf)).rejects.toMatchObject({ issues: [expect.objectContaining({ message: expect.stringMatching(/public figures are refused/) })] });
    const pfOk = await writeProject({ character: { publicFigure: true }, config: { overrides: { allowPublicFigures: true } } });
    await expect(loadProject(pfOk)).resolves.toBeTruthy();
  });
});
