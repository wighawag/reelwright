import { z } from 'zod';

const id = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'ids are lowercase letters, digits and dashes');
const resolution = z.string().regex(/^\d+x\d+$/, 'resolution is WIDTHxHEIGHT, e.g. 1280x720');

export const Capability = z.enum(['image', 'video.talking', 'video.motion', 'tts', 'music', 'llm', 'frame', 'crop', 'blocking']);
export type Capability = z.infer<typeof Capability>;

export const ProjectConfig = z.object({
  name: z.string().min(1),
  /**
   * The project's main style. Cast and set sheets drawn in it keep the plain node ids (cast:<id>, set:<id>); a scene
   * in any other style gets its own sheets (cast:<id>@<style>, set:<id>@<style>). Required once a character or set
   * appears in scenes of more than one style.
   */
  style: id.optional(),
  delivery: z
    .object({
      resolution: resolution.default('1280x720'),
      fps: z.number().int().positive().default(24),
      webm: z
        .object({ video: z.enum(['av1', 'vp9']).default('av1'), targetKbps: z.number().positive().default(1200), audioKbps: z.number().positive().default(96) })
        .prefault({}),
      mp4: z.object({ targetKbps: z.number().positive().default(1800), audioKbps: z.number().positive().default(128) }).prefault({}),
      loudness: z.object({ integratedLufs: z.number().default(-16), truePeakDb: z.number().default(-1), lra: z.number().default(11) }).prefault({}),
      subtitles: z.array(z.string()).default(['en']),
    })
    .prefault({}),
  adapters: z.partialRecord(Capability, z.string()).default({}),
  adapterOptions: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
  workers: z.record(z.string(), z.object({ url: z.string() })).default({}),
  budget: z
    .object({
      perRunUsd: z.number().nonnegative().optional(),
      takes: z.partialRecord(z.enum(['cast.sheet', 'set.sheet', 'set.view', 'tts', 'keyframe', 'video', 'music']), z.number().int().min(1).max(16)).default({}),
    })
    .prefault({}),
  licencePolicy: z.enum(['clean', 'permissive']).default('clean'),
  overrides: z
    .object({
      allowAdapters: z.array(z.string()).default([]),
      allowPublicFigures: z.boolean().default(false),
    })
    .prefault({}),
});
export type ProjectConfig = z.infer<typeof ProjectConfig>;

export const StyleBible = z.object({
  id,
  era: z.string(),
  visual: z.object({
    palette: z.array(z.string()).default([]),
    lighting: z.string().optional(),
    lens: z.string().optional(),
    composition: z.string().optional(),
    medium: z.string().optional(),
  }),
  promptPrefix: z.string().optional(),
  /**
   * How every still and video is rendered, e.g. "painted 2D digital illustration with clean ink outlines". Unset means
   * photographic (the prompts then stay exactly as they were, so existing asset keys do not change).
   */
  rendering: z.string().optional(),
  negative: z.array(z.string()).default([]),
  look: z.object({ preset: z.string(), params: z.record(z.string(), z.union([z.number(), z.string(), z.boolean()])).default({}) }),
  audio: z.object({ roomTone: z.string().optional(), musicStyle: z.string().optional() }).prefault({}),
});
export type StyleBible = z.infer<typeof StyleBible>;

export const Character = z
  .object({
    id,
    name: z.string(),
    description: z.string(),
    sheet: z.object({ views: z.array(z.string()).min(1) }).prefault({ views: ['front', 'three-quarter', 'profile', 'close-up neutral', 'close-up speaking'] }),
    voice: z.object({
      mode: z.enum(['design', 'library', 'replicate']),
      description: z.string(),
      direction: z.string().optional(),
      voiceId: z.string().optional(),
      gender: z.string().optional(),
      language: z.string().default('en-GB'),
    }),
    realPerson: z.boolean().default(false),
    publicFigure: z.boolean().default(false),
    consent: z.string().optional(),
    /** The character's body for blocking mannequins (ADR 0011): figures that stand for them default to these. */
    proportions: z.object({ height: z.number().min(0.3).max(10).optional(), build: z.number().min(0.5).max(2.5).optional(), head: z.number().min(0.5).max(3).optional() }).strict().optional(),
  })
  .superRefine((c, ctx) => {
    if ((c.voice.mode === 'library' || c.voice.mode === 'replicate') && !c.voice.voiceId)
      ctx.addIssue({ code: 'custom', path: ['voice', 'voiceId'], message: `voice.mode '${c.voice.mode}' needs voice.voiceId` });
  });
export type Character = z.infer<typeof Character>;

const fraction = z.number().min(0).max(1);

/**
 * A part of the set (one wall, the table top) cut from the picked set sheet. A shot that names it gets the plate as
 * its set reference and the plate's description as its location, instead of the whole sheet and the whole set
 * description: edit models copy a reference's composition, so a wide sheet makes every shot wide (LEARNINGS, LoRA spike).
 */
export const Plate = z
  .object({
    /** What this part of the set shows, e.g. "its back wall: two sunburst banners, iron sconces and an arched window". */
    description: z.string().min(1),
    /** The rectangle to cut, as fractions of the sheet's width and height (top-left origin), so it survives a re-pick at another size. */
    crop: z.object({ x: fraction, y: fraction, w: fraction.positive(), h: fraction.positive() }),
  })
  .superRefine((p, ctx) => {
    if (p.crop.x + p.crop.w > 1.0001) ctx.addIssue({ code: 'custom', path: ['crop', 'w'], message: 'crop.x + crop.w must not exceed 1' });
    if (p.crop.y + p.crop.h > 1.0001) ctx.addIssue({ code: 'custom', path: ['crop', 'h'], message: 'crop.y + crop.h must not exceed 1' });
  });
