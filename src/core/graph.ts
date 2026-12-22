import type { BlockingRequest, Capability, CropRequest, FrameRequest, ImageRequest, InputFile, MotionVideoRequest, MusicRequest, TalkingVideoRequest, TtsRequest, AdapterRequest } from './adapter.ts';
import { TALKING_TAIL_S } from '../assemble/timeline.ts';
import type { Layout, Project } from './project.ts';
import { figureColours, keySpec, type Blocking } from '../blocking/schema.ts';
import { blockingAt, blockingDuration, describeMotion, isMoving } from '../blocking/motion.ts';
import type { MotionShot, Scene, TalkingShot } from './schema.ts';
import type { AssetManifest } from './store.ts';
import { castSheetPrompt, keyframeEndPrompt, keyframePrompt, setViewPrompt, type LayoutCast, motionPrompt, musicPrompt, setSheetPrompt, talkingContinuousPrompt, talkingPrompt, TEMPLATE, ttsDirection } from '../prompts/templates.ts';

/**
 * Talking-shot adapters that generate the speech themselves (picture and voice together) instead of lip-syncing
 * our picked line: they get the line's words in the request, and their output carries a 'dialogue' track that
 * assembly uses in place of the line take. Kept here, not on the adapter, because the request is built before an
 * adapter is chosen; listing an adapter changes its keys only. `voice: true` also sends the speaker's voice
 * description (for models that cannot take a voice reference and make the voice from the prompt).
 */
export const SPEAKING_TALKING_ADAPTERS = new Map<string, { voice: boolean }>([
  ['local/hyperflow-h3-talking', { voice: false }],
  ['google/omni-flash-1.2-talking', { voice: true }],
]);

/**
 * Talking-shot adapters that can continue the previous shot's take (shot `continuity: extend`): the request carries
 * the previous take and its provider request id instead of a first frame.
 */
export const EXTENDING_TALKING_ADAPTERS = new Set<string>(['google/omni-flash-1.2-talking', 'offline/video.talking']);

/** The built-in adapter that takes the cut frame of the previous shot (shot `continuity: cut-frame`). */
export const CUT_FRAME_ADAPTER = 'reelwright/cut-frame';

/** The built-in adapter that cuts a set plate out of the picked set sheet (set `plates`, shot `plate`). */
export const SET_PLATE_ADAPTER = 'reelwright/set-plate';

/**
 * Motion adapters that can end a clip on a given frame (first and last frame interpolation): a motion shot whose
 * blocking moves gets a closing keyframe for them (ADR 0012).
 */
export const LAST_FRAME_ADAPTERS = new Set<string>(['google/omni-flash-1.2', 'offline/video.motion']);

/** Talking adapters that can end a clip on a given frame: a talking shot whose blocking moves gets a closing keyframe (ADR 0012). */
export const LAST_FRAME_TALKING_ADAPTERS = new Set<string>(['google/omni-flash-1.2-talking', 'offline/video.talking']);

/**
 * Motion adapters that follow a reference video, and the clip each wants: a moving blocking on a motion shot is
 * rendered to it (ADR 0012). Seedance takes the shaded mannequins; Wan VACE a depth map (shaded frames it redraws).
 */
export const MOTION_REFERENCE_ADAPTERS = new Map<string, { fps: number; depth: boolean }>([
  ['byteplus/seedance-2.5', { fps: 24, depth: false }],
  ['local/wan22-vace-fun', { fps: 16, depth: true }],
]);

/** The key of a shot's layout in Project.layouts. */
export const layoutKey = (scene: string, shot: string) => `${scene}/${shot}`;

/** The built-in adapter that renders a shot's blocking file into its layout frame (shot `layout`, ADR 0011). */
export const BLOCKING_ADAPTER = 'reelwright/blocking';

export type Step = 'cast.sheet' | 'set.sheet' | 'set.plate' | 'layout' | 'set.view' | 'tts' | 'keyframe' | 'video' | 'music';
export const STEPS: Step[] = ['cast.sheet', 'set.sheet', 'set.plate', 'layout', 'set.view', 'tts', 'keyframe', 'video', 'music'];

