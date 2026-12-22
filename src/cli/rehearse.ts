import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { parseDocument } from 'yaml';
import { defaultRegistry } from '../adapters/index.ts';
import { offlineAdapters } from '../adapters/offline.ts';
import { exportScene, roughCut } from '../assemble/assemble.ts';
import type { Logger } from '../core/adapter.ts';
import { Engine } from '../core/engine.ts';
import { ReelError } from '../core/errors.ts';
import { Ledger } from '../core/ledger.ts';
import { writeLockfile } from '../core/lockfile.ts';
import { PickBook } from '../core/picks.ts';
import { loadProject } from '../core/project.ts';
import { Store } from '../core/store.ts';
import { probeMedia } from '../media/ffmpeg.ts';
import { buildReview, type Gate } from '../review/pages.ts';

/** Top-level entries of the real project that a rehearsal never copies: generated state and the human's decisions. */
const SKIP = new Set(['.reelwright', 'dist', 'picks.yaml', 'reelwright.lock.json', '.git', 'node_modules']);

export interface RehearseOptions {
  scenes?: string[];
  /** Where the rehearsal project lives; default `<root>/.reelwright/rehearsal`. */
  dir?: string;
  /** Delete the previous rehearsal (including its placeholder cache) first. */
  fresh?: boolean;
  /** Write single-file review pages with media inlined. */
  portable?: boolean;
  takes?: number;
  log: Logger;
}

export interface RehearseResult {
  dir: string;
  index: string;
  projectPages: string[];
  scenes: Array<{ scene: string; durationS: number; pages: string[]; exports: Record<string, string> }>;
}

/**
 * Run the whole pipeline for a project with free offline placeholder adapters, in a copy of the
 * project, so the real picks, lockfile, cache and ledger are never touched. Takes are auto-picked
 * (take 0), every rough cut is approved, and every scene is exported.
 */
export async function rehearse(root: string, opts: RehearseOptions): Promise<RehearseResult> {
  const dir = opts.dir ?? join(root, '.reelwright', 'rehearsal');
  if (dir === root) throw new ReelError('invalidInput', 'the rehearsal directory must differ from the project directory');
  // Only ever delete inside a directory this command created (marker file), never an arbitrary --dir.
  const marker = join(dir, '.reelwright', 'rehearsal-of');
  const existing = await readdir(dir).catch(() => [] as string[]);
  if (existing.length && !(await stat(marker).catch(() => null))) throw new ReelError('invalidInput', `${dir} exists and is not a rehearsal directory; choose another --dir`);
  if (opts.fresh) await rm(dir, { recursive: true, force: true });
  await mkdir(join(dir, '.reelwright'), { recursive: true });
  await writeFile(marker, root + '\n');
  // Inputs are re-copied every time so edits show up; the placeholder cache is kept, so a re-run is quick.
  for (const name of await readdir(dir)) if (name !== '.reelwright') await rm(join(dir, name), { recursive: true, force: true });
  // (Entry by entry: fs.cp refuses a destination inside its source, which the default is.)
  for (const name of await readdir(root)) {
    if (SKIP.has(name) || join(root, name) === dir) continue;
    await cp(join(root, name), join(dir, name), { recursive: true, force: true });
  }

  const cfgPath = join(dir, 'reelwright.yaml');
  const doc = parseDocument(await readFile(cfgPath, 'utf8'));
  for (const a of offlineAdapters()) doc.setIn(['adapters', a.capability], a.id);
  await writeFile(cfgPath, `# Offline rehearsal copy written by 'reel rehearse'; edit the real project, not this file.\n${doc.toString()}`);

  const project = await loadProject(dir);
  const engine = new Engine({
    project,
    store: new Store(join(dir, '.reelwright', 'cache')), // never the shared cache: placeholders stay local
    ledger: new Ledger(join(dir, '.reelwright', 'ledger.jsonl')),
    picks: await PickBook.load(dir),
    registry: defaultRegistry(),
    env: {},
    log: opts.log,
    tmpDir: join(dir, '.reelwright', 'tmp'),
    probe: probeMedia,
    reelwrightVersion: 'rehearsal',
  });
  const all = [...project.scenes.keys()];
  const scenes = opts.scenes?.length ? opts.scenes : all;
  for (const s of scenes) if (!project.scenes.has(s)) throw new ReelError('invalidInput', `unknown scene '${s}' (have: ${all.join(', ')})`);

  const gen = await engine.generate({ scenes, autoPick: true, ...(opts.takes !== undefined ? { takes: opts.takes } : {}) });
  if (gen.totals.failed) throw new ReelError('providerFailure', `offline generation failed: ${gen.outcomes.filter((o) => o.error).map((o) => `${o.nodeId}: ${o.error}`).join('; ')}`);
  if (gen.blocked.length) throw new ReelError('awaitingReview', `rehearsal is blocked: ${gen.blocked.map((b) => b.nodeId).join(', ')} (is an adapter refused by policy?)`);

  const portable = { portable: !!opts.portable };
  const projectPages = [(await buildReview(engine, 'cast', undefined, portable)).path];
  const out: RehearseResult['scenes'] = [];
  for (const scene of scenes) {
    const rc = await roughCut(engine, scene);
    engine.d.picks.set(`${scene}/roughcut`, 0, rc.key);
    await engine.d.picks.save();
    const ex = await exportScene(engine, scene);
    const pages: string[] = [];
    for (const gate of ['plan', 'keyframes', 'takes', 'roughcut'] as Gate[]) pages.push((await buildReview(engine, gate, scene, portable)).path);
    out.push({ scene, durationS: rc.timeline.totalS, pages, exports: ex.files as Record<string, string> });
  }
  await writeLockfile(engine);

  const index = join(dir, 'index.html');
  const link = (p: string) => `<a href="${relative(dir, p)}">${relative(dir, p)}</a>`;
  await writeFile(
    index,
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rehearsal: ${project.config.name}</title>
<style>:root{color-scheme:dark}body{font:15px/1.5 system-ui,sans-serif;background:#14161a;color:#e8e6e1;max-width:900px;margin:24px auto;padding:0 16px}a{color:#7aa7ff}li{margin:2px 0}.dim{color:#9a9890}</style></head><body>
<h1>Offline rehearsal: ${project.config.name}</h1>
<p class="dim">Placeholder media from the offline adapters; nothing was spent. Take 0 is auto-picked everywhere and every rough cut is approved. The real project's picks, lockfile, cache and ledger are untouched.</p>
<h2>Project</h2><ul>${projectPages.map((p) => `<li>${link(p)}</li>`).join('')}</ul>
${out.map((s) => `<h2>${s.scene} <span class="dim">(${s.durationS}s)</span></h2><ul>${s.pages.map((p) => `<li>${link(p)}</li>`).join('')}</ul><p>Exports:</p><ul>${Object.values(s.exports).map((p) => `<li>${link(p)}</li>`).join('')}</ul>`).join('\n')}
</body></html>\n`,
  );
  return { dir, index, projectPages, scenes: out };
}
