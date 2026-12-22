import type { Character, Line, MotionShot, Plate, Scene, SetDef, StyleBible, TalkingShot } from '../core/schema.ts';

/**
 * Prompts are composed deterministically from input files. Each template has a version
 * that is part of every asset key, so editing a template regenerates only what it feeds.
 */
export const TEMPLATE = {
  castSheet: 'cast-sheet@1',
  setSheet: 'set-sheet@1',
  keyframe: 'keyframe@2', // 2: startFrame (talking shots too, 2026-11-27: unchanged without it); no stray people in shots without characters
  keyframePlate: 'keyframe-plate@1', // shots with `plate`: one location sentence naming the plate instead of the set description
  keyframeLayout: 'keyframe-layout@1', // shots with `layout`: a composition sentence for the layout reference (ADR 0011)
  layout: 'layout@1',
  setView: 'set-view@1',
  motionTimed: 'motion-timed@1', // motion shots with a moving blocking: a timecoded account of the blocking (ADR 0012)
  keyframeEnd: 'keyframe-end@1', // the closing frame of a moving blocking (ADR 0012) // the empty set from a blocking layout's camera (ADR 0011)
  setPlate: 'set-plate@1',
  talking: 'talking@2', // 2: pronoun from voice.gender; action as its own sentence
  talkingContinuous: 'talking-continuous@1', // shots with `continuity`: no set description (the picture already shows it)
  cutFrame: 'cut-frame@1',
  motion: 'motion@1',
  tts: 'tts@1',
  music: 'music@1',
  draft: 'draft@1',
} as const;

const join = (...parts: Array<string | undefined | false>) => parts.filter((p): p is string => !!p && p.trim().length > 0).map((p) => p.trim()).join(' ');

/** The style's `rendering` as a sentence; empty when unset (photographic), so prompts of such styles are unchanged. */
const renderingSentence = (style: StyleBible) => (style.rendering ? `Rendering: ${style.rendering.trim().replace(/[.\s]+$/, '')}.` : undefined);

function styleSentence(style: StyleBible): string {
  const v = style.visual;
  return join(
    style.promptPrefix,
    `Era and look: ${style.era}.`,
    renderingSentence(style),
    v.medium && `Medium: ${v.medium}.`,
    v.lighting && `Lighting: ${v.lighting}.`,
    v.lens && `Lens: ${v.lens}.`,
    v.palette.length > 0 && `Palette dominated by ${v.palette.join(', ')}.`,
  );
}

export function castSheetPrompt(style: StyleBible, c: Character, hasHumanRefs: boolean): string {
  return join(
    `Character model sheet for a film production: ${c.name}. ${c.description}`,
    `Show the same person in ${c.sheet.views.length} panels arranged left to right: ${c.sheet.views.join(', ')}.`,
    'Identical face, hair, build, costume and age in every panel. Plain mid-grey studio backdrop, even lighting, full colour, no text, no labels, no borders between panels.',
    hasHumanRefs && 'Match the identity in the reference images exactly.',
    style.rendering
      ? join(renderingSentence(style), `Era and look: ${style.era}.`, hasHumanRefs && 'Match the drawing style of the reference images as well.')
      : `Rendering: photographic, as if shot for the production described here: ${style.era}.`,
  );
}

export function setSheetPrompt(style: StyleBible, s: SetDef): string {
  return join(`Empty establishing view of a film set: ${s.name}. ${s.description}`, 'No people in frame. Wide shot, eye level, everything a later close-up might show is visible.', styleSentence(style));
}

/**
 * The empty set seen from a blocking layout's camera: the set sheet gives the look, the layout (props only, no
 * figures) gives camera and framing. It replaces the sheet as the set reference of that shot's keyframe.
 */
export function setViewPrompt(style: StyleBible, s: SetDef, props: number): string {
  return join(
    `Empty view of a film set: ${s.name}. ${s.description}`,
    'No people in frame.',
    'Composition: the layout reference image is a rough grey 3D blocking of this exact frame. Copy its camera position, height and angle, its lens and framing.',
    props > 0 && 'Its grey blocks only mark where set pieces stand; draw the real set pieces there, never grey blocks.',
    'Leave out its grid floor and plain backdrop.',
    'Draw the place exactly as it looks in the set reference image: the same structures, materials, colours, light and time of day, seen from this new camera.',
    styleSentence(style),
    style.rendering ? 'Still frame in that rendering, no text, no subtitles, no watermark.' : 'Photographic still, no text, no subtitles, no watermark.',
  );
}

