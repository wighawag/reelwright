import type { Adapter, AdapterResult, Capability, CostEstimate, LicenceFlag, RequestFor, RunContext } from '../core/adapter.ts';
import { canonicalJson, sha256Hex } from '../core/hash.ts';
import { hashableRequest } from '../core/engine.ts';
import { estimateSpeechS } from '../core/graph.ts';

export interface FakeOptions {
  id?: string;
  version?: string;
  usd?: number | ((req: never) => number);
  /** Fail the first N calls (to test failure handling). */
  failTimes?: number;
  flags?: LicenceFlag[];
  latencyMs?: number;
}

const EXT: Record<Capability, [string, string]> = {
  image: ['png', 'image/png'],
  'video.talking': ['mp4', 'video/mp4'],
  'video.motion': ['mp4', 'video/mp4'],
  tts: ['wav', 'audio/wav'],
  music: ['wav', 'audio/wav'],
  llm: ['txt', 'text/plain'],
  frame: ['png', 'image/png'],
  crop: ['png', 'image/png'],
  blocking: ['png', 'image/png'],
};

/**
 * Deterministic offline adapter for tests: output bytes are derived from the request,
 * so identical requests produce identical bytes. It never touches the network.
 */
export class FakeAdapter<C extends Capability> implements Adapter<C> {
  readonly id: string;
  readonly version: string;
  readonly capability: C;
  readonly licence;
  readonly requiredEnv: string[] = [];
  calls: Array<RequestFor<C>> = [];
  #opts: FakeOptions;
  #failuresLeft: number;

  constructor(capability: C, opts: FakeOptions = {}) {
    this.capability = capability;
    this.id = opts.id ?? `fake/${capability}`;
    this.version = opts.version ?? '1';
    this.licence = { termsUrl: 'about:fake', checked: '2026-10-29', outputOwnership: 'user' as const, flags: opts.flags ?? [] };
    this.#opts = opts;
    this.#failuresLeft = opts.failTimes ?? 0;
  }

  limits() {
    return {};
  }

  estimate(req: RequestFor<C>): CostEstimate {
    const u = this.#opts.usd;
    const usd = typeof u === 'function' ? u(req as never) : (u ?? 0.01);
    return { usd, basis: `fake ${this.capability}` };
  }

  async run(req: RequestFor<C>, _ctx: RunContext): Promise<AdapterResult> {
    this.calls.push(req);
    if (this.#opts.latencyMs) await new Promise((r) => setTimeout(r, this.#opts.latencyMs));
    if (this.#failuresLeft > 0) {
      this.#failuresLeft--;
      throw new Error('fake failure');
    }
    const [ext, mime] = EXT[this.capability];
    const body = `${this.id}:${sha256Hex(canonicalJson(hashableRequest(req)))}`;
    const r = req as { kind: string; text?: string; durationS?: number; audioDurationS?: number };
    const durationS = r.kind === 'tts' ? estimateSpeechS(r.text ?? '') : (r.durationS ?? r.audioDurationS);
    return { files: [{ bytes: new TextEncoder().encode(body), ext, mime }], model: 'fake', ...(durationS !== undefined ? { media: { durationS: Math.round(durationS * 1000) / 1000 } } : {}) };
  }
}
