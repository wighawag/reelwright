# reelwright: design

Status: **approved 2026-10-29, MVP in progress**. Section 13 records the answers to the open questions and the changes made while building; where it differs from earlier sections, section 13 wins. Model facts are from [docs/research/models-2026-10-29.md](research/models-2026-10-29.md); decisions and their reasons are in [docs/adr/](adr/).

reelwright turns a written scene (script, style bible, cast) into a finished, game-ready clip through a repeatable, inspectable, re-runnable pipeline. Humans decide at review gates; everything between gates is a CLI an agent can drive. It knows nothing about any particular game. Its first consumer is the RTS "arts".

## 1. Principles

1. **Inputs are text in git; outputs are derived and cached.** Anything a human authors (project, style bible, cast, scenes, picks, consents) is a small plain-text file. Anything generated is a content-addressed blob with a manifest beside it.
2. **Never pay twice.** Every generation is keyed by a hash of everything that influenced it. Same key, same bytes, zero cost.
3. **Audio first.** Dialogue is generated and approved before any shot that shows someone speaking. The approved line sets the shot's length and drives the lip sync ([ADR 0003](adr/0003-audio-first.md)).
4. **Expensive steps produce clean material; the look is applied deterministically afterwards.** Grain, VHS softness, chroma bleed, handheld shake and damage are FFmpeg filter graphs, free to tweak and fully reproducible ([ADR 0005](adr/0005-look-in-post.md)).
5. **Clean terms only.** Every adapter declares the licence terms of its output. By default the pipeline refuses adapters with revenue caps, territory exclusions, attribution or branding duties, or unverified terms ([ADR 0002](adr/0002-licence-policy.md)).
6. **Agents are first-class users.** Every command has `--json` output, documented exit codes, and is fully described by `reel llms`.

## 2. Default stack (MVP)

Chosen under the clean-terms rule ([ADR 0006](adr/0006-default-stack.md)). Only these adapters get built in the MVP.

| Capability | MVP adapter | Where it runs | Price (2026-10-29) | Why |
| - | - | - | - | - |
| `image` (model sheets, set plates, keyframes) | `google/nano-banana-2.1` | Gemini API | about USD 0.05 per 2K image | Up to 14 references, 4-character consistency, clean Google terms, paid usage not used for training |
| `video.talking` (someone speaks on screen) | `local/longcat-avatar-1.5` | Worker container on shyrka (ROCm) or any rented GPU | Electricity / GPU rental | MIT, image plus audio to 720p talking video, the only clean-terms talking-head option found |
| `video.motion` (no lip sync: inserts, establishing, handheld) | `google/omni-flash-1.1` | Gemini API | about USD 0.10/s at 720p | Subject references and first-last frame, clean terms |
| `tts` | `google/flash-tts-3.8` | Gemini API | about USD 0.00225 per 10 s (until 2026-12-31) | Style annotations for acting, Voice Design, consent-gated replication, near-free |
| `music` | `google/lyria-3.5` | Gemini API | USD 0.08 per cue | Clean terms; ElevenLabs Music fails the rule |
| `sfx` | the motion model's own audio track, plus `google/lyria-3.5` clips | | included | Avoids a fifth vendor for MVP |
| `look`, `assemble`, `export` | `ffmpeg` (8.1.2 local) | dev machine | free | Deterministic |

Second adapters, after the MVP and only if wanted: `openai/gpt-image-2.5` (image), `elevenlabs/v4` (tts, paid plan), `local/qwen-image-edit-2511` (image), `local/wan-2.2-i2v` (motion), `local/ace-step-1.5` (music), `bytedance/omnihuman-2` and `minimax/h3` once their terms are verified. Adding any of these means writing one adapter file and touching nothing else.

