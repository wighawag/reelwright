import { firstFrameOf, type Adapter, type AdapterResult, type CostEstimate, type RequestFor, type RunContext } from '../../core/adapter.ts';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ReelError } from '../../core/errors.ts';
import { ffmpeg, probe, videoStream } from '../../media/ffmpeg.ts';
import { estimateSpeechS } from '../../core/graph.ts';
import { hashCanonical } from '../../core/hash.ts';
import { audioFile, blockBytes, GEMINI_ENV, GOOGLE_LICENCE, imageBlock, interact, outputs, type Interaction } from './gemini.ts';

/*
 * Prices checked 2026-10-29 at https://ai.google.dev/gemini-api/docs/pricing.
 * Estimates use these; actual cost is computed from reported token usage where available.
 */
const usdTokens = (it: Interaction, inPerM: number, outPerM: number, thoughtPerM = 0) => {
  const u = it.usage;
  if (!u?.total_output_tokens) return undefined;
  return ((u.total_input_tokens ?? 0) * inPerM + (u.total_output_tokens ?? 0) * outPerM + (u.total_thought_tokens ?? 0) * thoughtPerM) / 1e6;
};

abstract class Google<C extends 'image' | 'tts' | 'video.motion' | 'video.talking' | 'music' | 'llm'> implements Adapter<C> {
  abstract readonly id: string;
  abstract readonly version: string;
  abstract readonly capability: C;
  readonly licence = GOOGLE_LICENCE;
  readonly requiredEnv = [GEMINI_ENV];
  limits() {
    return {};
  }
  abstract estimate(req: RequestFor<C>): CostEstimate;
  abstract run(req: RequestFor<C>, ctx: RunContext): Promise<AdapterResult>;
}

const IMAGE_PRICE = { '1K': 0.0336, '2K': 0.0504, '4K': 0.113 } as const;

export class NanoBanana21 extends Google<'image'> {
  readonly id = 'google/nano-banana-2.1';
  readonly version = '2'; // 2: JPEG output (the API rejects image/png as a response type, 2026-10-29)
  readonly capability = 'image' as const;
  readonly model = 'gemini-nano-banana-2.1';
  limits() {
    return { maxReferences: 14 };
  }
  estimate(req: RequestFor<'image'>): CostEstimate {
    const refs = req.references.length * 1100 * 1.5e-6; // input image tokens, upper bound
    // Billed usage includes the model's thinking: measured $0.0685 to $0.0860 per 2K sheet (no refs) on 2026-10-29.
    const thinking = 0.024;
    return { usd: Math.round((IMAGE_PRICE[req.size] + thinking + refs) * 1e5) / 1e5, basis: `1 image ${req.size} @ ${IMAGE_PRICE[req.size]} + thinking ~${thinking} + ${req.references.length} refs` };
  }
  async run(req: RequestFor<'image'>, ctx: RunContext): Promise<AdapterResult> {
    if (req.references.length > 14) throw new ReelError('invalidInput', `${this.id} takes at most 14 reference images`);
    const refsNote = req.references.length ? `\nReference images, in order: ${req.references.map((r, i) => `${i + 1}) ${r.role}`).join(', ')}.` : '';
    const neg = req.negative.length ? `\nAvoid: ${req.negative.join(', ')}.` : '';
    const it = await interact(ctx, {
      model: this.model,
      input: [{ type: 'text', text: req.prompt + refsNote + neg }, ...(await Promise.all(req.references.map(imageBlock)))],
      response_format: { type: 'image', mime_type: 'image/jpeg', aspect_ratio: req.aspect, image_size: req.size },
      generation_config: { seed: req.seed },
    });
    const img = outputs(it, 'image').at(-1);
    if (!img) throw new ReelError('providerFailure', `${this.id} returned no image (possibly filtered by safety policy)`);
    return {
      files: [{ bytes: await blockBytes(ctx, img), ext: (img.mime_type ?? 'image/jpeg').includes('png') ? 'png' : 'jpg', mime: img.mime_type ?? 'image/jpeg' }],
      model: it.model ?? this.model,
      providerRequestId: it.id,
      ...(usdTokens(it, 1.5, 30, 7.5) !== undefined ? { actualUsd: usdTokens(it, 1.5, 30, 7.5)! } : {}),
    };
  }
}

