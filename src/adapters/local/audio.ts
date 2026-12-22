import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Adapter, AdapterResult, CostEstimate, RequestFor, RunContext } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';
import { hashCanonical } from '../../core/hash.ts';
import { ffmpeg } from '../../media/ffmpeg.ts';

/*
 * Local audio on the GPU box: one-shot podman jobs (workers/qwen-tts, workers/ace-step), no server
 * and no port. Each job copies its inputs and a job.json into a fresh dir on the host, runs the image
 * under the same GPU lock as the sd.cpp jobs, copies the output back and removes the dir.
 * Host: `workers.gpu.url` (or `workers.sdcpp.url`): `ssh://<host>` or `local`.
 * Build the images with `scripts/shyrka image build qwen-tts|ace-step`; weights: `scripts/shyrka setup audio`.
 */

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

function exec(bin: string, args: string[], signal: AbortSignal, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => {
      out += d;
      if (out.length > 200_000) out = out.slice(-100_000);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new ReelError('providerFailure', `${bin} could not be started: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new ReelError('providerFailure', `${bin} exited with ${code}: ${out.trim().split('\n').slice(-10).join(' | ')}`));
    });
  });
}

export interface PodmanJob {
  label: string;
  image: string;
  /** host path (may start with $HOME) -> container path; read-only unless the third item is 'rw' */
  mounts: Array<[string, string] | [string, string, 'rw']>;
  inputs: Array<{ name: string; path: string }>;
  spec: Record<string, unknown>;
  output: string;
}

/** Runs one job; returns the local path of the output and the job's last stdout line (JSON). */
export async function runPodmanJob(ctx: RunContext, job: PodmanJob): Promise<{ path: string; result: Record<string, unknown> }> {
  const target = (ctx.workers.gpu ?? ctx.workers.sdcpp ?? '').trim();
  if (!target) throw new ReelError('invalidInput', "no GPU host: set workers.gpu.url in reelwright.yaml ('ssh://shyrka.local', or 'local' on the GPU box)");
  const local = target === 'local';
  const host = local ? '' : target.replace(/^ssh:\/\//, '').replace(/\/$/, '');
  const timeoutMs = Number(ctx.options.timeoutMs ?? 3600_000);
  const id = `reel-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = local ? join(ctx.tmpDir, id) : `image-gen/reel/${id}`;
  const sh = (script: string) => (local ? exec('bash', ['-c', script], ctx.signal, timeoutMs) : exec('ssh', ['-o', 'BatchMode=yes', host, script], ctx.signal, timeoutMs));
  const put = async (from: string, name: string) =>
    local ? exec('cp', [from, join(dir, name)], ctx.signal, 60_000) : exec('scp', ['-q', '-o', 'BatchMode=yes', from, `${host}:${dir}/${name}`], ctx.signal, 5 * 60_000);
  await (local ? mkdir(dir, { recursive: true }) : sh(`mkdir -p ${q(dir)}`));
  try {
    const specPath = join(ctx.tmpDir, `${id}.json`);
    await writeFile(specPath, JSON.stringify(job.spec));
    await put(specPath, 'job.json');
    for (const f of job.inputs) await put(f.path, f.name);
    const mounts = job.mounts.map(([h, c, rw]) => `-v "${h}:${c}:${rw ?? 'ro'}"`).join(' ');
    const lock = local ? `${ctx.tmpDir}/sdcpp-gpu.lock` : 'image-gen/reel/gpu.lock';
    const t0 = Date.now();
    ctx.log.info(`${job.label} on ${local ? 'this host' : host}`);
    const log = await sh(`set -e; cd; podman image exists ${q(job.image)} || { echo "no image ${job.image} (run scripts/shyrka image build)"; exit 2; }
flock ${q(lock)} podman run --rm --device /dev/kfd --device /dev/dri --group-add keep-groups --security-opt seccomp=unconfined ${mounts} -v "${local ? dir : `$HOME/${dir}`}:/job" ${q(job.image)} /job </dev/null`);
    const last = log.trim().split('\n').reverse().find((l) => l.startsWith('{'));
    const result = last ? (JSON.parse(last) as Record<string, unknown>) : {};
    const out = join(ctx.tmpDir, `${id}-${job.output}`);
    if (local) await exec('cp', [join(dir, job.output), out], ctx.signal, 60_000);
    else await exec('scp', ['-q', '-o', 'BatchMode=yes', `${host}:${dir}/${job.output}`, out], ctx.signal, 5 * 60_000);
    ctx.log.info(`${job.label} done in ${Math.round((Date.now() - t0) / 1000)}s`);
    return { path: out, result };
  } finally {
    await (local ? exec('rm', ['-rf', dir], ctx.signal, 60_000) : sh(`rm -rf ${q(dir)}`)).catch(() => {});
  }
}

const LANGS: Record<string, string> = { en: 'English', zh: 'Chinese', ja: 'Japanese', ko: 'Korean', de: 'German', fr: 'French', ru: 'Russian', pt: 'Portuguese', es: 'Spanish', it: 'Italian' };
const QWEN_TTS_IMAGE = 'localhost/reelwright-qwen-tts:1';
/** What the designed voice says in its reference clip: neutral, mid-length, no names. */
const DESIGN_TEXT = 'I have kept this watch for many years, and I will tell you plainly what I have seen, so listen carefully.';

/**
 * Speech with Qwen3-TTS 12Hz 1.7B (Apache-2.0). A character's voice is designed once from
 * `voice.description` (VoiceDesign model, a short reference clip kept in the memo, so every take and
 * line reuses it), then every line is spoken by the Base model cloning that clip: one consistent voice.
 *
 * Keyed options (adapterOptions.local/qwen3-tts):
 * - mode: 'clone' (default; consistent voice, the line's direction is not passed) or 'design' (each line
 *   from VoiceDesign with description + direction as the instruction: more acting, the voice can drift).
 */
export class Qwen3Tts implements Adapter<'tts'> {
  readonly id = 'local/qwen3-tts';
  readonly version = '1';
  readonly capability = 'tts' as const;
  readonly licence = {
    termsUrl: 'https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign',
    checked: '2026-11-07',
    outputOwnership: 'user' as const,
    flags: [],
    note: 'Qwen3-TTS weights and the qwen-tts package are Apache-2.0. Runs locally.',
  };
  readonly requiredEnv: string[] = [];
  limits() {
    return {};
  }
  estimate(_req: RequestFor<'tts'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  static language(code: string | undefined): string {
    return LANGS[(code ?? 'en').slice(0, 2).toLowerCase()] ?? 'English';
  }
  static instruct(req: RequestFor<'tts'>, withDirection: boolean): string {
    const g = req.voice.gender ? `${req.voice.gender[0]!.toUpperCase()}${req.voice.gender.slice(1)} voice. ` : '';
    return `${g}${req.voice.description}${withDirection && req.direction ? `. Delivery: ${req.direction}` : ''}`;
  }

  static #designing = new Map<string, Promise<{ path: string; id: string }>>();
  /** The designed reference clip for this voice, made once and kept in the memo. */
  async #reference(req: RequestFor<'tts'>, ctx: RunContext): Promise<{ path: string; id: string }> {
    const instruct = Qwen3Tts.instruct(req, false);
    const memoKey = `qwen3-tts-voice-${hashCanonical({ image: QWEN_TTS_IMAGE, instruct, language: req.voice.language, text: DESIGN_TEXT })}`;
    const write = async (b64: string) => {
      const p = join(ctx.tmpDir, `${memoKey}.wav`);
      await mkdir(ctx.tmpDir, { recursive: true });
      await writeFile(p, Buffer.from(b64, 'base64'));
      return { path: p, id: memoKey.slice(-16) };
    };
    const memo = await ctx.memo.get<{ wavB64: string }>(memoKey);
    if (memo) return write(memo.wavB64);
    const inflight = Qwen3Tts.#designing.get(memoKey);
    if (inflight) return inflight;
    const p = (async () => {
      const { path } = await runPodmanJob(ctx, {
        label: `qwen3-tts design voice for ${req.voice.name ?? 'character'}`,
        image: QWEN_TTS_IMAGE,
        mounts: [['$HOME/audio-models/qwen3-tts', '/models']],
        inputs: [],
        spec: { mode: 'design', text: DESIGN_TEXT, instruct, language: Qwen3Tts.language(req.voice.language), seed: Number.parseInt(memoKey.slice(-8), 16), out: 'ref.wav' },
        output: 'ref.wav',
      });
      const wavB64 = (await readFile(path)).toString('base64');
      await ctx.memo.set(memoKey, { wavB64, instruct, text: DESIGN_TEXT, createdAt: new Date().toISOString() });
      ctx.log.info(`designed voice ${memoKey.slice(-16)} for ${req.voice.name ?? 'character'}`);
      return write(wavB64);
    })();
    Qwen3Tts.#designing.set(memoKey, p);
    try {
      return await p;
    } finally {
      Qwen3Tts.#designing.delete(memoKey);
    }
  }

  async run(req: RequestFor<'tts'>, ctx: RunContext): Promise<AdapterResult> {
    if (req.voice.mode !== 'design') throw new ReelError('invalidInput', `${this.id} supports voice.mode 'design' only`);
    const mode = String(ctx.options.mode ?? 'clone');
    const language = Qwen3Tts.language(req.voice.language);
    let out: string;
    let voiceId: string;
    if (mode === 'design') {
      ({ path: out } = await runPodmanJob(ctx, {
        label: `qwen3-tts design line`,
        image: QWEN_TTS_IMAGE,
        mounts: [['$HOME/audio-models/qwen3-tts', '/models']],
        inputs: [],
        spec: { mode: 'design', text: req.text, instruct: Qwen3Tts.instruct(req, true), language, seed: req.seed, out: 'out.wav' },
        output: 'out.wav',
      }));
      voiceId = 'per-line-design';
    } else if (mode === 'clone') {
      const ref = await this.#reference(req, ctx);
      ({ path: out } = await runPodmanJob(ctx, {
        label: `qwen3-tts clone line (voice ${ref.id})`,
        image: QWEN_TTS_IMAGE,
        mounts: [['$HOME/audio-models/qwen3-tts', '/models']],
        inputs: [{ name: 'ref.wav', path: ref.path }],
        spec: { mode: 'clone', text: req.text, ref_audio: 'ref.wav', ref_text: DESIGN_TEXT, language, seed: req.seed, out: 'out.wav' },
        output: 'out.wav',
      }));
      voiceId = `qwen3-design-${ref.id}`;
    } else throw new ReelError('invalidInput', `${this.id} mode must be 'clone' or 'design'`);
    return { files: [{ bytes: new Uint8Array(await readFile(out)), ext: 'wav', mime: 'audio/wav' }], model: `Qwen3-TTS-12Hz-1.7B (${mode})@${QWEN_TTS_IMAGE}`, voiceId };
  }
}

const ACE_STEP_IMAGE = 'localhost/reelwright-ace-step:1';

/**
 * Instrumental music with ACE-Step 1.5 (MIT, code and weights): turbo DiT (8 steps) planned by the
 * 1.7B 5 Hz LM. ACE-Step makes at least 10 s, so shorter cues are generated at 10 s; trailing silence
 * is trimmed and the assembly trims and fades to the scene's cue length.
 *
 * Keyed options (adapterOptions.local/ace-step-1.5): thinking (LM planning, default true), steps.
 */
export class AceStep15 implements Adapter<'music'> {
  readonly id = 'local/ace-step-1.5';
  readonly version = '1';
  readonly capability = 'music' as const;
  readonly licence = {
    termsUrl: 'https://huggingface.co/ACE-Step/Ace-Step1.5',
    checked: '2026-11-07',
    outputOwnership: 'user' as const,
    flags: [],
    note: 'ACE-Step 1.5 code and weights are MIT. Runs locally.',
  };
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxDurationS: 600 };
  }
  estimate(_req: RequestFor<'music'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  async run(req: RequestFor<'music'>, ctx: RunContext): Promise<AdapterResult> {
    const duration = Math.max(10, Math.ceil(req.durationS));
    const { path, result } = await runPodmanJob(ctx, {
      label: `ace-step-1.5 ${duration}s`,
      image: ACE_STEP_IMAGE,
      // rw: ACE-Step copies its pinned model code into the checkpoint dirs on first load.
      mounts: [['$HOME/audio-models/ace-step/checkpoints', '/opt/ACE-Step-1.5/checkpoints', 'rw']],
      inputs: [],
      spec: { caption: req.prompt.slice(0, 512), duration, seed: req.seed, thinking: ctx.options.thinking ?? true, steps: ctx.options.steps ?? 8, out: 'out.wav' },
      output: 'out.wav',
    });
    const trimmed = `${path}.trim.wav`;
    await ffmpeg(['-i', path, '-af', 'areverse,silenceremove=start_periods=1:start_threshold=-50dB:start_silence=0.2,areverse', trimmed]);
    return {
      files: [{ bytes: new Uint8Array(await readFile(trimmed)), ext: 'wav', mime: 'audio/wav' }],
      model: `ACE-Step-1.5 turbo + 5Hz-lm-1.7B@${ACE_STEP_IMAGE}`,
      ...(typeof result.bpm === 'number' || typeof result.key === 'string' ? { text: `bpm ${String(result.bpm ?? '?')}, key ${String(result.key ?? '?')}` } : {}),
    };
  }
}
