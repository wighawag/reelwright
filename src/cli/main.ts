#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { stat, readFile, mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { defaultRegistry } from '../adapters/index.ts';
import { LongCatAvatar } from '../adapters/local/longcat.ts';
import { exportScene, roughCut } from '../assemble/assemble.ts';
import type { Logger } from '../core/adapter.ts';
import { Engine, checkPolicy, type GenerateReport } from '../core/engine.ts';
import { ExitCode, ReelError } from '../core/errors.ts';
import { layoutKey, sizeFor, STEPS, type Step } from '../core/graph.ts';
import { encodePng } from '../blocking/raster.ts';
import { clipStrip, contactSheet, renderBlocking } from '../blocking/render.ts';
import { blockingDuration, isMoving } from '../blocking/motion.ts';
import { writeClip } from '../blocking/clip.ts';
import { serveBlocking } from '../blocking/serve.ts';
import { Blocking } from '../blocking/schema.ts';
import { parse as parseYaml } from 'yaml';
import { Ledger } from '../core/ledger.ts';
import { writeLockfile } from '../core/lockfile.ts';
import { PickBook } from '../core/picks.ts';
import { loadProject } from '../core/project.ts';
import { Store } from '../core/store.ts';
import { draftScene } from '../draft/draft.ts';
import { probeMedia } from '../media/ffmpeg.ts';
import { buildReview, GATES, type Gate } from '../review/pages.ts';
import { initProject } from './init.ts';
import { llmsText } from './llms.ts';
import { rehearse } from './rehearse.ts';

export const VERSION = '0.1.0';

const STEP_ALIASES: Record<string, Step[]> = {
  all: STEPS,
  cast: ['cast.sheet'],
  'cast.sheet': ['cast.sheet'],
  set: ['set.sheet', 'set.plate'],
  sets: ['set.sheet', 'set.plate'],
  'set.sheet': ['set.sheet'],
  plates: ['set.plate'],
  'set.plate': ['set.plate'],
  sheets: ['cast.sheet', 'set.sheet', 'set.plate'],
  tts: ['tts'],
  lines: ['tts'],
  layout: ['layout'],
  layouts: ['layout'],
  'set.view': ['layout', 'set.view'],
  views: ['layout', 'set.view'],
  // Plates and layouts are free local steps, set views the empty set from a layout's camera: make any missing ones
  // before the keyframes that use them.
  keyframe: ['set.plate', 'layout', 'set.view', 'keyframe'],
  keyframes: ['set.plate', 'layout', 'set.view', 'keyframe'],
  video: ['video'],
  videos: ['video'],
  music: ['music'],
};

const OPTIONS = {
  json: { type: 'boolean' },
  project: { type: 'string', short: 'C' },
  cache: { type: 'string' },
  verbose: { type: 'boolean', short: 'v' },
  quiet: { type: 'boolean', short: 'q' },
  help: { type: 'boolean', short: 'h' },
  llms: { type: 'boolean' },
  version: { type: 'boolean' },
  // generate / plan
  only: { type: 'string', multiple: true },
  takes: { type: 'string' },
  budget: { type: 'string' },
  'dry-run': { type: 'boolean' },
  estimate: { type: 'boolean' },
  'auto-pick': { type: 'boolean' },
  concurrency: { type: 'string' },
  // review
  open: { type: 'boolean' },
  portable: { type: 'boolean' },
  // rehearse
  dir: { type: 'string' },
  fresh: { type: 'boolean' },
  // ledger
  since: { type: 'string' },
  run: { type: 'string' },
  // adapters
  check: { type: 'boolean' },
  // draft
  brief: { type: 'string' },
  from: { type: 'string' },
  style: { type: 'string' },
  set: { type: 'string' },
  'cast-ids': { type: 'string' },
  target: { type: 'string' },
  force: { type: 'boolean' },
  // init
  template: { type: 'string' },
  // block
  serve: { type: 'boolean' },
  port: { type: 'string' },
} as const;