export class FlashTts38 extends Google<'tts'> {
  readonly id = 'google/flash-tts-3.8';
  readonly version = '2'; // 2: one designed voice shared by concurrent takes; voice id recorded per take
  readonly capability = 'tts' as const;
  readonly model = 'gemini-3.8-flash-tts';
  estimate(req: RequestFor<'tts'>): CostEstimate {
    // USD 0.50/M text in, 9.00/M audio out at 25 tokens/s, until 2026-12-31 (doubles from 2027-01-01).
    const s = estimateSpeechS(req.text);
    const usd = (req.text.length / 4) * 0.5e-6 + s * 25 * 9e-6;
    return { usd: Math.round(usd * 1e6) / 1e6, basis: `~${s.toFixed(1)}s speech` };
  }
  /** In-flight voice designs by memo key, so takes generated concurrently share one voice. */
  static #designing = new Map<string, Promise<string>>();
  async #voice(req: RequestFor<'tts'>, ctx: RunContext): Promise<string> {
    if (req.voice.mode !== 'design') {
      if (!req.voice.voiceId) throw new ReelError('invalidInput', `voice mode '${req.voice.mode}' needs voiceId`);
      return req.voice.voiceId;
    }
    // A designed voice is created once per description and reused, so every line of a character sounds the same.
    const memoKey = `google-voice-${hashCanonical({ model: this.model, d: req.voice.description, g: req.voice.gender, l: req.voice.language })}`;
    const memo = await ctx.memo.get<{ voiceId: string }>(memoKey);
    if (memo) return memo.voiceId;
    const inflight = FlashTts38.#designing.get(memoKey);
    if (inflight) return inflight;
    const p = this.#design(req, ctx, memoKey);
    FlashTts38.#designing.set(memoKey, p);
    try {
      return await p;
    } finally {
      FlashTts38.#designing.delete(memoKey);
    }
  }
  async #design(req: RequestFor<'tts'>, ctx: RunContext, memoKey: string): Promise<string> {
    const key = ctx.secret(GEMINI_ENV);
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/voices', {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
      body: JSON.stringify({
        store: true,
        voice: {
          model: this.model,
          type: 'prompted',
          display_name: `reelwright ${req.voice.name ?? ''}`.trim().slice(0, 60),
          ...(req.voice.gender ? { gender: req.voice.gender } : {}),
          language_code: req.voice.language ?? 'en-GB',
          prompted: { input: req.voice.description },
        },
      }),
      signal: ctx.signal,
    });
    if (!res.ok) throw new ReelError('providerFailure', `voice design failed: HTTP ${res.status} ${(await res.text()).slice(0, 400)}`);
    const j = (await res.json()) as { name?: string; id?: string; voice_id?: string };
    const voiceId = j.voice_id ?? j.id ?? j.name?.split('/').at(-1);
    if (!voiceId) throw new ReelError('providerFailure', 'voice design returned no voice id');
    await ctx.memo.set(memoKey, { voiceId, description: req.voice.description, createdAt: new Date().toISOString() });
    ctx.log.info(`designed voice ${voiceId} for ${req.voice.name ?? 'character'}`);
    return voiceId;
  }
  async run(req: RequestFor<'tts'>, ctx: RunContext): Promise<AdapterResult> {
    const voice = await this.#voice(req, ctx);
    const it = await interact(ctx, {
      model: this.model,
      input: [{ type: 'user_input', content: [{ type: 'text', text: req.text, annotations: [{ type: 'speech_metadata', style: req.direction }] }] }],
      response_format: { type: 'audio' },
      generation_config: { seed: req.seed, speech_config: [{ voice }] },
    });
    const a = outputs(it, 'audio').at(-1);
    if (!a) throw new ReelError('providerFailure', `${this.id} returned no audio`);
    const f = audioFile(await blockBytes(ctx, a), a.mime_type, a);
    return { files: [f], model: it.model ?? this.model, providerRequestId: it.id, voiceId: voice, ...(usdTokens(it, 0.5, 9) !== undefined ? { actualUsd: usdTokens(it, 0.5, 9)! } : {}) };
  }
}