/** Free local steps with one deterministic take, selected without a pick. */
type LocalStep = 'set.plate' | 'layout';

/** A dependency resolved to its picked asset. */
export interface ResolvedDep {
  nodeId: string;
  key: string;
  manifest: AssetManifest;
  /** The primary output as an adapter input (role filled in by the consumer). */
  file: InputFile;
  /** Every output, with the role it was stored under (e.g. a talking take's 'dialogue' track). */
  outputs: InputFile[];
  durationS?: number;
}

export type RequestSansSeed = AdapterRequest extends infer R ? (R extends AdapterRequest ? Omit<R, 'seed'> : never) : never;

export interface NodeDef {
  id: string;
  step: Step;
  scene?: string;
  shot?: string;
  capability: Capability;
  /** A fixed adapter for this node, overriding reelwright.yaml `adapters` (built-in local steps such as the cut frame). */
  adapter?: string;
  deps: string[];
  defaultTakes: number;
  template: string;
  consents: string[];
  /** Builds the request from picked dependencies. */
  build(deps: Map<string, ResolvedDep>): RequestSansSeed;
  /** Rough request for cost estimation when dependencies are not resolved yet. */
  placeholder(): RequestSansSeed;
}

export const nodeId = {
  /** `style` is set only for a sheet drawn in a style other than the project's main one (see sheetStyle). */
  cast: (c: string, style?: string) => `cast:${c}${style ? `@${style}` : ''}`,
  set: (s: string, style?: string) => `set:${s}${style ? `@${style}` : ''}`,
  plate: (s: string, plate: string, style?: string) => `set:${s}${style ? `@${style}` : ''}/plate:${plate}`,
  layout: (scene: string, shot: string) => `${scene}/layout:${shot}`,
  setLayout: (scene: string, shot: string) => `${scene}/set-layout:${shot}`,
  setView: (scene: string, shot: string) => `${scene}/set-view:${shot}`,
  layoutEnd: (scene: string, shot: string) => `${scene}/layout-end:${shot}`,
  keyframeEnd: (scene: string, shot: string) => `${scene}/keyframe-end:${shot}`,
  motionRef: (scene: string, shot: string) => `${scene}/motion-ref:${shot}`,
  line: (scene: string, l: string) => `${scene}/line:${l}`,
  keyframe: (scene: string, shot: string) => `${scene}/keyframe:${shot}`,
  video: (scene: string, shot: string) => `${scene}/video:${shot}`,
  music: (scene: string) => `${scene}/music`,
};

/**
 * The style suffix of the sheets a scene in `styleId` uses: none for the project's main style (or when the project
 * declares none: then validation guarantees no character or set is shared across styles), the style id otherwise.
 */
export const sheetStyle = (p: Project, styleId: string): string | undefined => (p.config.style && styleId !== p.config.style ? styleId : undefined);

const PLACEHOLDER_FILE = (role: string, mime: string): InputFile => ({ role, path: '', sha256: '0'.repeat(64), mime });

/** Rough speech duration for estimates only: about 2.6 words per second plus a breath. */
export const estimateSpeechS = (text: string) => Math.max(1.5, text.trim().split(/\s+/).length / 2.6 + 0.4);

function take(p: Project, step: Exclude<Step, LocalStep>, override?: number): number {
  return override ?? p.config.budget.takes[step] ?? (step === 'video' || step === 'cast.sheet' ? 2 : step === 'set.sheet' || step === 'set.view' || step === 'music' ? 1 : 2);
}

/** The layout render's size: the delivery aspect, at least 1280 wide (the keyframe model sees it as a reference). */
export function layoutSize(p: Project): { width: number; height: number } {
  return sizeFor(p.config.delivery.resolution);
}
export function sizeFor(resolution: string): { width: number; height: number } {
  const [w, h] = resolution.split('x').map(Number) as [number, number];
  const k = Math.max(1, 1280 / w);
  const even = (v: number) => Math.round(v / 2) * 2;
  return { width: even(w * k), height: even(h * k) };
}

