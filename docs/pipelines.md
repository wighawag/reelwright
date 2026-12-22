# Pipelines: which stack for which job

reelwright swaps models per capability (`adapters:` in `reelwright.yaml`), so a "pipeline" is just a choice of adapter per stage. This page lists the four stacks worth choosing between, what each costs in money, time and licence terms, and when to use which. Model facts were checked on the dates given; the full landscape with sources is in [`research/models-2026-10-29.md`](research/models-2026-10-29.md), refreshed for this page on 2026-11-11 against the Artificial Analysis (AA) leaderboards.

Assumptions: the user is UK-based, works solo, and the game may grow. "Clean" means the output is ours to ship with no revenue cap, territory exclusion, attribution or branding duty. This is an engineering triage, not legal advice.

## Choose by task

| You want | Use | Status |
| - | - | - |
| Nothing leaves your machines, nothing to pay, licences you never have to think about again | **1. Local clean** | built, `examples/arts-shyrka` |
| Better local quality, and you accept revenue caps (fine while the studio is small; switch before you grow past them) | **2. Local restricted** | built, `examples/arts-shyrka-open` |
| Fast turnaround and good quality for a few dollars a scene, clean terms | **3. Hosted clean** | built: Gemini only in `examples/arts-shyrka-gemini` (2026-11-13), and as one unbroken player's-view shot in `examples/arts-gemini-pov`; with LongCat talking shots in `examples/arts` (the first version of scene A) |
| The best quality money buys today, accepting some vendor policy or unverified terms | **4. Hosted best** | documented only, no adapters yet |

A quick rule: prototype a scene with local clean (it costs nothing, so iterate freely), then render the keeper takes with whichever tier the shot needs. Picks and the cache are per asset key, so mixing tiers inside one project is allowed: the provenance file records which model made each shot.

## 1. Local clean (built)

Everything on shyrka, Apache-2.0 or MIT throughout.

| Stage | Model | Adapter | Licence | Time on shyrka |
| - | - | - | - | - |
| Cast and set sheets | Z-Image-Turbo (6B) | `local/sdcpp-image` | Apache-2.0 | ~55 s per 2K image |
| Keyframes (with references) | FLUX.2 [klein] 4B | `local/sdcpp-image` | Apache-2.0 | ~75 to 105 s |
| Talking shots | LongCat-Video-Avatar 1.5 | `local/longcat-avatar-1.5` | MIT | 20 to 37 min per line (480p) |
| Motion shots | Wan2.2 I2V-A14B + lightx2v 4-step LoRAs | `local/wan22-i2v` | Apache-2.0 | 16 to 29 min per 3 s (480p, silent) |
| Voice | Qwen3-TTS 1.7B (VoiceDesign once, then Base clones it) | `local/qwen3-tts` | Apache-2.0 | ~18 s per line |
| Music | ACE-Step 1.5 turbo + 1.7B LM | `local/ace-step-1.5` | MIT | ~40 s per take |
| Look, assembly, export | FFmpeg | built in | LGPL/GPL | seconds |

Scene A (46 s): about 3 to 4 hours of GPU time per full pass, USD 0.

Known weaknesses (from the arts scene, see [`LEARNINGS.md`](LEARNINGS.md)):

- Keyframes copy the set sheet's wide view; use `setReference: false` on inserts and close-ups.
- The voice is consistent but flat. Per-line acting (`mode: design`) drifts between lines.
- Wan motion is real but loose: no hard impacts, small objects vanish rather than fall, and the clip is silent.
- LongCat is slow, and it needs about 52 GB, so it cannot share shyrka with a loaded router model.

## 2. Local restricted (being built, 2026-11-11)

The same machine, swapping in stronger open-weight models whose licences carry a revenue cap. reelwright refuses them unless the project lists them in `overrides.allowAdapters`, and records that override in every manifest and provenance file, so a shipped clip always shows which caps apply.

