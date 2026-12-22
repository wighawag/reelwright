import { describe, expect, it } from 'vitest';
import { Character, Scene, StyleBible } from '../src/core/schema.ts';
import { castSheetPrompt, keyframePrompt, motionPrompt, setSheetPrompt, talkingContinuousPrompt, talkingPrompt } from '../src/prompts/templates.ts';
import { scene as sceneFixture } from './helpers.ts';

/** Style field `rendering`: a non-photographic look (painted, cel-shaded...) for every still and video prompt. */
const base = { id: 'fmv', era: '1990s FMV briefing', visual: { palette: [], medium: 'Betacam video' }, look: { preset: 'clean' } };
const photo = StyleBible.parse(base);
const painted = StyleBible.parse({ ...base, id: 'painted', rendering: 'painted 2D digital illustration with clean ink outlines.' });
const who = Character.parse({ id: 'vane', name: 'Vane', description: 'A grey-haired man.', sheet: { views: ['front', 'left profile'] }, voice: { mode: 'design', description: 'warm', gender: 'male' } });
const scene = Scene.parse({
  ...sceneFixture,
  shots: [
    { id: 's1', kind: 'talking', line: sceneFixture.lines[0]!.id, framing: 'medium' },
    { id: 's2', kind: 'motion', durationS: 3, framing: 'wide', subject: 'Banners stir.' },
  ],
});
const talk = scene.shots[0] as Extract<(typeof scene.shots)[number], { kind: 'talking' }>;
const motion = scene.shots[1] as Extract<(typeof scene.shots)[number], { kind: 'motion' }>;
const set = { id: 'room', name: 'Room', description: 'A room.', plates: {} };
const line = scene.lines[0]!;

const all = (style: StyleBible) => [
  castSheetPrompt(style, who, true),
  setSheetPrompt(style, set),
  keyframePrompt({ style, scene, set, shot: talk, characters: [who], line }),
  talkingPrompt({ style, set, shot: talk, speaker: who, line }),
  talkingContinuousPrompt({ style, shot: talk, speaker: who, line }),
  motionPrompt({ style, set, shot: motion, characters: [] }),
];

describe('style rendering', () => {
  it('is optional and, when unset, leaves the photographic prompts exactly as before (existing asset keys hold)', () => {
    expect(photo.rendering).toBeUndefined();
    const [sheet, setSheet, kf = '', talking, continuous, mot] = all(photo);
    expect(sheet).toBe(
      'Character model sheet for a film production: Vane. A grey-haired man. Show the same person in 2 panels arranged left to right: front, left profile. Identical face, hair, build, costume and age in every panel. Plain mid-grey studio backdrop, even lighting, full colour, no text, no labels, no borders between panels. Match the identity in the reference images exactly. Rendering: photographic, as if shot for the production described here: 1990s FMV briefing.',
    );
    expect(setSheet).toBe('Empty establishing view of a film set: Room. A room. No people in frame. Wide shot, eye level, everything a later close-up might show is visible. Era and look: 1990s FMV briefing. Medium: Betacam video.');
    expect(kf.endsWith('Photographic still, no text, no subtitles, no watermark.')).toBe(true);
    for (const p of [talking, continuous, mot]) expect(p).not.toContain('Rendering');
  });

  it('when set, names the rendering in every prompt and drops the photographic wording', () => {
    for (const p of all(painted)) {
      expect(p).toContain('Rendering: painted 2D digital illustration with clean ink outlines.');
      expect(p.toLowerCase()).not.toContain('photographic');
    }
    const [sheet, , kf = ''] = all(painted);
    expect(sheet).toContain('Match the drawing style of the reference images as well.');
    expect(castSheetPrompt(painted, who, false)).not.toContain('reference images');
    expect(kf.endsWith('Still frame in that rendering, no text, no subtitles, no watermark.')).toBe(true);
  });
});