**Main technical risk:** LongCat-Video-Avatar 1.5 on Strix Halo. The reference scripts assume CUDA and two GPUs. The first build task is a spike to measure whether it runs under ROCm and how long 5 s of 720p takes. If it fails, the fallbacks are, in order: (a) the same MIT model on a rented NVIDIA GPU through the same worker protocol, which keeps clean terms; (b) InfiniteTalk or Wan2.2-S2V (Apache-2.0) on shyrka; (c) a hosted talking-head API, but only after its terms are verified.

**MVP cost estimate:** keyframes and model sheets about USD 2 to 3; motion shots about 20 to 30 s at 3 takes and USD 0.10/s, so USD 6 to 9; TTS and music under USD 0.50; talking shots on shyrka USD 0. **About USD 10 to 13 in total**, before re-runs. I will give a `reel plan --estimate` figure and ask before the first paid run.

## 3. Project layout (consumer side)

A reelwright project is a directory, normally inside the game's repo (for example `arts/cutscenes/`).

```
reelwright.yaml            project: defaults, adapters, budget, delivery spec
styles/
  fmv-1995.yaml            style bible
  intercepted.yaml
cast/
  aldric-vane/
    character.yaml         description, voice spec, consent ref (if any)
    refs/                  optional human-supplied reference images
  mother-ushk/...
sets/
  war-room/set.yaml        recurring locations, also get a reference sheet
scenes/
  a-propaganda-briefing/
    scene.yaml             script + shot list
    picks.yaml             human picks (written by `reel pick`)
consent/                   one file per real person, if any
.reelwright/               gitignored: cache, review pages, run logs
dist/                      gitignored or committed by choice: exported clips
```

### 3.1 `reelwright.yaml`

```yaml
name: arts-cutscenes
style: fmv-1995            # main style: its sheets keep cast:<id>/set:<id>; other styles get cast:<id>@<style>
delivery:
  resolution: 1280x720
  fps: 24
  webm: { video: av1, audio: opus, targetKbps: 1200 }
  mp4:  { video: h264, audio: aac, targetKbps: 1800 }
  loudness: { integratedLufs: -16, truePeakDb: -1 }
  subtitles: [en]
adapters:                 # capability -> adapter id; swap here only
  image: google/nano-banana-2.1
  video.talking: local/longcat-avatar-1.5
  video.motion: google/omni-flash-1.1
  tts: google/flash-tts-3.8
  music: google/lyria-3.5
workers:
  longcat: { url: env:REELWRIGHT_WORKER_LONGCAT }   # e.g. http://shyrka.local:7860
budget:
  perRunUsd: 15
  takes: { keyframe: 3, video: 2, tts: 2, music: 2 }
licencePolicy: clean       # 'clean' (default) refuses flagged adapters
```

### 3.2 Style bible (`styles/fmv-1995.yaml`)

```yaml
id: fmv-1995
era: "mid-1990s PC game FMV briefing, shot on Betacam against green screen"
visual:
  palette: ["#1d3b2a", "#c8a24a", "#7a1f1f", "#e8dcc0"]
  lighting: "flat key light, slight green spill on edges, hot highlights"
  lens: "35mm-equivalent, shallow depth of field, slight barrel distortion"
  composition: "subject centred, map table behind, banners"
promptPrefix: "photographic film still, practical studio set, ..."
negative: ["modern cinematic grading", "anamorphic flares"]
look:                      # deterministic post, applied in assemble
  preset: fmv-1995
  params: { grain: 0.25, chromaBleed: 0.4, softness: 0.3, aspect: "4:3-pillarbox" }
audio:
  roomTone: "small studio, slight boom"
```

### 3.3 Cast (`cast/aldric-vane/character.yaml`)

```yaml
id: aldric-vane
name: Lord-Marshal Aldric Vane
description: >
  Late fifties, broad-shouldered, close-cropped iron-grey hair and beard,
  weathered fatherly face, kind eyes, steel breastplate with a blue tabard...
sheet:                     # generated once, approved at the cast gate, then frozen
  views: [front, three-quarter-left, profile-left, close-up-smile, close-up-stern]
voice:
  mode: design             # design | library | replicate (replicate needs consent)
  description: "warm baritone, measured, paternal, faint West Country lilt"
  direction: "sincere, slightly theatrical, 1990s TV-actor delivery"
realPerson: false          # true requires consent: consent/<id>.yaml
```

