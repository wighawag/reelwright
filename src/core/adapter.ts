import type { Capability } from './schema.ts';
import type { Blocking } from '../blocking/schema.ts';

export type { Capability };

export type LicenceFlag = 'revenue-cap' | 'territory' | 'attribution' | 'branding' | 'non-commercial' | 'unverified';

export interface LicenceInfo {
  /** Where the output terms live. */
  termsUrl: string;
  /** ISO date the terms were last read. */
  checked: string;
  outputOwnership: 'user' | 'not-claimed' | 'unclear';
  flags: LicenceFlag[];
  note?: string;
}

/** A file handed to an adapter. Only `role` and `sha256` take part in asset keys; `path` never does. */
export interface InputFile {
  role: string;
  path: string;
  sha256: string;
  mime: string;
}

export interface ImageRequest {
  kind: 'image';
  prompt: string;
  negative: string[];
  references: InputFile[];
  aspect: '16:9' | '4:3' | '1:1' | '3:2' | '21:9';
  size: '1K' | '2K' | '4K';
  seed: number;
}

export interface TtsRequest {
  kind: 'tts';
  text: string;
  voice: { mode: 'design' | 'library' | 'replicate'; description: string; voiceId?: string; gender?: string; language?: string; name?: string };
  /** Acting direction for this line (style, pace, emotion). */
  direction: string;
  seed: number;
}

export interface TalkingVideoRequest {
  kind: 'video.talking';
  prompt: string;
  /** The first frame. Absent only when `extend` is set (the shot continues the previous take). */
  image?: InputFile;
  /** The closing frame, for talking adapters that interpolate between two frames (LAST_FRAME_TALKING_ADAPTERS, ADR 0012). */
  lastFrame?: InputFile;
  audio: InputFile;
  audioDurationS: number;
  resolution: '480p' | '720p';
  /** The line's words, only for talking models that speak the line themselves (see SPEAKING_TALKING_ADAPTERS). */
  text?: string;
  /** The speaker's voice description, only for speaking adapters that take it (see SPEAKING_TALKING_ADAPTERS). */
  voice?: string;
  /**
   * Continue the previous shot's picked take instead of starting from an image (shot `continuity: extend`, only for
   * EXTENDING_TALKING_ADAPTERS). The output is the whole video so far plus the new part; the adapter reports where
   * the new part starts as `media.segmentStartS`.
   */
  extend?: { previous: InputFile; previousRequestId: string };
  /** Seconds of video to ask for (shot `clipS`), for models that set their own length; overrides the rule from the line take. */
  clipS?: number;
  seed: number;
}

/** A still taken from a video at the point where assembly cuts it (shot `continuity: cut-frame`). */
export interface FrameRequest {
  kind: 'frame';
  video: InputFile;
  /** Where the shot's own part of the video starts (an extension take holds the whole chain). */
  offsetS: number;
  /** Motion shots: the authored length. Talking shots: unset, the length comes from `speech`. */
  fixedS?: number;
  /** Talking shots: the speech track assembly uses; `trim` when it is a model's own track, cut where speech ends. */
  speech?: { file: InputFile; trim: boolean };
  /** Seconds assembly keeps after the speech. */
  tailS: number;
  seed: number;
}

/** A rectangle cut from a picked still (a set plate, see schema `Plate`). */
export interface CropRequest {
  kind: 'crop';
  image: InputFile;
  /** Fractions of the image's width and height, top-left origin. */
  rect: { x: number; y: number; w: number; h: number };
  seed: number;
}

/** A blocking file rendered into its layout frame (shot `layout`, ADR 0011). */
export interface BlockingRequest {
  kind: 'blocking';
  spec: Blocking;
  width: number;
  height: number;
  /** The instant to draw, for a moving blocking (ADR 0012); 0 when unset. */
  t?: number;
  /** Render the whole moving blocking as an MP4 instead of one frame: the motion reference clip (ADR 0012). */
  clip?: { fps: number; durationS: number; depth?: boolean };
  seed: number;
}

