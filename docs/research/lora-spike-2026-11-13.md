# Spike: a character LoRA on shyrka (2026-11-13)

Question: can we take Scenario's main strength (models trained on your own characters) into reelwright's local tier, and does a character LoRA fix the keyframe failures we measured with reference images (`LEARNINGS.md`: keyframes copy the set sheet's wide view, close-ups are not close)? Two risks to settle: (1) does a LoRA trainer run on shyrka (ROCm, gfx1151) at all, and (2) does a LoRA beat references on scene A's shots.

Short answer: (1) yes, about 1 to 1.5 h per character. (2) Not on framing. Identity is on par with references, keyframes are 3 to 4 times faster without references, but the wide-view problem comes from the **set** reference, not from the character reference, so a character LoRA alone does not fix it.

**Part 2 (2026-11-14), a set LoRA, and what actually fixes framing:** a LoRA of the war room learned the room on the base model but does not carry over to the distilled 4-step model we render with, and the base model in sd.cpp is too slow (7 min per image) and broke on our long prompts. What fixes framing needs no training: **pass a crop of the set (the back wall) instead of the whole set sheet, and replace the long set description with a short location line.** That gives real close-ups with the set's look, with the sheet as character reference (72 s) or with the character LoRA (49 s). See part 2 below.

Everything ran on shyrka; nothing in the pipeline changed. Files: `workers/ai-toolkit/` (Containerfile, shim) and `workers/ai-toolkit/spike/` (dataset prompts and captions, training config, eval scripts). Outputs stay on shyrka in `~/reelwright/lora-spike/` (dataset, checkpoints, eval images).

## Setup

| | |
| - | - |
| Base for training | FLUX.2 [klein] base 4B (`black-forest-labs/FLUX.2-klein-base-4B`, Apache-2.0, not gated). Training the distilled 4B directly is not supported; LoRAs are trained on the base and applied to the distilled model |
| Trainer | ostris/ai-toolkit (MIT) at `d6a18ad`, arch `flux2_klein_4b`, in a podman image on the ROCm 10.1 / torch 2.14 base (`workers/ai-toolkit/Containerfile`) |
| Inference | the existing `local/sdcpp-image` setup: sd.cpp (nixpkgs pin `9d3b8db`), distilled klein 4B Q8_0 GGUF, 4 steps, `--lora-model-dir` and `<lora:name:1>` in the prompt |
| Dataset | 24 images made with distilled klein 4B and three crops of the approved Z-Image cast sheet as references (front, close-up, side), varied framing, pose, lighting and backgrounds (`spike/dataset-prompts.tsv`); 17 kept, plus the sheet's front and side crops: 19 images. Captions: trigger `aldric_vane` plus what should stay changeable (framing, pose, expression, background), not the face or costume |
| Training | LoRA rank 32, AdamW, lr 1e-4, batch 1, buckets 512/768/1024, 1,500 steps, checkpoint every 250, text embeddings cached |

## Getting it to run on gfx1151

Three fixes, all in the Containerfile:

- `torchao` and `bitsandbytes` are imported unconditionally (`toolkit/config_modules.py`); installing them with `--no-deps` keeps the ROCm torch and both import fine (torchao 0.10.0, bitsandbytes 0.50.2).
- **SDPA with head dim 512 crashes** both fused kernels (flash and memory-efficient) with `CUDA error: profiler is not initialized` instead of falling back; head dim 128 works. The FLUX.2 VAE's mid-block attention has head dim 512, so latent caching died on the first image. `shims/sitecustomize.py` routes head dims above 256 to the math kernel.
- podman's default 64 MB `/dev/shm` breaks the dataloader workers: run with `--shm-size=8g`.

## Measured

- **Training speed:** about 3 s/step on 512 px buckets, about 10 s/step on 1024 px, about 6 s on average. 1,500 steps took 2 h 55 min, including about 25 min lost to contention (below). Clean, that is about 2.4 h, and the useful checkpoints (750 to 1000) come at 1 to 1.5 h. Memory was not a constraint (no quantisation, bf16; the run fit alongside a loaded router model).
- **Contention:** sd.cpp (Vulkan) and the trainer (ROCm) on the GPU at the same time slowed training from 3 to 24 s/step, and one sd-cli job fell back to the CPU (`ggml_vulkan: Failed to allocate pinned memory`, 1,600% CPU, never finished). Never render while training.
- **sd.cpp applies the LoRA to the distilled GGUF:** "(160 / 160) LoRA tensors have been applied". The keys are BFL-style (`diffusion_model.double_blocks.*.lora_A/B`), so no conversion is needed.
- **Keyframe time at 1664x896, 4 steps:** LoRA and no references **22 s**; LoRA and the set reference 49 s; references only (sheet and set) 73 to 98 s.
- **Checkpoints** (prompts with no references, seed 11): 500 to 1000 are clean; 1250 and 1500 duplicate things (extra sunbursts, a sword-like brooch, and in s1 a second Aldric head). Used 1000. The ai-toolkit previews on the base model (25 steps, CFG 4) looked collapsed from step 500 (a crowd of Aldrics, sunbursts on every surface) although the distilled model rendered the same checkpoint cleanly: judge checkpoints on the model you render with.

## Comparison on scene A

Five shots (s1 medium at the table, s2 and s5 close-ups, plus two probes based on s2's prompt: a stern close-up and a left-profile close-up), each with two seeds, under three conditions with otherwise identical prompts:

- **R:** today's approach, cast sheet and set sheet as references, no LoRA.
- **L:** LoRA, no references; "exactly the person in character reference sheet 1" replaced by the trigger.
- **LS:** LoRA plus the set sheet as the only reference.

| | R (refs) | L (LoRA only) | LS (LoRA + set ref) |
| - | - | - | - |
| Identity | matches the sheet | on par with R: the same man in every take, and it learned the eyebrow scar | on par |
| Costume details | exact | drift a little: sunburst shape, pauldron size | close |
| Framing | the set sheet's wide room behind every shot; close-ups are a medium shot in a wide room | follows the prompt better: close-ups are tighter, s1 is waist-up with the table in front | back to the wide room, like R |
| The set | matches | **lost**: different banners, darker stone, a different table, no "Greywater" on the map | matches |
| Stern expression | works | works | works |
| Left profile | facing the wrong way in both seeds | the same | the same |
| Failures | | | s1 seed 11 has two Aldrics |
| Time | 73 to 98 s | 22 s | 49 s |

What this shows:

1. **The wide-view problem is the set reference.** Taking the character sheet out of the references (LS) does not change the composition; taking the set out (L) does. A character LoRA does not fix framing on its own. Fixing it needs the set handled without a full-frame reference: a set LoRA trained on varied views of the room, or set crops chosen per framing (the idea in `LEARNINGS.md`).
2. **References already give good identity on klein 4B.** The LoRA matches them but does not beat them on one character in a plain costume. Its gains are elsewhere: 3 to 4 times faster keyframes, and the reference slots it frees for multi-character shots.
3. **The wrong-way profile is the model**, not the references: it failed the same way in all three conditions.
4. **A reference-made dataset inherits the reference's expression.** The sheet's close-up smiles, and nearly every dataset take smiled whatever the prompt asked ("stern", "angry" and "sad" all came out smiling). Captioning the expression actually shown kept the smile from being baked in (the stern probe worked), but a better dataset gate would reject or regenerate those takes, or use a neutral-expression close-up as the reference.

Judged by eye on two seeds per cell, no face-similarity metric: indicative, not a benchmark.

## Recommendation (part 1, superseded by part 2)

- **Not worth building as a character-only feature** for the framing problem. Worth building as part of a "LoRA per cast member and per set" feature if the next spike shows a set LoRA keeps the room without imposing its composition (train on the set sheet plus 15 to 20 varied views of the war room, then rerun condition L with both LoRAs).
- If built, the design sketched earlier holds: a `train.image` capability, the LoRA as a content-addressed asset keyed by dataset picks, captions, base and config, a dataset gate and a checkpoint gate. Add: checkpoint choice belongs in the gate (1250 to 1500 already overfit on 19 images), the dataset gate must check expression variety, and training must hold the GPU lock that sd.cpp jobs take.
- Licence: base Apache-2.0, dataset made by Apache-2.0 models from an Apache-2.0 sheet, trainer MIT: the LoRA and its outputs stay `clean`.

## Part 2: a set LoRA, and the back-wall crop (2026-11-14)

Question: does a LoRA of the war room keep the set without imposing the set sheet's wide composition, so that both LoRAs and no references give framed shots in the right room?

### Dataset: references copy composition here too

- **First attempt:** 18 views (banner close-up, sconce close-up, floor level, overhead, night...) generated with klein 4B and five crops of the set sheet as references, with a set description naming the table. **All 18 came out as a view of the table in the room**, whatever the prompt asked. The table crop among the references and "table" in the text override the framing. Kept 6 genuinely different table views.
- **Second attempt:** each view with **only the crop it needs** (banner crop for the banner close-up, window crop for the window) and a description that does not mention the table. Real close-ups with the room's look, **32 s each** (one reference) instead of 166 s (five). 10 of 12 kept (two invented a fireplace, pillars and extra windows).
- Dataset: the set sheet, its 5 crops, 6 table views, 10 detail views: 22 images.

### Three LoRAs, none usable on the distilled model

| Version | Change | Result |
| - | - | - |
| v1 | trigger `greywater_war_room`, captions naming the objects (banner, table, window), lr 1e-4, 1,000 steps | Trigger-only prompts give a generic room (concrete walls, gibberish text on banners); at strength 1.6 still generic |
| v2 | captions with no object names, only framing and light | No better; the wide view became an office. On the base model the samples **print the trigger as signage** ("GREYWATER WAR ROOM"): FLUX.2 klein's Qwen3 encoder reads a wordy trigger as text to write |
| v3 | meaningless trigger `wrm7q`, lr 2e-4 | No text. On the **base** model it has clearly learned the room (beige stone, flagstones, arches, wooden table; banners still missing). On the **distilled** model, the same LoRA gives a white office at every checkpoint (250 to 1000) |

Rendering with the base model instead (`flux-2-klein-base-4b.safetensors` in sd.cpp, 28 steps, CFG 4): with the room LoRA and a short prompt it does show the room, but it takes **7 to 8 min per image** (16 s/step) and with our long scene prompts it produced garbage with or without the LoRA (a pile of armour, a collapsed body). Not a usable path.

Why the character LoRA worked and the set LoRA did not, as far as this shows: the character prompt also describes him in full, so the LoRA only has to nudge the face; a set prompted only by its trigger relies on the LoRA alone, and the base-to-distilled transfer is too weak for that. Training on the distilled model directly was not tried (ai-toolkit trains the base only).

### What fixes framing: a crop of the set, not a LoRA

Same shots and seeds, with the set sheet replaced by a **crop of its back wall** (the two middle banners, the arched window, sconces; no table, no floor) and the long set description replaced by one sentence ("behind him is its back wall, exactly as in the back-wall reference image"):

| | RC: sheet + back-wall crop | LC: Aldric LoRA + back-wall crop |
| - | - | - |
| Close-ups (s2, s5, stern) | real close-ups, the set's beige stone, swallow-tail sunburst banners and sconces behind him, softly out of focus | the same |
| s1 (waist-up at the table) | waist-up, hands on the map table in front, the back wall behind | the same |
| Identity, costume | matches the sheet | on par; small costume drift |
| Left profile probe | **two Aldrics** in both seeds | two Aldrics in one seed, a stray helmet in the other |
| Time | 72 s | 49 s |

Compared with the original approach (sheet + full set sheet + long description), which put a wide room behind every shot, this is the fix, and it needs no training: the LoRA only makes it about a third faster. The profile prompt ("looking at a banner on the wall") produces a second person with either; a profile shot needs a different prompt or a different crop.

### Recommendation (part 2)

1. **Build per-framing set references instead of LoRAs.** At the set gate, besides the wide sheet, cut (or generate with single-crop references) a few plates: back wall, left wall, right wall, table top. A shot uses the plate that matches its framing and a one-line location; only wide shots get the whole sheet. This is the `LEARNINGS.md` idea "crop or zoom the set reference per framing", now measured, and it supersedes the `location` field workaround for the shots it covers.
2. **Character LoRAs: optional, for speed and for many-character shots**, not for quality. Worth building only after (1), and only if keyframe time or reference slots become the bottleneck.
3. **Set LoRAs: not with FLUX.2 klein 4B distilled.** Revisit only with a model whose LoRAs are trained and rendered on the same weights.
4. Wherever a trigger word is used, make it meaningless (`wrm7q`): readable triggers get printed on signs and banners.