### 3.4 Scene (`scenes/a-propaganda-briefing/scene.yaml`)

```yaml
id: a-propaganda-briefing
style: fmv-1995
set: war-room
cast: [aldric-vane]
music: { cue: "heroic brass sting, 5 seconds, cheap 90s synth-orchestra", at: end }
lines:
  - id: l1
    speaker: aldric-vane
    text: "Commander. Sit, please. What I am about to show you does not leave this room."
    direction: "warm, confiding"
  - id: l2
    speaker: aldric-vane
    text: "..."
shots:
  - id: s1
    kind: talking          # talking | motion
    lines: [l1]            # duration derives from the approved audio
    framing: medium
    camera: static
    mood: confiding
  - id: s2
    kind: talking
    lines: [l2]
    framing: close-up
    camera: slow-push-in
  - id: s3
    kind: motion
    duration: 3
    framing: insert
    subject: "gloved hand moving an orc figurine onto a frontier village on the map"
```

Prompts are **composed deterministically** from the style bible, set, cast description, and shot fields by a versioned template. The composed prompt is stored in the manifest, so what was sent is always visible. Prompt templates live in reelwright, not in the scene file; a shot may add `promptExtra` when needed.

### 3.5 Consent (`consent/<person>.yaml`)

Required for any cast entry with `realPerson: true` and for any `voice.mode: replicate`. It records the person, the scope (face, voice, or both), what it permits, the date, an optional expiry, and the path to the signed statement or recording. It is hashed into every asset that uses that likeness. Adapters that use a likeness or clone a voice refuse to run without it. Cast entries flagged `publicFigure: true` are refused unless an explicit override is set in `reelwright.yaml` and recorded in provenance ([ADR 0007](adr/0007-likeness-and-consent.md)).

## 4. Pipeline

The pipeline is a dependency graph of **steps**. Each step produces **assets**, possibly several takes. Steps run only when their asset key is not already in the cache.

```
cast.sheet ─┐            set.sheet ─┐
            ├─► keyframe (per shot) ─┬─► video.talking ─┐
tts (per line) ─────────────────────┘                   ├─► roughcut ─► export
                          keyframe ─► video.motion ─────┤
music (per scene) ──────────────────────────────────────┘
```

| # | Step | Inputs | Output | Gate |
| - | - | - | - | - |
| 0 | `plan` | scene, style, cast, set | resolved shot list, composed prompts, DAG, cost estimate | **G1: shot list** (`plan.html`) |
| 1 | `cast.sheet`, `set.sheet` | description, optional human refs | model sheet images | Cast gate (once per character, not per scene) |
| 2 | `tts` | line text, voice spec | audio take(s) with duration | Reviewed at G2 |
| 3 | `keyframe` | approved sheets, style, shot | first-frame image take(s) | **G2: keyframes and lines** (`keyframes.html`) |
| 4 | `video.talking` / `video.motion` | picked keyframe (+ picked line audio) | video take(s) | **G3: video takes** (`takes.html`) |
| 5 | `music` | cue spec | audio take(s) | Reviewed at G4 |
| 6 | `roughcut` | picked takes, look preset, mix | preview MP4 with burnt-in subtitles and shot labels | **G4: rough cut** (`roughcut.html`) |
| 7 | `export` | approved rough cut | WebM, MP4, VTT, poster, `clip.json`, provenance | none |

A step whose inputs include an unpicked multi-take asset stops with exit code 4 ("awaiting review") and names the gate to open. When a shot has exactly one take, it is auto-picked only if `--auto-pick` is passed.

## 5. Asset keys, manifests and the cache

### 5.1 Asset key

```
key = sha256(canonicalJSON({
  step, adapter: { id, version }, promptTemplateVersion,
  params,                       # normalised: resolution, duration, seed, model options
  inputs: [ key-or-content-hash of every input asset, file or consent record ],
  take                          # 0..N-1
}))
```

