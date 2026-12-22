import { readFile } from 'node:fs/promises';
import type { Adapter, AdapterResult, CostEstimate, InputFile, RequestFor, RunContext } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';
import { publishOnGitHub } from './github-host.ts';

const BASE = 'https://ark.ap-southeast.bytepluses.com/api/v3';
const ENV = 'ARK_API_KEY';
const SIZES = { '480p': [864, 496], '720p': [1280, 720], '1080p': [1920, 1080] } as const;
/**
 * BytePlus bills video by tokens: (input video s + output s) x width x height x 24 / 1024. Listed USD 0.0047 to
 * 0.0117 per 1,000 tokens (console, 2026-11-23); the account was charged about 0.0129 (conquest-cutscenes, two 4 s
 * clips), so estimates use that.
 */
const USD_PER_KTOK = 0.0129;

/**
 * RESTRICTED TIER. Dreamina Seedance 2.5 on BytePlus ModelArk, for motion shots. With a motion reference clip
 * (a moving blocking, ADR 0012) it runs as an omni reference task: the keyframe and character sheets are reference
 * images, the clip a reference video whose camera and movement the model follows. The clip must be reachable by
 * URL, so it is published in a public GitHub repository (adapter option `mediaRepo`, 'owner/name'). Without a clip
 * it animates the keyframe as the first frame. The research (docs/research/models-2026-10-29.md) flags its terms
 * (refuses uploads of real faces; terms not verified), so it needs overrides.allowAdapters.
 * Options: mediaRepo, resolution ('720p' default, '480p', '1080p'), audio (default true), model.
 */
export class Seedance25 implements Adapter<'video.motion'> {
  readonly id = 'byteplus/seedance-2.5';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly licence = { termsUrl: 'https://docs.byteplus.com/en/docs/legal/docs-terms-of-service', checked: '2026-11-26', outputOwnership: 'unclear' as const, flags: ['unverified' as const] };
  readonly requiredEnv = [ENV];
  limits() {
    return { maxDurationS: 30 };
  }
  static durationS(req: { durationS: number }) {
    return Math.min(30, Math.max(4, Math.ceil(req.durationS)));
  }
  estimate(req: RequestFor<'video.motion'>): CostEstimate {
    const [w, h] = SIZES['720p'];
    const s = Seedance25.durationS(req) + (req.motionReference ? Seedance25.durationS(req) : 0);
    const tokens = (s * w * h * 24) / 1024;
    return { usd: Math.round((tokens / 1000) * USD_PER_KTOK * 1000) / 1000, basis: `${s}s of 720p video (output${req.motionReference ? ' + reference clip' : ''}) at USD ${USD_PER_KTOK}/1k tokens` };
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    const resolution = String(ctx.options.resolution ?? '720p') as keyof typeof SIZES;
    if (!SIZES[resolution]) throw new ReelError('invalidInput', `${this.id} resolution must be 480p, 720p or 1080p`);
    const model = String(ctx.options.model ?? 'dreamina-seedance-2-5-260628');
    const duration = Seedance25.durationS(req);
    const image = async (f: InputFile) => `data:${f.mime};base64,${(await readFile(f.path)).toString('base64')}`;
    const content: unknown[] = [];
    let guide: string;
    if (req.motionReference) {
      const repo = ctx.options.mediaRepo;
      if (typeof repo !== 'string') throw new ReelError('invalidInput', `${this.id} needs adapterOptions['${this.id}'].mediaRepo ('owner/name', a public GitHub repository) to pass a motion reference clip`);
      const url = await publishOnGitHub(ctx, req.motionReference, repo);
      const imgs = [...(req.firstFrame ? [req.firstFrame] : []), ...req.references];
      for (const f of imgs) content.push({ type: 'image_url', image_url: { url: await image(f) }, role: 'reference_image' });
      content.push({ type: 'video_url', video_url: { url }, role: 'reference_video' });
      guide = [
        req.firstFrame ? '@Image1 is the opening frame of the shot: start on exactly this picture and keep its look, characters, costumes, set and light for the whole clip.' : '',
        req.references.length ? `${req.references.map((_, i) => `@Image${i + (req.firstFrame ? 2 : 1)}`).join(', ')} ${req.references.length > 1 ? 'are' : 'is'} model sheets of the characters: keep them identical.` : '',
        '@Video1 is a rough grey 3D blocking of this shot: follow its camera and the movement, path and timing of its mannequins exactly. Never show mannequins, grey blocks, a grid floor or a plain backdrop.',
      ].join(' ');
    } else {
      if (!req.firstFrame) throw new ReelError('invalidInput', `${this.id} needs a keyframe or a motion reference clip`);
      content.push({ type: 'image_url', image_url: { url: await image(req.firstFrame) }, role: 'first_frame' });
      guide = 'Animate this first frame and keep its exact look for the whole clip.';
    }
    const body = {
      model,
      content: [{ type: 'text', text: `${req.prompt}\n${guide}\nOne continuous shot, no cuts, no text, no subtitles.` }, ...content],
      duration,
      resolution,
      ...(req.motionReference ? { ratio: req.aspect } : {}),
      generate_audio: ctx.options.audio !== false,
      watermark: false,
      seed: req.seed % 2147483647,
    };
    const key = ctx.secret(ENV);
    const api = async (path: string, init: RequestInit = {}) => {
      const r = await fetch(`${BASE}${path}`, { ...init, signal: ctx.signal, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` } });
      const j = (await r.json()) as Record<string, unknown>;
      if (!r.ok) throw new ReelError(r.status >= 500 ? 'providerFailure' : 'invalidInput', `${this.id}: ${r.status} ${JSON.stringify(j.error ?? j).slice(0, 500)}`);
      return j;
    };
    let id = await ctx.job.get();
    if (!id) {
      const created = await api('/contents/generations/tasks', { method: 'POST', body: JSON.stringify(body) });
      id = String(created.id);
      await ctx.job.set(id);
      ctx.log.info(`${this.id} task ${id}`);
    }
    const t0 = Date.now();
    let task: Record<string, any>;
    for (;;) {
      await new Promise((r) => setTimeout(r, Number(ctx.options.pollMs ?? 10000)));
      task = await api(`/contents/generations/tasks/${id}`);
      if (['succeeded', 'failed', 'cancelled', 'expired'].includes(task.status)) break;
      if (Date.now() - t0 > Number(ctx.options.timeoutMs ?? 20 * 60 * 1000)) throw new ReelError('providerFailure', `${this.id} task ${id} still ${task.status}; re-run to keep waiting`);
    }
    await ctx.job.clear();
    if (task.status !== 'succeeded') throw new ReelError('providerFailure', `${this.id} task ${id} ${task.status}: ${JSON.stringify(task.error ?? {}).slice(0, 500)}`);
    const v = await fetch(task.content.video_url, { signal: ctx.signal });
    if (!v.ok) throw new ReelError('providerFailure', `${this.id}: cannot download the result (${v.status})`);
    const tokens = Number(task.usage?.total_tokens ?? task.usage?.completion_tokens ?? 0);
    return {
      files: [{ bytes: new Uint8Array(await v.arrayBuffer()), ext: 'mp4', mime: 'video/mp4' }],
      model: String(task.model ?? model),
      providerRequestId: id,
      ...(tokens ? { actualUsd: Math.round((tokens / 1000) * USD_PER_KTOK * 10000) / 10000 } : {}),
    };
  }
}