| Stage | Model | Adapter | Licence | Why it should be better |
| - | - | - | - | - |
| All stills | FLUX.3 Image Klein (5.6B, 16 steps, up to 10 refs) | `local/flux3-klein` | FLUX Kommunity: commercial output only while revenue < USD 5M | Best open-weight image editing on AA (Elo 1069 vs 996 for Qwen-Image-Edit-2511; FLUX.2 klein 4B is not on the board). Measured on scene A: much finer faces, cloth and stone; close-ups come out actually close. 77 to 84 s per sheet, about 315 s per keyframe with 2 references |
| Motion shots | LTX-2.5 22B distilled, 8 steps | `local/ltx25-i2v` | LTX-2.x Community: free under USD 10M revenue | Generates synchronized sound with the picture (the impact in s3), 24 fps. Its VAEs and text encoder are in a gated repo (`Lightricks/LTX-2.5`): accept the licence on Hugging Face with your own account first |
| Talking shots | LongCat (unchanged) | | MIT | Restricted alternatives exist, see "Territory-excluded models" below |
| Voice | Qwen3-TTS for now; candidate: **Fish Audio Drama 3** | not built | Fish Audio research licence: commercial use only under a revenue threshold | AA Elo 1274 (Qwen3-TTS is not ranked), audio tags such as `[sighs]` for acting, clones a reference voice: consistent and emotional, which is exactly the gap in tier 1. 35B MoE in FP8 served by SGLang or vLLM-Omni, so it needs a ROCm port spike first |
| Music | ACE-Step (unchanged) | | MIT | Stable Audio 3 is capped at USD 1M and is not clearly better for short cues |

Measured on scene A (2026-11-11): LTX-2.5 renders a 3 s motion shot in about 200 s (Wan2.2 took 16 to 29 min) with its own sound; s3 kept the arm attached, but in s6 the camera tilted down off the banner instead of pushing in.

### Territory-excluded models

reelwright has adapters for HyperFlow H3 Flash, a distillation of MiniMax H3 (`local/hyperflow-h3`, `local/hyperflow-h3-talking`), for people whose territory its licence covers. They carry the flags `territory`, `revenue-cap` and `branding`, so a `clean` project refuses them unless they are listed in `overrides.allowAdapters`. Read the licence first: it does not apply in the EU, UK, South Korea or USA, and outputs may not be used there.

These have open weights and top scores, but their licence does not apply in the UK at all:

| Model | AA rank (2026-11-11) | Licence term |
| - | - | - |
| MiniMax H3 (and its derivatives HyperFlow H3, Pika H3 Flex) | #4 image-to-video overall, #1 open weights | "Excluded Territories": EU, UK, South Korea, USA; also a USD 20M revenue cap and a "MiniMax H3" UI label |
| HunyuanVideo 1.5, HunyuanVideo-Foley, HunyuanImage 3.x | | Tencent Hunyuan Community: does not apply in the EU, UK, South Korea |

H3's hosted versions (MiniMax API, fal, HeyGen Video 1, which AA lists as derived from it) are governed by the provider's terms instead of the weights licence; those terms are still unverified.

## 3. Hosted clean (built)

One Google key; Google's Gemini API terms say Google won't claim ownership of output, and the paid tier is not used for training. Two variants: **Gemini only** (`examples/arts-shyrka-gemini`, 2026-11-13), and the first version of scene A (`examples/arts`), which used LongCat on shyrka for the talking shots.

| Stage | Model | Adapter | Price (list, checked 2026-11-13) |
| - | - | - | - |
| Stills | Nano Banana 2.1 (14 refs) | `google/nano-banana-2.1` | USD 0.034 to 0.05 per image; measured 0.07 to 0.09 with thinking |
| Talking shots | Gemini Omni 1.2 Flash, **speaking the line itself** | `google/omni-flash-1.2-talking` | USD 0.0695/s at 720p (5,792 output tokens per second at USD 12/M), plus about USD 0.007 of thinking per clip |
| | or LongCat on shyrka, lip-synced to the picked TTS take | `local/longcat-avatar-1.5` | USD 0, 20 to 37 min per line |
| Motion shots | Gemini Omni 1.2 Flash, 3 to 15 s | `google/omni-flash-1.2` | as above; measured USD 0.22 per 3 s shot (1.1: USD 0.31) |
| Voice | Gemini 3.8 Flash TTS with Voice Design | `google/flash-tts-3.8` | about USD 0.014/min until 2026-12-31 |
| Music | Lyria (Clip for short cues) | `google/lyria` | USD 0.04 per cue |