const objectPronoun = (gender: string | undefined) => (/^(male|man|m)$/i.test(gender ?? '') ? 'him' : /^(female|woman|f)$/i.test(gender ?? '') ? 'her' : 'them');

/**
 * The location sentence of a keyframe whose set reference is a plate: only that part of the set, in one sentence, so
 * the rest of the set (a table, the far walls) does not leak in and the shot keeps its own framing. Measured on scene
 * A (2026-11-14): close-ups came out as close-ups with the set's back wall behind him.
 */
function plateLocation(set: SetDef, plate: Plate, shot: TalkingShot | MotionShot, characters: Character[]): string {
  const what = (shot.location ?? plate.description).trim().replace(/[.\s]+$/, '');
  return shot.kind === 'talking'
    ? `Location: ${set.name}; behind ${objectPronoun(characters[0]?.voice.gender)} is ${what}, exactly as in the set reference image.`
    : `Location: ${set.name}; in frame: ${what}, exactly as in the set reference image.`;
}

/** What the keyframe prompt needs to know about a shot's layout reference. */
export type LayoutCast = { kind: 'image' } | { kind: 'blocking'; figures: Array<{ name: string; colour: string }>; extras: number; props: number; speakerAway?: boolean };

/**
 * The composition sentence of a keyframe with a layout reference (ADR 0011): copy the layout's camera, framing,
 * placement and poses, never its look. A blocking render names which mannequin is whom.
 */
function layoutSentence(l: LayoutCast): string {
  if (l.kind === 'image')
    return 'Composition: copy the camera position and angle, the framing, and where each figure stands, which way it faces and how it is posed from the layout reference image. Take only the composition from it: draw the characters, the set and the rendering as described here and in the other reference images.';
  const who = l.figures.map((f) => `the ${f.colour} mannequin is ${f.name}`);
  if (l.extras) who.push(l.extras === 1 ? 'the white mannequin is a background extra' : 'the white mannequins are background extras');
  return join(
    'Composition: the layout reference image is a rough grey 3D blocking of this exact frame.',
    'Copy its camera position, height and angle, its lens and framing, and where each figure stands, which way it faces and how it is posed.',
    who.length > 0 && `In it, ${who.join(', ')}.`,
    'Its mannequins are placeholders: draw the characters themselves, never mannequins.',
    l.props > 0 && 'Its grey blocks only mark where set pieces stand; draw the set as described, never grey blocks.',
    'Leave out its grid floor and plain backdrop.',
  );
}

export function keyframePrompt(args: { style: StyleBible; scene: Scene; set?: SetDef; shot: TalkingShot | MotionShot; characters: Character[]; line?: Line; layout?: LayoutCast }): string {
  const { style, set, shot, characters, line, layout } = args;
  const plate = set && shot.plate ? set.plates[shot.plate] : undefined;
  const who = characters
    .map((c, i) => `${c.name} (exactly the person in character reference sheet ${i + 1}: ${c.description})`)
    .join('; ');
  const what =
    shot.kind === 'talking'
      ? join(
          layout && (layout.kind === 'image' || layout.speakerAway) ? `${who} is about to speak, facing and posed as in the layout reference image.` : `${who} looks straight into the camera lens and is about to speak.`,
          shot.startFrame ?? shot.action, line?.direction && `Expression suits a ${line.direction} delivery.`)
      : join(
          shot.startFrame ?? shot.subject,
          who ? `Characters: ${who}.` : 'No people or faces in frame beyond anything described above.',
        );
  return join(
    `Single film frame, ${shot.framing} shot.`,
    what,
    set && plate ? plateLocation(set, plate, shot, characters) : set && (shot.setReference ? `Location: ${set.name}, matching the set reference image: ${shot.location ?? set.description}` : `Location: ${set.name}: ${shot.location ?? set.description}`),
    layout && layoutSentence(layout),
    shot.mood && `Mood: ${shot.mood}.`,
    styleSentence(style),
    shot.promptExtra,
    style.rendering ? 'Still frame in that rendering, no text, no subtitles, no watermark.' : 'Photographic still, no text, no subtitles, no watermark.',
  );
}

/**
 * The closing keyframe of a motion shot with a moving blocking (ADR 0012): the opening frame's world, recomposed to
 * the blocking at the shot's end. The video model then interpolates between the two.
 */