type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

function makeLogger(flags: Flags, secrets: string[]): Logger {
  const redact = (s: string) => secrets.reduce((acc, v) => (v.length >= 8 ? acc.split(v).join('[redacted]') : acc), s);
  const out = (level: string, msg: string, data?: Record<string, unknown>) => {
    if (flags.quiet && level !== 'warn') return;
    if (level === 'debug' && !flags.verbose) return;
    process.stderr.write(redact(`[reel] ${level === 'info' ? '' : level + ': '}${msg}${data ? ' ' + JSON.stringify(data) : ''}`) + '\n');
  };
  return { info: (m, d) => out('info', m, d), warn: (m, d) => out('warn', m, d), debug: (m, d) => out('debug', m, d) };
}

async function findRoot(start: string): Promise<string> {
  let dir = resolve(start);
  for (;;) {
    try {
      await stat(join(dir, 'reelwright.yaml'));
      return dir;
    } catch {
      const up = dirname(dir);
      if (up === dir) throw new ReelError('invalidInput', `no reelwright.yaml found in ${start} or any parent (run 'reel init')`);
      dir = up;
    }
  }
}

async function openEngine(flags: Flags): Promise<Engine> {
  const root = await findRoot(flags.project ?? process.cwd());
  const project = await loadProject(root);
  const registry = defaultRegistry();
  const env = process.env as Record<string, string | undefined>;
  const secrets = [...new Set(registry.list().flatMap((a) => a.requiredEnv))].map((n) => env[n]).filter((v): v is string => !!v);
  const cacheRoot = flags.cache || env.REELWRIGHT_CACHE || join(root, '.reelwright', 'cache'); // empty means unset
  return new Engine({
    project,
    store: new Store(resolve(root, cacheRoot)),
    ledger: new Ledger(join(root, '.reelwright', 'ledger.jsonl')),
    picks: await PickBook.load(root),
    registry,
    env,
    log: makeLogger(flags, secrets),
    tmpDir: join(root, '.reelwright', 'tmp'),
    probe: probeMedia,
    reelwrightVersion: VERSION,
  });
}

const num = (v: string | undefined, name: string) => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new ReelError('invalidInput', `--${name} must be a non-negative number`);
  return n;
};

function scenesArg(engine: Engine, args: string[]): string[] {
  const all = [...engine.d.project.scenes.keys()];
  if (args.length === 0) return all;
  for (const s of args) if (!engine.d.project.scenes.has(s)) throw new ReelError('invalidInput', `unknown scene '${s}' (have: ${all.join(', ') || 'none'})`);
  return args;
}

function printReport(r: GenerateReport) {
  const lines = r.outcomes.map((o) => `  ${o.status.padEnd(15)} ${o.nodeId} #${o.take}${o.usd ? `  $${o.usd.toFixed(4)}${o.provisional ? '*' : ''}` : ''}${o.error ? `  ${o.error.split('\n')[0]}` : ''}`);
  const t = r.totals;
  const head = r.dryRun ? `dry run: ${t.wouldGenerate} take(s) to generate, estimated $${t.estimatedUsd.toFixed(4)}${t.provisionalUsd ? ` (of which $${t.provisionalUsd.toFixed(4)} provisional*)` : ''}, ${t.cached} cached` : `run ${r.runId}: generated ${t.generated}, cached ${t.cached}, failed ${t.failed}, skipped by budget ${t.skippedBudget}, spent $${t.spentUsd.toFixed(4)}`;
  const blocked = r.blocked.length ? `\nwaiting for review (${r.blocked.length}):\n` + r.blocked.map((b) => `  ${b.nodeId} <- ${b.waitingOn.map((w) => `${w.nodeId} (${w.reason})`).join(', ')}`).join('\n') : '';
  return [head, ...lines].join('\n') + blocked;
}

function openFile(path: string) {
  const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open';
  spawn(opener, [path], { detached: true, stdio: 'ignore' }).unref();
}

