import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { AdapterRegistry, AnyAdapter, InputFile, Logger, AdapterRequest, AdapterResult } from './adapter.ts';
import { ReelError, policy } from './errors.ts';
import { buildGraph, type NodeDef, type ResolvedDep, type RequestSansSeed, type Step } from './graph.ts';
import { hashCanonical, seedFromHex } from './hash.ts';
import { Budget, Ledger, round } from './ledger.ts';
import type { PickBook } from './picks.ts';
import type { Project } from './project.ts';
import type { AssetManifest, BlobRef, Store } from './store.ts';

export interface Probe {
  (path: string, mime: string): Promise<{ durationS?: number; width?: number; height?: number }>;
}

export interface EngineDeps {
  project: Project;
  store: Store;
  ledger: Ledger;
  picks: PickBook;
  registry: AdapterRegistry;
  env: Record<string, string | undefined>;
  log: Logger;
  tmpDir: string;
  probe?: Probe;
  reelwrightVersion: string;
  now?: () => Date;
}

export interface TakeState {
  take: number;
  key: string;
  cached: boolean;
}

export type WaitReason = 'not-generated' | 'needs-pick' | 'blocked';

export interface NodeState {
  node: NodeDef;
  adapterId?: string;
  status: 'ready' | 'blocked';
  waitingOn: Array<{ nodeId: string; reason: WaitReason }>;
  /** Present when status is ready: keys for takes 0..n-1 (n = configured takes, extended to cover cached extras and the pick). */
  takes: TakeState[];
  /** The take whose asset feeds downstream nodes, if any. */
  selected?: { take: number; key: string; source: 'pick' | 'single-take' | 'auto-pick' };
  /** True if picks.yaml has an entry for this node that no longer matches current inputs. */
  stalePick: boolean;
  estimate?: { usdPerTake: number; basis: string; provisional: boolean };
  policy: { ok: boolean; reason?: string; override?: boolean };
}

export interface ResolveOptions {
  /** Number of takes wanted; applies to `targets` only when given, else to every node. */
  takes?: number;
  targets?: Set<string>;
  /** Treat take 0 as picked for any node without a valid pick (recorded by generate). */
  autoPick?: boolean;
}

/** Inputs are hashed by role, sha256 and mime only, never by path. */
export function hashableRequest(req: unknown): unknown {
  if (Array.isArray(req)) return req.map(hashableRequest);
  if (req && typeof req === 'object') {
    const o = req as Record<string, unknown>;
    if (typeof o.sha256 === 'string' && 'path' in o && 'role' in o) return { role: o.role, sha256: o.sha256, mime: o.mime };
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, hashableRequest(v)]));
  }
  return req;
}

export function assetKey(node: NodeDef, adapter: Pick<AnyAdapter, 'id' | 'version'>, req: RequestSansSeed, take: number, options: Record<string, unknown> = {}): string {
  // Operational options (polling, timeouts) do not change outputs and are excluded from keys.
  const { pollMs: _p, timeoutMs: _t, ...keyed } = options;
  return hashCanonical({
    schema: 'reelwright/key@1',
    step: node.step,
    adapter: { id: adapter.id, version: adapter.version, options: keyed },
    template: node.template,
    request: hashableRequest(req),
    consents: [...node.consents].sort(),
    take,
  });
}

export function checkPolicy(project: Project, adapter: AnyAdapter): NodeState['policy'] {
  const flags = adapter.licence.flags;
  if (project.config.licencePolicy === 'permissive' || flags.length === 0) return { ok: true };
  if (project.config.overrides.allowAdapters.includes(adapter.id)) return { ok: true, override: true };
  return { ok: false, reason: `adapter '${adapter.id}' has licence flags [${flags.join(', ')}] and licencePolicy is 'clean' (ADR 0002); add it to overrides.allowAdapters to accept` };
}

