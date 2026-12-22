# 0005: Apply the visual look deterministically in post

Status: accepted (2026-10-29)

## Context

Scene A (1990s green-screen FMV) and Scene B (grainy, handheld, damaged intercept) differ mostly in treatment. Asking a generative model for grain or damage is costly to iterate, non-deterministic, and makes identity harder to judge.

## Decision

Generation targets clean footage in the scene's era and lighting. Grain, softness, chroma bleed, aspect treatment, shake, dropouts and scratches are versioned FFmpeg filter-graph presets applied at assembly, parameterised from the style bible.

## Consequences

- Tweaking the look is free and instant, and cached generations are reused.
- Identity review happens on clean frames.
- Some looks (true handheld parallax) can only be approximated in post; the motion prompt still describes handheld camera for Scene B.