export async function main(argv: string[]): Promise<number> {
  const { values: flags, positionals } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  const [cmd, ...rest] = positionals;
  const emit = (human: string, data: unknown) => {
    if (flags.json) process.stdout.write(JSON.stringify({ ok: true, ...(data as object) }, null, 2) + '\n');
    else if (human) process.stdout.write(human + '\n');
  };

  if (flags.version) return emit(VERSION, { version: VERSION }), 0;
  if (flags.llms || cmd === 'llms') return process.stdout.write(llmsText()), 0;
  if (flags.help || !cmd || cmd === 'help') {
    process.stdout.write(`reelwright ${VERSION}: generative cutscene pipeline\n\nUsage: reel <command> [args] [--json] [-C project-dir]\n\nCommands: init, validate, draft, plan, block, generate, review, pick, assemble, export, rehearse, status, ledger, adapters, llms\nRun 'reel llms' for the complete reference (written for agents and humans).\n`);
    return 0;
  }

  switch (cmd) {
    case 'init': {
      const dir = resolve(rest[0] ?? '.');
      const files = await initProject(dir, flags.template ?? 'minimal', !!flags.force);
      emit(`created reelwright project in ${dir}:\n${files.map((f) => '  ' + f).join('\n')}\nnext: reel validate, then reel review plan`, { dir, files });
      return 0;
    }
    case 'validate': {
      const e = await openEngine(flags);
      const p = e.d.project;
      const summary = { scenes: [...p.scenes.keys()], characters: [...p.characters.keys()], sets: [...p.sets.keys()], styles: [...p.styles.keys()] };
      emit(`valid: ${summary.scenes.length} scene(s), ${summary.characters.length} character(s), ${summary.sets.length} set(s), ${summary.styles.length} style(s)`, { valid: true, ...summary });
      return 0;
    }
    case 'draft': {
      const e = await openEngine(flags);
      const sceneId = rest[0];
      if (!sceneId) throw new ReelError('invalidInput', 'usage: reel draft <scene-id> (--brief "<text>" | --from <file>) --style <id> --cast-ids a,b [--set <id>] [--target 40]');
      const brief = flags.from ? await readFile(resolve(flags.from), 'utf8') : flags.brief;
      if (!brief) throw new ReelError('invalidInput', 'give --brief "<text>" or --from <file>');
      if (!flags.style) throw new ReelError('invalidInput', '--style is required');
      const r = await draftScene(e, {
        sceneId,
        brief,
        style: flags.style,
        ...(flags.set ? { set: flags.set } : {}),
        cast: (flags['cast-ids'] ?? '').split(',').map((s) => s.trim()).filter(Boolean),
        ...(flags.target ? { targetS: Number(flags.target) } : {}),
        force: !!flags.force,
        dryRun: !!flags['dry-run'],
      });
      emit(r.written ? `drafted ${r.file} (${r.shots} shots, ${r.lines} lines). Review it, then: reel validate && reel review plan ${sceneId}` : `would draft ${r.file}, estimated $${r.estimate.usd}`, r);
      return 0;
    }
    case 'plan': {
      const e = await openEngine(flags);
      const scenes = scenesArg(e, rest);
      const r = await e.generate({ scenes, dryRun: true });
      const states = await e.resolve(scenes);
      const nodes = [...states.values()].map((s) => ({ nodeId: s.node.id, step: s.node.step, adapter: s.adapterId, status: s.status, selected: s.selected ?? null, cachedTakes: s.takes.filter((t) => t.cached).length, wantedTakes: s.node.defaultTakes, stalePick: s.stalePick, policy: s.policy, usdPerTake: s.estimate?.usdPerTake ?? null }));
      const human = nodes.map((n) => `  ${n.status.padEnd(8)} ${n.nodeId.padEnd(38)} ${String(n.cachedTakes).padStart(2)}/${n.wantedTakes} cached ${n.selected ? '✓' : ' '} ${n.stalePick ? 'STALE PICK ' : ''}${n.policy.ok ? '' : 'REFUSED '}${n.adapter ?? ''}`).join('\n');
      emit(`${human}\n${printReport(r).split('\n')[0]}`, { nodes, estimate: r.totals });
      return 0;
    }
    case 'block': {
      if (flags.serve) {
        // The local blocking editor, until Ctrl+C. A file, or a scene and shot (its layout file, with the cast's proportions).
        let file: string;
        let prepare: ((b: Blocking) => Blocking) | undefined;
        let size = sizeFor('1280x720');
        if (rest[0] && /\.ya?ml$/i.test(rest[0])) file = resolve(rest[0]);
        else {
          const e = await openEngine(flags);
          const p = e.d.project;
          const [sceneId, shotId] = rest;
          const l = sceneId && shotId ? p.layouts.get(layoutKey(sceneId, shotId)) : undefined;
          if (!l || l.kind !== 'blocking') throw new ReelError('invalidInput', 'usage: reel block --serve <scene> <shot> (a shot with a blocking layout) | reel block --serve <file.yaml> [--port N]');
          file = l.path;
          size = sizeFor(p.config.delivery.resolution);
          prepare = (b) => {
            for (const f of b.figures) {
              const pr = f.character ? p.characters.get(f.character)?.def.proportions : undefined;
              if (pr) for (const k of ['height', 'build', 'head'] as const) if (f[k] === undefined && pr[k] !== undefined) f[k] = pr[k];
            }
            return b;
          };
        }
        const srv = await serveBlocking(file, { ...(flags.port ? { port: num(flags.port, 'port')! } : {}), ...size, ...(prepare ? { prepare } : {}) });
        emit(`blocking editor for ${file}: ${srv.url}  (Ctrl+C to stop)`, { url: srv.url, file });
        if (flags.open) openFile(srv.url);
        await new Promise<void>((ok) => process.once('SIGINT', () => void srv.close().then(ok)));
        return 0;
      }
      // Preview blocking files: shot view and plan side by side, free and offline. Not a generation step: the
      // layout node of a shot renders the shot view alone (reel generate layouts).
      const sheets: Array<{ source: string; out: string; figures: number; props: number; strip?: string; clip?: string; durationS?: number }> = [];
      const write = async (spec: Blocking, size: { width: number; height: number }, source: string, out: string) => {
        await mkdir(dirname(out), { recursive: true });
        await writeFile(out, encodePng(contactSheet(renderBlocking(spec, size.width, size.height))));
        const entry: (typeof sheets)[number] = { source, out, figures: spec.figures.length, props: spec.props.length };
        if (isMoving(spec)) {
          // A moving blocking: six frames tiled (to look at) and the clip itself (to watch), at 24 fps.
          entry.strip = out.replace(/\.png$/, '.strip.png');
          entry.clip = out.replace(/\.png$/, '.mp4');
          entry.durationS = blockingDuration(spec);
          await writeFile(entry.strip, encodePng(clipStrip(spec, size.width, size.height)));
          await writeClip(spec, size.width, size.height, 24, entry.clip, dirname(out));
        }
        sheets.push(entry);
      };
      if (rest[0] && /\.ya?ml$/i.test(rest[0])) {
        // A file: no project needed (render at the project's size if there is one, else 1280x720).
        const root = await findRoot(flags.project ?? process.cwd()).catch(() => undefined);
        const size = sizeFor(root ? ((parseYaml(await readFile(join(root, 'reelwright.yaml'), 'utf8')) as { delivery?: { resolution?: string } })?.delivery?.resolution ?? '1280x720') : '1280x720');
        for (const f of rest) {
          const r = Blocking.safeParse(parseYaml(await readFile(resolve(f), 'utf8')) ?? {});
          if (!r.success) throw new ReelError('invalidInput', `${f} is not a valid blocking file`, { issues: r.error.issues.map((i) => ({ file: f, path: i.path.join('.'), message: i.message })) });
          await write(r.data, size, f, join(root ?? dirname(resolve(f)), '.reelwright', 'blocking', `${basename(f, extname(f))}.png`));
        }
      } else {
        const e = await openEngine(flags);
        const p = e.d.project;
        const [sceneId, ...shotIds] = rest;
        if (!sceneId) throw new ReelError('invalidInput', 'usage: reel block <scene> [shot...] | reel block <file.yaml>...');
        const scene = p.scenes.get(scenesArg(e, [sceneId])[0]!)!;
        for (const shot of scene.shots) {
          if (shotIds.length && !shotIds.includes(shot.id)) continue;
          const l = p.layouts.get(layoutKey(scene.id, shot.id));
          if (l?.kind === 'blocking') await write(l.spec, sizeFor(p.config.delivery.resolution), l.path, join(p.root, '.reelwright', 'blocking', scene.id, `${shot.id}.png`));
        }
        if (!sheets.length) throw new ReelError('invalidInput', `no shot of '${scene.id}'${shotIds.length ? ` among ${shotIds.join(', ')}` : ''} has a blocking layout (shot field layout: <file>.yaml)`);
      }
      emit(`blocking (shot view at t = 0 | plan from above: camera and its field of view in red, paths in each figure's colour):\n${sheets.map((s) => `  ${s.out}${s.clip ? `\n  ${s.strip} (6 frames over ${s.durationS}s)\n  ${s.clip}` : ''}`).join('\n')}`, { sheets });
      return 0;
    }
    case 'generate': {
      const e = await openEngine(flags);
      const [stepArg, ...sceneArgs] = rest;
      const steps = STEP_ALIASES[stepArg ?? ''];
      if (!steps) throw new ReelError('invalidInput', `usage: reel generate <${Object.keys(STEP_ALIASES).join('|')}> [scene...]`);
      const scenes = scenesArg(e, sceneArgs);
      const budgetUsd = num(flags.budget, 'budget') ?? e.d.project.config.budget.perRunUsd;
      const r = await e.generate({
        scenes,
        steps,
        ...(flags.only ? { only: flags.only } : {}),
        ...(flags.takes ? { takes: num(flags.takes, 'takes')! } : {}),
        ...(budgetUsd !== undefined ? { budgetUsd } : {}),
        dryRun: !!flags['dry-run'],
        autoPick: !!flags['auto-pick'],
        concurrency: num(flags.concurrency, 'concurrency') ?? 2,
      });
      if (r.autoPicked.length) await writeLockfile(e);
      emit(printReport(r), { report: r });
      if (r.totals.failed) return ExitCode.providerFailure;
      if (r.totals.skippedBudget) return ExitCode.budgetExceeded;
      if (r.blocked.length && !r.dryRun) return ExitCode.awaitingReview;
      return 0;
    }
    case 'review': {
      const e = await openEngine(flags);
      const [gate, scene] = rest;
      if (!GATES.includes(gate as Gate)) throw new ReelError('invalidInput', `usage: reel review <${GATES.join('|')}> [scene]`);
      if (scene) scenesArg(e, [scene]);
      const r = await buildReview(e, gate as Gate, scene, { portable: !!flags.portable });
      if (flags.open) openFile(r.path);
      emit(`review page: ${r.path}${(r.summary.needsPick as string[]).length ? `\nneeds a pick: ${(r.summary.needsPick as string[]).join(', ')}` : ''}`, { path: r.path, ...r.summary });
      return 0;
    }
    case 'pick': {
      const e = await openEngine(flags);
      const [nodeId, takeArg] = rest;
      const take = Number(takeArg);
      if (!nodeId || !Number.isInteger(take) || take < 0) throw new ReelError('invalidInput', 'usage: reel pick <nodeId> <take>   e.g. reel pick briefing/keyframe:s2 1, reel pick cast:vane 0, reel pick briefing/roughcut 0');
      let key: string;
      if (nodeId.endsWith('/roughcut')) {
        const scene = nodeId.slice(0, -'/roughcut'.length);
        scenesArg(e, [scene]);
        if (take !== 0) throw new ReelError('invalidInput', 'the rough cut has a single take: 0');
        key = (await roughCut(e, scene)).key;
      } else {
        const st = [...(await e.resolve([...e.d.project.scenes.keys()])).values()].find((s) => s.node.id === nodeId);
        if (!st) throw new ReelError('invalidInput', `unknown node '${nodeId}' (see 'reel status')`);
        if (st.status !== 'ready') throw new ReelError('awaitingReview', `'${nodeId}' is waiting on: ${st.waitingOn.map((w) => `${w.nodeId} (${w.reason})`).join(', ')}`);
        const t = st.takes[take];
        if (!t?.cached) throw new ReelError('invalidInput', `take ${take} of '${nodeId}' has not been generated (cached takes: ${st.takes.filter((x) => x.cached).map((x) => x.take).join(', ') || 'none'})`);
        key = t.key;
      }
      e.d.picks.set(nodeId, take, key);
      await e.d.picks.save();
      await writeLockfile(e);
      emit(`picked ${nodeId} take ${take}`, { nodeId, take, key });
      return 0;
    }
    case 'rehearse': {
      const root = await findRoot(flags.project ?? process.cwd());
      const r = await rehearse(root, {
        scenes: rest,
        ...(flags.dir ? { dir: resolve(flags.dir) } : {}),
        fresh: !!flags.fresh,
        portable: !!flags.portable,
        ...(flags.takes ? { takes: num(flags.takes, 'takes')! } : {}),
        log: makeLogger(flags, []),
      });
      if (flags.open) openFile(r.index);
      emit(
        `offline rehearsal in ${r.dir} (placeholder media, nothing spent; your picks, lockfile, cache and ledger are untouched)\nstart here: ${r.index}\n` +
          r.scenes.map((s) => `${s.scene}: ${s.durationS}s\n  ${s.pages.join('\n  ')}\n  ${Object.values(s.exports).join('\n  ')}`).join('\n'),
        r,
      );
      return 0;
    }
    case 'assemble': {
      const e = await openEngine(flags);
      const [scene] = scenesArg(e, rest.slice(0, 1));
      if (!scene || rest.length === 0) throw new ReelError('invalidInput', 'usage: reel assemble <scene>');
      const r = await roughCut(e, scene);
      emit(`rough cut ${r.cached ? '(cached) ' : ''}${r.timeline.totalS}s: ${r.previewPath}\nreview: reel review roughcut ${scene} --open; approve: reel pick ${scene}/roughcut 0`, { key: r.key, cached: r.cached, durationS: r.timeline.totalS, preview: r.previewPath });
      return 0;
    }
    case 'export': {
      const e = await openEngine(flags);
      if (rest.length === 0) throw new ReelError('invalidInput', 'usage: reel export <scene>');
      const [scene] = scenesArg(e, rest.slice(0, 1));
      const r = await exportScene(e, scene!);
      await writeLockfile(e);
      emit(`exported to ${r.dir}:\n${Object.values(r.files).map((f) => '  ' + f).join('\n')}`, r);
      return 0;
    }
    case 'status': {
      const e = await openEngine(flags);
      const scenes = scenesArg(e, rest);
      const states = await e.resolve(scenes);
      const missing: string[] = [];
      for (const [id, p] of Object.entries(e.d.picks.all())) if (!(await e.d.store.getManifest(p.key)) && !id.endsWith('/roughcut')) missing.push(id);
      const groups = { needsPick: [] as string[], notGenerated: [] as string[], blocked: [] as string[], stale: [] as string[], done: [] as string[] };
      for (const s of states.values()) {
        if (s.stalePick) groups.stale.push(s.node.id);
        if (s.status === 'blocked') groups.blocked.push(s.node.id);
        else if (s.selected) groups.done.push(s.node.id);
        else if (s.takes.some((t) => t.cached)) groups.needsPick.push(s.node.id);
        else groups.notGenerated.push(s.node.id);
      }
      const human = Object.entries(groups).map(([k, v]) => `${k} (${v.length})${v.length ? ':\n  ' + v.join('\n  ') : ''}`).join('\n') + (missing.length ? `\npicked but missing from cache: ${missing.join(', ')}` : '');
      emit(human, { ...groups, pickedMissingFromCache: missing });
      return 0;
    }
    case 'ledger': {
      const e = await openEngine(flags);
      const s = await e.d.ledger.summary({ ...(flags.since ? { since: flags.since } : {}), ...(flags.run ? { runId: flags.run } : {}) });
      const fmt = (m: Record<string, { calls: number; usd: number }>) => Object.entries(m).map(([k, v]) => `  ${k.padEnd(36)} ${String(v.calls).padStart(4)} calls  $${v.usd.toFixed(4)}`).join('\n');
      emit(`total: ${s.calls} paid call(s), $${s.totalUsd.toFixed(4)}\nby step:\n${fmt(s.byStep)}\nby adapter:\n${fmt(s.byAdapter)}\nby scene:\n${fmt(s.byScene)}`, s);
      return 0;
    }
    case 'adapters': {
      const root = await findRoot(flags.project ?? process.cwd()).catch(() => undefined);
      const project = root ? await loadProject(root) : undefined;
      const reg = defaultRegistry();
      const list = [];
      for (const a of reg.list()) {
        const entry: Record<string, unknown> = {
          id: a.id,
          version: a.version,
          capability: a.capability,
          licence: a.licence,
          env: Object.fromEntries(a.requiredEnv.map((n) => [n, process.env[n] ? 'set' : 'missing'])),
          ...(project ? { policy: checkPolicy(project, a), selected: project.config.adapters[a.capability] === a.id } : {}),
        };
        if (flags.check && a.id === 'local/longcat-avatar-1.5' && project) {
          const w = project.config.workers.longcat?.url;
          const url = w?.startsWith('env:') ? process.env[w.slice(4)] : w;
          try {
            entry.worker = url ? { url, identity: LongCatAvatar.identity(await LongCatAvatar.health(url)) } : { error: 'workers.longcat.url not set' };
          } catch (err) {
            entry.worker = { url, error: (err as Error).message };
          }
        }
        list.push(entry);
      }
      const human = list
        .map((a) => `${a.selected ? '*' : ' '} ${String(a.id).padEnd(28)} ${String(a.capability).padEnd(13)} flags:[${(a.licence as { flags: string[] }).flags.join(',')}] terms checked ${(a.licence as { checked: string }).checked}${Object.entries(a.env as object).map(([k, v]) => ` ${k}=${v}`).join('')}${a.worker ? ` worker:${JSON.stringify(a.worker)}` : ''}`)
        .join('\n');
      emit(human + '\n(* = selected in reelwright.yaml)', { adapters: list });
      return 0;
    }
    default:
      throw new ReelError('invalidInput', `unknown command '${cmd}' (run 'reel help')`);
  }
}

const isMain = import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith('/reel') || process.argv[1]?.endsWith('/reelwright') || process.argv[1]?.endsWith('main.js');
if (isMain) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      const json = process.argv.includes('--json');
      if (err instanceof ReelError) {
        if (json) process.stdout.write(JSON.stringify({ ok: false, error: { code: err.code, exitCode: err.exitCode, message: err.message, issues: err.issues, details: err.details } }, null, 2) + '\n');
        else process.stderr.write(`error: ${err.message}\n${err.issues.map((i) => `  ${i.file ?? ''}${i.path ? `:${i.path}` : ''} ${i.message}`).join('\n')}${err.issues.length ? '\n' : ''}`);
        process.exit(err.exitCode);
      }
      const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
      if (json) process.stdout.write(JSON.stringify({ ok: false, error: { code: 'error', exitCode: 1, message: msg } }) + '\n');
      else process.stderr.write(`error: ${msg}\n`);
      process.exit(1);
    },
  );
}
