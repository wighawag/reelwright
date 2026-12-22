import { readFile } from 'node:fs/promises';
import { extname } from 'node:path';
import type { Adapter, AdapterResult, CostEstimate, RequestFor, RunContext } from '../../core/adapter.ts';
import { firstFrameOf } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';

interface Health {
  model: string;
  weights: string;
  longcat_ref: string;
  /** Worker build (image flavour and revision, e.g. 'rocm-2'); absent on the first ROCm build. */
  build?: string;
  busy: string | null;
  queued: number;
}

/**
 * Talking-head video from one image and one audio line, via a LongCat-Video-Avatar 1.5
 * worker container (workers/longcat-avatar). MIT-licensed weights; runs on our own GPU.
 *
 * Pin the worker in reelwright.yaml so a weight or code change produces new asset keys:
 *   adapterOptions: { local/longcat-avatar-1.5: { workerIdentity: "LongCat-Video-Avatar-1.5@<weights>@<ref>" } }
 * (`reel adapters --check` prints the current identity.)
 */
export class LongCatAvatar implements Adapter<'video.talking'> {
  readonly id = 'local/longcat-avatar-1.5';
  readonly version = '1';
  readonly capability = 'video.talking' as const;
  readonly licence = {
    termsUrl: 'https://huggingface.co/meituan-longcat/LongCat-Video-Avatar-1.5',
    checked: '2026-10-29',
    outputOwnership: 'user' as const,
    flags: [],
    note: 'MIT licence (weights and code); runs locally.',
  };
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxDurationS: 60 };
  }
  estimate(_req: RequestFor<'video.talking'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }

  static async health(base: string, signal?: AbortSignal): Promise<Health> {
    const res = await fetch(`${base}/health`, signal ? { signal } : {});
    if (!res.ok) throw new ReelError('providerFailure', `worker health check failed: HTTP ${res.status}`);
    return (await res.json()) as Health;
  }

  static identity(h: Health): string {
    return `${h.model}@${h.weights}@${h.longcat_ref.slice(0, 12)}${h.build ? `@${h.build}` : ''}`;
  }

  async run(req: RequestFor<'video.talking'>, ctx: RunContext): Promise<AdapterResult> {
    const base = (ctx.workers.longcat ?? '').replace(/\/$/, '');
    if (!base) throw new ReelError('invalidInput', "no worker URL: set workers.longcat.url in reelwright.yaml (e.g. 'http://shyrka.local:7860' or 'env:REELWRIGHT_WORKER_LONGCAT')");
    let health: Health;
    try {
      health = await LongCatAvatar.health(base, ctx.signal);
    } catch (e) {
      throw new ReelError('providerFailure', `LongCat worker at ${base} is not reachable: ${(e as Error).message}`);
    }
    const identity = LongCatAvatar.identity(health);
    const pinned = ctx.options.workerIdentity;
    if (typeof pinned === 'string' && pinned !== identity)
      throw new ReelError('policyRefusal', `LongCat worker identity changed: pinned '${pinned}', worker reports '${identity}'. Update adapterOptions to accept the new model (this creates new asset keys).`);
    if (typeof pinned !== 'string') ctx.log.warn(`LongCat worker identity is not pinned; pin it with adapterOptions.workerIdentity: "${identity}"`);

    let jobId = await ctx.job.get();
    if (jobId) ctx.log.info(`resuming LongCat job ${jobId}`);
    else {
      // adapterOptions.resolution ('480p' | '720p') overrides the delivery resolution: 480p is about 4x faster
      // on Strix Halo and is upscaled at assembly. It is an output-affecting option, so it is part of the asset key.
      const resolution = ctx.options.resolution ?? req.resolution;
      if (resolution !== '480p' && resolution !== '720p') throw new ReelError('invalidInput', `LongCat resolution must be 480p or 720p, got '${String(resolution)}'`);
      const body = {
        prompt: req.prompt,
        resolution,
        seed: req.seed,
        image_ext: extname(firstFrameOf(req, this.id).path).slice(1) || 'png',
        audio_ext: extname(req.audio.path).slice(1) || 'wav',
        image_b64: (await readFile(firstFrameOf(req, this.id).path)).toString('base64'),
        audio_b64: (await readFile(req.audio.path)).toString('base64'),
      };
      const res = await fetch(`${base}/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ctx.signal });
      if (!res.ok) throw new ReelError('providerFailure', `LongCat worker rejected job: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
      jobId = ((await res.json()) as { id: string }).id;
      await ctx.job.set(jobId);
    }
    const started = Date.now();
    const timeoutMs = Number(ctx.options.timeoutMs ?? 4 * 3600_000);
    for (;;) {
      const s = (await (await fetch(`${base}/jobs/${jobId}`, { signal: ctx.signal })).json()) as { status: string; error?: string; log_tail?: string; elapsed_s?: number };
      if (s.status === 'done') {
        const v = await fetch(`${base}/jobs/${jobId}/output`, { signal: ctx.signal });
        if (!v.ok) throw new ReelError('providerFailure', `could not download LongCat output: HTTP ${v.status}`);
        ctx.log.info(`LongCat job ${jobId} done in ${s.elapsed_s}s`);
        return { files: [{ bytes: new Uint8Array(await v.arrayBuffer()), ext: 'mp4', mime: 'video/mp4' }], model: identity, providerRequestId: jobId };
      }
      if (s.status === 'failed' || s.status === 'unknown') {
        await ctx.job.clear();
        throw new ReelError('providerFailure', `LongCat job ${jobId} ${s.status}: ${s.error ?? ''}\n${(s.log_tail ?? '').split('\n').slice(-8).join('\n')}`);
      }
      if (Date.now() - started > timeoutMs) throw new ReelError('providerFailure', `LongCat job ${jobId} still ${s.status} after timeout; re-run to resume`);
      await new Promise((r) => setTimeout(r, Number(ctx.options.pollMs ?? 10_000)));
    }
  }
}