export interface MotionVideoRequest {
  kind: 'video.motion';
  prompt: string;
  firstFrame?: InputFile;
  /** The closing frame, for adapters that interpolate between two frames (LAST_FRAME_ADAPTERS, ADR 0012). */
  lastFrame?: InputFile;
  /** A moving blocking rendered as a clip, for adapters that follow a reference video (MOTION_REFERENCE_ADAPTERS, ADR 0012). */
  motionReference?: InputFile;
  references: InputFile[];
  durationS: number;
  resolution: '720p' | '1080p';
  aspect: '16:9' | '4:3';
  seed: number;
}

export interface MusicRequest {
  kind: 'music';
  prompt: string;
  durationS: number;
  seed: number;
}

export interface LlmRequest {
  kind: 'llm';
  system: string;
  prompt: string;
  /** JSON schema the answer must follow, if any. */
  jsonSchema?: unknown;
  seed: number;
}

export type AdapterRequest = ImageRequest | TtsRequest | TalkingVideoRequest | MotionVideoRequest | MusicRequest | LlmRequest | FrameRequest | CropRequest | BlockingRequest;
export type RequestFor<C extends Capability> = Extract<AdapterRequest, { kind: C }>;

export interface OutputFile {
  bytes: Uint8Array;
  ext: string; // without dot
  mime: string;
  role?: string;
}

export interface AdapterResult {
  files: OutputFile[];
  /** Real cost if the provider reports it; otherwise the estimate is used. */
  actualUsd?: number;
  model?: string;
  modelVersion?: string;
  providerRequestId?: string;
  /** Provider voice used (tts), recorded in the manifest so a take's voice is always known. */
  voiceId?: string;
  /** Text output (llm capability) or provider notes. */
  text?: string;
  /** Media facts if the adapter knows them (otherwise the engine probes the file). */
  media?: Record<string, number>;
}

export interface CostEstimate {
  usd: number;
  basis: string;
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  debug(msg: string, data?: Record<string, unknown>): void;
}

/** Persists provider job ids so an interrupted poll resumes instead of paying again. */
export interface JobJournal {
  get(): Promise<string | undefined>;
  set(jobId: string): Promise<void>;
  clear(): Promise<void>;
}

export interface RunContext {
  signal: AbortSignal;
  /** Returns a secret from the environment. Throws if missing. Never log the value. */
  secret(name: string): string;
  log: Logger;
  tmpDir: string;
  job: JobJournal;
  /** Free-form adapter options from reelwright.yaml `adapterOptions[adapterId]`. */
  options: Record<string, unknown>;
  /** Worker base URLs from reelwright.yaml `workers`. */
  workers: Record<string, string>;
  /** Small persistent key/value memo shared across runs (e.g. a designed voice id). */
  memo: Memo;
}

export interface Memo {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
}

export interface Adapter<C extends Capability = Capability> {
  /** Stable id, e.g. 'google/nano-banana-2.1'. */
  readonly id: string;
  /** Bump when behaviour, model pin or parameter mapping changes: it changes every asset key. */
  readonly version: string;
  readonly capability: C;
  readonly licence: LicenceInfo;
  /** Names of required env vars (never values). */
  readonly requiredEnv: string[];
  limits(): { maxDurationS?: number; maxReferences?: number };
  /** Pure and offline. */
  estimate(req: RequestFor<C>): CostEstimate;
  run(req: RequestFor<C>, ctx: RunContext): Promise<AdapterResult>;
}

export type AnyAdapter = Adapter<Capability>;

export class AdapterRegistry {
  #adapters = new Map<string, AnyAdapter>();
  register(a: AnyAdapter): this {
    if (this.#adapters.has(a.id)) throw new Error(`adapter '${a.id}' registered twice`);
    this.#adapters.set(a.id, a);
    return this;
  }
  get(id: string): AnyAdapter | undefined {
    return this.#adapters.get(id);
  }
  list(): AnyAdapter[] {
    return [...this.#adapters.values()];
  }
}

/** A talking request's first frame, for adapters that cannot continue a previous take (`extend`). */
export function firstFrameOf(req: TalkingVideoRequest, adapterId: string): InputFile {
  if (!req.image) throw new Error(`${adapterId} needs a first frame; it cannot extend a previous take (continuity: extend)`);
  return req.image;
}
