# reelwright

An agent-friendly pipeline that turns a written scene (a script, a style bible and a cast) into a finished, game-ready cutscene clip with generative AI. It is repeatable, inspectable and re-runnable. Humans decide at review gates; everything between gates is a CLI (`reel`) that a coding agent can drive.

It is not tied to any game or style. [examples/arts](examples/arts) is a scene in the look of a 1990s FMV; the same pipeline makes painted and flat 2D scenes.

Status: early (0.1.0). Design: [docs/design.md](docs/design.md). Model research: [docs/research/models-2026-10-29.md](docs/research/models-2026-10-29.md). Decisions: [docs/adr/](docs/adr/).

## What it does

- **Declarative inputs in git:** `reelwright.yaml`, style bibles, a cast (description, voice), sets, and scenes (dialogue lines plus a shot list).
- **Character consistency:** each character gets an approved model sheet that is passed as a reference to every keyframe and video.
- **Blocking before generating:** a shot can name a layout, a small YAML file with the camera, posed mannequins and grey props that reelwright renders for free (`reel block` shows it next to a plan view); the keyframe copies its camera, framing and placement ([ADR 0011](docs/adr/0011-blocking-layouts.md)).
- **Audio first:** dialogue is generated and picked first; talking shots are driven by the picked line, so lip sync and timing follow the performance.
- **Never pays twice:** every generation is content-addressed. A re-run with no changes costs nothing; changing one line regenerates only that line and its shot.
- **Takes and picks:** N candidates per step; the human picks; picks are bound to asset keys and go stale automatically when inputs change.
- **Review gates:** static HTML pages for the plan, cast sheets, keyframes and lines, video takes, and the rough cut.
- **Cost control:** dry-run estimates, a hard per-run budget, and a ledger of every paid call.
- **Clean licences only (by default):** adapters declare their output terms; anything with revenue caps, territory limits, attribution or branding duties is refused unless explicitly allowed.
- **Web-game output:** AV1 WebM plus H.264 MP4 fallback, WebVTT, poster frames, `clip.json`, and a provenance file with a ready-made AI disclosure line.

## Quick start (free, offline)

Requires Node 22.18+ and FFmpeg 8+ (with libsvtav1, libx264, libopus, libass).

```sh
pnpm install
node src/cli/main.ts init my-cutscenes   # or `reel init` once installed
cd my-cutscenes
reel validate
reel review plan --open           # gate 1: shot list and cost
reel generate all                 # stops at the first gate that needs a pick (exit 4)
reel review cast --open           # pick sheets: reel pick cast:narrator 1
reel generate all --auto-pick     # or pick at every gate
reel review roughcut intro --open
reel pick intro/roughcut 0        # approve
reel export intro                 # dist/intro/
```

To rehearse an existing project for free without touching its picks or cache, run `reel rehearse` (add `--portable` for single-file review pages you can send to a phone): it builds every review page and export with placeholder media under `.reelwright/rehearsal/`, starting from `index.html`.

The scaffold uses `offline/*` adapters, which make synthetic placeholder media with FFmpeg, so the whole flow runs instantly and for free. Switch `adapters:` in `reelwright.yaml` to real models when the plan looks right. `reel llms` prints the complete reference.

## With a coding agent

reelwright is made to be driven by an agent. [skills/make-cutscene](skills/make-cutscene/SKILL.md) is the whole process, from the idea to the finished cut, with the checks an agent must do and the points where it must ask you (every paid step included). Copy or link that folder into your agent's skills folder, for example:

```sh
git clone https://github.com/wighawag/reelwright && cd reelwright && pnpm install
ln -s "$PWD/skills/make-cutscene" ~/.agents/skills/make-cutscene    # ~/.claude/skills/ for Claude Code
```

Then ask: "make a 30 second intro for my game about ...". `reel llms` gives the agent the complete reference.

## Trailers and films of several scenes

`reel export` finishes one scene. To cut takes from several scenes together with title cards, stills, your own clips and music, write a YAML list of clips and run, from the project root (offline and free):

