import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ffmpeg } from '../media/ffmpeg.ts';
import { encodePng } from './raster.ts';
import { clipFrames } from './render.ts';
import type { Blocking } from './schema.ts';

/**
 * Render a moving blocking to an H.264 MP4 (the motion reference clip, ADR 0012), through PNG frames in `tmpDir`.
 * Returns the frame count. Frames are kept in `framesDir` when given (sd.cpp's --control-video takes a directory).
 */
export async function writeClip(b: Blocking, width: number, height: number, fps: number, out: string, tmpDir: string, framesDir?: string, depth?: { near: number; far: number }): Promise<number> {
  const dir = framesDir ?? join(tmpDir, `clip-frames-${process.pid}-${Date.now()}`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  let n = 0;
  for (const img of clipFrames(b, width, height, fps, { ss: 1, ...(depth ? { depth } : {}) })) await writeFile(join(dir, `${String(n++).padStart(4, '0')}.png`), encodePng(img));
  await ffmpeg(['-y', '-framerate', String(fps), '-i', join(dir, '%04d.png'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-preset', 'medium', '-movflags', '+faststart', out]);
  if (!framesDir) await rm(dir, { recursive: true, force: true });
  return n;
}
