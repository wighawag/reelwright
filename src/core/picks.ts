import { readFile, stat, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { Picks } from './schema.ts';
import { invalid } from './errors.ts';

export type PickEntry = Picks['picks'][string];

/**
 * Human choices live in `picks.yaml` at the project root (committed to git).
 * A pick records the take index AND the asset key; when a node's inputs change its keys
 * change, the stored key no longer matches, and the node reopens at its gate.
 */
export class PickBook {
  readonly path: string;
  #picks: Record<string, PickEntry>;
  private constructor(path: string, picks: Record<string, PickEntry>) {
    this.path = path;
    this.#picks = picks;
  }

  static async load(root: string): Promise<PickBook> {
    const path = join(root, 'picks.yaml');
    let raw: unknown = {};
    try {
      await stat(path);
      raw = parseYaml(await readFile(path, 'utf8')) ?? {};
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const r = Picks.safeParse(raw);
    if (!r.success) throw invalid('picks.yaml is invalid', r.error.issues.map((i) => ({ file: 'picks.yaml', path: i.path.join('.'), message: i.message })));
    return new PickBook(path, r.data.picks);
  }

  get(nodeId: string): PickEntry | undefined {
    return this.#picks[nodeId];
  }

  set(nodeId: string, take: number, key: string, at = new Date().toISOString()): void {
    this.#picks[nodeId] = { take, key, pickedAt: at };
  }

  all(): Record<string, PickEntry> {
    return { ...this.#picks };
  }

  async save(): Promise<void> {
    const sorted = Object.fromEntries(Object.entries(this.#picks).sort(([a], [b]) => a.localeCompare(b)));
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, '# Written by `reel pick`. Each entry binds a node to one take by asset key.\n' + stringifyYaml({ picks: sorted }));
    await rename(tmp, this.path);
  }
}
