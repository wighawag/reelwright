import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Adapter, AdapterResult, CostEstimate, InputFile, LicenceInfo, RequestFor, RunContext } from '../../core/adapter.ts';
import { firstFrameOf } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';
import { ffmpeg } from '../../media/ffmpeg.ts';

/**
 * Still images on our own GPU with stable-diffusion.cpp (`sd-cli`, Vulkan), the same runtime
 * and weights layout as github.com/wighawag/human-photo-generator. Nothing is installed or left
 * running on the box: every image is one `sd-cli` call inside `nix shell` from a pinned nixpkgs.
 *
 * Two models, chosen per request:
 * - no references (cast and set sheets): `t2i`, default Z-Image-Turbo (Apache-2.0)
 * - with references (keyframes): `edit`, default FLUX.2 [klein] 4B (Apache-2.0), up to 10 refs
 *
 * Worker: `workers.sdcpp.url` is `ssh://<host>` (results are copied back with scp) or `local`
 * when reel runs on the GPU box itself. Weights live in `<models>/<model dir>` on that host; fetch
 * them with `scripts/shyrka setup images`. A remote `flock` serialises jobs, so concurrent takes
 * never load two models at once into the memory the resident LLMs leave free.
 *
 * Keyed options (adapterOptions.local/sdcpp-image): t2i, edit, megapixels, steps.
 * Changing the nixpkgs pin or a preset below must bump `version`: it changes the outputs.
 */
export const SDCPP_NIXPKGS = 'github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5';

interface Preset {
  dir: string;
  diffusion: string;
  llm: string;
  vae: string;
  steps: number;
  cfg: number;
  refs: boolean;
  maxRefs: number;
  extra: string[];
  hf: string;
}

export const SDCPP_PRESETS: Record<string, Preset> = {
  'z-image-turbo': {
    dir: 'z-image-turbo',
    diffusion: 'z_image_turbo-Q8_0.gguf',
    llm: 'Qwen3-4B-Instruct-2507-Q8_0.gguf',
    vae: 'split_files/vae/ae.safetensors',
    steps: 8,
    cfg: 1,
    refs: false,
    maxRefs: 0,
    extra: [],
    hf: 'https://huggingface.co/Tongyi-MAI/Z-Image-Turbo',
  },
  'flux2-klein-4b': {
    dir: 'flux2-klein-4b',
    diffusion: 'flux-2-klein-4b-Q8_0.gguf',
    llm: 'Qwen3-4B-Q8_0.gguf',
    vae: 'split_files/vae/flux2-vae.safetensors',
    steps: 4,
    cfg: 1,
    refs: true,
    maxRefs: 10,
    extra: ['--sampling-method', 'euler'],
    hf: 'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B',
  },
  // Restricted tier (FLUX Kommunity licence: commercial output only under USD 5M revenue). Used by local/flux3-klein only.
  'flux3-klein': {
    dir: 'flux3-klein',
    diffusion: 'flux3-image-klein-Q8_0.gguf',
    llm: 'Qwen3VL-4B-Instruct-Q8_0.gguf',
    vae: '../flux2-klein-4b/split_files/vae/flux2-vae.safetensors',
    steps: 16,
    cfg: 1,
    refs: true,
    maxRefs: 10,
    extra: ['--sampling-method', 'euler'],
    hf: 'https://huggingface.co/black-forest-labs/flux-3-image-klein',
  },
};

const RATIO: Record<RequestFor<'image'>['aspect'], number> = { '16:9': 16 / 9, '4:3': 4 / 3, '1:1': 1, '3:2': 3 / 2, '21:9': 21 / 9 };
const MEGAPIXELS: Record<RequestFor<'image'>['size'], number> = { '1K': 1.0, '2K': 1.5, '4K': 2.2 };

/** Output size for an aspect and pixel budget, both sides multiples of 64. */
export function sdcppSize(aspect: RequestFor<'image'>['aspect'], megapixels: number): [number, number] {
  const r = RATIO[aspect];
  const h = Math.sqrt((megapixels * 1e6) / r);
  const snap = (v: number) => Math.max(256, Math.round(v / 64) * 64);
  return [snap(h * r), snap(h)];
}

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
      else reject(new ReelError('providerFailure', `${bin} exited with ${code}: ${out.trim().split('\n').slice(-8).join(' | ')}`));
    });
  });
}

const modelsRoot = (ctx: RunContext) => String(ctx.options.models ?? '$HOME/image-models');

/**
 * One `sd-cli` run on the sd.cpp host (`workers.sdcpp.url`): copies the inputs into a fresh job dir,
 * runs under a GPU lock inside `nix shell`, copies the output back and removes the job dir.
 * `args(dir)` gets the job dir; arguments may use $HOME (double-quoted), and the value after
 * `-p`/`-n` is single-quoted. Returns the local path of the output file.
 */