function aspectFor(p: Project): '16:9' | '4:3' {
  const [w, h] = p.config.delivery.resolution.split('x').map(Number) as [number, number];
  return Math.abs(w / h - 4 / 3) < 0.05 ? '4:3' : '16:9';
}

/** All nodes needed for the given scenes, in dependency (topological) order. */
export function buildGraph(p: Project, sceneIds: string[]): NodeDef[] {
  const nodes: NodeDef[] = [];
  const seen = new Set<string>();
  const add = (n: NodeDef) => {
    if (!seen.has(n.id)) {
      seen.add(n.id);
      nodes.push(n);
    }
  };
  const scenes = sceneIds.map((id) => {
    const s = p.scenes.get(id);
    if (!s) throw new Error(`unknown scene '${id}'`);
    return s;
  });

  // 1. Cast and set sheets (shared across scenes).
  for (const scene of scenes) {
    const style = p.styles.get(scene.style)!;
    const sv = sheetStyle(p, scene.style);
    for (const cid of scene.cast) {
      const entry = p.characters.get(cid)!;
      const c = entry.def;
      const refs: InputFile[] = entry.refs.map((r, i) => ({ role: `human-ref-${i + 1}`, path: r.path, sha256: r.sha256, mime: r.mime }));
      const req = (): Omit<ImageRequest, 'seed'> => ({
        kind: 'image',
        prompt: castSheetPrompt(style, c, refs.length > 0),
        negative: style.negative,
        references: refs,
        aspect: '21:9',
        size: '2K',
      });
      add({
        id: nodeId.cast(cid, sv),
        step: 'cast.sheet',
        capability: 'image',
        deps: [],
        defaultTakes: take(p, 'cast.sheet'),
        template: TEMPLATE.castSheet,
        consents: entry.consent ? [entry.consent.hash] : [],
        build: req,
        placeholder: req,
      });
    }
    if (scene.set) {
      const set = p.sets.get(scene.set)!;
      const req = (): Omit<ImageRequest, 'seed'> => ({ kind: 'image', prompt: setSheetPrompt(style, set), negative: style.negative, references: [], aspect: aspectFor(p), size: '2K' });
      add({ id: nodeId.set(set.id, sv), step: 'set.sheet', capability: 'image', deps: [], defaultTakes: take(p, 'set.sheet'), template: TEMPLATE.setSheet, consents: [], build: req, placeholder: req });
      // Plates: parts of the picked sheet, cut locally (free, one take, selected without a pick).
      for (const [plateId, plate] of Object.entries(set.plates)) {
        const sheet = nodeId.set(set.id, sv);
        const cReq = (deps: Map<string, ResolvedDep> | undefined): Omit<CropRequest, 'seed'> => {
          const s = deps?.get(sheet);
          return { kind: 'crop', image: s ? { ...s.file, role: 'set-sheet' } : PLACEHOLDER_FILE('set-sheet', 'image/png'), rect: { ...plate.crop } };
        };
        add({
          id: nodeId.plate(set.id, plateId, sv),
          step: 'set.plate',
          capability: 'crop',
          adapter: SET_PLATE_ADAPTER,
          deps: [sheet],
          defaultTakes: 1,
          template: TEMPLATE.setPlate,
          consents: [],
          build: (deps) => cReq(deps),
          placeholder: () => cReq(undefined),
        });
      }
    }
  }

  // 2. Per scene: lines, keyframes, videos, music.
  for (const scene of scenes) addSceneNodes(p, scene, add);
  return nodes;
}

