# 0003: Audio-first pipeline

Status: accepted (2026-10-29)

## Context

Current talking-head and video models take audio as an input (LongCat-Video-Avatar, OmniHuman, MiniMax H3, Wan 3.0). Generating silent video and lip-syncing afterwards costs an extra paid step and re-encodes the face.

## Decision

Dialogue lines are generated and picked first. A talking shot's duration comes from its picked line audio, and that audio is an input to the shot's video generation (and therefore to its cache key).

## Consequences

- Changing a line regenerates exactly that line's audio and the shots that use it.
- Subtitle timing is known exactly from the audio, without speech recognition.
- Shot timing is decided by the voice performance, not by the shot list; the shot list's `duration` applies only to motion shots.