- Inputs are referenced **by their own key or content hash**, so a change propagates exactly along graph edges and nowhere else.
- Changing line `l2` changes `tts:l2`, which changes `video.talking:s2` (its input) and the rough cut. `s1` and `s3` keep their keys and their cached bytes, so they cost nothing.
- Editing a comment, reordering YAML keys or changing an unrelated scene does not change any key (canonical JSON of the resolved values, not file bytes).
- Seeds: `seed = first 32 bits of sha256(key-without-seed)`, so takes are stable and distinct. Hosted models are not bit-reproducible even with a seed, so **reproducibility means the cached bytes plus the manifest**; regenerating is always a deliberate `--retake`.

### 5.2 Manifest (one per asset, JSON, beside the blob)

```json
{
  "schema": "reelwright/asset@1",
  "key": "sha256:…",
  "step": "keyframe", "scene": "a-propaganda-briefing", "shot": "s2", "take": 1,
  "adapter": { "id": "google/nano-banana-2.1", "version": "1.0.0", "model": "gemini-nano-banana-2.1", "modelVersion": "stable 2026-10" },
  "prompt": "…composed prompt…", "promptTemplateVersion": "keyframe@3",
  "params": { "resolution": "2K", "aspect": "16:9", "seed": 2817731 },
  "inputs": [ { "role": "cast-sheet", "key": "sha256:…" }, { "role": "style", "hash": "sha256:…" } ],
  "outputs": [ { "path": "objects/ab/…png", "sha256": "…", "mime": "image/png", "width": 2048, "height": 1152 } ],
  "cost": { "estimatedUsd": 0.0504, "actualUsd": 0.0504, "basis": "1 image 2K @ 0.0504" },
  "licence": { "terms": "https://ai.google.dev/gemini-api/terms", "checked": "2026-10-29", "flags": [] },
  "provider": { "requestId": "…", "latencyMs": 8123 },
  "createdAt": "2026-11-02T10:12:33Z", "reelwrightVersion": "0.1.0"
}
```

Never in a manifest or log: API keys, auth headers, signed URLs. The logger redacts any value read from a secret environment variable, and manifests store only the *name* of the env var an adapter needed.

### 5.3 Storage

- Blobs: `objects/<2-char prefix>/<sha256>.<ext>`; manifests: `assets/<key>.json`. Writes are atomic (temp file, then rename); a blob is never overwritten.
- Default cache root: `.reelwright/cache` in the project (gitignored). Configurable via `REELWRIGHT_CACHE` so several checkouts, or shyrka and the laptop, can share one cache.
- **Committed to git:** inputs, `picks.yaml`, and `reelwright.lock.json`, which lists the key, output hash and cost of every picked asset. The lockfile is how a clean checkout knows exactly which bytes the approved cut used, and lets `reel status` say "picked asset missing from cache" rather than silently regenerating and paying again. How to persist picked blobs themselves (Git LFS, a shared cache, or committing `dist/` only) is an open question below.
- Generation is resumable: a provider job id is written to `.reelwright/jobs/` *before* polling, so a crash or timeout resumes the poll instead of paying for a new job.

## 6. Adapter interface

```ts
type Capability = 'image' | 'video.talking' | 'video.motion' | 'tts' | 'music' | 'sfx';

interface LicenceInfo {
  termsUrl: string;
  checked: string;                    // ISO date
  outputOwnership: 'user' | 'not-claimed' | 'unclear';
  flags: Array<'revenue-cap' | 'territory' | 'attribution' | 'branding' | 'non-commercial' | 'unverified'>;
}

interface Adapter<Req, Res> {
  id: string;                         // 'google/nano-banana-2.1'
  version: string;                    // bump when behaviour or params change -> new keys
  capability: Capability;
  licence: LicenceInfo;
  requiredEnv: string[];              // names only, e.g. ['GEMINI_API_KEY']
  schema: ZodType<Req>;               // validated before estimate/run
  limits(): { maxDurationS?: number; maxRefs?: number; resolutions?: string[] };
  estimate(req: Req): CostEstimate;   // pure, no network
  run(req: Req, ctx: RunContext): Promise<Res>;   // returns files + actual cost if known
}

interface RunContext {
  signal: AbortSignal;
  secret(name: string): string;       // throws if missing; value never logged
  log: Logger;                        // redacting
  tmpDir: string;
  jobs: JobJournal;                   // persist provider job ids for resume
}
```

