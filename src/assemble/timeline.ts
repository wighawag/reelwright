import type { Scene } from '../core/schema.ts';

export interface ShotMedia {
  shotId: string;
  kind: 'talking' | 'motion';
  /** startS: where the shot's part starts in the file (a shot inside an extension chain plays a segment of it). durationS: from startS to the end. */
  video: { path: string; key: string; durationS: number; hasAudio: boolean; startS?: number };
  /** Talking shots: the picked dialogue take (startS as for video). */
  dialogue?: { path: string; key: string; durationS: number; text: string; lineId: string; speaker: string; startS?: number };
  /** The next shot continues this one (an extension): play the whole segment, never cut it at the end of the speech. */
  hold?: boolean;
}

export interface TimelineClip {
  shotId: string;
  kind: 'talking' | 'motion';
  start: number;
  durationS: number;
  video: ShotMedia['video'];
  dialogue?: ShotMedia['dialogue'] & { start: number };
  ambienceGainDb?: number;
}

export interface Timeline {
  clips: TimelineClip[];
  totalS: number;
  /** offsetS: where in the music file playback starts (an end sting longer than the cue plays its last seconds). */
  music?: { path: string; key: string; start: number; durationS: number; offsetS: number; gainDb: number };
  cues: Cue[];
}

export interface Cue {
  start: number;
  end: number;
  text: string;
  speaker: string;
}

export const TALKING_TAIL_S = 0.35;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/** Pure: how long a talking shot plays when it is cut after its speech: the speech plus a breath. */
export const talkingShotS = (speechS: number, tailS = TALKING_TAIL_S) => r3(speechS + tailS);

/**
 * Pure: the time in a video file of the first frame assembly does NOT show, i.e. the frame that comes right after
 * the cut (the next shot's first frame for an invisible join). A shot playing `lengthS` from `offsetS` shows frames
 * up to offsetS + lengthS; a file shorter than that is held on its last frame, which is then the one returned.
 */
export function cutPointS(a: { offsetS: number; lengthS: number; videoDurationS: number; fps: number }): number {
  return r3(Math.max(0, Math.min(a.offsetS + a.lengthS, a.videoDurationS - 1 / a.fps)));
}

/** Pure: decide where everything goes. Talking shots last as long as their line (plus a breath); motion shots as long as authored. */
export function buildTimeline(scene: Scene, shots: ShotMedia[], music?: { path: string; key: string; durationS: number }): Timeline {
  let t = 0;
  const clips: TimelineClip[] = [];
  const cues: Cue[] = [];
  for (const s of shots) {
    const def = scene.shots.find((x) => x.id === s.shotId)!;
    const durationS = r3(def.kind === 'talking' ? (s.hold ? s.video.durationS : talkingShotS(s.dialogue!.durationS)) : def.durationS);
    const clip: TimelineClip = { shotId: s.shotId, kind: s.kind, start: r3(t), durationS, video: s.video };
    if (s.dialogue) {
      clip.dialogue = { ...s.dialogue, start: r3(t) };
      cues.push(...splitCue(s.dialogue.text, r3(t), r3(t + s.dialogue.durationS), s.dialogue.speaker));
    }
    if (def.kind === 'motion' && def.keepAudio && s.video.hasAudio) clip.ambienceGainDb = scene.ambience.gainDb;
    clips.push(clip);
    t += durationS;
  }
  const totalS = r3(t);
  let m: Timeline['music'];
  if (music && scene.music) {
    // A start or end cue lasts the scene's music.durationS, even when the take is longer (Lyria clips are 30 s).
    // An end cue plays the take's last seconds, so its ending lands on the end of the scene.
    const d = Math.min(music.durationS, scene.music.durationS, totalS);
    const at = scene.music.at;
    const start = at === 'end' ? r3(Math.max(0, totalS - d)) : 0;
    const offsetS = at === 'end' ? r3(Math.max(0, music.durationS - d)) : 0;
    m = { path: music.path, key: music.key, start, durationS: at === 'under' ? totalS : r3(d), offsetS, gainDb: scene.music.gainDb };
  }
  return { clips, totalS, ...(m ? { music: m } : {}), cues };
}

