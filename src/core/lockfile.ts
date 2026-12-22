import { writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import type { Engine } from './engine.ts';

/**
 * reelwright.lock.json (committed): for every pick, the exact asset key, output hashes,
 * adapter and cost. A clean checkout can tell exactly which bytes the approved cut used,
 * and `reel status` can report a picked asset missing from the cache instead of silently paying again.
 */
export async function writeLockfile(engine: Engine): Promise<string> {
  const picks = engine.d.picks.all();
  const entries: Record<string, unknown> = {};
  for (const [nodeId, p] of Object.entries(picks).sort(([a], [b]) => a.localeCompare(b))) {
    const m = await engine.d.store.getManifest(p.key);
    entries[nodeId] = m
      ? { take: p.take, key: p.key, adapter: `${m.adapter.id}@${m.adapter.version}`, model: m.adapter.model, outputs: m.outputs.map((o) => `${o.sha256}.${o.ext}`), costUsd: m.cost.actualUsd }
      : { take: p.take, key: p.key, missingFromCache: true };
  }
  const path = join(engine.d.project.root, 'reelwright.lock.json');
  await writeFile(`${path}.tmp`, JSON.stringify({ schema: 'reelwright/lock@1', picks: entries }, null, 2) + '\n');
  await rename(`${path}.tmp`, path);
  return path;
}
