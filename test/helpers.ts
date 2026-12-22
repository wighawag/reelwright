import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { AdapterRegistry, type Capability, type Logger } from '../src/core/adapter.ts';
import { Engine } from '../src/core/engine.ts';
import { Ledger } from '../src/core/ledger.ts';
import { PickBook } from '../src/core/picks.ts';
import { loadProject } from '../src/core/project.ts';
import { Store } from '../src/core/store.ts';
import { FakeAdapter, type FakeOptions } from '../src/adapters/fake.ts';

export const silent: Logger = { info() {}, warn() {}, debug() {} };

export const baseConfig = {
  name: 'test',
  adapters: { image: 'fake/image', 'video.talking': 'fake/video.talking', 'video.motion': 'fake/video.motion', tts: 'fake/tts', music: 'fake/music' },
  budget: { takes: { 'cast.sheet': 1, 'set.sheet': 1, tts: 1, keyframe: 2, video: 1, music: 1 } },
};

export const scene = {
  id: 'briefing',
  style: 'fmv',
  set: 'war-room',
  cast: ['vane'],
  music: { cue: 'brass sting', at: 'end', durationS: 5 },
  lines: [
    { id: 'l1', speaker: 'vane', text: 'Commander. Sit, please.', direction: 'warm' },
    { id: 'l2', speaker: 'vane', text: 'The orcs are a savage threat to our frontier.', direction: 'grave' },
  ],
  shots: [
    { id: 's1', kind: 'talking', line: 'l1', framing: 'medium' },
    { id: 's2', kind: 'talking', line: 'l2', framing: 'close-up', camera: 'slow push-in' },
    { id: 's3', kind: 'motion', durationS: 3, framing: 'insert', subject: 'a gloved hand moves a figurine on a map' },
  ],
};

export async function writeProject(overrides: { config?: object; scene?: object; character?: object; extra?: (root: string) => Promise<void> } = {}): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'reel-test-'));
  const w = async (rel: string, data: unknown) => {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), stringify(data));
  };
  await w('reelwright.yaml', { ...baseConfig, ...overrides.config });
  await w('styles/fmv.yaml', { id: 'fmv', era: '1990s FMV', visual: { palette: ['#123456'] }, look: { preset: 'fmv-1995' } });
  await w('cast/vane/character.yaml', {
    id: 'vane',
    name: 'Lord-Marshal Aldric Vane',
    description: 'grey-bearded fatherly commander',
    voice: { mode: 'design', description: 'warm baritone' },
    ...overrides.character,
  });
  await w('sets/war-room/set.yaml', { id: 'war-room', name: 'War room', description: 'a map table and banners' });
  await w('scenes/briefing/scene.yaml', overrides.scene ?? scene);
  if (overrides.extra) await overrides.extra(root);
  return root;
}

export async function editYaml(root: string, rel: string, f: (d: any) => void) {
  const { parse } = await import('yaml');
  const d = parse(await readFile(join(root, rel), 'utf8'));
  f(d);
  await writeFile(join(root, rel), stringify(d));
}

export interface Fakes {
  image: FakeAdapter<'image'>;
  talking: FakeAdapter<'video.talking'>;
  motion: FakeAdapter<'video.motion'>;
  tts: FakeAdapter<'tts'>;
  music: FakeAdapter<'music'>;
}

export function makeFakes(opts: Partial<Record<keyof Fakes, FakeOptions>> = {}): Fakes {
  return {
    image: new FakeAdapter('image', { usd: 0.05, ...opts.image }),
    talking: new FakeAdapter('video.talking', { usd: 0, ...opts.talking }),
    motion: new FakeAdapter('video.motion', { usd: (r: any) => 0.1 * r.durationS, ...opts.motion }),
    tts: new FakeAdapter('tts', { usd: 0.001, ...opts.tts }),
    music: new FakeAdapter('music', { usd: 0.08, ...opts.music }),
  };
}

export async function makeEngine(root: string, fakes: Fakes = makeFakes(), cacheRoot?: string) {
  const project = await loadProject(root);
  const registry = new AdapterRegistry();
  for (const a of Object.values(fakes)) registry.register(a);
  const store = new Store(cacheRoot ?? join(root, '.reelwright/cache'));
  const ledger = new Ledger(join(root, '.reelwright/ledger.jsonl'));
  const picks = await PickBook.load(root);
  const engine = new Engine({ project, store, ledger, picks, registry, env: {}, log: silent, tmpDir: join(root, '.reelwright/tmp'), reelwrightVersion: 'test' });
  return { engine, store, ledger, picks, fakes, project };
}

export const totalCalls = (f: Fakes) => Object.values(f).reduce((s, a) => s + a.calls.length, 0);
export const capOf = (c: Capability) => c;