/** Who each mannequin of a blocking layout stands for, for the keyframe prompt; undefined entries are extras. */
function layoutCast(p: Project, layout: Layout, speaker?: string): LayoutCast {
  if (layout.kind === 'image') return { kind: 'image' };
  const away = speaker !== undefined && speakerAway(layout.spec, speaker);
  const colours = figureColours(layout.spec);
  const seen = new Map<string, string>();
  layout.spec.figures.forEach((f, i) => {
    if (f.character && !seen.has(f.character)) seen.set(f.character, colours[i]!.name);
  });
  return { kind: 'blocking', figures: [...seen].map(([character, colour]) => ({ name: p.characters.get(character)?.def.name ?? character, colour })), extras: layout.spec.figures.filter((f) => !f.character).length, props: layout.spec.props.length, ...(away ? { speakerAway: true } : {}) };
}

/** True when the blocking turns the speaker more than 35 degrees away from the camera at the start of the shot. */
export function speakerAway(spec: Blocking, speaker: string): boolean {
  const b = blockingAt(spec, 0);
  const f = b.figures.find((x) => x.character === speaker);
  if (!f || typeof f.facing !== 'number') return false;
  const at = f.at.length === 2 ? [f.at[0], 0, f.at[1]] : f.at;
  const toCam = (Math.atan2(b.camera.position[0] - at[0]!, b.camera.position[2] - at[2]!) * 180) / Math.PI;
  const diff = Math.abs(((f.facing - toCam + 540) % 360) - 180);
  return diff > 35;
}