export class OmniFlash11 extends Google<'video.motion'> {
  readonly id = 'google/omni-flash-1.1';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly model = 'gemini-omni-1.1-flash';
  limits() {
    return { maxDurationS: 10 };
  }
  estimate(req: RequestFor<'video.motion'>): CostEstimate {
    const s = Math.min(10, Math.max(3, Math.ceil(req.durationS)));
    const perS = req.resolution === '1080p' ? 0.2 : 0.1;
    return { usd: Math.round(s * perS * 1000) / 1000, basis: `~${s}s @ ${perS}/s (${req.resolution})` };
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (req.durationS > 10) throw new ReelError('invalidInput', `${this.id} makes at most 10 s per clip; split the shot`);
    const images = [...(req.firstFrame ? [req.firstFrame] : []), ...req.references];
    const guide = [
      req.firstFrame ? 'The first image is the exact opening frame of the shot.' : '',
      req.references.length ? `The ${req.firstFrame ? 'other images are' : 'images are'} identity references for the characters; keep their faces, hair and costume identical.` : '',
      `The shot lasts about ${Math.ceil(req.durationS)} seconds.`,
    ].join(' ');
    const it = await interact(
      ctx,
      {
        model: this.model,
        input: [...(await Promise.all(images.map(imageBlock))), { type: 'text', text: `${req.prompt}\n${guide}` }],
        response_format: { type: 'video', resolution: req.resolution, aspect_ratio: req.aspect },
        generation_config: { seed: req.seed },
      },
      { background: true, pollMs: 8000 },
    );
    const v = outputs(it, 'video').at(-1);
    if (!v) throw new ReelError('providerFailure', `${this.id} returned no video (possibly filtered by safety policy)`);
    return { files: [{ bytes: await blockBytes(ctx, v), ext: 'mp4', mime: 'video/mp4' }], model: it.model ?? this.model, providerRequestId: it.id, ...(usdTokens(it, 1.5, 17.5) !== undefined ? { actualUsd: usdTokens(it, 1.5, 17.5)! } : {}) };
  }
}

/*
 * Gemini Omni 1.2 Flash (checked 2026-11-13 at https://ai.google.dev/gemini-api/docs/omni and /docs/pricing):
 * 3 to 15 s in whole seconds via response_format.duration; output billed at USD 12/M tokens, 5,792 tokens per
 * second of 720p (about USD 0.07/s), 8,688/s at 1080p; thinking at USD 9/M (measured ~750 tokens per clip).
 * Audio inputs and audio references are rejected by the API (INVALID_ARGUMENT, probed 2026-11-13), so the
 * talking adapter cannot be given a voice reference: it speaks the line in a voice it makes from the prompt.
 */
const OMNI12_TOKENS_PER_S = { '360p': 1931, '720p': 5792, '1080p': 8688 } as const;
/** Omni has no 480p; a 480p request is made at 360p (assembly scales to the delivery size). */
const omniRes = (r: '480p' | '720p' | '1080p') => (r === '480p' ? '360p' : r);
const OMNI12_THINKING_USD = 0.007;
const omni12Usd = (s: number, res: keyof typeof OMNI12_TOKENS_PER_S) => Math.round((s * OMNI12_TOKENS_PER_S[res] * 12e-6 + OMNI12_THINKING_USD) * 1000) / 1000;
/** Omni 1.2 bills its output tokens at the video rate and its thinking at the text rate. */
const omni12Actual = (it: Interaction) => usdTokens(it, 1.5, 12, 9);

/** Pure: the clip length (whole seconds, 3 to 15) to ask Omni for a line of the given length: room for slower delivery plus a beat. */
export function omniTalkingDurationS(lineS: number): number {
  return Math.min(15, Math.max(3, Math.ceil(lineS * 1.15 + 1)));
}

/** Pure: the Omni talking prompt: the shot, the quoted line and (when known) the voice, the same words in every shot. */
export function omniTalkingPrompt(req: Pick<RequestFor<'video.talking'>, 'prompt' | 'text' | 'voice' | 'audioDurationS' | 'lastFrame'>): string {
  return [
    req.lastFrame
      ? 'The first image is the exact opening frame of the shot and the second image its exact closing frame: move from one to the other in one continuous take while the line is spoken.'
      : 'The image is the exact opening frame of the shot.',
    req.prompt,
    `The person on screen says, in English, clearly and with every word audible: "${req.text}"`,
    req.voice ? `Voice: ${req.voice}.` : '',
    `The line takes about ${Math.round(req.audioDurationS)} seconds; afterwards the speaker holds still and says nothing more.`,
    'Only that one voice and faint room tone; no music, no other voices. No subtitles or on-screen text.',
  ]
    .filter(Boolean)
    .join(' ');
}