**The Gemini API takes no audio input for Omni** (docs, 2026-11-13: "Uploading audio inputs or audio references is unsupported in the current version of the API"; a probe with a WAV or MP3 part failed with `INVALID_ARGUMENT`, the same request without audio succeeded). The voice references in Google's 1.2 announcement are for Flow, Vids and Gemini for business. So `omni-flash-1.2-talking` cannot be driven by our picked line: it gets the keyframe as the first frame, the quoted line and the character's voice description, and makes the voice itself, per shot. The picked TTS take only sets the clip length (3 to 15 s); assembly uses Omni's own speech track and ends the shot where that speech ends.

### Measured on scene A, Gemini only (2026-11-13)

| | Gemini only (tier 3) | Local clean (tier 1) | Local restricted (tier 2) |
| - | - | - | - |
| Money | **USD 12.23** (ledger, every take; plus USD 0.10 of probes and Gemini audio checks outside it) | USD 0 | USD 0 |
| Of which video | USD 9.65 (11 talking takes, 4 motion takes) | | |
| Stills | 20 to 58 s per image; 5 sheets in 1 min, 21 keyframes in 3 min (4 at a time) | ~55 to 105 s each, serial | ~80 to 315 s each, serial |
| Talking shots | **34 to 67 s per take**; 13 video takes in 3 min, 4 at a time | 20 to 37 min per line | as tier 1 |
| Motion shots | 35 to 37 s per 3 s shot | 16 to 29 min | about 200 s |
| Wall time, sheets to rough cut | **about 30 min**, most of it reviewing | 3 to 4 h of GPU | ~4 h |
| Resolution | 720p native | 480p, upscaled | 480p, upscaled |

Quality, from frames and Whisper large-v3 transcripts of every take:

- **Picture:** the sharpest and steadiest of the cuts. Identity holds within and across shots, s4's slow push-in and s6's push-in on the banner are clean, and s3 is the first version where the gold marker comes down and the figurines actually topple (one take duplicated figurines; the other is clean). With `videoPromptExtra` ("One continuous take...") on every shot, a scene-cut detector found no cut in any of the 15 takes.
- **Speech:** 7 of 11 talking takes said exactly the line. Errors: s5 repeated "our people" in one take and dropped "Children" in another (a third take was right), s4 added an invented sentence ("They burn Lys the Beuligians"). Whisper heard "Greywater" correctly in every Omni take; Flash TTS says "Graywater". Transcribe every take before picking.
- **Voice:** the same voice description in every prompt gives the same kind of voice (older British baritone), but each shot is generated separately, so timbre and projection drift from shot to shot. Less consistent than LongCat driven by one TTS voice; more natural and better acted than Qwen3-TTS clones, and in sync by construction.
- **Acting:** Omni moves: s7 takes a hand to the chest and opens it towards the camera on "counting on you". LongCat moves the head and face only.
- **Keyframes:** Nano Banana 2.1 put the map table behind him in every close-up and in some medium shots (s1 and s4 have it in front). A `promptExtra` on s5 and s7 ("He stands behind the map table, which is between him and the camera...") fixed it in 2 of 6 takes. One cast and one set take came out with the wrong profile direction and the wrong banner design respectively; 3 takes per sheet is worth it.

### One unbroken shot from the player's view, Gemini only (2026-11-13)

`examples/arts-gemini-pov`: the same scene as a single fixed camera at the player's eye level, Aldric behind the far side of the map table speaking all five lines into the lens, no inserts and no cuts. Built with the shot field `continuity` (see `reel llms`): s1 starts from one keyframe, s2 and s3 **extend** it with Omni's multi-turn video extension (one chain of 8 + 10 + 10 s), s4 starts on the **cut frame** of s3 and s5 extends s4 (11 + 10 s). Omni allows 3 to 10 s per extension turn and 30 s per chain, so 40 s of speech needs two chains.