export function keyframeEndPrompt(args: { style: StyleBible; shot: MotionShot | TalkingShot; characters: Character[]; layout: LayoutCast }): string {
  const { style, shot, characters, layout } = args;
  const who = characters.map((c, i) => `${c.name} (exactly the person in character reference sheet ${i + 1})`).join('; ');
  return join(
    `Single film frame, the closing frame of a ${shot.framing} shot that opens on the opening-frame reference image.`,
    shot.endFrame ?? (shot.kind === 'motion' ? `The moment the action ends: ${shot.subject}` : `The moment the line ends${shot.action ? `: ${shot.action}` : ''}.`),
    who && `Characters: ${who}.`,
    'Keep everything identical to the opening frame: the same characters, costumes, set, light, time of day and rendering. Only the camera and the positions and poses of the figures change, as in the layout reference image.',
    layoutSentence(layout),
    styleSentence(style),
    shot.promptExtra,
    style.rendering ? 'Still frame in that rendering, no text, no subtitles, no watermark.' : 'Photographic still, no text, no subtitles, no watermark.',
  );
}

const pronoun = (gender: string | undefined) => (/^(male|man|m)$/i.test(gender ?? '') ? 'He speaks' : /^(female|woman|f)$/i.test(gender ?? '') ? 'She speaks' : 'They speak');

/** How the speaker speaks: to the camera, or (a blocking turns them away) facing as in the opening frame. */
const speaksTo = (towardsCamera: boolean | undefined) => (towardsCamera === false ? ', facing as in the opening frame, not to the camera' : ' directly to camera');

export function talkingPrompt(args: { style: StyleBible; set?: SetDef; shot: TalkingShot; speaker: Character; line: Line; towardsCamera?: boolean; timing?: string[] }): string {
  const { style, set, shot, speaker, line, towardsCamera, timing } = args;
  return join(
    `${speaker.description} ${pronoun(speaker.voice.gender)}${speaksTo(towardsCamera)}${line.direction ? `, ${line.direction}` : ''}${speaker.voice.direction ? `, ${speaker.voice.direction}` : ''}.`,
    shot.action && `${shot.action[0]!.toUpperCase()}${shot.action.slice(1).replace(/[.\s]+$/, '')}.`,
    timing && timing.length > 0 && `Timing, follow it exactly: ${timing.join(' ')}`,
    `${shot.framing} shot, camera ${shot.camera}.`,
    set && `Setting: ${set.description}`,
    `Era: ${style.era}.`,
    renderingSentence(style),
    shot.promptExtra,
    shot.videoPromptExtra,
  );
}

/**
 * Talking shots with `continuity` (one unbroken take): like talkingPrompt but without the set description, which
 * was written for empty set sheets ("An empty room with nobody in it") and is already in the opening frame.
 */
export function talkingContinuousPrompt(args: { style: StyleBible; shot: TalkingShot; speaker: Character; line: Line; towardsCamera?: boolean; timing?: string[] }): string {
  const { style, shot, speaker, line, towardsCamera, timing } = args;
  return join(
    `${speaker.description} ${pronoun(speaker.voice.gender)}${speaksTo(towardsCamera)}${line.direction ? `, ${line.direction}` : ''}${speaker.voice.direction ? `, ${speaker.voice.direction}` : ''}.`,
    shot.action && `${shot.action[0]!.toUpperCase()}${shot.action.slice(1).replace(/[.\s]+$/, '')}.`,
    timing && timing.length > 0 && `Timing, follow it exactly: ${timing.join(' ')}`,
    `${shot.framing} shot, camera ${shot.camera}.`,
    `Era: ${style.era}.`,
    renderingSentence(style),
    shot.promptExtra,
    shot.videoPromptExtra,
  );
}

export function motionPrompt(args: { style: StyleBible; set?: SetDef; shot: MotionShot; characters: Character[]; timing?: string[] }): string {
  const { style, set, shot, characters, timing } = args;
  return join(
    shot.subject,
    timing && timing.length > 0 && `Timing, follow it exactly: ${timing.join(' ')}`,
    characters.length > 0 && `Featuring ${characters.map((c) => c.name).join(' and ')}, identical to the reference images.`,
    `${shot.framing} shot, camera ${shot.camera}.`,
    set && `Setting: ${set.description}`,
    shot.mood && `Mood: ${shot.mood}.`,
    styleSentence(style),
    style.audio.roomTone && `Sound: ambient ${style.audio.roomTone}, no dialogue, no music.`,
    shot.promptExtra,
    shot.videoPromptExtra,
  );
}

export function ttsDirection(c: Character, line: Line): string {
  return join(c.voice.direction, line.direction && `This line: ${line.direction}.`) || 'natural delivery';
}

export function musicPrompt(style: StyleBible, scene: Scene): string {
  const m = scene.music!;
  return join(m.cue, style.audio.musicStyle && `Style: ${style.audio.musicStyle}.`, `Instrumental only, no vocals, about ${m.durationS} seconds, with a clean ending.`);
}