/**
 * Omni 1.2 video extension through multi-turn (docs, 2026-11-13): a take made by the model is continued by a new
 * interaction with previous_interaction_id, 3 to 10 s per turn, up to 30 s in all, and spoken dialogue is supported.
 * Probed 2026-11-13: each turn returns the whole video so far, re-rendered (picture and sound), and bills only the
 * new seconds as output; the earlier video counts as input tokens.
 */
export const OMNI12_EXTEND_MAX_S = 10;
export const OMNI12_CHAIN_MAX_S = 30;

/** Pure: the seconds to ask for when a line is spoken in an extension turn (the talking rule or the shot's clipS, capped at 10). */
export function omniExtendDurationS(lineS: number, clipS?: number): number {
  return Math.min(OMNI12_EXTEND_MAX_S, clipS !== undefined ? Math.max(3, clipS) : omniTalkingDurationS(lineS));
}

/** Pure: the seconds to ask for in a talking shot that starts from an image (the shot's clipS, else the talking rule). */
export function omniClipS(lineS: number, clipS?: number): number {
  return clipS !== undefined ? Math.min(15, Math.max(3, clipS)) : omniTalkingDurationS(lineS);
}

/** Pure: the prompt of an extension turn: same take, same camera, same man and voice, speaking at once. */
export function omniExtendPrompt(req: Pick<RequestFor<'video.talking'>, 'prompt' | 'text' | 'voice'>, durationS: number): string {
  return [
    'Extend this video: continue the same unbroken take, with the same static camera and the same framing, the same man and the same voice as before.',
    req.prompt,
    `He starts speaking straight away and says, in English, clearly and with every word audible: "${req.text}"`,
    req.voice ? `Voice: ${req.voice}.` : '',
    `The line fits within the ${durationS} seconds of this part; when it is finished he holds still and says nothing more.`,
    'Only that one voice and faint room tone; no music, no other voices. No subtitles or on-screen text.',
  ]
    .filter(Boolean)
    .join(' ');
}

async function omni12(ctx: RunContext, body: { input: unknown[]; resolution: string; aspect: string; durationS: number; seed: number; previous?: string }) {
  const it = await interact(
    ctx,
    {
      model: 'gemini-omni-1.2-flash',
      ...(body.previous ? { previous_interaction_id: body.previous } : {}),
      input: body.input,
      response_format: { type: 'video', resolution: body.resolution, aspect_ratio: body.aspect, duration: `${body.durationS}s` },
      generation_config: { seed: body.seed },
    },
    { background: true, pollMs: 8000 },
  );
  const v = outputs(it, 'video').at(-1);
  if (!v) throw new ReelError('providerFailure', `gemini-omni-1.2-flash returned no video (possibly filtered by safety policy)`);
  return { it, bytes: await blockBytes(ctx, v) };
}

export class OmniFlash12 extends Google<'video.motion'> {
  readonly id = 'google/omni-flash-1.2';
  readonly version = '1';
  readonly capability = 'video.motion' as const;
  readonly model = 'gemini-omni-1.2-flash';
  limits() {
    return { maxDurationS: 15 };
  }
  estimate(req: RequestFor<'video.motion'>): CostEstimate {
    const s = Math.min(15, Math.max(3, Math.ceil(req.durationS)));
    return { usd: omni12Usd(s, omniRes(req.resolution)), basis: `${s}s @ ${OMNI12_TOKENS_PER_S[omniRes(req.resolution)]} tok/s x 12/M (${omniRes(req.resolution)}) + thinking` };
  }
  async run(req: RequestFor<'video.motion'>, ctx: RunContext): Promise<AdapterResult> {
    if (req.durationS > 15) throw new ReelError('invalidInput', `${this.id} makes at most 15 s per clip; split the shot`);
    if (req.references.length + (req.firstFrame ? 1 : 0) + (req.lastFrame ? 1 : 0) > 6) throw new ReelError('invalidInput', `${this.id} takes at most 6 images`);
    if (req.lastFrame && req.durationS > 10) throw new ReelError('invalidInput', `${this.id} interpolates between a first and a last frame for at most 10 s; shorten the shot`);
    const s = Math.max(3, Math.ceil(req.durationS));
    const images = [...(req.firstFrame ? [req.firstFrame] : []), ...(req.lastFrame ? [req.lastFrame] : []), ...req.references];
    const guide = [
      req.firstFrame && req.lastFrame
        ? 'The first image is the exact opening frame of the shot and the second image its exact closing frame: animate the action from one to the other in one continuous take.'
        : req.firstFrame
          ? 'The first image is the exact opening frame of the shot.'
          : '',
      req.references.length ? `The ${req.firstFrame ? 'other images are' : 'images are'} identity references for the characters; keep their faces, hair and costume identical.` : '',
    ].join(' ');
    const { it, bytes } = await omni12(ctx, { input: [...(await Promise.all(images.map(imageBlock))), { type: 'text', text: `${req.prompt}\n${guide}`.trim() }], resolution: req.resolution, aspect: req.aspect, durationS: s, seed: req.seed });
    const usd = omni12Actual(it);
    return { files: [{ bytes, ext: 'mp4', mime: 'video/mp4' }], model: it.model ?? this.model, providerRequestId: it.id, ...(usd !== undefined ? { actualUsd: usd } : {}) };
  }
}

