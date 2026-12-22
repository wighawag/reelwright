import { mkdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ReelError } from '../core/errors.ts';

const CONFIG = `# reelwright project. Docs: \`reel llms\`.
name: my-cutscenes
delivery:
  resolution: 1280x720
  fps: 24
  webm: { video: av1, targetKbps: 1200 }
  mp4: { targetKbps: 1800 }
  loudness: { integratedLufs: -16, truePeakDb: -1 }
  subtitles: [en]

# Which model does each job. 'offline/*' adapters make free synthetic placeholders so you can
# rehearse a scene end to end; switch to the real ones when the plan looks right:
#   image: google/nano-banana-2.1
#   video.talking: local/longcat-avatar-1.5   (needs workers.longcat)
#   video.motion: google/omni-flash-1.1
#   tts: google/flash-tts-3.8
#   music: google/lyria
#   llm: google/gemini-3.8-flash              (for 'reel draft')
adapters:
  image: offline/image
  video.talking: offline/video.talking
  video.motion: offline/video.motion
  tts: offline/tts
  music: offline/music
  llm: google/gemini-3.8-flash

workers:
  longcat: { url: "env:REELWRIGHT_WORKER_LONGCAT" }

budget:
  perRunUsd: 5
  takes: { cast.sheet: 2, set.sheet: 1, tts: 2, keyframe: 3, video: 2, music: 2 }

licencePolicy: clean
`;

const STYLE = `id: house
era: "modern cinematic short film"
visual:
  palette: ["#202833", "#d9b26f"]
  lighting: "soft key light, gentle contrast"
  lens: "50mm, shallow depth of field"
negative: ["text", "watermark"]
look:
  preset: clean
  params: {}
audio:
  roomTone: "quiet interior"
  musicStyle: "small orchestral ensemble"
`;

const CHARACTER = `id: narrator
name: The Narrator
description: >
  A woman in her forties with short dark hair, calm eyes, a charcoal wool coat.
voice:
  mode: design            # design | library | replicate (replicate needs a consent file)
  description: "calm, warm alto, unhurried"
  direction: "measured, intimate"
  gender: female
`;

const SET = `id: study
name: Study
description: "a small book-lined study at night, a desk lamp, rain on the window"
# Parts of the picked set sheet, cut for close shots: a shot with \`plate: <id>\` gets that part as its set
# reference instead of the whole wide sheet, so it keeps its own framing. Check them at \`reel review cast\`.
plates:
  bookshelves:
    description: "its back wall of bookshelves, softly lit by the desk lamp"
    crop: { x: 0.2, y: 0, w: 0.6, h: 0.6 }   # fractions of the sheet: left, top, width, height
`;

const SCENE = `id: intro
title: Introduction
style: house
set: study
cast: [narrator]
lines:
  - id: l1
    speaker: narrator
    text: "Every story starts with a question. Here is ours."
    direction: "quiet, inviting"
shots:
  - id: s1
    kind: motion
    durationS: 3
    framing: wide
    camera: slow push-in
    subject: "rain streaks down the study window, the desk lamp glows"
  - id: s2
    kind: talking
    line: l1
    framing: medium close-up
    camera: static
    plate: bookshelves
music:
  cue: "soft piano motif, hopeful"
  at: under
  durationS: 8
`;

export async function initProject(dir: string, template: string, force: boolean): Promise<string[]> {
  if (template !== 'minimal') throw new ReelError('invalidInput', `unknown template '${template}' (available: minimal)`);
  const files: Record<string, string> = {
    'reelwright.yaml': CONFIG,
    'styles/house.yaml': STYLE,
    'cast/narrator/character.yaml': CHARACTER,
    'sets/study/set.yaml': SET,
    'scenes/intro/scene.yaml': SCENE,
    '.gitignore': '.reelwright/\n',
  };
  try {
    await stat(join(dir, 'reelwright.yaml'));
    if (!force) throw new ReelError('invalidInput', `${dir} already has a reelwright.yaml (use --force to overwrite)`);
  } catch (e) {
    if (e instanceof ReelError) throw e;
  }
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, rel)), { recursive: true });
    await writeFile(join(dir, rel), content);
  }
  return Object.keys(files);
}
