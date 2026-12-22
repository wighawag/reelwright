import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { firstFrameOf, type Adapter, type AdapterResult, type Capability, type CostEstimate, type RequestFor, type RunContext } from '../core/adapter.ts';
import { estimateSpeechS } from '../core/graph.ts';
import { ffmpeg, videoStream } from '../media/ffmpeg.ts';

/**
 * Offline placeholder adapters: real but synthetic media made with FFmpeg, deterministic
 * from the request seed, free and instant. Use them to rehearse a scene's structure,
 * timing, review pages and exports before spending anything (`adapters:` set to `offline/*`).
 */
abstract class Offline<C extends Capability> implements Adapter<C> {
  abstract readonly capability: C;
  readonly version = '1';
  readonly licence = { termsUrl: 'https://ffmpeg.org/legal.html', checked: '2026-10-29', outputOwnership: 'user' as const, flags: [] };
  readonly requiredEnv: string[] = [];
  get id() {
    return `offline/${this.capability}`;
  }
  limits() {
    return {};
  }
  estimate(_req: RequestFor<C>): CostEstimate {
    return { usd: 0, basis: 'offline placeholder' };
  }
  abstract run(req: RequestFor<C>, ctx: RunContext): Promise<AdapterResult>;
}

const hue = (seed: number) => seed % 360;
const read = async (p: string) => new Uint8Array(await readFile(p));

export class OfflineImage extends Offline<'image'> {
  readonly capability = 'image' as const;
  async run(req: RequestFor<'image'>, ctx: RunContext): Promise<AdapterResult> {
    const [w, h] = req.aspect === '4:3' ? [1024, 768] : req.aspect === '21:9' ? [1344, 576] : [1280, 720];
    const out = join(ctx.tmpDir, 'image.png');
    await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=size=${w}x${h}:rate=1`, '-vf', `hue=h=${hue(req.seed)}:s=0.6`, '-frames:v', '1', out]);
    return { files: [{ bytes: await read(out), ext: 'png', mime: 'image/png' }], model: 'offline-testsrc' };
  }
}

export class OfflineTts extends Offline<'tts'> {
  readonly capability = 'tts' as const;
  async run(req: RequestFor<'tts'>, ctx: RunContext): Promise<AdapterResult> {
    const d = Math.round(estimateSpeechS(req.text) * 1000) / 1000;
    const out = join(ctx.tmpDir, 'line.wav');
    const f = 140 + (req.seed % 120);
    // A syllable-like amplitude pattern over a tone, so lip-sync timing is visible in waveforms.
    await ffmpeg(['-f', 'lavfi', '-i', `sine=frequency=${f}:sample_rate=48000:duration=${d}`, '-af', `volume='0.5*(0.6+0.4*sin(2*PI*4*t))':eval=frame`, '-ac', '1', out]);
    return { files: [{ bytes: await read(out), ext: 'wav', mime: 'audio/wav' }], model: 'offline-sine', media: { durationS: d } };
  }
}

export class OfflineTalking extends Offline<'video.talking'> {
  readonly capability = 'video.talking' as const;
  async run(req: RequestFor<'video.talking'>, ctx: RunContext): Promise<AdapterResult> {
    const out = join(ctx.tmpDir, 'talking.mp4');
    const d = req.audioDurationS;
    if (req.extend) {
      // Continue the previous take: its video, then its last frame held for the new line (output = the whole chain).
      const prev = await videoStream(req.extend.previous.path);
      const last = join(ctx.tmpDir, 'last.png');
      const seg = join(ctx.tmpDir, 'segment.mp4');
      await ffmpeg(['-sseof', '-0.2', '-i', req.extend.previous.path, '-update', '1', last]);
      await ffmpeg(['-loop', '1', '-i', last, '-i', req.audio.path, '-t', String(d), '-vf', 'scale=1280:720,fps=24,format=yuv420p', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-shortest', seg]);
      await ffmpeg(['-i', req.extend.previous.path, '-i', seg, '-filter_complex', '[0:v]scale=1280:720,fps=24,format=yuv420p[a];[1:v]scale=1280:720,fps=24,format=yuv420p[b];[0:a]aresample=48000,aformat=channel_layouts=stereo[x];[1:a]aresample=48000,aformat=channel_layouts=stereo[y];[a][x][b][y]concat=n=2:v=1:a=1[v][au]', '-map', '[v]', '-map', '[au]', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', out]);
      const all = await videoStream(out);
      return { files: [{ bytes: await read(out), ext: 'mp4', mime: 'video/mp4' }], model: 'offline-still', media: { durationS: all.durationS, segmentStartS: prev.durationS } };
    }
    await ffmpeg(['-loop', '1', '-i', firstFrameOf(req, this.id).path, '-i', req.audio.path, '-t', String(d), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,zoompan=z='1+0.0008*on':d=1:s=1280x720:fps=24`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]);
    return { files: [{ bytes: await read(out), ext: 'mp4', mime: 'video/mp4' }], model: 'offline-still', media: { durationS: d } };
  }
}

export class OfflineMotion extends Offline<'video.motion'> {
  readonly capability = 'video.motion' as const;
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    const out = join(ctx.tmpDir, 'motion.mp4');
    const d = req.durationS;
    const input = req.firstFrame?.path ? ['-loop', '1', '-i', req.firstFrame.path] : ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24'];
    await ffmpeg([...input, '-f', 'lavfi', '-i', `anoisesrc=color=brown:amplitude=0.1:duration=${d}:seed=${req.seed % 1000}`, '-t', String(d), '-vf', `scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,zoompan=z='1+0.002*on':d=1:s=1280x720:fps=24`, '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', out]);
    return { files: [{ bytes: await read(out), ext: 'mp4', mime: 'video/mp4' }], model: 'offline-pan', media: { durationS: d } };
  }
}

export class OfflineMusic extends Offline<'music'> {
  readonly capability = 'music' as const;
  async run(req: RequestFor<'music'>, ctx: RunContext): Promise<AdapterResult> {
    const out = join(ctx.tmpDir, 'music.wav');
    const d = req.durationS;
    const base = 220 + (req.seed % 5) * 22;
    await ffmpeg(['-f', 'lavfi', '-i', `sine=f=${base}:d=${d}`, '-f', 'lavfi', '-i', `sine=f=${base * 1.25}:d=${d}`, '-f', 'lavfi', '-i', `sine=f=${base * 1.5}:d=${d}`, '-filter_complex', 'amix=inputs=3,volume=0.6', '-ar', '48000', out]);
    return { files: [{ bytes: await read(out), ext: 'wav', mime: 'audio/wav' }], model: 'offline-chord', media: { durationS: d } };
  }
}

export const offlineAdapters = () => [new OfflineImage(), new OfflineTts(), new OfflineTalking(), new OfflineMotion(), new OfflineMusic()];
