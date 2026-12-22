# 0006: Default MVP stack

Status: accepted (2026-10-29)

## Context

ADR 0002 restricts choices to clean terms. The user prefers lower cost for the first trial and has a Strix Halo machine (shyrka, 123 GB unified memory, ROCm).

## Decision

- image: Google Nano Banana 2.1 (14 references, 4-character consistency, about USD 0.05 per 2K image).
- video.talking: LongCat-Video-Avatar 1.5 (MIT) in a worker on shyrka, conditional on a ROCm spike; fallbacks in order are the same model on a rented NVIDIA GPU, then InfiniteTalk or Wan2.2-S2V (Apache-2.0).
- video.motion: Google Gemini Omni Flash 1.1 (about USD 0.10/s at 720p).
- tts: Google Gemini 3.8 Flash TTS with Voice Design.
- music: Google Lyria 3.5.
- look, assembly, export: FFmpeg.

## Consequences

- One hosted vendor key (Gemini) plus one worker for the MVP; estimated MVP spend about USD 10 to 13.
- If the ROCm spike fails, talking shots move to rented GPU time, which keeps clean terms but adds cost and setup.
- Second adapters (OpenAI image, ElevenLabs v4, local Qwen-Image-Edit, Wan 2.2, ACE-Step) come after the MVP.

## Update 2026-10-29: spike result

LongCat-Video-Avatar 1.5 runs on shyrka after five ROCm fixes (docs/research/longcat-rocm-2026-10-29.md), with good identity and lip sync, but at about 9 minutes of compute per second of 480p talking video. Scene A has about 29 s of dialogue, so one take of every line is roughly 4 to 5 hours: an overnight batch, not an interactive loop. Decision pending with the user: accept overnight 480p (upscaled in post), optimise further, rent an NVIDIA GPU for the same MIT worker, or add a hosted talking-head adapter once its terms are verified.