- Capability-specific request and response types (`ImageRequest`, `TalkingVideoRequest`, ...) are defined once; adapters map them to provider calls. Pipeline code only talks to capabilities.
- Shared transports (`gemini`, `http-worker`, later `fal`) hold the HTTP, polling and retry logic so a model adapter is mostly a mapping plus a price table.
- **Local workers** are containers (podman on shyrka) exposing a tiny job API: `POST /jobs` (multipart inputs plus JSON params), `GET /jobs/:id`, `GET /jobs/:id/files/:name`, `GET /health` returning the model name, weights hash and container image digest. Those three values go into the adapter version so a weight or container change creates new keys. Python stays entirely inside the worker ([ADR 0001](adr/0001-typescript-core-python-workers.md)).
- `FakeAdapter` (deterministic bytes from the key, configurable cost, latency and failures) is used by all tests; tests never touch the network.

## 7. Cost control

- `reel plan --estimate` (and `--dry-run` on any `generate`) walks the graph, skips cache hits, sums `estimate()` for the rest, and prints per-step and total cost without spending.
- **Budget cap:** `--budget USD` or `budget.perRunUsd`. Before submitting each job, the runner reserves its estimate against the remaining budget; if a reservation would exceed it, nothing more is submitted, running jobs finish, and the command exits 3 with what was skipped.
- **Ledger:** `.reelwright/ledger.jsonl`, append-only, one line per paid call: run id, key, adapter, estimated and actual cost, timestamp. `reel ledger [--since] [--json]` summarises spend by run, scene, step and adapter. Cache hits record nothing because they cost nothing.
- **Takes** default to a small number (see `budget.takes`), overridable per command (`--takes 4`) or per shot.

## 8. Review gates

`reel review <gate> <scene>` writes a static HTML page under `.reelwright/review/` and prints its path (and opens it with `--open`). Pages are self-contained (relative paths into the cache), so they work from `file://` or any static server.

| Gate | Page shows |
| - | - |
| G1 shot list | Table of shots: framing, camera, mood, lines, composed prompts, expected duration, cost estimate for the scene |
| Cast | Model sheet grid per character, with views labelled |
| G2 keyframes and lines | Per shot: keyframe takes side by side with the cast sheet, plus audio players for each line take |
| G3 video takes | Per shot: takes playing in sync, looped, with keyframe and line text |
| G4 rough cut | The assembled preview with burnt-in shot ids and subtitles, plus a shot strip |

Each take tile shows the exact command to pick it (`reel pick a-propaganda-briefing s2 2`), so the human can copy it or tell the agent. Picks are written to `picks.yaml` as `{ shot, step, key }`. A pick is bound to a **key**, so if the shot's inputs change, the pick no longer matches, and only that shot reopens at its gate.

## 9. Look, assembly and export

