# Prompting: what failed, and what fixed it

Measured while making real scenes; dates, models and numbers are in `docs/LEARNINGS.md` of the reelwright checkout. Models change: treat a rule here as the first thing to try, not as a law.

## Style

- The default prompts are photographic. For drawn or painted work set the style's `rendering`.
- The keyframe decides the look; the video model holds it. To get a flatter look ask for it in words: few interior lines, flat fills, one hard shadow tone, a background simpler than the figures. Put hatching, texture and "highly detailed" in `negative`.
- Name only what should be visible. "Filmed against a green screen" draws a green screen.
- To make a second look of a finished scene, copy the scenes, change `style`, and set the project's main `style`: the first look keeps its picks. Then re-time the cut, since every take is new.

## Sets and framing

- Describe a set as a place. "Film set" or "backdrop" gives a stage with a lighting truss.
- Edit models copy the composition of their references, so a wide set sheet makes every shot wide. Use a `plate` for medium and close shots, `setReference: false` with a `location` for inserts, and a blocking `layout` when placement matters.
- The set decides where people can stand: "behind the table" needs a set with floor behind the table.
- A hand needs a body: list the character in `characters` and say where the arm comes from.

## Movement

- Name a movement for every beat and tie it to a word ("on 'burn' he brings his fist down"), or the character stands like a newsreader.
- Name the target exactly ("the small cluster of black figurines in the middle of the map").
- When a shot must end somewhere, use a moving blocking, which makes a closing keyframe. If the `action` describes the whole move, give `startFrame` too, or the keyframe shows its end.
- Add "One continuous take: no cuts, no transitions, no second shot" in `videoPromptExtra` when a model cuts by itself.
- Strong emotion must already be in the keyframe: a grin or a fury that starts from a neutral face comes out weak.

## Faces and speech

- Describe an unusual mouth as what it is (a screen with a sound wave, "no lips and no jaw"), or it is animated like lips. List the details that must not change.
- One sentence and one gesture per short turn: a crowded turn drops a sentence.
- Speech usually starts up to a second into the take and ends before the clip does. The tail after the line is a free reaction shot; check that the mouth is closed.
- Turn a speaker away from the camera with a blocking, or the prompts ask for a look into the lens.

## Wide shots

- Faces under about 60 px high cannot show lip sync: use medium framing for talking.
- Scale, maps, fleets and readable text are weak spots of video models. Render them with code, or use a still with a slow zoom.
