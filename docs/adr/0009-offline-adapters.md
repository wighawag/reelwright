# 0009: Offline placeholder adapters for rehearsal and tests

Status: accepted (2026-10-29)

## Context

The pipeline logic must be testable end to end (timeline, assembly, loudness, encoding, review pages) without calling paid APIs, and users benefit from checking a scene's structure and timing before spending anything.

## Decision

Ship `offline/*` adapters for every media capability. They synthesise real media with FFmpeg (test patterns, tones, a slow push-in on the keyframe), deterministic from the request seed, at zero cost. `reel init` preselects them. Unit tests use the in-memory `FakeAdapter`; end-to-end tests use the offline adapters.

## Consequences

- A whole scene can be rehearsed, reviewed and exported for free; switching to real models is a one-line change per capability, and the cache keeps both sets of assets apart because the adapter id is part of every key.
- Offline output is obviously fake, so it cannot be shipped by accident.