- **Look presets** are named, parameterised FFmpeg filter graphs in reelwright (MVP: `fmv-1995`, `found-footage`). Each gets a version, and the look is part of the rough-cut key. Example `found-footage`: synthetic handheld shake (`crop` with time-varying offsets), heavy `noise`, `curves` crush, `chromashift`, random dropout frames, scratch overlay.
- **Assembly:** concatenate picked shots, apply per-shot trims and the look, lay dialogue, music and ambience on separate tracks, duck music under dialogue, two-pass `loudnorm` to -16 LUFS integrated and -1 dBTP.
- **Subtitles:** WebVTT cues come from the script lines, timed from the picked audio takes' known offsets in the cut.
- **Export** (`dist/<scene>/`):
  - `<scene>.webm`: AV1 (SVT-AV1) plus Opus, about 1.2 Mbps at 720p, so a 45 s clip is about 7 MB
  - `<scene>.mp4`: H.264 plus AAC fallback, `+faststart`
  - `<scene>.en.vtt`
  - `<scene>.poster.webp` and `.jpg`
  - `clip.json`: `{ id, title, durationS, width, height, fps, sources: [{src, type, codecs}], subtitles: [{src, lang}], poster, loudnessLufs }`, which maps directly onto `<video>`/`<source>`/`<track>`
  - `provenance.json` plus `CREDITS.txt` (see section 10)

## 10. Provenance and ethics

- `provenance.json` per clip lists every picked asset: step, adapter, model and version, licence URL and check date, whether it is AI-generated, and any consent records used. It is the single source for the Steam content survey answer, an EU AI Act Article 50 disclosure, and any vendor attribution (none are needed with the default stack).
- `CREDITS.txt` holds a one-line, human-readable disclosure, for example "Contains AI-generated imagery, video and voice (Google Gemini, LongCat-Video-Avatar)", to place in credits or a store page.
- Consent rules as in section 3.5.

## 11. CLI

The binary is `reel` (package `reelwright`, name available on npm as of 2026-10-29).

| Command | Purpose |
| - | - |
| `reel init [dir]` | Scaffold a project with example style, cast and scene |
| `reel validate` | Schema-check every input file, consents, picks |
| `reel plan [scene] [--estimate]` | Resolve shots and prompts, show the graph, cache status and cost |
| `reel generate <step> [scene] [--shot s2] [--takes N] [--retake] [--budget USD] [--dry-run] [--auto-pick]` | Run one step (or `all` up to the next gate) |
| `reel review <gate> [scene] [--open]` | Build the review page |
| `reel pick <scene> <shot> <take> [--step video]` | Record a pick |
| `reel assemble <scene>` | Build the rough cut |
| `reel export <scene>` | Encode deliverables |
| `reel status [scene]` | What is cached, picked, stale, or awaiting review |
| `reel ledger [--since]` | Spend summary |
| `reel adapters` | List adapters, capabilities, licence flags, required env vars (presence only) |
| `reel llms` (also `reel --llms`) | Full usage reference for agents: every command, flag, file schema, exit code, and the gate workflow |

Every command accepts `--json`, which emits exactly one JSON document on stdout (logs go to stderr). Exit codes: `0` ok, `1` error, `2` invalid input, `3` budget exceeded, `4` awaiting review, `5` provider or worker failure (retryable), `6` licence or consent policy refusal.

## 12. Implementation plan

- **Language:** TypeScript on Node 24, ESM, pnpm, Vitest. Dependencies kept small: `zod` (schemas), `yaml`, a small argument parser, `undici`/fetch. FFmpeg is called as a subprocess.
- **Repo layout:** a single package at first (`src/core`, `src/adapters`, `src/cli`, `src/look`), plus `workers/longcat-avatar/` (Containerfile, a small Python server) and `examples/arts/` holding Scenes A and B. Split into a workspace only if a second package appears.
- **Licence:** AGPL-3.0-only, verbatim FSF text.

MVP order, each step test-first with fake adapters:

1. Core: schemas, canonical hashing, asset keys, manifests, the content-addressed store, the ledger, budget reservation, picks and lockfile. Tests cover a cache hit costing zero, a one-line change invalidating only dependent assets, and budget refusal.
2. CLI skeleton with `--json`, exit codes, `reel llms`.
3. **Spike (needs shyrka):** LongCat-Avatar worker under ROCm; measure seconds per 5 s of 720p. Go or no-go on the talking-shot path.
4. Google adapters: image, TTS, motion video, music. Live smoke test only with your approval and an estimate.
5. Review pages, look presets, assemble, export.
6. Scenes A and B end to end; then prove a second run costs 0 and that changing one line regenerates only that line's shot.