export type Plate = z.infer<typeof Plate>;

export const SetDef = z.object({ id, name: z.string(), description: z.string(), plates: z.record(id, Plate).default({}) });
export type SetDef = z.infer<typeof SetDef>;

const Line = z.object({
  id,
  speaker: id,
  /** What is spoken. */
  text: z.string().min(1),
  /** What the subtitles show, if different (e.g. a translation of an invented language). */
  subtitle: z.string().optional(),
  direction: z.string().optional(),
});

const ShotBase = {
  id,
  framing: z.string(),
  camera: z.string().default('static'),
  mood: z.string().optional(),
  promptExtra: z.string().optional(),
  /** Appended to the video prompt only (talking and motion), not the keyframe's: e.g. 'one continuous take, no cuts'. */
  videoPromptExtra: z.string().optional(),
  /** Pass the set sheet to the keyframe as a reference (default). False for inserts and close-ups: edit models copy the sheet's wide composition. */
  setReference: z.boolean().default(true),
  /** Replaces the set's description in the keyframe prompt (e.g. one wall of the set for a close-up), so set details like a table do not leak in. */
  location: z.string().optional(),
  /** A plate of the scene's set (sets/<id>/set.yaml `plates`): the keyframe's set reference and location become that part of the set. */
  plate: id.optional(),
  /**
   * A layout reference for the keyframe (ADR 0011), relative to the project root: a blocking file (.yaml, rendered
   * offline by reelwright into a grey mannequin frame) or a picture (.png, .jpg, .webp: a sketch, a render from
   * another tool). The keyframe copies its camera, framing, placement and poses.
   */
  layout: z.string().optional(),
  /**
   * What the first frame shows, when it differs from the action (keyframe only): e.g. the moment before, or, for a
   * moving blocking, where the shot starts (the action describes the whole move and pulls the keyframe to its end).
   */
  startFrame: z.string().optional(),
  /** What the last frame shows (closing keyframe of a moving blocking, ADR 0012). */
  endFrame: z.string().optional(),
  takes: z.number().int().min(1).max(16).optional(),
};
const TalkingShot = z.object({
  ...ShotBase,
  kind: z.literal('talking'),
  line: id,
  action: z.string().optional(),
  /**
   * Unbroken camera across shots (one continuous take). Unset: the shot starts from its own generated keyframe and
   * uses the classic talking prompt. Set, the video prompt leaves out the set description, and the shot starts from:
   * 'keyframe' its own generated keyframe (the head of a continuous sequence); 'cut-frame' the frame at which the
   * previous shot is cut in assembly (no keyframe is generated: an invisible join); 'extend' the previous shot's
   * picked take itself, continued by the video model (multi-turn extension: one generation, so voice and motion
   * carry over; needs a talking adapter that can extend, see EXTENDING_TALKING_ADAPTERS).
   */
  continuity: z.enum(['keyframe', 'cut-frame', 'extend']).optional(),
  /**
   * Seconds of video to ask for, for talking models that set their own length (Omni), instead of the rule derived
   * from the picked line take. For the head of an extension chain, where pauses after the line cannot be trimmed.
   */
  clipS: z.number().int().min(3).max(15).optional(),
});
const MotionShot = z.object({
  ...ShotBase,
  kind: z.literal('motion'),
  durationS: z.number().positive().max(30),
  subject: z.string(),
  /** The video adapter for this shot only, instead of reelwright.yaml adapters['video.motion'] (e.g. a costlier model for one hard shot). */
  adapter: z.string().optional(),
  characters: z.array(id).default([]),
  keepAudio: z.boolean().default(true),
});
export const Shot = z.discriminatedUnion('kind', [TalkingShot, MotionShot]);
export type Shot = z.infer<typeof Shot>;
export type TalkingShot = z.infer<typeof TalkingShot>;
export type MotionShot = z.infer<typeof MotionShot>;

export const Scene = z.object({
  id,
  title: z.string().optional(),
  style: id,
  set: id.optional(),
  cast: z.array(id).default([]),
  lines: z.array(Line).default([]),
  shots: z.array(Shot).min(1),
  music: z
    .object({ cue: z.string(), at: z.enum(['start', 'end', 'under']).default('end'), durationS: z.number().positive().max(60).default(6), gainDb: z.number().default(-6) })
    .optional(),
  ambience: z.object({ gainDb: z.number().default(-18) }).prefault({}),
});
export type Scene = z.infer<typeof Scene>;
export type Line = z.infer<typeof Line>;

export const Consent = z.object({
  person: z.string(),
  scope: z.array(z.enum(['face', 'voice'])).min(1),
  permits: z.string(),
  grantedOn: z.string(),
  expires: z.string().optional(),
  evidence: z.string(),
});
export type Consent = z.infer<typeof Consent>;

export const Pick = z.object({ take: z.number().int().min(0), key: z.string(), pickedAt: z.string() });
export const Picks = z.object({ picks: z.record(z.string(), Pick).default({}) });
export type Picks = z.infer<typeof Picks>;
