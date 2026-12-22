import { describe, expect, it } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { buildGraph } from '../src/core/graph.ts';
import { loadProject } from '../src/core/project.ts';
import { scene, writeProject } from './helpers.ts';

// A second style and a scene in it that shares the character and the set of the 'briefing' scene.
const withFlatScene = (config: object = {}) =>
  writeProject({
    config,
    extra: async (root) => {
      const w = async (rel: string, data: unknown) => {
        await mkdir(join(root, rel, '..'), { recursive: true });
        await writeFile(join(root, rel), stringify(data));
      };
      await w('styles/flat.yaml', { id: 'flat', era: 'flat cel animation', rendering: 'flat 2D cel-shaded illustration', visual: { palette: ['#123456'] }, look: { preset: 'clean' } });
      await w('sets/war-room/set.yaml', { id: 'war-room', name: 'War room', description: 'a map table and banners', plates: { table: { description: 'the map table', crop: { x: 0.25, y: 0.4, w: 0.5, h: 0.5 } } } });
      await w('scenes/briefing-flat/scene.yaml', {
        ...scene,
        id: 'briefing-flat',
        style: 'flat',
        shots: [...scene.shots.slice(0, 2), { ...scene.shots[2], plate: 'table' }],
      });
    },
  });

describe('sheets per style', () => {
  it('refuses a character or set shared by scenes of two styles unless the project names its main style', async () => {
    const err = await loadProject(await withFlatScene()).catch((e) => e);
    const msgs = err.issues.map((i: { message: string }) => i.message).join('\n');
    expect(msgs).toMatch(/character 'vane' appears in scenes of 2 styles \(flat, fmv\)/);
    expect(msgs).toMatch(/set 'war-room' appears in scenes of 2 styles/);
    const nope = await loadProject(await withFlatScene({ style: 'nope' })).catch((e) => e);
    expect(nope.issues.map((i: { message: string }) => i.message)).toEqual(["unknown style 'nope'"]);
  });

  it('keeps the plain ids for the main style and gives every other style its own sheets', async () => {
    const p = await loadProject(await withFlatScene({ style: 'fmv' }));
    const g = buildGraph(p, ['briefing', 'briefing-flat']);
    const byId = new Map(g.map((n) => [n.id, n]));
    for (const id of ['cast:vane', 'cast:vane@flat', 'set:war-room', 'set:war-room@flat', 'set:war-room/plate:table', 'set:war-room@flat/plate:table']) expect(byId.has(id), id).toBe(true);

    // The main style's scene is unchanged: same nodes and dependencies as in a project with only that scene.
    const solo = buildGraph(await loadProject(await writeProject()), ['briefing']);
    expect(g.filter((n) => n.id.startsWith('briefing/')).map((n) => [n.id, n.deps])).toEqual(solo.filter((n) => n.id.startsWith('briefing/')).map((n) => [n.id, n.deps]));

    // The flat scene depends on the flat sheets only, and they are drawn in the flat style.
    for (const n of g.filter((n) => n.id.startsWith('briefing-flat/'))) for (const d of n.deps) expect(d, `${n.id} -> ${d}`).not.toMatch(/^(cast:vane|set:war-room)(\/|$)/);
    expect(byId.get('briefing-flat/keyframe:s1')!.deps).toEqual(expect.arrayContaining(['cast:vane@flat', 'set:war-room@flat']));
    expect(byId.get('briefing-flat/keyframe:s3')!.deps).toEqual(['set:war-room@flat/plate:table']);
    const prompt = (id: string) => (byId.get(id)!.placeholder() as { prompt: string }).prompt;
    expect(prompt('cast:vane@flat')).toMatch(/flat 2D cel-shaded/);
    expect(prompt('cast:vane')).not.toMatch(/flat 2D cel-shaded/);
  });
});