## 13. Decisions after review, and changes made while building (2026-10-29)

Answers from the review:

1. **Storage.** `storage.local` (Debian, ZFS pool with about 15 TB free at `/srv/ai`) will hold the shared cache. Plan: `REELWRIGHT_CACHE` points at a shared directory, and a later `reel cache push|pull` (rsync over SSH, no mounts needed) copies picked blobs to `storage.local:/srv/ai/reelwright/cache`. Until then the cache is local and gitignored.
2. **shyrka** runs podman workers. Note: rootless containers there stop when the last SSH session ends (`Linger=no`); a persistent worker needs lingering enabled for the user (see open items).
3. **Video quality vs terms:** accepted; clean terms win.
4. **Public figures:** refused by default, override recorded in provenance. Parody of real politicians is a possible later decision, not MVP scope ([ADR 0007](adr/0007-likeness-and-consent.md)).
5. **Picking:** the static page is enough for now; the improvement is planned (below).
6. **`reel draft`:** built (LLM drafts `scene.yaml` from a brief, validated against the schema).
7. **Delivery:** AV1 WebM about 1.2 Mbps plus H.264 MP4: confirmed.
8. **Arts inputs** live in `examples/arts/` for now.

Changes made while building (they supersede earlier sections):

- **One `picks.yaml` at the project root** (not one per scene). Node ids: `cast:<id>`, `set:<id>`, `<scene>/line:<lineId>`, `<scene>/keyframe:<shotId>`, `<scene>/video:<shotId>`, `<scene>/music`, `<scene>/roughcut`. `reel pick <nodeId> <take>`.
- **No `--retake` flag.** Takes are indexed and keyed by index, so "more candidates" is simply `--takes N` with a larger N; existing takes are kept and never paid for again.
- **Single-take nodes are selected automatically** (nothing to choose). `--auto-pick` picks take 0 everywhere and records it.
- **Adapter options are part of asset keys** (except operational ones such as `pollMs` and `timeoutMs`), so switching e.g. the Lyria model regenerates only music.
- **Talking shots carry one line each** (`line:` rather than `lines:`). A line may have a separate `subtitle` text (for an invented language spoken on screen).
- **`offline/*` adapters** (synthetic media from FFmpeg, free, instant) let a scene be rehearsed end to end before spending, and power the end-to-end tests.
- **Music model choice:** the `google/lyria` adapter uses `lyria-3-clip-preview` (30 s, USD 0.04) for cues up to 30 s and `lyria-3.5` otherwise; assembly trims and fades.
- **Omni Flash 1.1 has no duration parameter**; the requested duration goes into the prompt and assembly trims to the shot length. Omni 1.2 (`google/omni-flash-1.2`, `google/omni-flash-1.2-talking`) takes `response_format.duration` in whole seconds from 3 to 15.
- **LongCat worker identity** (model, weights fingerprint, upstream commit) is reported by `/health` and should be pinned in `adapterOptions.workerIdentity`, which makes it part of every talking-shot key.
- The LongCat worker replaces FlashAttention with PyTorch SDPA (ROCm has no FlashAttention-2 wheel for gfx1151) and reads the seed from the request instead of the hard-coded 42.
- **LongCat worker, second pass (image `reelwright-longcat-avatar:2`):** one persistent model process instead of `torchrun` per job (models stay loaded; unloads after 30 idle minutes), the distillation LoRA merged into the weights, a Triton flash-attention kernel for the large self-attention (2.2x faster than SDPA on gfx1151), and fused norm/RoPE kernels. A denoising step went from 132 s to 70 s and the 4 s sample job from 35.5 to about 21 minutes cold, with near-identical output for the same seed. Measurements: [longcat-rocm-2026-10-29.md](research/longcat-rocm-2026-10-29.md).
- **NVIDIA option:** `workers/longcat-avatar/Containerfile.cuda` (real flash-attn) and `RUNBOOK-cuda.md` (rented GPU created per batch and destroyed after, weights on a persistent volume, worker reached over an SSH tunnel only; live prices for RunPod, Lambda and Modal). Nothing rented yet.
- **`reel rehearse`** runs a whole project with offline placeholder adapters in a copy under `.reelwright/rehearsal/` (real picks, lockfile, cache and ledger untouched) and writes every review page and export. **`reel review --portable`** writes single-file pages with media inlined, for reviewing on a device that cannot reach the cache.
- **Set plates (2026-11-14, [ADR 0010](adr/0010-set-plates.md)):** a set's `plates` are named crops of its picked sheet, cut for free by the built-in `reelwright/set-plate` step (`set:<set>/plate:<plate>`, one take, no pick). A shot with `plate:` gets the plate as its set reference and one location sentence naming only that part, so close shots keep their framing and the set's look (measured in the LoRA spike). Plate shots use the `keyframe-plate@1` template; other keys are unchanged. Video prompts are not changed.
- **Shot layouts (2026-11-26, [ADR 0011](adr/0011-blocking-layouts.md)):** a shot's `layout` names a blocking file (camera, mannequins, grey props in YAML, rendered for free by the built-in `reelwright/blocking` step as `<scene>/layout:<shot>`) or a picture; the keyframe gets it as its layout reference and a composition sentence (`keyframe-layout@1`). `reel block` renders contact sheets (shot view and plan) to check a blocking before paying for keyframes. A blocking shot that uses the whole set sheet gets a set view (`<scene>/set-view:<shot>`): the empty set redrawn from the blocking's camera, used as its set reference instead of the sheet.
- **Moving blockings (2026-11-26, [ADR 0012](adr/0012-moving-blockings.md)):** camera and figure `moves` (keys in time; travellers walk). On a motion shot with a motion adapter that ends on a frame (Omni 1.2), the blocking's last instant becomes a closing keyframe (`<scene>/keyframe-end:<shot>`, drawn from the picked opening keyframe and the end layout), the video interpolates between the two, and its prompt carries a timecoded account of the blocking (`motion-timed@1`). `reel block` also writes a frame strip and an MP4 of the blocking. Talking shots get closing keyframes with Omni talking; `local/wan22-vace-fun` follows the blocking as a depth map; mannequins can be shaped like a character (`head`, `proportions`); `reel block --serve` edits a blocking in the browser.