```sh
node <reelwright>/tools/trailer.mjs trailer/teaser.yaml              # MP4, WebM and a poster
node <reelwright>/tools/trailer.mjs trailer/teaser.yaml --animatic   # slates for the shots not made yet
node <reelwright>/tools/takes.mjs sheet.jpg intro/keyframe:s1 intro/video:s1   # compare takes in one image
```

The file format is at the top of [tools/trailer.mjs](tools/trailer.mjs).

## Default real stack

| Capability | Adapter | Notes |
| - | - | - |
| image | `google/nano-banana-2.1` | up to 14 reference images; needs `GEMINI_API_KEY` |
| video.talking | `local/longcat-avatar-1.5` | MIT-licensed; runs in [workers/longcat-avatar](workers/longcat-avatar) on your own GPU |
| video.motion | `google/omni-flash-1.1` | 3 to 10 s shots |
| tts | `google/flash-tts-3.8` | voice design from a description |
| music | `google/lyria` | 30 s clip model for short cues |
| llm | `google/gemini-3.8-flash` | for `reel draft` |

Local alternative for `image`: `local/sdcpp-image` runs stable-diffusion.cpp on your own GPU over ssh (Z-Image-Turbo for sheets, FLUX.2 [klein] 4B for reference-guided keyframes, both Apache-2.0). Weights: `scripts/shyrka setup images`. Local alternative for `video.motion`: `local/wan22-i2v` (Wan2.2 I2V-A14B with the lightx2v 4-step LoRAs, Apache-2.0) on the same host. Local `tts` and `music`: `local/qwen3-tts` (Qwen3-TTS, Apache-2.0, a designed voice cloned for every line) and `local/ace-step-1.5` (ACE-Step 1.5, MIT), one-shot podman jobs on the same host (`scripts/shyrka setup audio`, `scripts/shyrka image build qwen-tts`, `... ace-step`). Example with no hosted API at all: [examples/arts-shyrka](examples/arts-shyrka), which reuses the dialogue and music takes of `examples/arts`.

Hosted alternative for every video shot: `google/omni-flash-1.2` (motion, 3 to 15 s) and `google/omni-flash-1.2-talking`, where Omni speaks the line itself (the Gemini API takes no audio, so the voice comes from the character's voice description and varies a little between shots). Example with Google models only: [examples/arts-shyrka-gemini](examples/arts-shyrka-gemini). With the shot field `continuity` a scene can be one unbroken take: `extend` continues the previous shot's take through Omni's multi-turn video extension (one voice per chain of up to 30 s) and `cut-frame` starts a shot on the exact frame where the previous one is cut; example: [examples/arts-gemini-pov](examples/arts-gemini-pov).

Adding a model means adding one adapter (see `src/core/adapter.ts`); the pipeline does not change.

## Running on your own GPU

The local adapters run on a GPU machine reached over ssh. The author's is called shyrka (a Ryzen AI Max+ 395 with 128 GB, ROCm and Vulkan), hence the script's name and most measurements in the docs; set `SHYRKA_HOST` and `SHYRKA_LAN_IP` for yours, and expect some adapting on other hardware (an untested NVIDIA runbook is in [workers/longcat-avatar](workers/longcat-avatar/RUNBOOK-cuda.md)).

```sh
scripts/shyrka setup images      # sd.cpp weights for local/sdcpp-image
scripts/shyrka setup longcat     # LongCat weights, checked against the manifest
scripts/shyrka worker build      # copy workers/longcat-avatar over and build the image
scripts/shyrka worker start      # LongCat worker on port 8090
scripts/shyrka mem               # free memory and the llama.cpp router's loaded models
scripts/shyrka llm unload        # free the router's memory for LongCat (affects the fleet: ask first)
```

What lives where, measurements and pitfalls: [docs/LEARNINGS.md](docs/LEARNINGS.md). Which stack to use for which job (local clean, local restricted, hosted clean, hosted best): [docs/pipelines.md](docs/pipelines.md).

## Development

```sh
pnpm test        # unit, engine, adapter-conformance and end-to-end tests; never call paid APIs
pnpm typecheck
pnpm build
```

## Licence

AGPL-3.0-only. See [LICENSE](LICENSE).
