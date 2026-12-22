# 0002: Clean-terms licence policy enforced per adapter

Status: accepted (2026-10-29)

## Context

The user is a UK solo developer whose games may grow and ship on web, Steam and itch.io. He wants no revenue caps, territory exclusions, attribution or branding duties. The research (docs/research/models-2026-10-29.md) found many models that fail this: MiniMax H3 weights (territory, branding), FLUX 3 Klein (USD 5M cap), LTX-2.x (USD 10M), Stable Audio 3 (USD 1M), Hunyuan models (territory), Kling (permission plus branding), ElevenLabs Music (game revenue tiers, attribution), sync.so (marketing licence over uploads), Seedance (face policy).

## Decision

Every adapter declares `LicenceInfo` (terms URL, check date, ownership, flags). With the project default `licencePolicy: clean`, the runner refuses (exit 6) any adapter with a flag of `revenue-cap`, `territory`, `attribution`, `branding`, `non-commercial` or `unverified`. A project can opt out per adapter, explicitly, and the override is recorded in every affected manifest and in `provenance.json`.

Accepted today: Google Gemini API (ownership not claimed), OpenAI API (ownership assigned), ElevenLabs TTS on a paid plan, and open weights under Apache-2.0 or MIT.

## Consequences

- The default video quality is below the leaderboard top (Omni Flash rather than H3 or Seedance).
- Terms change: adapters carry a check date, and `reel adapters` shows it so stale checks are visible.
