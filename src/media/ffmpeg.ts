import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { ReelError } from '../core/errors.ts';

export interface RunResult {
  stdout: string;
  stderr: string;
}

export async function run(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number } = {}): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => {
      stderr += d;
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_000_000);
    });
    const timer = opts.timeoutMs ? setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs) : undefined;
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(new ReelError('error', `${bin} could not be started: ${e.message}. Is it installed and on PATH?`));
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new ReelError('error', `${bin} exited with ${code}: ${stderr.trim().split('\n').slice(-6).join(' | ')}`, { details: { args } }));
    });
  });
}

export const ffmpeg = (args: string[], opts?: { cwd?: string; timeoutMs?: number }) =>
  run('ffmpeg', ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error', ...args], opts);

export async function hasFfmpeg(): Promise<boolean> {
  try {
    await run('ffmpeg', ['-version']);
    await run('ffprobe', ['-version']);
    return true;
  } catch {
    return false;
  }
}

export interface ProbeResult {
  durationS?: number;
  width?: number;
  height?: number;
  hasAudio?: number; // 0/1 so it fits Record<string, number> in manifests
  hasVideo?: number;
}

export async function probe(path: string): Promise<ProbeResult> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', path]);
  const j = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type: string; width?: number; height?: number }> };
  const v = j.streams?.find((s) => s.codec_type === 'video');
  const dur = j.format?.duration ? Number(j.format.duration) : undefined;
  return {
    ...(dur !== undefined && Number.isFinite(dur) ? { durationS: Math.round(dur * 1000) / 1000 } : {}),
    ...(v?.width ? { width: v.width, height: v.height } : {}),
    hasAudio: j.streams?.some((s) => s.codec_type === 'audio') ? 1 : 0,
    hasVideo: v ? 1 : 0,
  };
}

/** The first video stream's frame rate, frame count and length (frames / fps: where an appended part starts). */
export async function videoStream(path: string): Promise<{ fps: number; frames: number; durationS: number }> {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-count_packets', '-show_entries', 'stream=r_frame_rate,nb_read_packets', '-of', 'json', path]);
  const st = (JSON.parse(stdout) as { streams?: Array<{ r_frame_rate?: string; nb_read_packets?: string }> }).streams?.[0];
  const [n, d] = (st?.r_frame_rate ?? '24/1').split('/').map(Number) as [number, number];
  const fps = n && d ? n / d : 24;
  const frames = Number(st?.nb_read_packets ?? 0);
  return { fps, frames, durationS: Math.round((frames / fps) * 1000) / 1000 };
}

/** Engine probe adapter: images have no duration, everything else is measured. */
export async function probeMedia(path: string, mime: string): Promise<{ durationS?: number; width?: number; height?: number }> {
  const p = await probe(path);
  const out: { durationS?: number; width?: number; height?: number } = {};
  if (!mime.startsWith('image/') && p.durationS !== undefined) out.durationS = p.durationS;
  if (p.width) {
    out.width = p.width;
    out.height = p.height!;
  }
  return out;
}

export interface LoudnessMeasure {
  input_i: string;
  input_tp: string;
  input_lra: string;
  input_thresh: string;
  target_offset: string;
}

/** First pass of EBU R128 two-pass normalisation. */
export async function measureLoudness(path: string, target: { i: number; tp: number; lra: number }): Promise<LoudnessMeasure> {
  const { stderr } = await run('ffmpeg', ['-hide_banner', '-nostdin', '-i', path, '-vn', '-af', `loudnorm=I=${target.i}:TP=${target.tp}:LRA=${target.lra}:print_format=json`, '-f', 'null', '-']);
  const start = stderr.lastIndexOf('{');
  const end = stderr.lastIndexOf('}');
  if (start < 0 || end < start) throw new ReelError('error', 'could not parse loudnorm measurement');
  return JSON.parse(stderr.slice(start, end + 1)) as LoudnessMeasure;
}

export function loudnormSecondPass(m: LoudnessMeasure, target: { i: number; tp: number; lra: number }): string {
  return `loudnorm=I=${target.i}:TP=${target.tp}:LRA=${target.lra}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`;
}

/**
 * Pure: the audio filter that drops the trailing quiet of a speech track, keeping `keepS` of it. RMS detection
 * over 50 ms windows at -35 dB: models that speak the line themselves (Omni) put room tone under the speech, and
 * per-sample detection at -45 dB found no silence at all in 4 of 10 Omni 1.2 tracks (measured 2026-11-13 against
 * Whisper word timestamps; -35 dB RMS ended every track within 0.3 s of the last word).
 */
export function speechTrimFilter(thresholdDb = -35, keepS = 0.3): string {
  return `areverse,silenceremove=start_periods=1:start_threshold=${thresholdDb}dB:start_silence=${keepS}:detection=rms:window=0.05,areverse`;
}

/** Where the speech in an audio file ends (seconds), by trimming its trailing quiet into a temporary file. */
export async function speechEndS(path: string, tmpPath: string): Promise<number | undefined> {
  try {
    await ffmpeg(['-i', path, '-vn', '-af', speechTrimFilter(), tmpPath]);
    return (await probe(tmpPath)).durationS;
  } finally {
    await rm(tmpPath, { force: true });
  }
}
