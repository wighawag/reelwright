import { readFile } from 'node:fs/promises';
import type { InputFile, RunContext } from '../../core/adapter.ts';
import { ReelError } from '../../core/errors.ts';

export const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const GEMINI_ENV = 'GEMINI_API_KEY';
export const GOOGLE_LICENCE = {
  termsUrl: 'https://ai.google.dev/gemini-api/terms',
  checked: '2026-10-29',
  outputOwnership: 'not-claimed' as const,
  flags: [],
  note: "Google won't claim ownership over generated content; paid-tier content is not used to improve Google products.",
};

export interface ContentBlock {
  type: string;
  text?: string;
  data?: string;
  uri?: string;
  mime_type?: string;
  sample_rate?: number;
  channels?: number;
}

export interface Interaction {
  id: string;
  status: 'in_progress' | 'requires_action' | 'completed' | 'failed' | 'cancelled' | 'incomplete' | 'requires_continuation';
  model?: string;
  steps?: Array<{ type: string; content?: ContentBlock[] }>;
  usage?: { total_input_tokens?: number; total_output_tokens?: number; total_thought_tokens?: number };
  error?: { message?: string };
}

export async function imageBlock(f: InputFile): Promise<ContentBlock> {
  return { type: 'image', mime_type: f.mime, data: (await readFile(f.path)).toString('base64') };
}

async function call(ctx: RunContext, method: 'GET' | 'POST', path: string, body?: unknown): Promise<unknown> {
  const key = ctx.secret(GEMINI_ENV);
  let lastErr = '';
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
    let res: Response;
    try {
      res = await fetch(`${GEMINI_BASE}${path}`, {
        method,
        headers: { 'x-goog-api-key': key, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: ctx.signal,
      });
    } catch (e) {
      lastErr = `network error: ${(e as Error).message}`;
      continue;
    }
    if (res.ok) return res.json();
    const text = (await res.text()).slice(0, 800);
    lastErr = `HTTP ${res.status}: ${text}`;
    // Only retry when the request certainly did not run (rate limit, overload).
    if (res.status !== 429 && res.status !== 503) break;
    ctx.log.warn(`gemini ${path} ${res.status}, retrying`);
  }
  throw new ReelError('providerFailure', `Gemini API ${method} ${path} failed: ${lastErr}`);
}

/**
 * Create an interaction. Long-running ones (video) run in the background; the id is
 * journalled first so an interrupted run resumes polling instead of paying again.
 */
export async function interact(ctx: RunContext, body: Record<string, unknown>, opts: { background?: boolean; pollMs?: number; timeoutMs?: number } = {}): Promise<Interaction> {
  let it: Interaction;
  const resumed = opts.background ? await ctx.job.get() : undefined;
  if (resumed) {
    ctx.log.info(`resuming interaction ${resumed}`);
    it = (await call(ctx, 'GET', `/interactions/${resumed}`)) as Interaction;
  } else {
    it = (await call(ctx, 'POST', '/interactions', opts.background ? { ...body, background: true, store: true } : body)) as Interaction;
    if (opts.background && it.id) await ctx.job.set(it.id);
  }
  const deadline = Date.now() + (opts.timeoutMs ?? 20 * 60_000);
  while (it.status === 'in_progress') {
    if (Date.now() > deadline) throw new ReelError('providerFailure', `interaction ${it.id} still running after timeout; re-run to resume polling`);
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 5000));
    it = (await call(ctx, 'GET', `/interactions/${it.id}`)) as Interaction;
  }
  if (it.status !== 'completed') {
    await ctx.job.clear();
    throw new ReelError('providerFailure', `interaction ${it.id} ended with status '${it.status}'${it.error?.message ? `: ${it.error.message}` : ''}`);
  }
  return it;
}

export function outputs(it: Interaction, type: string): ContentBlock[] {
  return (it.steps ?? []).filter((s) => s.type === 'model_output').flatMap((s) => s.content ?? []).filter((c) => c.type === type);
}

export async function blockBytes(ctx: RunContext, b: ContentBlock): Promise<Uint8Array> {
  if (b.data) return new Uint8Array(Buffer.from(b.data, 'base64'));
  if (b.uri) {
    const key = ctx.secret(GEMINI_ENV);
    const url = b.uri.includes('alt=media') ? b.uri : `${b.uri}${b.uri.includes('?') ? '&' : '?'}alt=media`;
    const res = await fetch(url, { headers: { 'x-goog-api-key': key }, signal: ctx.signal });
    if (!res.ok) throw new ReelError('providerFailure', `download of generated media failed: HTTP ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }
  throw new ReelError('providerFailure', 'output block has neither data nor uri');
}

/** Wrap raw little-endian 16-bit PCM in a WAV header. */
export function pcmToWav(pcm: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + pcm.byteLength, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(pcm.byteLength, 40);
  return new Uint8Array(Buffer.concat([h, Buffer.from(pcm)]));
}

export function audioFile(bytes: Uint8Array, mime: string | undefined, block: ContentBlock): { bytes: Uint8Array; ext: string; mime: string } {
  const m = (mime ?? 'audio/wav').toLowerCase();
  if (m.includes('l16') || m.includes('pcm')) {
    const rate = block.sample_rate ?? Number(/rate=(\d+)/.exec(m)?.[1] ?? 24000);
    return { bytes: pcmToWav(bytes, rate, block.channels ?? 1), ext: 'wav', mime: 'audio/wav' };
  }
  const ext = m.includes('mp3') || m.includes('mpeg') ? 'mp3' : m.includes('ogg') || m.includes('opus') ? 'ogg' : m.includes('flac') ? 'flac' : 'wav';
  return { bytes, ext, mime: m };
}
