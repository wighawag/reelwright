import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Adapter, AdapterResult, CostEstimate, RequestFor, RunContext } from '../core/adapter.ts';
import { ReelError } from '../core/errors.ts';
import { SET_PLATE_ADAPTER } from '../core/graph.ts';
import { ffmpeg, probe } from '../media/ffmpeg.ts';

/** The crop rectangle in pixels: fractions of the image, snapped to even numbers and kept inside the image. */
export function plateRect(rect: { x: number; y: number; w: number; h: number }, width: number, height: number): { x: number; y: number; w: number; h: number } {
  const even = (v: number) => Math.max(0, Math.round(v / 2) * 2);
  const x = Math.min(even(rect.x * width), width - 2);
  const y = Math.min(even(rect.y * height), height - 2);
  const w = Math.max(2, Math.min(even(rect.w * width), width - x));
  const h = Math.max(2, Math.min(even(rect.h * height), height - y));
  return { x, y, w, h };
}

/**
 * A set plate: a rectangle of the picked set sheet (set `plates`), used as the set reference of the shots that name
 * it. Cut locally with ffmpeg, at the sheet's own resolution (no rescale), so it is free and deterministic.
 */
export class SetPlate implements Adapter<'crop'> {
  readonly id = SET_PLATE_ADAPTER;
  readonly version = '1';
  readonly capability = 'crop' as const;
  readonly licence = { termsUrl: 'https://ffmpeg.org/legal.html', checked: '2026-11-14', outputOwnership: 'user' as const, flags: [] };
  readonly requiredEnv: string[] = [];
  limits() {
    return {};
  }
  estimate(_req: RequestFor<'crop'>): CostEstimate {
    return { usd: 0, basis: 'local ffmpeg crop' };
  }
  async run(req: RequestFor<'crop'>, ctx: RunContext): Promise<AdapterResult> {
    const src = await probe(req.image.path);
    if (!src.width || !src.height) throw new ReelError('invalidInput', `set plate: cannot read the size of ${req.image.path}`);
    const r = plateRect(req.rect, src.width, src.height);
    const out = join(ctx.tmpDir, 'set-plate.png');
    await ffmpeg(['-i', req.image.path, '-vf', `crop=${r.w}:${r.h}:${r.x}:${r.y}`, '-frames:v', '1', out]);
    ctx.log.info(`set plate ${r.w}x${r.h} at ${r.x},${r.y} of ${src.width}x${src.height}`);
    return { files: [{ bytes: new Uint8Array(await readFile(out)), ext: 'png', mime: 'image/png' }], model: 'ffmpeg', media: { width: r.w, height: r.h } };
  }
}
