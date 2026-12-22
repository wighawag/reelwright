# 0011: Shot layouts from blocking files, rendered by reelwright

Status: proposed (2026-11-26)

## Context

A keyframe's composition comes from its prompt (`framing`, `action`) and from what the edit model copies out of its references. Neither gives precise control: close-ups come out chest-up, a medium shot flattens to the same framing as the close-up (ADR 0010), and where two characters stand, which way they face and where the camera is cannot be stated exactly in words. Tools such as ArtCraft Studio (3D scene blocking, posed mannequins, camera placement) and Emulsion (a three.js blocking app driven by an agent) answer this by staging the shot in 3D before generating it. Both are separate apps; neither fits a pipeline where every input is a text file in git, cached by content.

Edit models copy a reference image's composition (the finding behind ADR 0010). A rough render of the shot, given as one more reference, should therefore carry the camera, framing and placement into the keyframe.

## Decision

A shot may name a **layout**: `layout: <path>` from the project root.

- A **blocking file** (`.yaml`): camera (position, look-at point, lens in mm), figures (a cast id, position, facing, height, build, a named pose and joint corrections) and props (grey boxes, cylinders, spheres, cones). reelwright renders it into the layout frame with its own software renderer (`src/blocking/`, pure TypeScript, deterministic, no GPU, browser or dependency) as node `<scene>/layout:<shot>`, built-in adapter `reelwright/blocking`, free, one take, selected without a pick. Characters get distinct mannequin colours and the keyframe prompt says which colour is whom.
- A **picture** (`.png`, `.jpg`, `.webp`): a sketch, or a render from another tool (ArtCraft, Blender, Emulsion). It is a plain input file, hashed into the keyframe's key; no node.

When the shot uses the whole set sheet as its set reference (no plate, `setReference` not false), a blocking layout also gets a **set view** (node `<scene>/set-view:<shot>`, step `set.view`, template `set-view@1`): the image model redraws the empty set from the blocking's camera, with the set sheet as look reference and the blocking rendered without figures (`<scene>/set-layout:<shot>`) as layout reference. The set view replaces the sheet as that keyframe's set reference, so the set reference and the layout agree on the camera. One take by default (`budget.takes['set.view']`), selected without a pick; shots with the same camera and props share it through the cache.

The keyframe gets the layout as its last reference (role `layout-reference`) and one composition sentence: copy the camera, lens, framing, placement, facing and poses; draw the characters, set and rendering as described, never mannequins, grey blocks or the grid floor. Layout shots use their own template (`keyframe-layout@1`), so no existing key changes. Video prompts are unchanged.

`reel block <scene> [shot...]` (or `reel block <file.yaml>`) renders a contact sheet of each blocking file, shot view next to a plan from above with the camera's field of view, so a person or an agent can check the blocking by looking before any money is spent.

## Consequences

- Composition becomes a text file: diffable, reviewable, and editable by an agent that can look at the contact sheet and iterate for free.
- reelwright owns the renderer, so it stays offline and byte-stable (the render is cached by its content key, which includes the renderer version). The price is a deliberately simple renderer: mannequins from capsules, no textures, no imported meshes. A picture layout covers anything richer.
- Measured with Nano Banana 2.1 (2026-11-26, LEARNINGS "Blocking layouts, first trial"): with the wide set sheet also as a reference, the layout moves placement and foreground but the sheet keeps its own camera height and angle. With `setReference: false` the layout's camera, framing and placement come through, and the set's look drifts between takes. A layout shot's set reference has to agree with its camera: hence the set view (added the same day).
- A talking shot's keyframe prompt said the speaker looks into the lens, which a blocking that turns the speaker away contradicted; since 2026-11-27 such a blocking drops it (ADR 0012).
- Blocking by hand: `reel block --serve` is a local editor on the same file (YAML, shot view, plan to drag figures and the camera, time slider), so a person and an agent can work on one blocking at once, as Emulsion does, without a second source of truth.
- A layout fixes the first frame only. Motion inside the shot (a walk the video model ignores) needs a motion reference clip for video models that accept one, the natural extension of the same blocking file (camera and figure keyframes over time), not built.