export interface TakeOutcome {
  nodeId: string;
  take: number;
  key: string;
  status: 'cached' | 'generated' | 'would-generate' | 'skipped-budget' | 'failed';
  usd: number;
  provisional?: boolean;
  error?: string;
}

export interface GenerateOptions extends ResolveOptions {
  scenes: string[];
  steps?: Step[];
  /** Restrict to these node ids or shot ids. */
  only?: string[];
  dryRun?: boolean;
  budgetUsd?: number;
  concurrency?: number;
  runId?: string;
}

export interface GenerateReport {
  runId: string;
  dryRun: boolean;
  outcomes: TakeOutcome[];
  blocked: Array<{ nodeId: string; waitingOn: NodeState['waitingOn'] }>;
  totals: { cached: number; generated: number; wouldGenerate: number; skippedBudget: number; failed: number; estimatedUsd: number; spentUsd: number; provisionalUsd: number };
  autoPicked: string[];
}

export class Engine {
  readonly d: EngineDeps;
  constructor(deps: EngineDeps) {
    this.d = deps;
  }

  adapterFor(node: NodeDef): AnyAdapter | undefined {
    const id = node.adapter ?? this.d.project.config.adapters[node.capability];
    return id ? this.d.registry.get(id) : undefined;
  }

  graph(scenes: string[]): NodeDef[] {
    return buildGraph(this.d.project, scenes);
  }