const MAX_LINE = 42;

function wrap(text: string): string[] {
  const lines: string[] = [];
  let cur = '';
  for (const w of text.trim().split(/\s+/)) {
    if (cur && (cur + ' ' + w).length > MAX_LINE) {
      lines.push(cur);
      cur = w;
    } else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines;
}

/**
 * Subtitle cues of at most two lines of 42 characters. Cues break at sentence ends where
 * possible (a sentence too long for one cue is wrapped across several), and are timed in
 * proportion to their character count.
 */
export function splitCue(text: string, start: number, end: number, speaker: string): Cue[] {
  const sentences = text.trim().match(/[^.!?…]+[.!?…]+["'”’)]*|[^.!?…]+$/g)?.map((x) => x.trim()).filter(Boolean) ?? [text.trim()];
  const groups: string[][] = [];
  let cur: string[] = [];
  for (const sentence of sentences) {
    const merged = wrap([...cur, sentence].join(' '));
    if (merged.length <= 2) {
      cur = [...cur, sentence];
      continue;
    }
    if (cur.length) groups.push(wrap(cur.join(' ')));
    const own = wrap(sentence);
    for (let i = 0; i < own.length; i += 2) {
      const chunk = own.slice(i, i + 2);
      if (i + 2 >= own.length) cur = [chunk.join(' ')];
      else groups.push(chunk);
    }
  }
  if (cur.length) groups.push(wrap(cur.join(' ')));
  const total = groups.reduce((sum, g) => sum + g.join(' ').length, 0);
  const cues: Cue[] = [];
  let t = start;
  groups.forEach((g, i) => {
    const e = i === groups.length - 1 ? end : r3(t + ((end - start) * g.join(' ').length) / total);
    cues.push({ start: r3(t), end: e, text: g.join('\n'), speaker });
    t = e;
  });
  return cues;
}

const ts = (s: number) => {
  const ms = Math.round(s * 1000);
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const sec = Math.floor((ms % 60_000) / 1000);
  const milli = ms % 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}.${String(milli).padStart(3, '0')}`;
};

const escapeVtt = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function toWebVtt(cues: Cue[], opts: { speakers?: boolean } = {}): string {
  const body = cues
    .map((c, i) => `${i + 1}\n${ts(c.start)} --> ${ts(c.end)}\n${opts.speakers ? `<v ${escapeVtt(c.speaker)}>` : ''}${escapeVtt(c.text)}`)
    .join('\n\n');
  return `WEBVTT\n\n${body}\n`;
}

/** ASS subtitles for the burnt-in preview: dialogue at the bottom, shot ids top-left. */
export function toAss(tl: Timeline, w: number, h: number): string {
  const t = (s: number) => {
    const cs = Math.round(s * 100);
    return `${Math.floor(cs / 360000)}:${String(Math.floor((cs % 360000) / 6000)).padStart(2, '0')}:${String(Math.floor((cs % 6000) / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
  };
  const esc = (s: string) => s.replace(/\n/g, '\\N').replace(/[{}]/g, '');
  const fs = Math.round(h / 18);
  return [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${w}`,
    `PlayResY: ${h}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV',
    `Style: Sub,Sans,${fs},&H00FFFFFF,&H00000000,&H80000000,0,1,2,0,2,40,40,${Math.round(h / 20)}`,
    `Style: Label,Monospace,${Math.round(fs * 0.6)},&H0000FFFF,&H00000000,&H80000000,1,3,1,0,7,16,16,12`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Text',
    ...tl.clips.map((c) => `Dialogue: 1,${t(c.start)},${t(c.start + c.durationS)},Label,${c.shotId} (${c.kind})`),
    ...tl.cues.map((c) => `Dialogue: 0,${t(c.start)},${t(c.end)},Sub,${esc(c.text)}`),
    '',
  ].join('\n');
}