/**
 * Omni 1.2 for talking shots: the keyframe is the first frame and Omni speaks the line itself (it is in
 * SPEAKING_TALKING_ADAPTERS, so the request carries the words and the voice description). The picked TTS take only
 * sets the length; the API takes no audio, so the voice is Omni's and is made afresh for every shot. The output's
 * 'dialogue' track replaces the TTS take in assembly.
 */
export class OmniFlash12Talking extends Google<'video.talking'> {
  readonly id = 'google/omni-flash-1.2-talking';
  readonly version = '1';
  readonly capability = 'video.talking' as const;
  readonly model = 'gemini-omni-1.2-flash';
  limits() {
    return { maxDurationS: 15 };
  }
  estimate(req: RequestFor<'video.talking'>): CostEstimate {
    const res = omniRes(req.resolution);
    if (req.extend) {
      // The new seconds as output, plus the chain so far as input (unknown before the previous take exists: up to 20 s).
      const s = omniExtendDurationS(req.audioDurationS, req.clipS);
      const history = 20 * OMNI12_TOKENS_PER_S[res] * 1.5e-6;
      return { usd: Math.round((omni12Usd(s, res) + history) * 1000) / 1000, basis: `extension ${s}s @ ${OMNI12_TOKENS_PER_S[res]} tok/s x 12/M (${res}) + thinking + up to 20s of history as input` };
    }
    const s = omniClipS(req.audioDurationS, req.clipS);
    return { usd: omni12Usd(s, res), basis: `${s}s @ ${OMNI12_TOKENS_PER_S[res]} tok/s x 12/M (${res}) + thinking` };
  }
  async run(req: RequestFor<'video.talking'>, ctx: RunContext): Promise<AdapterResult> {
    if (!req.text) throw new ReelError('invalidInput', `${this.id} needs the line text (is it in SPEAKING_TALKING_ADAPTERS?)`);
    let segmentStartS = 0;
    let call: Parameters<typeof omni12>[1];
    if (req.extend) {
      if (!req.extend.previousRequestId) throw new ReelError('invalidInput', `${this.id} can only extend a take it made itself (the previous take has no interaction id)`);
      segmentStartS = (await videoStream(req.extend.previous.path)).durationS;
      const s = omniExtendDurationS(req.audioDurationS, req.clipS);
      if (Math.round(segmentStartS) + s > OMNI12_CHAIN_MAX_S)
        throw new ReelError('invalidInput', `extending a ${segmentStartS}s take by ${s}s exceeds Omni's ${OMNI12_CHAIN_MAX_S}s per chain; start a new chain (continuity: cut-frame)`);
      call = { previous: req.extend.previousRequestId, input: [{ type: 'text', text: omniExtendPrompt(req, s) }], resolution: omniRes(req.resolution), aspect: '16:9', durationS: s, seed: req.seed };
    } else {
      const s = omniClipS(req.audioDurationS, req.clipS);
      if (req.lastFrame && s > 10) throw new ReelError('invalidInput', `${this.id} interpolates between a first and a last frame for at most 10 s; this line needs ${s} s`);
      call = { input: [await imageBlock(firstFrameOf(req, this.id)), ...(req.lastFrame ? [await imageBlock(req.lastFrame)] : []), { type: 'text', text: omniTalkingPrompt(req) }], resolution: omniRes(req.resolution), aspect: '16:9', durationS: s, seed: req.seed };
    }
    const { it, bytes } = await omni12(ctx, call);
    const mp4 = join(ctx.tmpDir, `omni-${it.id.slice(-12)}.mp4`);
    const wav = `${mp4}.dialogue.wav`;
    await writeFile(mp4, bytes);
    // This shot's own speech (an extension's output starts with the whole chain so far). Trailing silence off, so
    // the shot ends when he stops talking; the start stays aligned with the picture.
    await ffmpeg([...(segmentStartS ? ['-ss', String(segmentStartS)] : []), '-i', mp4, '-vn', '-af', 'areverse,silenceremove=start_periods=1:start_threshold=-45dB:start_silence=0.25,areverse', '-ar', '48000', wav]);
    const usd = omni12Actual(it);
    let media: Record<string, number> | undefined;
    if (req.extend) {
      const p = await probe(mp4);
      media = { ...(p.durationS !== undefined ? { durationS: p.durationS } : {}), ...(p.width ? { width: p.width, height: p.height! } : {}), segmentStartS };
    }
    return {
      files: [
        { bytes, ext: 'mp4', mime: 'video/mp4' },
        { bytes: new Uint8Array(await readFile(wav)), ext: 'wav', mime: 'audio/wav', role: 'dialogue' },
      ],
      model: it.model ?? this.model,
      providerRequestId: it.id,
      ...(media ? { media } : {}),
      ...(usd !== undefined ? { actualUsd: usd } : {}),
    };
  }
}