function addSceneNodes(p: Project, scene: Scene, add: (n: NodeDef) => void) {
  const style = p.styles.get(scene.style)!;
  const sv = sheetStyle(p, scene.style);
  const castId = (c: string) => nodeId.cast(c, sv);
  const set = scene.set ? p.sets.get(scene.set) : undefined;
  const consentsOf = (ids: string[]) => ids.flatMap((id) => (p.characters.get(id)?.consent ? [p.characters.get(id)!.consent!.hash] : []));

  for (const line of scene.lines) {
    const speaker = p.characters.get(line.speaker)!.def;
    const req = (): Omit<TtsRequest, 'seed'> => ({
      kind: 'tts',
      text: line.text,
      voice: {
        mode: speaker.voice.mode,
        description: speaker.voice.description,
        name: speaker.name,
        language: speaker.voice.language,
        ...(speaker.voice.gender ? { gender: speaker.voice.gender } : {}),
        ...(speaker.voice.voiceId ? { voiceId: speaker.voice.voiceId } : {}),
      },
      direction: ttsDirection(speaker, line),
    });
    add({
      id: nodeId.line(scene.id, line.id),
      step: 'tts',
      scene: scene.id,
      capability: 'tts',
      deps: [],
      defaultTakes: take(p, 'tts'),
      template: TEMPLATE.tts,
      consents: speaker.voice.mode === 'replicate' ? consentsOf([speaker.id]) : [],
      build: req,
      placeholder: req,
    });
  }

  scene.shots.forEach((shot, shotIndex) => {
    const charIds = shot.kind === 'talking' ? [scene.lines.find((l) => l.id === shot.line)!.speaker] : shot.characters;
    const chars = charIds.map((id) => p.characters.get(id)!.def);
    const line = shot.kind === 'talking' ? scene.lines.find((l) => l.id === shot.line) : undefined;
    const continuity = shot.kind === 'talking' ? shot.continuity : undefined;
    const prev = shotIndex > 0 ? scene.shots[shotIndex - 1] : undefined;
    const prevVideo = prev ? nodeId.video(scene.id, prev.id) : undefined;
    const kfId = nodeId.keyframe(scene.id, shot.id);
    const layout = p.layouts.get(layoutKey(scene.id, shot.id));
    // A blocking layout is rendered by a free local node; a picture layout is a plain input file.
    const layoutNode = layout?.kind === 'blocking' ? nodeId.layout(scene.id, shot.id) : undefined;
    if (layout?.kind === 'blocking') {
      const req = (): Omit<BlockingRequest, 'seed'> => ({ kind: 'blocking', spec: keySpec(layout.spec), ...layoutSize(p) });
      add({
        id: layoutNode!,
        step: 'layout',
        scene: scene.id,
        shot: shot.id,
        capability: 'blocking',
        adapter: BLOCKING_ADAPTER,
        deps: [],
        defaultTakes: 1,
        template: TEMPLATE.layout,
        consents: [],
        build: req,
        placeholder: req,
      });
    }
    // A blocking layout with the whole set as reference gets a set view instead of the sheet: the empty set redrawn
    // from the blocking's camera, so the keyframe's set reference agrees with its layout (ADR 0011: the wide sheet
    // kept its own camera over the layout's). Plates and setReference: false keep their meaning.
    const setView = layout?.kind === 'blocking' && set && shot.setReference && !shot.plate ? nodeId.setView(scene.id, shot.id) : undefined;
    if (setView && layout?.kind === 'blocking' && set) {
      const emptyId = nodeId.setLayout(scene.id, shot.id);
      const empty = (): Omit<BlockingRequest, 'seed'> => ({ kind: 'blocking', spec: keySpec({ ...layout.spec, figures: [] }), ...layoutSize(p) });
      add({ id: emptyId, step: 'layout', scene: scene.id, shot: shot.id, capability: 'blocking', adapter: BLOCKING_ADAPTER, deps: [], defaultTakes: 1, template: TEMPLATE.layout, consents: [], build: empty, placeholder: empty });
      const sheet = nodeId.set(set.id, sv);
      const vReq = (deps: Map<string, ResolvedDep> | undefined): Omit<ImageRequest, 'seed'> => {
        const s = deps?.get(sheet);
        const l = deps?.get(emptyId);
        return {
          kind: 'image',
          prompt: setViewPrompt(style, set, layout.spec.props.length),
          negative: style.negative,
          references: [s ? { ...s.file, role: 'set-reference' } : PLACEHOLDER_FILE('set-reference', 'image/png'), l ? { ...l.file, role: 'layout-reference' } : PLACEHOLDER_FILE('layout-reference', 'image/png')],
          aspect: aspectFor(p),
          size: '2K',
        };
      };
      add({
        id: setView,
        step: 'set.view',
        scene: scene.id,
        shot: shot.id,
        capability: 'image',
        deps: [sheet, emptyId],
        defaultTakes: take(p, 'set.view'),
        template: TEMPLATE.setView,
        consents: [],
        build: (deps) => vReq(deps),
        placeholder: () => vReq(undefined),
      });
    }
    const setDep = set && shot.plate ? nodeId.plate(set.id, shot.plate, sv) : setView ? setView : set && shot.setReference ? nodeId.set(set.id, sv) : undefined;
    const sheetDeps = [...charIds.map(castId), ...(setDep ? [setDep] : [])];

    if (continuity === 'cut-frame' && prev && prevVideo) {
      // No generated keyframe: the first frame is the previous shot's picked take at the point assembly cuts it.
      const prevLine = prev.kind === 'talking' ? nodeId.line(scene.id, prev.line) : undefined;
      const fReq = (deps: Map<string, ResolvedDep> | undefined): Omit<FrameRequest, 'seed'> => {
        const v = deps?.get(prevVideo);
        const own = v?.outputs.find((o) => o.role === 'dialogue');
        const lineTake = prevLine ? deps?.get(prevLine) : undefined;
        const speech = prev.kind !== 'talking' ? undefined : own ? { file: own, trim: true } : lineTake ? { file: { ...lineTake.file, role: 'dialogue' }, trim: false } : { file: PLACEHOLDER_FILE('dialogue', 'audio/wav'), trim: true };
        return {
          kind: 'frame',
          video: v ? { ...v.file, role: 'previous-take' } : PLACEHOLDER_FILE('previous-take', 'video/mp4'),
          offsetS: v?.manifest.media?.segmentStartS ?? 0,
          ...(prev.kind === 'motion' ? { fixedS: prev.durationS } : {}),
          ...(speech ? { speech } : {}),
          tailS: TALKING_TAIL_S,
        };
      };
      add({
        id: kfId,
        step: 'keyframe',
        scene: scene.id,
        shot: shot.id,
        capability: 'frame',
        adapter: CUT_FRAME_ADAPTER,
        deps: [prevVideo, ...(prevLine ? [prevLine] : [])],
        defaultTakes: 1,
        template: TEMPLATE.cutFrame,
        consents: [],
        build: (deps) => fReq(deps),
        placeholder: () => fReq(undefined),
      });
    } else if (continuity !== 'extend') {
      const kfReq = (deps: Map<string, ResolvedDep> | undefined): Omit<ImageRequest, 'seed'> => ({
        kind: 'image',
        prompt: keyframePrompt({ style, scene, set, shot, characters: chars, line, layout: layout ? layoutCast(p, layout, shot.kind === 'talking' ? charIds[0] : undefined) : undefined }),
        negative: style.negative,
        references: [
          ...sheetDeps.map((d, i) => {
            const role = d === setDep ? 'set-reference' : `character-sheet-${i + 1}`;
            const r = deps?.get(d);
            return r ? { ...r.file, role } : PLACEHOLDER_FILE(role, 'image/png');
          }),
          ...(layout?.kind === 'image' ? [{ role: 'layout-reference', path: layout.file.path, sha256: layout.file.sha256, mime: layout.file.mime }] : []),
          ...(layoutNode ? [(() => {
            const r = deps?.get(layoutNode);
            return r ? { ...r.file, role: 'layout-reference' } : PLACEHOLDER_FILE('layout-reference', 'image/png');
          })()] : []),
        ],
        aspect: aspectFor(p),
        size: '2K',
      });
      add({
        id: nodeId.keyframe(scene.id, shot.id),
        step: 'keyframe',
        scene: scene.id,
        shot: shot.id,
        capability: 'image',
        deps: [...sheetDeps, ...(layoutNode ? [layoutNode] : [])],
        defaultTakes: shot.takes ?? take(p, 'keyframe'),
        template: layout ? TEMPLATE.keyframeLayout : shot.plate ? TEMPLATE.keyframePlate : TEMPLATE.keyframe,
        consents: consentsOf(charIds),
        build: (deps) => kfReq(deps),
        placeholder: () => kfReq(undefined),
      });
    }

    // A moving blocking on a motion shot, for a motion adapter that can end on a frame: a closing keyframe drawn from
    // the blocking at the shot's end, with the picked opening keyframe as its look reference (ADR 0012).
    const moving = layout?.kind === 'blocking' && isMoving(layout.spec);
    const endKf =
      moving &&
      (shot.kind === 'motion'
        ? LAST_FRAME_ADAPTERS.has(shot.adapter ?? p.config.adapters['video.motion'] ?? '')
        : (continuity === undefined || continuity === 'keyframe') && LAST_FRAME_TALKING_ADAPTERS.has(p.config.adapters['video.talking'] ?? ''))
        ? nodeId.keyframeEnd(scene.id, shot.id)
        : undefined;
    // When the blocking's motion ends: the shot's length for motion shots, the blocking's own for talking shots (the line sets their length).
    const endS = layout?.kind === 'blocking' ? (shot.kind === 'motion' ? shot.durationS : blockingDuration(layout.spec)) : 0;
    const speakerTowards = shot.kind === 'talking' && layout?.kind === 'blocking' ? !speakerAway(layout.spec, charIds[0]!) : undefined;
    const timingOf = () =>
      layout?.kind === 'blocking' && isMoving(layout.spec)
        ? describeMotion(layout.spec, layout.spec.figures.map((f) => (f.character ? (p.characters.get(f.character)?.def.name ?? f.character) : 'an extra')), endS)
        : undefined;
    if (endKf && layout?.kind === 'blocking') {
      const endLayout = nodeId.layoutEnd(scene.id, shot.id);
      const lReq = (): Omit<BlockingRequest, 'seed'> => ({ kind: 'blocking', spec: keySpec(layout.spec), ...layoutSize(p), t: endS });
      add({ id: endLayout, step: 'layout', scene: scene.id, shot: shot.id, capability: 'blocking', adapter: BLOCKING_ADAPTER, deps: [], defaultTakes: 1, template: TEMPLATE.layout, consents: [], build: lReq, placeholder: lReq });
      const castDeps = charIds.map(castId);
      const eReq = (deps: Map<string, ResolvedDep> | undefined): Omit<ImageRequest, 'seed'> => {
        const file = (id: string, role: string) => {
          const r = deps?.get(id);
          return r ? { ...r.file, role } : PLACEHOLDER_FILE(role, 'image/png');
        };
        return {
          kind: 'image',
          prompt: keyframeEndPrompt({ style, shot, characters: chars, layout: layoutCast(p, layout) }),
          negative: style.negative,
          references: [...castDeps.map((d, i) => file(d, `character-sheet-${i + 1}`)), file(kfId, 'opening-frame'), file(endLayout, 'layout-reference')],
          aspect: aspectFor(p),
          size: '2K',
        };
      };
      add({
        id: endKf,
        step: 'keyframe',
        scene: scene.id,
        shot: shot.id,
        capability: 'image',
        deps: [...castDeps, kfId, endLayout],
        defaultTakes: shot.takes ?? take(p, 'keyframe'),
        template: TEMPLATE.keyframeEnd,
        consents: consentsOf(charIds),
        build: (deps) => eReq(deps),
        placeholder: () => eReq(undefined),
      });
    }

    if (shot.kind === 'talking') {
      const lineNode = nodeId.line(scene.id, shot.line);
      const speaker = chars[0]!;
      const timing = timingOf();
      const speaking = SPEAKING_TALKING_ADAPTERS.get(p.config.adapters['video.talking'] ?? '');
      const extend = continuity === 'extend' && prevVideo ? prevVideo : undefined;
      const vReq = (deps: Map<string, ResolvedDep> | undefined): Omit<TalkingVideoRequest, 'seed'> => {
        const kf = deps?.get(kfId);
        const audio = deps?.get(lineNode);
        const pv = extend ? deps?.get(extend) : undefined;
        return {
          kind: 'video.talking',
          prompt: continuity
            ? talkingContinuousPrompt({ style, shot: shot as TalkingShot, speaker, line: line!, ...(speakerTowards === false ? { towardsCamera: false } : {}), ...(timing ? { timing } : {}) })
            : talkingPrompt({ style, set, shot: shot as TalkingShot, speaker, line: line!, ...(speakerTowards === false ? { towardsCamera: false } : {}), ...(timing ? { timing } : {}) }),
          ...(endKf ? { lastFrame: deps?.get(endKf) ? { ...deps.get(endKf)!.file, role: 'last-frame' } : PLACEHOLDER_FILE('last-frame', 'image/png') } : {}),
          ...(extend ? {} : { image: kf ? { ...kf.file, role: 'first-frame' } : PLACEHOLDER_FILE('first-frame', 'image/png') }),
          audio: audio ? { ...audio.file, role: 'dialogue' } : PLACEHOLDER_FILE('dialogue', 'audio/wav'),
          audioDurationS: audio?.durationS ?? estimateSpeechS(line!.text),
          resolution: p.config.delivery.resolution.endsWith('x720') ? '720p' : '480p',
          ...(speaking ? { text: line!.text } : {}),
          ...(speaking?.voice ? { voice: speaker.voice.description } : {}),
          ...((shot as TalkingShot).clipS ? { clipS: (shot as TalkingShot).clipS } : {}),
          ...(extend
            ? { extend: pv ? { previous: { ...pv.file, role: 'previous-take' }, previousRequestId: pv.manifest.provider?.requestId ?? '' } : { previous: PLACEHOLDER_FILE('previous-take', 'video/mp4'), previousRequestId: '' } }
            : {}),
        };
      };
      add({
        id: nodeId.video(scene.id, shot.id),
        step: 'video',
        scene: scene.id,
        shot: shot.id,
        capability: 'video.talking',
        deps: [extend ?? kfId, ...(endKf ? [endKf] : []), lineNode],
        defaultTakes: shot.takes ?? take(p, 'video'),
        template: continuity ? TEMPLATE.talkingContinuous : TEMPLATE.talking,
        consents: consentsOf(charIds),
        build: (deps) => vReq(deps),
        placeholder: () => vReq(undefined),
      });
    } else {
      const ms = shot as MotionShot;
      // A moving blocking for an adapter that follows a reference video: the blocking as a clip (free, local).
      const clipKind = MOTION_REFERENCE_ADAPTERS.get(ms.adapter ?? p.config.adapters['video.motion'] ?? '');
      const motionRef = layout?.kind === 'blocking' && isMoving(layout.spec) && clipKind ? nodeId.motionRef(scene.id, shot.id) : undefined;
      if (motionRef && layout?.kind === 'blocking' && clipKind) {
        const cReq = (): Omit<BlockingRequest, 'seed'> => ({ kind: 'blocking', spec: keySpec(layout.spec), ...layoutSize(p), clip: { fps: clipKind.fps, durationS: ms.durationS, ...(clipKind.depth ? { depth: true } : {}) } });
        add({ id: motionRef, step: 'layout', scene: scene.id, shot: shot.id, capability: 'blocking', adapter: BLOCKING_ADAPTER, deps: [], defaultTakes: 1, template: TEMPLATE.layout, consents: [], build: cReq, placeholder: cReq });
      }
      // A moving blocking also tells the video model when things happen (Omni takes timecodes in the prompt).
      const timing = timingOf();
      const mReq = (deps: Map<string, ResolvedDep> | undefined): Omit<MotionVideoRequest, 'seed'> => {
        const kf = deps?.get(kfId);
        return {
          kind: 'video.motion',
          prompt: motionPrompt({ style, set, shot: ms, characters: chars, ...(timing ? { timing } : {}) }),
          firstFrame: kf ? { ...kf.file, role: 'first-frame' } : PLACEHOLDER_FILE('first-frame', 'image/png'),
          ...(motionRef ? { motionReference: deps?.get(motionRef) ? { ...deps.get(motionRef)!.file, role: 'motion-reference' } : PLACEHOLDER_FILE('motion-reference', 'video/mp4') } : {}),
          ...(endKf ? { lastFrame: deps?.get(endKf) ? { ...deps.get(endKf)!.file, role: 'last-frame' } : PLACEHOLDER_FILE('last-frame', 'image/png') } : {}),
          references: charIds.map((c, i) => {
            const r = deps?.get(castId(c));
            return r ? { ...r.file, role: `character-sheet-${i + 1}` } : PLACEHOLDER_FILE(`character-sheet-${i + 1}`, 'image/png');
          }),
          durationS: ms.durationS,
          resolution: '720p',
          aspect: aspectFor(p),
        };
      };
      add({
        id: nodeId.video(scene.id, shot.id),
        step: 'video',
        scene: scene.id,
        shot: shot.id,
        capability: 'video.motion',
        ...(ms.adapter ? { adapter: ms.adapter } : {}),
        deps: [kfId, ...(endKf ? [endKf] : []), ...(motionRef ? [motionRef] : []), ...charIds.map(castId)],
        defaultTakes: shot.takes ?? take(p, 'video'),
        template: timing ? TEMPLATE.motionTimed : TEMPLATE.motion,
        consents: consentsOf(charIds),
        build: (deps) => mReq(deps),
        placeholder: () => mReq(undefined),
      });
    }
  });

  if (scene.music) {
    const req = (): Omit<MusicRequest, 'seed'> => ({ kind: 'music', prompt: musicPrompt(style, scene), durationS: scene.music!.durationS });
    add({ id: nodeId.music(scene.id), step: 'music', scene: scene.id, capability: 'music', deps: [], defaultTakes: take(p, 'music'), template: TEMPLATE.music, consents: [], build: req, placeholder: req });
  }
}