  #resolvedDep(nodeId: string, m: AssetManifest): ResolvedDep {
    const o = m.outputs[0]!;
    const file: InputFile = { role: o.role ?? 'output', path: this.d.store.blobPath(o), sha256: o.sha256, mime: o.mime };
    const outputs = m.outputs.map((b): InputFile => ({ role: b.role ?? 'output', path: this.d.store.blobPath(b), sha256: b.sha256, mime: b.mime }));
    return { nodeId, key: m.key, manifest: m, file, outputs, ...(m.media?.durationS !== undefined ? { durationS: m.media.durationS } : {}) };
  }

  /** Resolve every node against cache and picks, without generating anything. */
  async resolve(scenes: string[], opts: ResolveOptions = {}, extraAutoPick?: Set<string>): Promise<Map<string, NodeState>> {
    const states = new Map<string, NodeState>();
    const selectedDeps = new Map<string, ResolvedDep>();
    for (const node of this.graph(scenes)) {
      const adapter = this.adapterFor(node);
      const st: NodeState = { node, status: 'blocked', waitingOn: [], takes: [], stalePick: false, policy: { ok: false, reason: `no adapter configured for capability '${node.capability}'` } };
      if (adapter) {
        st.adapterId = adapter.id;
        st.policy = checkPolicy(this.d.project, adapter);
      }
      states.set(node.id, st);

      const deps = new Map<string, ResolvedDep>();
      for (const depId of node.deps) {
        const r = selectedDeps.get(depId);
        if (r) deps.set(depId, r);
        else {
          const ds = states.get(depId)!;
          st.waitingOn.push({ nodeId: depId, reason: ds.status === 'blocked' ? 'blocked' : ds.takes.some((t) => t.cached) ? 'needs-pick' : 'not-generated' });
        }
      }
      if (!adapter) continue;
      if (st.waitingOn.length > 0) {
        const est = adapter.estimate({ ...node.placeholder(), seed: 0 } as never);
        st.estimate = { usdPerTake: est.usd, basis: est.basis, provisional: true };
        continue;
      }

      st.status = 'ready';
      const req = node.build(deps);
      const est = adapter.estimate({ ...req, seed: 0 } as never);
      st.estimate = { usdPerTake: est.usd, basis: est.basis, provisional: false };
      const pick = this.d.picks.get(node.id);
      const wanted = opts.takes !== undefined && (!opts.targets || opts.targets.has(node.id)) ? opts.takes : node.defaultTakes;
      const n = Math.max(wanted, pick ? pick.take + 1 : 0);
      for (let t = 0; ; t++) {
        const key = assetKey(node, adapter, req, t, this.d.project.config.adapterOptions[adapter.id]);
        const cached = !!(await this.d.store.getManifest(key));
        if (t >= n && !cached) break;
        st.takes.push({ take: t, key, cached });
      }
      if (pick) {
        const match = st.takes[pick.take];
        if (match && match.key === pick.key && match.cached) st.selected = { take: pick.take, key: pick.key, source: 'pick' };
        else st.stalePick = true;
      }
      if (!st.selected && st.takes[0]?.cached) {
        if (node.defaultTakes === 1) st.selected = { take: 0, key: st.takes[0].key, source: 'single-take' };
        else if (opts.autoPick || extraAutoPick?.has(node.id)) st.selected = { take: 0, key: st.takes[0].key, source: 'auto-pick' };
      }
      if (st.selected) {
        const m = (await this.d.store.getManifest(st.selected.key))!;
        selectedDeps.set(node.id, this.#resolvedDep(node.id, m));
      }
    }
    return states;
  }

  /** Generate missing takes for the selected nodes, level by level, within budget. */
  async generate(opts: GenerateOptions): Promise<GenerateReport> {
    const runId = opts.runId ?? `run-${(this.d.now?.() ?? new Date()).toISOString().replace(/[:.]/g, '-')}`;
    const graph = this.graph(opts.scenes);
    const isTarget = (n: NodeDef) =>
      (!opts.steps || opts.steps.includes(n.step)) && (!opts.only || opts.only.some((o) => o === n.id || o === n.shot || (n.scene && o === `${n.scene}/${n.shot}`)));
    const targets = graph.filter(isTarget);
    const targetIds = new Set(targets.map((n) => n.id));
    const ropts: ResolveOptions = { ...opts, targets: targetIds };

    // Pre-flight: policy and secrets for every target, before spending anything.
    const missingEnv = new Set<string>();
    for (const n of targets) {
      const a = this.adapterFor(n);
      if (!a) throw new ReelError('invalidInput', `no adapter configured for capability '${n.capability}' (reelwright.yaml adapters)`);
      const pol = checkPolicy(this.d.project, a);
      if (!pol.ok) throw policy(pol.reason!, { nodeId: n.id, adapter: a.id });
      if (!opts.dryRun) for (const e of a.requiredEnv) if (!this.d.env[e]) missingEnv.add(e);
    }
    if (missingEnv.size) throw new ReelError('invalidInput', `missing environment variable(s): ${[...missingEnv].join(', ')}`);

    const budget = new Budget(opts.budgetUsd);
    const outcomes: TakeOutcome[] = [];
    const autoPicked: string[] = [];
    const wouldExist = new Set<string>(); // dry-run: node ids that would have a take 0
    const depth = new Map<string, number>();
    for (const n of graph) depth.set(n.id, Math.max(0, ...n.deps.map((d) => (depth.get(d) ?? 0) + 1)));
    const maxDepth = Math.max(0, ...depth.values());
    const handled = new Set<string>();

    for (let level = 0; level <= maxDepth; level++) {
      const states = await this.resolve(opts.scenes, ropts, new Set(autoPicked));
      const jobs: Array<() => Promise<void>> = [];
      for (const n of targets) {
        if (depth.get(n.id) !== level || handled.has(n.id)) continue;
        handled.add(n.id);
        const st = states.get(n.id)!;
        const adapter = this.adapterFor(n)!;
        const want = opts.takes ?? n.defaultTakes;
        if (st.status === 'blocked') {
          // Dry run: estimate provisionally if every missing input would be produced by this run or only awaits a pick.
          const dryRunnable = opts.dryRun && st.waitingOn.every((w) => wouldExist.has(w.nodeId) || w.reason === 'needs-pick');
          if (dryRunnable) {
            wouldExist.add(n.id);
            for (let t = 0; t < want; t++) outcomes.push({ nodeId: n.id, take: t, key: '(pending inputs)', status: 'would-generate', usd: st.estimate!.usdPerTake, provisional: true });
          }
          continue;
        }
        const req = n.build(await this.#depsFor(states, n));
        for (const t of st.takes.slice(0, Math.max(want, 0))) {
          if (t.cached) {
            outcomes.push({ nodeId: n.id, take: t.take, key: t.key, status: 'cached', usd: 0 });
            continue;
          }
          const est = adapter.estimate({ ...req, seed: seedFromHex(t.key) } as never);
          if (opts.dryRun) {
            wouldExist.add(n.id);
            outcomes.push({ nodeId: n.id, take: t.take, key: t.key, status: 'would-generate', usd: est.usd });
            continue;
          }
          if (!budget.reserve(est.usd)) {
            outcomes.push({ nodeId: n.id, take: t.take, key: t.key, status: 'skipped-budget', usd: est.usd });
            continue;
          }
          jobs.push(async () => {
            try {
              const actual = await this.#runTake(n, adapter, req, t.take, t.key, est, runId);
              budget.commit(est.usd, actual);
              outcomes.push({ nodeId: n.id, take: t.take, key: t.key, status: 'generated', usd: actual });
            } catch (e) {
              budget.release(est.usd);
              this.d.log.warn(`take failed: ${n.id} #${t.take}`, { error: (e as Error).message });
              outcomes.push({ nodeId: n.id, take: t.take, key: t.key, status: 'failed', usd: 0, error: (e as Error).message });
            }
          });
        }
      }
      await pool(jobs, opts.concurrency ?? 2);
      if (opts.autoPick && !opts.dryRun) {
        const after = await this.resolve(opts.scenes, { ...ropts, autoPick: false });
        for (const n of targets) {
          if (depth.get(n.id) !== level) continue;
          const st = after.get(n.id)!;
          if (st.status === 'ready' && !st.selected && st.takes[0]?.cached) {
            this.d.picks.set(n.id, 0, st.takes[0].key);
            autoPicked.push(n.id);
          }
        }
        if (autoPicked.length) await this.d.picks.save();
      }
    }

    const final = await this.resolve(opts.scenes, ropts);
    const blocked = targets.filter((n) => final.get(n.id)!.status === 'blocked').map((n) => ({ nodeId: n.id, waitingOn: final.get(n.id)!.waitingOn }));
    const sum = (s: TakeOutcome['status'], f?: (o: TakeOutcome) => boolean) => outcomes.filter((o) => o.status === s && (!f || f(o)));
    return {
      runId,
      dryRun: !!opts.dryRun,
      outcomes,
      blocked: opts.dryRun ? blocked.filter((b) => !wouldExist.has(b.nodeId)) : blocked,
      autoPicked,
      totals: {
        cached: sum('cached').length,
        generated: sum('generated').length,
        wouldGenerate: sum('would-generate').length,
        skippedBudget: sum('skipped-budget').length,
        failed: sum('failed').length,
        estimatedUsd: round(sum('would-generate').reduce((s, o) => s + o.usd, 0) + sum('generated').reduce((s, o) => s + o.usd, 0)),
        spentUsd: budget.spentUsd,
        provisionalUsd: round(sum('would-generate', (o) => !!o.provisional).reduce((s, o) => s + o.usd, 0)),
      },
    };
  }

  async #depsFor(states: Map<string, NodeState>, n: NodeDef): Promise<Map<string, ResolvedDep>> {
    const deps = new Map<string, ResolvedDep>();
    for (const d of n.deps) {
      const sel = states.get(d)!.selected!;
      deps.set(d, this.#resolvedDep(d, (await this.d.store.getManifest(sel.key))!));
    }
    return deps;
  }

  async #runTake(n: NodeDef, adapter: AnyAdapter, reqSansSeed: RequestSansSeed, take: number, key: string, est: { usd: number; basis: string }, runId: string): Promise<number> {
    const seed = seedFromHex(key);
    const req = { ...reqSansSeed, seed } as AdapterRequest;
    const tmpDir = join(this.d.tmpDir, key.slice(0, 16));
    await mkdir(tmpDir, { recursive: true });
    const started = Date.now();
    const env = this.d.env;
    this.d.log.info(`generating ${n.id} take ${take} with ${adapter.id}`, { estimateUsd: est.usd });
    const res: AdapterResult = await adapter.run(req as never, {
      signal: new AbortController().signal,
      secret: (name) => {
        const v = env[name];
        if (!v) throw new ReelError('invalidInput', `missing environment variable ${name}`);
        return v;
      },
      log: this.d.log,
      tmpDir,
      job: this.d.store.journal(key),
      memo: this.d.store.memo(),
      options: this.d.project.config.adapterOptions[adapter.id] ?? {},
      workers: Object.fromEntries(Object.entries(this.d.project.config.workers).map(([k, w]) => [k, w.url.startsWith('env:') ? (env[w.url.slice(4)] ?? '') : w.url])),
    });
    if (!res.files.length) throw new ReelError('providerFailure', `${adapter.id} returned no files`);
    const outputs: BlobRef[] = [];
    for (const f of res.files) outputs.push(await this.d.store.putBytes(f.bytes, f.ext, f.mime, f.role ?? 'output'));
    let media: Record<string, number> | undefined = res.media;
    if (!media && this.d.probe) {
      const o = outputs[0]!;
      if (/^(audio|video|image)\//.test(o.mime)) {
        const m = await this.d.probe(this.d.store.blobPath(o), o.mime);
        media = Object.fromEntries(Object.entries(m).filter(([, v]) => v !== undefined)) as Record<string, number>;
      }
    }
    const actual = res.actualUsd ?? est.usd;
    const pol = checkPolicy(this.d.project, adapter);
    const manifest: AssetManifest = {
      schema: 'reelwright/asset@1',
      key,
      nodeId: n.id,
      step: n.step,
      ...(n.scene ? { scene: n.scene } : {}),
      take,
      adapter: { id: adapter.id, version: adapter.version, ...(res.model ? { model: res.model } : {}), ...(res.modelVersion ? { modelVersion: res.modelVersion } : {}) },
      promptTemplate: n.template,
      request: hashableRequest(req),
      outputs,
      ...(media ? { media } : {}),
      cost: { estimatedUsd: est.usd, actualUsd: actual, basis: est.basis },
      licence: adapter.licence,
      ...(pol.override ? { licenceOverride: true } : {}),
      ...(n.consents.length ? { consents: n.consents } : {}),
      provider: { ...(res.providerRequestId ? { requestId: res.providerRequestId } : {}), ...(res.voiceId ? { voiceId: res.voiceId } : {}), latencyMs: Date.now() - started },
      ...(res.text ? { text: res.text } : {}),
      createdAt: (this.d.now?.() ?? new Date()).toISOString(),
      reelwrightVersion: this.d.reelwrightVersion,
    };
    await this.d.store.putManifest(manifest);
    await this.d.store.journal(key).clear();
    if (actual > 0) {
      await this.d.ledger.append({
        at: manifest.createdAt,
        runId,
        key,
        nodeId: n.id,
        step: n.step,
        ...(n.scene ? { scene: n.scene } : {}),
        adapter: adapter.id,
        estimatedUsd: est.usd,
        actualUsd: actual,
      });
    }
    return actual;
  }
}

async function pool(jobs: Array<() => Promise<void>>, size: number): Promise<void> {
  let i = 0;
  const worker = async () => {
    while (i < jobs.length) await jobs[i++]!();
  };
  await Promise.all(Array.from({ length: Math.min(size, jobs.length) }, worker));
}