| | One shot, extension chains | Seven shots (arts-shyrka-gemini) |
| - | - | - |
| Money (ledger) | **USD 4.99**: 3 keyframes 0.22, 6 video turns 4.78 (one turn was retaken for its gesture). Plus USD 0.31 of 360p extension probes outside reel | USD 12.23 for 2 to 3 takes everywhere |
| Per turn | USD 0.57 (8 s, first turn) to 0.94 (10 s with 18 s of history as input) | USD 0.22 to 0.91 per take |
| Time | 44 to 118 s per turn, **one after another** (each turn needs the previous one picked): about 8 min of generation, about 40 min from keyframe to rough cut including transcripts and frame checks | 3 min for all video, 4 at a time |
| Length | 47.1 s | 46.3 s |
| Words | every turn exact (Whisper large-v3, and the assembled cut transcribes exactly) | 7 of 11 takes exact |
| Joins | inside a chain none at all (one render); between the chains no cut but a small re-render pop of face detail (frame-to-frame PSNR 34 dB at the join vs about 42 elsewhere) | 6 cuts |
| Voice | one generation per chain, so two voices instead of five; untested by ear | drifts shot to shot |

What is weaker: the first turn of each chain asks for `ceil(line x 1.15 + 1)` seconds, and Omni speaks faster than Flash TTS, so he stands silent for about 3 s after l1 and after l4 (inside a chain that pause cannot be trimmed without a cut). Gestures land approximately: the welcome, the hand to the chest and the point at the map came out as written; the lean-in on l2 is slight; the fist on l3 needed a retake that names its target and lands on "armed" rather than on "They burn", and the struck orc figurines multiply; the final nod is barely visible.

**Version 2, the propaganda text (`a-propaganda-briefing-v2`, same project, no music).** Version 1 stays as it was; version 2 is a sibling scene that reuses its keyframe. The lines were rewritten as manipulation (flattery, the survey party as innocents, orcs as beasts, "we only ever offered peace", a slip on "the vein"), and the acting followed the text: a conspiratorial head tilt on "You, of all people", open palms on "nothing but maps", open contempt and a fist strike on "burn", a pained hand on the chest, a hard point on "Take your company north". Chains s1 + s2 (11 + 10 s) and s3 to s5 (10 + 10 + 10 s), shot field `clipS` on the chain heads. Every line exact in the assembled 49.5 s cut. USD 5.01 in the ledger (5 voice takes for USD 0.01, 6 video turns, one of them a retake of s5 whose first take ran out of time at "who stood"), so USD 10.00 for both versions plus USD 0.31 of probes. Still weak: about 3 s of silence after l1 (clipS 11 was 2 s too long) and a slip that reads as a pause rather than a catch.

Other upgrades available without changing vendor terms:

- **GPT Image 2.6** for stills: top of the AA editing board (Elo 1209 vs 1152 for Nano Banana 2.1). OpenAI's terms assign output ownership to the customer, the cleanest wording of any vendor. About USD 0.21 per image at max quality, so roughly 4 to 6 times the price of Nano Banana. Needs a new adapter.
- **ElevenLabs Eleven v4** for voice: #1 on AA (Elo 1338 vs 1283 for Gemini Flash TTS), with audio tags for acting and Voice Design. Commercial use on any paid plan, no attribution for speech. About USD 0.08 per 1,000 characters. Needs a new adapter. (ElevenLabs *Music* is not clean: game revenue tiers and attribution on some plans.) It only helps the LongCat variant, since Omni cannot take our audio.

## 4. Hosted best (documented, not built)

The best quality per stage regardless of price, with the catch for each. This is what the high-end AI drama channels approximate.