export async function runSdCli(
  ctx: RunContext,
  job: {
    label: string;
    /** Files (or, with `dir`, whole directories) copied into the job dir under `name`. */
    inputs: Array<{ name: string; path: string; dir?: boolean }>;
    required: string[];
    output: string;
    args: (dir: string) => string[];
    /** `nix shell` installable providing sd-cli; default: the pinned nixpkgs package. Gets the job dir. */
    installable?: (dir: string) => string;
  },
): Promise<string> {
  const target = (ctx.workers.sdcpp ?? '').trim();
  if (!target) throw new ReelError('invalidInput', "no sd.cpp host: set workers.sdcpp.url in reelwright.yaml ('ssh://shyrka.local', or 'local' on the GPU box)");
  const local = target === 'local';
  const host = local ? '' : target.replace(/^ssh:\/\//, '').replace(/\/$/, '');
  const timeoutMs = Number(ctx.options.timeoutMs ?? 3 * 3600_000);
  const id = `reel-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const dir = local ? join(ctx.tmpDir, id) : `image-gen/reel/${id}`; // remote: relative to $HOME
  const sh = (script: string) => (local ? exec('bash', ['-c', script], ctx.signal, timeoutMs) : exec('ssh', ['-o', 'BatchMode=yes', host, script], ctx.signal, timeoutMs));
  await (local ? mkdir(dir, { recursive: true }) : sh(`mkdir -p ${q(dir)}`));
  try {
    for (const f of job.inputs) {
      if (local) await exec('cp', [...(f.dir ? ['-r'] : []), f.path, join(dir, f.name)], ctx.signal, 60_000);
      else await exec('scp', ['-q', '-o', 'BatchMode=yes', ...(f.dir ? ['-r'] : []), f.path, `${host}:${dir}/${f.name}`], ctx.signal, 5 * 60_000);
    }
    const args = [...job.args(dir), '--log-level', 'warn'];
    const argv = args.map((a, i) => (args[i - 1] === '-p' || args[i - 1] === '-n' ? q(a) : `"${a}"`)).join(' ');
    const lock = local ? `${ctx.tmpDir}/sdcpp-gpu.lock` : 'image-gen/reel/gpu.lock';
    const checks = job.required.map((f) => `"${f}"`).join(' ');
    const t0 = Date.now();
    ctx.log.info(`sd.cpp ${job.label} on ${local ? 'this host' : host}`);
    await sh(`set -e; cd; for f in ${checks}; do [ -f "$f" ] || { echo "missing model file $f (run scripts/shyrka setup images)"; exit 2; }; done
flock ${q(lock)} nix shell ${job.installable ? job.installable(local ? dir : `$HOME/${dir}`) : `${SDCPP_NIXPKGS}#stable-diffusion-cpp-vulkan`} -c sd-cli ${argv} </dev/null`);
    const out = local ? join(ctx.tmpDir, `${id}-${job.output}`) : join(ctx.tmpDir, `${id}-${job.output}`);
    if (local) await exec('cp', [join(dir, job.output), out], ctx.signal, 60_000);
    else await exec('scp', ['-q', '-o', 'BatchMode=yes', `${host}:${dir}/${job.output}`, out], ctx.signal, 10 * 60_000);
    ctx.log.info(`sd.cpp ${job.label} done in ${Math.round((Date.now() - t0) / 1000)}s`);
    return out;
  } finally {
    await (local ? exec('rm', ['-rf', dir], ctx.signal, 60_000) : sh(`rm -rf ${q(dir)}`)).catch(() => {});
  }
}

export class SdCppImage implements Adapter<'image'> {
  readonly id: string = 'local/sdcpp-image';
  readonly version = '1';
  readonly capability = 'image' as const;
  readonly licence: LicenceInfo = {
    termsUrl: 'https://huggingface.co/black-forest-labs/FLUX.2-klein-4B',
    checked: '2026-11-06',
    outputOwnership: 'user',
    flags: [],
    note: 'Z-Image-Turbo and FLUX.2 [klein] 4B are both Apache-2.0; stable-diffusion.cpp is MIT. Runs locally.',
  };
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxReferences: 10 };
  }
  estimate(_req: RequestFor<'image'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }

  preset(req: RequestFor<'image'>, options: Record<string, unknown>): [string, Preset] {
    const name = String(req.references.length > 0 ? (options.edit ?? 'flux2-klein-4b') : (options.t2i ?? 'z-image-turbo'));
    const p = SDCPP_PRESETS[name];
    if (!p) throw new ReelError('invalidInput', `${this.id}: unknown model '${name}' (known: ${Object.keys(SDCPP_PRESETS).join(', ')})`);
    if (req.references.length > 0 && !p.refs) throw new ReelError('invalidInput', `${this.id}: model '${name}' takes no reference images; set adapterOptions.${this.id}.edit`);
    if (req.references.length > p.maxRefs) throw new ReelError('invalidInput', `${this.id}: '${name}' takes at most ${p.maxRefs} reference images`);
    return [name, p];
  }

  /** The prompt as sent: references are named by position, which is how the edit models address them. */
  static prompt(req: RequestFor<'image'>): string {
    if (!req.references.length) return req.prompt;
    const names = req.references.map((r, i) => `image ${i + 1} is the ${r.role.replace(/-(\d+)$/, ' $1').replaceAll('-', ' ')}`);
    return `${req.prompt}\nReference images: ${names.join('; ')}. Keep every face, costume and set detail identical to them; compose a new single frame, do not copy their layout.`;
  }

  async run(req: RequestFor<'image'>, ctx: RunContext): Promise<AdapterResult> {
    const [name, p] = this.preset(req, ctx.options);
    const [w, h] = sdcppSize(req.aspect, Number(ctx.options.megapixels ?? MEGAPIXELS[req.size]));
    const steps = Number(ctx.options.steps ?? p.steps);
    const m = `${modelsRoot(ctx)}/${p.dir}`;
    const inputs = req.references.map((r, i) => ({ name: `ref-${i + 1}${extname(r.path) || '.png'}`, path: r.path }));
    const out = await runSdCli(ctx, {
      label: `${name} ${w}x${h} ${steps} steps, ${req.references.length} refs`,
      inputs,
      required: [`${m}/${p.diffusion}`, `${m}/${p.llm}`, `${m}/${p.vae}`],
      output: 'out.png',
      args: (dir) => [
        '--diffusion-model', `${m}/${p.diffusion}`,
        '--llm', `${m}/${p.llm}`,
        '--vae', `${m}/${p.vae}`,
        '--cfg-scale', String(p.cfg),
        '--steps', String(steps),
        ...p.extra,
        '-W', String(w), '-H', String(h),
        '-s', String(req.seed),
        ...inputs.flatMap((f) => ['-r', `${dir}/${f.name}`]),
        '-p', SdCppImage.prompt(req),
        '-o', `${dir}/out.png`,
      ],
    });
    return {
      files: [{ bytes: new Uint8Array(await readFile(out)), ext: 'png', mime: 'image/png' }],
      model: `${name}@${p.diffusion}@sd.cpp-${SDCPP_NIXPKGS.split('/').at(-1)!.slice(0, 12)}`,
      media: { width: w, height: h },
    };
  }
}

/**
 * Image-to-video for motion shots: Wan2.2 I2V-A14B (Apache-2.0) through the same sd.cpp host, with the
 * lightx2v 4-step distill LoRAs (Apache-2.0): 4 high-noise + 4 low-noise steps at cfg 1. The keyframe is
 * the first frame; character references are not used (the model takes one image). 16 fps, no audio.
 *
 * Keyed options (adapterOptions.local/wan22-i2v): resolution ('480p' default, '720p'), steps, flowShift.
 */
export class Wan22I2V implements Adapter<'video.motion'> {
  readonly id = 'local/wan22-i2v';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly licence = {
    termsUrl: 'https://huggingface.co/Wan-AI/Wan2.2-I2V-A14B',
    checked: '2026-11-07',
    outputOwnership: 'user' as const,
    flags: [],
    note: 'Wan2.2 I2V-A14B and the lightx2v distill LoRAs are Apache-2.0; stable-diffusion.cpp is MIT. Runs locally.',
  };
  readonly requiredEnv: string[] = [];
  static readonly FPS = 16;
  limits() {
    return { maxDurationS: 10, maxReferences: 0 };
  }
  estimate(_req: RequestFor<'video.motion'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  /** Wan wants 4n+1 frames. */
  static frames(durationS: number): number {
    return Math.ceil((durationS * Wan22I2V.FPS) / 4) * 4 + 1;
  }
  static size(resolution: string, aspect: '16:9' | '4:3'): [number, number] {
    const h = resolution === '720p' ? 720 : 480;
    const w = Math.round((h * (aspect === '4:3' ? 4 / 3 : 16 / 9)) / 16) * 16;
    return [w, h];
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.firstFrame) throw new ReelError('invalidInput', `${this.id} is image-to-video: the shot needs a keyframe`);
    const resolution = String(ctx.options.resolution ?? '480p');
    if (resolution !== '480p' && resolution !== '720p') throw new ReelError('invalidInput', `${this.id} resolution must be 480p or 720p`);
    const [w, h] = Wan22I2V.size(resolution, req.aspect);
    const frames = Wan22I2V.frames(req.durationS);
    const steps = Number(ctx.options.steps ?? 4);
    const m = `${modelsRoot(ctx)}/wan22-i2v-a14b`;
    const low = `${m}/LowNoise/Wan2.2-I2V-A14B-LowNoise-Q6_K.gguf`;
    const high = `${m}/HighNoise/Wan2.2-I2V-A14B-HighNoise-Q6_K.gguf`;
    const vae = `${m}/split_files/vae/wan_2.1_vae.safetensors`;
    const t5 = `${modelsRoot(ctx)}/wan22-ti2v-5b/umt5-xxl-encoder-Q8_0.gguf`;
    const loraLow = 'wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022';
    const loraHigh = 'wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022';
    const ext = extname(req.firstFrame.path) || '.png';
    const out = await runSdCli(ctx, {
      label: `wan2.2-i2v-a14b ${w}x${h} ${frames}f ${steps}+${steps} steps`,
      inputs: [{ name: `first${ext}`, path: req.firstFrame.path }],
      required: [low, high, vae, t5, `${m}/loras/${loraLow}.safetensors`, `${m}/loras/${loraHigh}.safetensors`],
      output: 'out.webm',
      args: (dir) => [
        '-M', 'vid_gen',
        '--diffusion-model', low,
        '--high-noise-diffusion-model', high,
        '--vae', vae,
        '--t5xxl', t5,
        '--lora-model-dir', `${m}/loras`,
        '-i', `${dir}/first${ext}`,
        '-p', `${req.prompt}<lora:${loraLow}:1><lora:|high_noise|${loraHigh}:1>`,
        '--cfg-scale', '1', '--high-noise-cfg-scale', '1',
        '--sampling-method', 'euler', '--high-noise-sampling-method', 'euler',
        '--steps', String(steps), '--high-noise-steps', String(steps),
        '--flow-shift', String(ctx.options.flowShift ?? 5),
        '-W', String(w), '-H', String(h),
        '--video-frames', String(frames), '--fps', String(Wan22I2V.FPS),
        '-s', String(req.seed),
        '--vae-tiling',
        '-o', `${dir}/out.webm`,
      ],
    });
    const mp4 = `${out}.mp4`;
    await ffmpeg(['-i', out, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-movflags', '+faststart', mp4]);
    return {
      files: [{ bytes: new Uint8Array(await readFile(mp4)), ext: 'mp4', mime: 'video/mp4' }],
      model: `wan2.2-i2v-a14b-Q6_K+lightx2v-4step-1022@sd.cpp-${SDCPP_NIXPKGS.split('/').at(-1)!.slice(0, 12)}`,
      media: { width: w, height: h, durationS: (frames - 1) / Wan22I2V.FPS },
    };
  }
}

/**
 * Motion shots that follow a moving blocking (ADR 0012): Wan2.2 VACE-Fun A14B (Apache-2.0) through the sd.cpp host,
 * with the blocking rendered as a depth map clip as its control video (MOTION_REFERENCE_ADAPTERS) and the keyframe as
 * its reference image; lightx2v T2V 4-step LoRAs, 4 + 4 steps at cfg 1. Follows the blocked motion and timing
 * exactly; identity is weaker than the keyframe (measured 2026-11-27: Varrak became a human face, also with a
 * mannequin shaped like him), so it suits extras and plain figures, or cast with a character LoRA (option `lora`,
 * measured 2026-11-28: Varrak's head and costume come back). 16 fps, no audio. About 29 min
 * for 4 s at 480p on shyrka. Weights: workers/sdcpp/fetch-models.sh.
 *
 * Keyed options (adapterOptions.local/wan22-vace-fun): resolution ('480p' default, '720p'), steps, vaceStrength (0.6),
 * lora: a character LoRA trained on Wan2.2 T2V A14B (VACE-Fun's base model), as `{ path, strength, highNoiseStrength,
 * trigger }`. `path` names the pair `<path>_low_noise.safetensors` and `<path>_high_noise.safetensors` (ai-toolkit's
 * split, original Wan key layout) on the sd.cpp host, absolute or relative to the VACE `loras` dir; `strength` (default
 * 1) applies to both experts unless `highNoiseStrength` is set (0 leaves the high-noise expert without it); `trigger`
 * is put in front of the prompt. Since options are per project, it suits a project or a scene with one such character.
 */
export class Wan22VaceFun implements Adapter<'video.motion'> {
  readonly id = 'local/wan22-vace-fun';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly licence = {
    termsUrl: 'https://huggingface.co/alibaba-pai/Wan2.2-VACE-Fun-A14B',
    checked: '2026-11-27',
    outputOwnership: 'user' as const,
    flags: [],
    note: 'Wan2.2 VACE-Fun A14B and the lightx2v distill LoRAs are Apache-2.0; stable-diffusion.cpp is MIT. Runs locally.',
  };
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxDurationS: 10, maxReferences: 0 };
  }
  estimate(_req: RequestFor<'video.motion'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  /** The character LoRA from the `lora` option: its files on the host, the prompt tags and the trigger; undefined without one. */
  static characterLora(options: Record<string, unknown>, lorasDir: string): { files: string[]; tags: string; trigger: string; name: string } | undefined {
    const o = options.lora;
    if (o === undefined) return undefined;
    if (typeof o !== 'object' || o === null || typeof (o as { path?: unknown }).path !== 'string') throw new ReelError('invalidInput', 'local/wan22-vace-fun lora must be { path, strength?, highNoiseStrength?, trigger? }');
    const { path, strength = 1, highNoiseStrength, trigger = '' } = o as { path: string; strength?: unknown; highNoiseStrength?: unknown; trigger?: unknown };
    if (!path || /[:<>"'$`\\\s]/.test(path)) throw new ReelError('invalidInput', `local/wan22-vace-fun lora.path '${path}' must be a plain path without spaces, quotes, ':', '<', '>' or '$'`);
    const low = Number(strength);
    const high = highNoiseStrength === undefined ? low : Number(highNoiseStrength);
    if (!Number.isFinite(low) || !Number.isFinite(high)) throw new ReelError('invalidInput', 'local/wan22-vace-fun lora strengths must be numbers');
    if (typeof trigger !== 'string') throw new ReelError('invalidInput', 'local/wan22-vace-fun lora.trigger must be a string');
    const base = path.replace(/(_(low|high)_noise)?\.safetensors$/, '');
    const full = base.startsWith('/') ? base : `${lorasDir}/${base}`;
    // sd.cpp resolves a relative LoRA name against --lora-model-dir (the VACE loras dir), an absolute one as it is.
    const tags = `<lora:${base}_low_noise:${low}>${high !== 0 ? `<lora:|high_noise|${base}_high_noise:${high}>` : ''}`;
    return { files: [`${full}_low_noise.safetensors`, ...(high !== 0 ? [`${full}_high_noise.safetensors`] : [])], tags, trigger: trigger.trim(), name: base.split('/').at(-1)! };
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.motionReference) throw new ReelError('invalidInput', `${this.id} follows a moving blocking: the shot needs a layout with moves`);
    const resolution = String(ctx.options.resolution ?? '480p');
    if (resolution !== '480p' && resolution !== '720p') throw new ReelError('invalidInput', `${this.id} resolution must be 480p or 720p`);
    const [w, h] = Wan22I2V.size(resolution, req.aspect);
    const frames = Wan22I2V.frames(req.durationS);
    const steps = Number(ctx.options.steps ?? 4);
    const control = join(ctx.tmpDir, 'control');
    await mkdir(control, { recursive: true });
    await ffmpeg(['-y', '-i', req.motionReference.path, '-vf', `fps=${Wan22I2V.FPS},scale=${w}:${h}`, '-frames:v', String(frames), join(control, '%03d.png')]);
    const m = `${modelsRoot(ctx)}/wan-vace/wan22-vace-fun-a14b`;
    const low = `${m}/LowNoise/Wan2.2-VACE-Fun-A14B-low-noise-Q6_K.gguf`;
    const high = `${m}/HighNoise/Wan2.2-VACE-Fun-A14B-high-noise-Q6_k.gguf`;
    const vae = `${modelsRoot(ctx)}/wan22-i2v-a14b/split_files/vae/wan_2.1_vae.safetensors`;
    const t5 = `${modelsRoot(ctx)}/wan22-ti2v-5b/umt5-xxl-encoder-Q8_0.gguf`;
    const loraLow = 'wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217';
    const loraHigh = 'wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217';
    const ext = req.firstFrame ? extname(req.firstFrame.path) || '.png' : '';
    const guide = req.firstFrame ? ' The reference image shows the opening frame: keep its characters, costumes, set, light and rendering exactly.' : '';
    const character = Wan22VaceFun.characterLora(ctx.options, `${m}/loras`);
    const prompt = character?.trigger ? `${character.trigger}, ${req.prompt}` : req.prompt;
    const out = await runSdCli(ctx, {
      label: `wan2.2-vace-fun-a14b ${w}x${h} ${frames}f ${steps}+${steps} steps`,
      inputs: [...(req.firstFrame ? [{ name: `ref${ext}`, path: req.firstFrame.path }] : []), { name: 'control', path: control, dir: true }],
      required: [low, high, vae, t5, `${m}/loras/${loraLow}.safetensors`, `${m}/loras/${loraHigh}.safetensors`, ...(character?.files ?? [])],
      output: 'out.webm',
      args: (dir) => [
        '-M', 'vid_gen',
        '--diffusion-model', low,
        '--high-noise-diffusion-model', high,
        '--vae', vae,
        '--t5xxl', t5,
        '--lora-model-dir', `${m}/loras`,
        ...(req.firstFrame ? ['-i', `${dir}/ref${ext}`] : []),
        '--control-video', `${dir}/control`,
        '--vace-strength', String(ctx.options.vaceStrength ?? 0.6),
        '-p', `${prompt}${guide}<lora:${loraLow}:1><lora:|high_noise|${loraHigh}:1>${character?.tags ?? ''}`,
        '--cfg-scale', '1', '--high-noise-cfg-scale', '1',
        '--sampling-method', 'euler', '--high-noise-sampling-method', 'euler',
        '--steps', String(steps), '--high-noise-steps', String(steps),
        '-W', String(w), '-H', String(h),
        '--video-frames', String(frames), '--fps', String(Wan22I2V.FPS),
        '-s', String(req.seed),
        '--vae-tiling',
        '-o', `${dir}/out.webm`,
      ],
    });
    const mp4 = `${out}.mp4`;
    await ffmpeg(['-i', out, '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-movflags', '+faststart', mp4]);
    return {
      files: [{ bytes: new Uint8Array(await readFile(mp4)), ext: 'mp4', mime: 'video/mp4' }],
      model: `wan2.2-vace-fun-a14b-Q6_K+lightx2v-t2v-4step-1217${character ? `+${character.name}` : ''}@sd.cpp-${SDCPP_NIXPKGS.split('/').at(-1)!.slice(0, 12)}`,
      media: { width: w, height: h, durationS: (frames - 1) / Wan22I2V.FPS },
    };
  }
}