### Planned improvement to picking (not built yet)

Today a review gate is a static HTML file. You open it in a browser, compare the takes, and under each take there is a line such as `reel pick a-propaganda-briefing/keyframe:s2 1`. Clicking it copies it; you paste it into a terminal in the project directory, or simply tell the agent "pick take 1 for s2". That is enough to work, but it costs a round trip per choice.

The improvement is `reel review <gate> <scene> --serve`: the same page served by a small local web server bound to `127.0.0.1`. Each take gets a **Pick** button; clicking it calls the same pick logic as the CLI (writes `picks.yaml` and the lockfile) and the page updates in place, so a whole gate can be reviewed in one sitting. Planned extras: keyboard shortcuts (number keys pick, J/K move between shots), an A/B toggle that flips two takes in the same frame, and a short note per shot ("smile less", "tighter framing") saved next to the shot so the next `--takes` round can fold it into `promptExtra`. The server never generates anything and never spends money: it only records choices, so it cannot surprise anyone with a bill.

### Open items

- Lingering is enabled on shyrka, so the worker survives SSH logouts. It is not restarted after a reboot (no unit or quadlet, by choice); start it with the command in `workers/longcat-avatar/Containerfile`, and stop it when done, since an idle container still holds unified memory shared with the llama.cpp router. It publishes on `192.168.1.150` only, which keeps it off the tailnet and avoids rootless pasta's IPv6 hang.
- `reel cache push|pull` to storage.local.
- A provider-measured face-similarity score on the keyframe gate (consistency metric), once the first real takes show whether it is needed.
