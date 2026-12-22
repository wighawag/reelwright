# 0012: Moving blockings: opening and closing keyframes, and a timecoded motion prompt

Status: proposed (2026-11-26)

## Context

A layout (ADR 0011) fixes a shot's first frame. Motion inside the shot is still asked for in words, and the video model may ignore it: Omni left out the step towards the camera in `test-varrak-step-a/b` (conquest-cutscenes) when only the prompt asked for it.

Three ways to carry blocked motion into the video were checked (2026-11-26):

- **A motion reference clip** (the blocking rendered over time). Seedance 2.5 takes reference videos (BytePlus ModelArk, up to 10 per request), but only by public URL or asset id, not inline; it cannot be combined with an exact first frame (first-frame and omni-reference tasks are mutually exclusive); it costs about four times Omni per second plus the input seconds; and it is outside the clean licence policy (ADR 0002). Gemini Omni 1.2 takes reference videos of at most 3 s, documented as working best for likenesses, and editing an uploaded video is not available in the UK. MiniMax H3 Ref2VA (on shyrka) excludes the UK by licence. Wan VACE (Apache-2.0, sd.cpp `--control-video`) would run locally, but its weights are not on shyrka yet and its quality on the painted style is unmeasured.
- **First and last frame interpolation**: Omni 1.2 animates between an opening and a closing image (3 to 10 s), with the default stack, inline images and clean terms.
- **Timing in the prompt**: Omni follows timecodes written in the prompt (`[0-5s] ...`).

## Decision

A blocking file may move: `camera.moves` and per-figure `moves` are keys in time (seconds) with optional new positions, poses and joint angles, eased by default; `duration` sets the clip length. Figures that travel between keys walk (run above 2.5 m/s), facing the way they go unless they have a fixed facing. `src/blocking/motion.ts` resolves the blocking at any instant, so the renderer draws every frame.

On a motion shot whose motion adapter can end on a frame (`LAST_FRAME_ADAPTERS`: `google/omni-flash-1.2`, offline), a moving blocking adds:

- `<scene>/layout-end:<shot>`: the blocking rendered at the shot's end (free);
- `<scene>/keyframe-end:<shot>`: the closing keyframe, drawn by the image model from the cast sheets, the picked opening keyframe (as its look reference) and the end layout (template `keyframe-end@1`; shot field `endFrame` describes it);
- the video request's `lastFrame`, so the motion model interpolates from the opening to the closing keyframe;
- a timecoded account of the blocking in the video prompt, from the camera's point of view (`[0s-2.6s] Envoy Varrak walks towards the camera, about 3.3 m, and stops.`; template `motion-timed@1`).

For a motion adapter that follows a reference video (`MOTION_REFERENCE_ADAPTERS`) the moving blocking is instead rendered as a clip, `<scene>/motion-ref:<shot>` (free, 24 fps, the shot's length), and passed as the video's `motionReference`. The first such adapter is `byteplus/seedance-2.5` (restricted tier, `unverified`): it publishes the clip in a public GitHub repository named by its `mediaRepo` option (content-addressed `clips/<sha256>.mp4`, only blocking clips, never cast or set images, which go inline) and sends the keyframe and cast sheets as reference images. A motion shot may name its own video adapter (`adapter:`), so one hard shot can use it without changing the project's default.

Talking shots (2026-11-27): a moving blocking gets the same closing keyframe for a talking adapter that can end on a frame (`LAST_FRAME_TALKING_ADAPTERS`: Omni 1.2 talking), drawn at the blocking's own `duration` since the line sets the clip length; and a blocking that turns the speaker more than 35 degrees from the camera removes "looks into the lens" from the keyframe prompt and "directly to camera" from the video prompt. A talking shot takes `startFrame` like a motion shot (keyframe only, instead of `action`), since an action that describes the whole move pulls the opening keyframe to its end (measured on conquest `test-talking-blocking`, LEARNINGS). Wan VACE (2026-11-27): `local/wan22-vace-fun` takes the blocking as a depth-map clip at 16 fps (the map tells each adapter which clip it wants); figures can be shaped like their character (`head`, `build`, and per character `proportions` in character.yaml), so the depth silhouette carries the character's.

A moving blocking whose shot's adapter can do none of these is refused at validation. `reel block` renders a moving blocking as a strip of six frames and an MP4 at 24 fps besides the contact sheet.

## Consequences

- Blocked motion reaches the video with the default stack and no new provider, account or hosting. Other keys do not change.
- Measured once (conquest `test-varrak-walk`, LEARNINGS): with both keyframes Varrak ends up close to the camera, which the prompt alone never achieved; but Omni spends the first half stepping in place and closes the distance late, also with the timecodes. The interpolation guarantees where the shot ends, not how it gets there.
- Seedance 2.5 costs about USD 2 for a 4 s take with a 4 s clip (input seconds are billed too) and cannot also pin the exact first frame: the keyframe is only a reference image. A local Wan VACE adapter (Apache-2.0, sd.cpp `--control-video`) was spiked by hand on shyrka (LEARNINGS): with the blocking as a depth map it follows the motion and timing exactly, for free, but draws the mannequin's silhouette instead of a distinctive character. The renderer can output depth maps for it (`clipFrames(..., { depth })`); the adapter is not built.
- The closing keyframe can drift from the opening one (costume, light); its look reference is the picked opening keyframe, and its review is the same keyframe gate.
- Wan VACE does not carry a distinctive cast member (2026-11-28, LEARNINGS): through the pipeline (`local/wan22-vace-fun`) the depth map alone gave Varrak a human face, also with a mannequin shaped like him; a LoRA trained on Wan2.2 T2V A14B (VACE-Fun's base) from his sheet, portrait, keyframes and take frames (ai-toolkit on shyrka, about 3 h, router models unloaded) brought back a recognisable Varrak-like head and costume with the same exact timing, but the human judged the resemblance too weak (no horns, generic head shape, muddy render) and disqualified it. Wan VACE is for extras and plain figures; Seedance is the option for cast motion. The adapter takes it as the keyed option `lora` (one per project, since adapter options are per project); a per-character LoRA picked from the shot's cast, and training as a pipeline step with its own gate, are not built.