/**
 * RESTRICTED TIER. FLUX.3 Image Klein (5.6B) for every still, sheets and keyframes alike, 16 steps, up to 10
 * references; best open-weight editing model on the AA board (2026-11-11). FLUX Kommunity licence: output may be
 * used commercially only while you and your affiliates make under USD 5M a year. Needs
 * overrides.allowAdapters: [local/flux3-klein] (recorded in provenance).
 */
export class Flux3Klein extends SdCppImage {
  override readonly id = 'local/flux3-klein';
  override readonly version = '1';
  override readonly licence: LicenceInfo = {
    termsUrl: 'https://huggingface.co/black-forest-labs/flux-3-image-klein/resolve/main/LICENSE.md',
    checked: '2026-11-11',
    outputOwnership: 'user',
    flags: ['revenue-cap'],
    note: 'FLUX Kommunity License v1.0: commercial use of outputs only for a Qualifying User (under USD 5,000,000 gross annualized revenue incl. affiliates).',
  };
  override preset(req: RequestFor<'image'>, _options: Record<string, unknown>): [string, Preset] {
    const p = SDCPP_PRESETS['flux3-klein']!;
    if (req.references.length > p.maxRefs) throw new ReelError('invalidInput', `${this.id} takes at most ${p.maxRefs} reference images`);
    return ['flux3-klein', p];
  }
}