export class Lyria extends Google<'music'> {
  readonly id = 'google/lyria';
  readonly version = '1';
  readonly capability = 'music' as const;
  /** Short cues use the 30 s Clip model; longer pieces the full-song model. */
  modelFor(req: RequestFor<'music'>, ctx?: RunContext) {
    const forced = ctx?.options.model;
    if (typeof forced === 'string') return forced;
    return req.durationS <= 30 ? 'lyria-3-clip-preview' : 'lyria-3.5';
  }
  estimate(req: RequestFor<'music'>): CostEstimate {
    const m = this.modelFor(req);
    return { usd: m === 'lyria-3-clip-preview' ? 0.04 : 0.08, basis: `1 ${m} request` };
  }
  async run(req: RequestFor<'music'>, ctx: RunContext): Promise<AdapterResult> {
    const model = this.modelFor(req, ctx);
    const it = await interact(ctx, { model, input: req.prompt, generation_config: { seed: req.seed } }, { background: true, pollMs: 4000 });
    const a = outputs(it, 'audio').at(-1);
    if (!a) throw new ReelError('providerFailure', `${model} returned no audio`);
    const f = audioFile(await blockBytes(ctx, a), a.mime_type ?? 'audio/mp3', a);
    return { files: [f], model, providerRequestId: it.id, text: outputs(it, 'text').map((t) => t.text).join('\n') || undefined } as AdapterResult;
  }
}

export class GeminiFlashText extends Google<'llm'> {
  readonly id = 'google/gemini-3.8-flash';
  readonly version = '1';
  readonly capability = 'llm' as const;
  readonly model = 'gemini-3.8-flash';
  estimate(req: RequestFor<'llm'>): CostEstimate {
    // Rough: priced like a Flash model; drafting a scene costs well under a cent.
    const inTok = (req.system.length + req.prompt.length) / 4;
    return { usd: Math.round((inTok * 0.5e-6 + 4000 * 3e-6) * 1e5) / 1e5, basis: `~${Math.round(inTok)} input tokens` };
  }
  async run(req: RequestFor<'llm'>, ctx: RunContext): Promise<AdapterResult> {
    const it = await interact(ctx, {
      model: this.model,
      system_instruction: req.system,
      input: req.prompt,
      generation_config: { seed: req.seed },
    });
    const text = outputs(it, 'text').map((t) => t.text ?? '').join('');
    if (!text) throw new ReelError('providerFailure', `${this.id} returned no text`);
    return { files: [{ bytes: new TextEncoder().encode(text), ext: 'txt', mime: 'text/plain' }], text, model: it.model ?? this.model, providerRequestId: it.id };
  }
}

export const googleAdapters = () => [new NanoBanana21(), new FlashTts38(), new OmniFlash11(), new OmniFlash12(), new OmniFlash12Talking(), new Lyria(), new GeminiFlashText()];
