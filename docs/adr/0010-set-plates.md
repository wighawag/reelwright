# 0010: Set plates (crops of the set sheet) as per-shot set references, not LoRAs

Status: proposed (2026-11-14)

## Context

Keyframes take the cast sheet and the set sheet as reference images. Edit models (FLUX.2 klein, Nano Banana) copy a reference's composition, so with the wide set sheet every shot came out as a wide view of the room: close-ups were medium shots in a wide room. The workarounds (`setReference: false`, `location`) fix the framing by dropping the set, and with it the set's look.

The LoRA spike ([`research/lora-spike-2026-11-13.md`](../research/lora-spike-2026-11-13.md)) measured the options on scene A:

- a character LoRA matches the references on identity but does not change framing: the wide view comes from the set reference, not the character's;
- a set LoRA learned the room on FLUX.2 klein base 4B but did not carry over to the distilled 4-step model we render with;
- a **crop of the set sheet** (its back wall) as the set reference, with one location sentence naming only that part, gave real close-ups with the set's look behind the speaker, with or without a character LoRA.

## Decision

A set may define **plates**: named rectangles of its picked sheet (fractions of width and height) with a description of what they show. A shot names one with `plate:`. The plate is cut locally (built-in adapter `reelwright/set-plate`, ffmpeg, free, one take, selected without a pick) as node `set:<set>/plate:<plate>`, and the shot's keyframe gets it as its set reference and the location sentence "Location: <set>; behind him is <plate description>, exactly as in the set reference image" (motion shots: "in frame:"), instead of the whole sheet and the whole set description.

Plate shots use their own prompt template (`keyframe-plate@1`), so no existing keyframe key changes.

## Consequences

- Close and medium shots keep both their framing and the set's look, at no generation cost and no training.
- The crop rectangles are authored by hand against the picked sheet; re-picking the sheet re-cuts every plate (their key includes the sheet's) and reopens the shots that use them. The cast review page shows each plate with its description to check the crop.
- A plate can only show what the sheet shows. Parts of the set the wide sheet does not show (a reverse angle) are not covered; generating plates with single-crop references (measured to work in the spike, 32 s each) is the natural extension, not built.
- Measured in the pipeline on scene A (2026-11-14, `LEARNINGS.md`, "Set plates on scene A"): the back-wall plate on s2, s4 and s5 reproduced the spike. All 9 takes have the set's back wall behind him instead of the wide room, with identity and costume intact and no extra person. Two limits: "close-up" is still chest-up (the subject only about a quarter larger), and a medium shot with the same plate comes out chest-up like the close-ups, so one plate per wall does not give framing variety on its own.
- Video prompts are unchanged: a plate shot's talking or motion prompt still carries the set description (not measured with plates yet).
- Character LoRAs stay an option for speed and for many-character shots, not for framing. Set LoRAs are not pursued with FLUX.2 klein 4B distilled.