/** LTX-2 distilled schedule (Lightricks/LTX-2 ltx_pipelines constants, DISTILLED_SIGMA_VALUES): 8 steps, cfg 1. */
export const LTX_DISTILLED_SIGMAS = '1.0,0.99375,0.9875,0.98125,0.975,0.909375,0.725,0.421875,0.0';

/**
 * RESTRICTED TIER. Image-to-video with sound: LTX-2.5 22B distilled (Q8_0), keyframe as first frame, 24 fps,
 * the clip's own synchronized audio kept (so `keepAudio` works). LTX-2.x Community licence: free under USD 10M
 * annual revenue. Needs overrides.allowAdapters: [local/ltx25-i2v].
 * Keyed options: resolution ('480p' default, '720p').
 */
export class Ltx25I2V implements Adapter<'video.motion'> {
  readonly id = 'local/ltx25-i2v';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly licence: LicenceInfo = {
    termsUrl: 'https://github.com/Lightricks/LTX-2/blob/main/LICENSE-2_x',
    checked: '2026-11-11',
    outputOwnership: 'user',
    flags: ['revenue-cap'],
    note: 'LTX-2.x Community License: entities with annual revenue of USD 10,000,000 or more need a paid commercial licence.',
  };
  readonly requiredEnv: string[] = [];
  static readonly FPS = 24;
  limits() {
    return { maxDurationS: 10, maxReferences: 0 };
  }
  estimate(_req: RequestFor<'video.motion'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  /** LTX wants 8n+1 frames. */
  static frames(durationS: number): number {
    return Math.ceil((durationS * Ltx25I2V.FPS) / 8) * 8 + 1;
  }
  static size(resolution: string, aspect: '16:9' | '4:3'): [number, number] {
    const h = resolution === '720p' ? 704 : 480;
    const w = Math.round((h * (aspect === '4:3' ? 4 / 3 : 16 / 9)) / 32) * 32;
    return [w, h];
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.firstFrame) throw new ReelError('invalidInput', `${this.id} is image-to-video: the shot needs a keyframe`);
    const resolution = String(ctx.options.resolution ?? '480p');
    if (resolution !== '480p' && resolution !== '720p') throw new ReelError('invalidInput', `${this.id} resolution must be 480p or 720p`);
    const [w, h] = Ltx25I2V.size(resolution, req.aspect);
    const frames = Ltx25I2V.frames(req.durationS);
    const m = `${modelsRoot(ctx)}/ltx25`;
    const dit = `${m}/distilled/ltx-2.5-22b-distilled-transformer-Q8_0.gguf`;
    const vae = `${m}/vae/ltx-2.5-video-vae-conv-bf16.safetensors`;
    const avae = `${m}/vae/ltx-2.5-audio-vae-bf16.safetensors`;
    const te = `${m}/gemma4-12b-with-proj-ltx-2.5-Q8_0.gguf`;
    const ext = extname(req.firstFrame.path) || '.png';
    const out = await runSdCli(ctx, {
      label: `ltx-2.5-distilled ${w}x${h} ${frames}f`,
      inputs: [{ name: `first${ext}`, path: req.firstFrame.path }],
      required: [dit, vae, avae, te],
      output: 'out.webm',
      args: (dir) => [
        '-M', 'vid_gen',
        '--diffusion-model', dit,
        '--vae', vae,
        '--audio-vae', avae,
        '--llm', te,
        '-i', `${dir}/first${ext}`,
        '-p', req.prompt,
        '-n', 'worst quality, low quality, blurry, distorted, artifacts, extra limbs, disembodied hands',
        '--cfg-scale', '1', '--sampling-method', 'euler', '--sigmas', LTX_DISTILLED_SIGMAS,
        '-W', String(w), '-H', String(h),
        '--video-frames', String(frames), '--fps', String(Ltx25I2V.FPS),
        '-s', String(req.seed),
        '--vae-tiling',
        '-o', `${dir}/out.webm`,
      ],
    });
    const mp4 = `${out}.mp4`;
    await ffmpeg(['-i', out, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', mp4]);
    return {
      files: [{ bytes: new Uint8Array(await readFile(mp4)), ext: 'mp4', mime: 'video/mp4' }],
      model: `ltx-2.5-22b-distilled-Q8_0@sd.cpp-${SDCPP_NIXPKGS.split('/').at(-1)!.slice(0, 12)}`,
      media: { width: w, height: h, durationS: (frames - 1) / Ltx25I2V.FPS },
    };
  }
}

/** sd.cpp built from an upstream commit with native HyperFlow H3 Flash support (workers/sdcpp/sdcpp-h3.nix). */
const SDCPP_H3_NIX = fileURLToPath(new URL('../../../workers/sdcpp/sdcpp-h3.nix', import.meta.url));
const SDCPP_H3_REV = '32d516c0197e';

const H3_LICENCE: LicenceInfo = {
  termsUrl: 'https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE',
  checked: '2026-11-11',
  outputOwnership: 'unclear',
  flags: ['territory', 'revenue-cap', 'branding'],
  note: 'MiniMax H3 Community License (HyperFlow H3 Flash inherits it): not licensed in the EU, UK, South Korea or USA ("Excluded Territories"); outputs may not be used there either; above USD 20M revenue a separate authorization; commercial products must display "MiniMax H3". Test use at the user\'s own decision (2026-11-11).',
};

/** 24 fps, frame counts on the 17k+5 grid. */
export function h3Frames(durationS: number): number {
  return Math.max(5, Math.ceil((durationS * 24 - 5) / 17) * 17 + 5);
}
export function h3Size(resolution: string, aspect: '16:9' | '4:3'): [number, number] {
  const h = resolution === '768p' ? 768 : 480;
  const w = Math.round((h * (aspect === '4:3' ? 4 / 3 : 16 / 9)) / 32) * 32;
  return [w, h];
}

/** One HyperFlow H3 Flash (14B, MiniMax H3 distilled) first-frame-to-audio-video run; returns [mp4 with audio, frames]. */
async function runH3(ctx: RunContext, a: { label: string; firstFrame: InputFile; prompt: string; durationS: number; aspect: '16:9' | '4:3'; seed: number }): Promise<{ mp4: string; frames: number; w: number; h: number }> {
  const resolution = String(ctx.options.resolution ?? '480p');
  if (resolution !== '480p' && resolution !== '768p') throw new ReelError('invalidInput', 'H3 resolution must be 480p or 768p');
  const steps = Number(ctx.options.steps ?? 6);
  if (![4, 6, 8].includes(steps)) throw new ReelError('invalidInput', 'HyperFlow H3 Flash runs 4, 6 or 8 steps');
  const [w, h] = h3Size(resolution, a.aspect);
  const frames = h3Frames(a.durationS);
  const m = `${modelsRoot(ctx)}/minimax-h3`;
  const dit = `${m}/fl2va_gguf/minimax_h3_fl2va_hyperflow_flash_14b-Q8_0.gguf`;
  const te = `${m}/qwen3vl_32b_minimax_h3-Q4_K_M.gguf`;
  const vae = `${m}/vae/minimax_h3_video_vae_fp16.safetensors`;
  const avae = `${m}/vae/minimax_h3_audio_vae_fp32.safetensors`;
  const ext = extname(a.firstFrame.path) || '.png';
  const out = await runSdCli(ctx, {
    label: `${a.label} ${w}x${h} ${frames}f ${steps} steps`,
    inputs: [{ name: `first${ext}`, path: a.firstFrame.path }, { name: 'sdcpp-h3.nix', path: SDCPP_H3_NIX }],
    required: [dit, te, vae, avae],
    output: 'out.webm',
    installable: (dir) => `--impure --expr "import ${dir}/sdcpp-h3.nix"`,
    args: (dir) => [
      '-M', 'vid_gen',
      '--diffusion-model', dit,
      '--llm', te,
      '--vae', vae,
      '--audio-vae', avae,
      '-i', `${dir}/first${ext}`,
      '-p', a.prompt,
      '--sampling-method', 'euler', '--cfg-scale', '1', '--sigmas', `hyperflow-h3-flash-${steps}`,
      '-W', String(w), '-H', String(h),
      '--video-frames', String(frames), '--fps', '24',
      '-s', String(a.seed),
      '--vae-tiling',
      '-o', `${dir}/out.webm`,
    ],
  });
  const mp4 = `${out}.mp4`;
  await ffmpeg(['-i', out, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '16', '-preset', 'slow', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', mp4]);
  return { mp4, frames, w, h };
}

/**
 * RESTRICTED TIER, TERRITORY-EXCLUDED. Motion shots with HyperFlow H3 Flash: the keyframe is the first frame and
 * the clip comes with its own synchronized sound. See H3_LICENCE: the licence excludes the UK.
 * Keyed options: resolution ('480p' default, '768p'), steps (4, 6, 8; default 6).
 */
export class HyperFlowH3 implements Adapter<'video.motion'> {
  readonly id = 'local/hyperflow-h3';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly licence = H3_LICENCE;
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxDurationS: 15, maxReferences: 0 };
  }
  estimate(_req: RequestFor<'video.motion'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.firstFrame) throw new ReelError('invalidInput', `${this.id} needs a keyframe`);
    const r = await runH3(ctx, { label: 'hyperflow-h3-flash', firstFrame: req.firstFrame, prompt: req.prompt, durationS: req.durationS, aspect: req.aspect, seed: req.seed });
    return {
      files: [{ bytes: new Uint8Array(await readFile(r.mp4)), ext: 'mp4', mime: 'video/mp4' }],
      model: `hyperflow-h3-flash-14b-fl2va-Q8_0@sd.cpp-${SDCPP_H3_REV}`,
      media: { width: r.w, height: r.h, durationS: r.frames / 24 },
    };
  }
}

/**
 * RESTRICTED TIER, TERRITORY-EXCLUDED. Talking shots where H3 speaks the line itself (picture and voice in one
 * pass, like Veo): first frame = keyframe, the prompt quotes the line, the clip runs as long as our picked line
 * plus a breath. The output carries the generated speech as a 'dialogue' track, which assembly uses instead of
 * the TTS take; the TTS take only sets the length. The voice is H3's, so it can differ between shots.
 */
export class HyperFlowH3Talking implements Adapter<'video.talking'> {
  readonly id = 'local/hyperflow-h3-talking';
  readonly version = '1';
  readonly capability = 'video.talking' as const;
  readonly licence = H3_LICENCE;
  readonly requiredEnv: string[] = [];
  limits() {
    return { maxDurationS: 15 };
  }
  estimate(_req: RequestFor<'video.talking'>): CostEstimate {
    return { usd: 0, basis: 'local GPU' };
  }
  static prompt(req: RequestFor<'video.talking'>): string {
    return `${req.prompt} He says, in English, clearly and with every word audible: "${req.text}" Only his voice and faint room tone; no music.`;
  }
  async run(req: RequestFor<'video.talking'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.text) throw new ReelError('invalidInput', `${this.id} needs the line text (is it in SPEAKING_TALKING_ADAPTERS?)`);
    const r = await runH3(ctx, { label: 'hyperflow-h3-flash talking', firstFrame: firstFrameOf(req, this.id), prompt: HyperFlowH3Talking.prompt(req), durationS: req.audioDurationS + 0.6, aspect: '16:9', seed: req.seed });
    const wav = `${r.mp4}.dialogue.wav`;
    // Trailing silence off, so the shot ends when he stops talking.
    await ffmpeg(['-i', r.mp4, '-vn', '-af', 'areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.25,areverse', '-ar', '48000', wav]);
    return {
      files: [
        { bytes: new Uint8Array(await readFile(r.mp4)), ext: 'mp4', mime: 'video/mp4' },
        { bytes: new Uint8Array(await readFile(wav)), ext: 'wav', mime: 'audio/wav', role: 'dialogue' },
      ],
      model: `hyperflow-h3-flash-14b-fl2va-Q8_0@sd.cpp-${SDCPP_H3_REV}`,
      media: { width: r.w, height: r.h, durationS: r.frames / 24 },
    };
  }
}
