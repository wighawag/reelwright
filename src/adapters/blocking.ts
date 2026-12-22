import type { Adapter, AdapterResult, CostEstimate, RequestFor, RunContext } from '../core/adapter.ts';
import { BLOCKING_ADAPTER } from '../core/graph.ts';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { encodePng } from '../blocking/raster.ts';
import { writeClip } from '../blocking/clip.ts';
import { Blocking } from '../blocking/schema.ts';
import { BLOCKING_RENDERER_VERSION, renderBlocking } from '../blocking/render.ts';

/**
 * A shot's blocking file rendered into its layout frame: grey floor, coloured mannequins, grey blocks for set pieces,
 * through the shot camera (ADR 0011). Pure TypeScript, deterministic, free; the keyframe gets it as its layout
 * reference.
 */
export class BlockingRender implements Adapter<'blocking'> {
  readonly id = BLOCKING_ADAPTER;
  readonly version = BLOCKING_RENDERER_VERSION;
  readonly capability = 'blocking' as const;
  readonly licence = { termsUrl: 'https://www.gnu.org/licenses/agpl-3.0.html', checked: '2026-11-26', outputOwnership: 'user' as const, flags: [] };
  readonly requiredEnv: string[] = [];
  limits() {
    return {};
  }
  estimate(_req: RequestFor<'blocking'>): CostEstimate {
    return { usd: 0, basis: 'local blocking render' };
  }
  async run(request: RequestFor<'blocking'>, ctx: RunContext): Promise<AdapterResult> {
    // The request carries the keyed form (keySpec: defaults left out); parse it back to the full form.
    const req = { ...request, spec: Blocking.parse(request.spec) };
    if (req.clip) {
      const out = join(ctx.tmpDir, 'motion-reference.mp4');
      const spec = { ...req.spec, duration: req.clip.durationS };
      const frames = await writeClip(spec, req.width, req.height, req.clip.fps, out, ctx.tmpDir, undefined, req.clip.depth ? { near: 0.5, far: 30 } : undefined);
      ctx.log.info(`blocking clip ${req.width}x${req.height}, ${frames} frames at ${req.clip.fps} fps`);
      return { files: [{ bytes: new Uint8Array(await readFile(out)), ext: 'mp4', mime: 'video/mp4' }], model: `reelwright-blocking-${BLOCKING_RENDERER_VERSION}`, media: { width: req.width, height: req.height, durationS: (frames - 1) / req.clip.fps } };
    }
    const r = renderBlocking(req.spec, req.width, req.height, { t: req.t ?? 0 });
    ctx.log.info(`blocking render ${req.width}x${req.height}${req.t ? ` at ${req.t}s` : ''}, ${req.spec.figures.length} figure(s), ${req.spec.props.length} prop(s)`);
    return { files: [{ bytes: encodePng(r.shot), ext: 'png', mime: 'image/png' }], model: `reelwright-blocking-${BLOCKING_RENDERER_VERSION}`, media: { width: req.width, height: req.height } };
  }
}
