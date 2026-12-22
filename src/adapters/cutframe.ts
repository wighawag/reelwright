import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Adapter, AdapterResult, CostEstimate, RequestFor, RunContext } from '../core/adapter.ts';
import { CUT_FRAME_ADAPTER } from '../core/graph.ts';
import { cutPointS, talkingShotS } from '../assemble/timeline.ts';
import { ffmpeg, probe, speechEndS, videoStream } from '../media/ffmpeg.ts';

/**
 * The first frame of a shot with `continuity: cut-frame`: the previous shot's picked take at the point where
 * assembly cuts it, measured the way assembly measures it (a model's own speech track ends where its speech does,
 * a TTS take lasts its length, plus the same tail), so the next shot starts on the very next frame. Local, free.
 */
export class CutFrame implements Adapter<'frame'> {
  readonly id = CUT_FRAME_ADAPTER;
  readonly version = '1';
  readonly capability = 'frame' as const;
  readonly licence = { termsUrl: 'https://ffmpeg.org/legal.html', checked: '2026-11-13', outputOwnership: 'user' as const, flags: [] };
  readonly requiredEnv: string[] = [];
  limits() {
    return {};
  }
  estimate(_req: RequestFor<'frame'>): CostEstimate {
    return { usd: 0, basis: 'local ffmpeg frame grab' };
  }
  async run(req: RequestFor<'frame'>, ctx: RunContext): Promise<AdapterResult> {
    const v = await probe(req.video.path);
    const vs = await videoStream(req.video.path);
    let lengthS = req.fixedS ?? 0;
    if (req.fixedS === undefined && req.speech) {
      const speech = req.speech.trim ? await speechEndS(req.speech.file.path, join(ctx.tmpDir, 'speech.wav')) : (await probe(req.speech.file.path)).durationS;
      lengthS = talkingShotS(speech ?? 0, req.tailS);
    }
    const at = cutPointS({ offsetS: req.offsetS, lengthS, videoDurationS: vs.durationS, fps: vs.fps });
    const out = join(ctx.tmpDir, 'cut-frame.png');
    // Decode from the start and select by timestamp: exact, unlike a keyframe seek.
    await ffmpeg(['-i', req.video.path, '-vf', `select=gte(t\\,${Math.max(0, at - 0.001)})`, '-frames:v', '1', '-fps_mode', 'passthrough', out]);
    ctx.log.info(`cut frame at ${at}s of the previous take (offset ${req.offsetS}s + ${lengthS}s)`);
    return { files: [{ bytes: new Uint8Array(await readFile(out)), ext: 'png', mime: 'image/png' }], model: 'ffmpeg', ...(v.width ? { media: { width: v.width, height: v.height!, atS: at } } : {}) };
  }
}