| Stage | Best today | AA Elo | Catch |
| - | - | - | - |
| Stills | GPT Image 2.6 (Sunburst or Flare, max) | 1209 editing | None found; about USD 0.21 per image |
| Motion and two-shot scenes | **Seedance 2.5** (ByteDance) | 1161 image-to-video, #1 | Refuses uploaded realistic human faces unless they are its own family's unedited outputs from the last 30 days on the same account, so a recurring photoreal cast is awkward. About USD 0.57/s |
| | Utopai X | 1151, #2 | No API |
| | MiniMax H3 hosted, SkyReels V4, HeyGen Video 1 | 1133, 1125, 1124 | Provider terms not verified. HeyGen Video 1 is cheap (USD 2.40/min) |
| | Gemini Omni Flash 1.2 | 1086 | Clean; the best clean option |
| Talking shots (image + audio) | OmniHuman 2.0 (BytePlus, fal) | (no AA board) | Terms and face moderation unverified. USD 0.07 to 0.105/s, 30 to 300 s takes, gestures |
| | Veo 3.1 (dialogue generated with the picture) | 955 | Clean Google terms, but now far down the board, and you cannot drive it with your own approved audio |
| Voice | Eleven v4 | 1338, #1 | Clean on a paid plan |
| Music | Suno v6 | 1148 instrumental, #1 | No official API. Lyria 3.5 is the clean hosted choice |

### What the AI drama channels use

The two-person close-up dramas on YouTube (Indian and Pakistani channels such as the train scene the user shared, 2026-11-11) do not credit their tools. From the tools' capabilities and creator tutorials (researched 2026-11-09, inferred, not confirmed for any channel):

1. **Actors and sets as stills:** Nano Banana (Gemini), Midjourney, Seedream or Flux, with one master portrait per character reused as the reference in every shot.
2. **Talking:** either Veo 3 / 3.1, which makes picture and spoken dialogue (with lip sync) in one go, or voice first with ElevenLabs and then a photo-plus-audio animator: OmniHuman (in CapCut/Dreamina), Kling lip-sync, HeyGen.
3. **Motion:** Kling (cheap and good at motion, but its terms need written permission for commercial use and a Kling label), Hailuo/MiniMax, Seedance.
4. **Edit** in CapCut or Premiere.

The polished, evenly lit, shallow-focus look of those clips is mostly Veo 3 and Nano Banana. reelwright's equivalent at the same quality, with cleaner terms: GPT Image 2.6 or Nano Banana 2.1 stills, Eleven v4 voice, OmniHuman 2.0 for talking (once its terms are verified), and Gemini Omni Flash 1.2 for motion.

## Rough cost of scene A per tier

Scene A: 1 cast sheet, 1 set, 7 keyframes, 5 talking shots (about 37 s), 2 motion shots (6 s), 5 lines, 1 cue; 2 to 3 takes per step.

| Tier | Money | Wall time | Licence exposure |
| - | - | - | - |
| 1. Local clean | USD 0 | 3 to 4 h of GPU time | none |
| 2. Local restricted | USD 0 | ~4 h (FLUX.3 keyframes ~1.8 h, LongCat ~2.3 h, LTX ~7 min) | revenue caps: USD 5M (FLUX.3), 10M (LTX-2.5) |
| 3. Hosted clean, Gemini only | USD 12.23 measured (2 to 3 takes everywhere; about USD 5 with one video take per shot) | about 30 min | none |
| 3. Hosted clean, Gemini only, one unbroken shot | USD 4.99 and 5.01 measured for the two versions (one take per turn, one retake each) | about 40 min (turns are sequential) | none |
| 3. Hosted clean, LongCat talking | USD 3 to 5 measured | under 1 h plus LongCat's hours | none |
| 4. Hosted best | USD 10 to 25 estimated (OmniHuman about USD 5 to 8, Seedance about USD 7 for 6 s x 2 takes, GPT Image about USD 5) | under 1 h | vendor policies and unverified terms, as listed |

## Open items

- Verify the hosted terms for MiniMax H3 (MiniMax and fal), HeyGen Video 1 and OmniHuman 2.0 (BytePlus), including whether they accept AI-generated photoreal faces. Until then tier 4's talking shots are not usable for anything that ships.
- Gemini Omni 1.2 does not accept audio references in the API (checked 2026-11-13). Re-check when Google updates the Omni docs: with a voice reference, `omni-flash-1.2-talking` could keep one voice across shots.
- Fish Audio Drama 3 on ROCm (gfx1151): FP8 MoE through SGLang or vLLM-Omni is untested on this GPU.
- Chatterbox (MIT, emotion exaggeration plus cloning, AA Elo 1110 for the hosted HD version) is a clean alternative for the flat-voice problem, worth a try before Drama 3.
