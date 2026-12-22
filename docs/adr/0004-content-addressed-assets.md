# 0004: Content-addressed assets, manifests and lockfile

Status: accepted (2026-10-29)

## Context

Generations cost money, and hosted models are not bit-reproducible even with a seed. Re-running must never pay twice, and every asset must be explainable and deliberately regenerable.

## Decision

Each asset's key is the sha256 of the canonical JSON of its step, adapter id and version, prompt template version, normalised params, take index, and the keys or content hashes of its inputs. Blobs are stored by content hash, and a JSON manifest per asset records model, prompt, seed, params, inputs, cost, licence and timestamps (never secrets). Picks bind to keys. `reelwright.lock.json` (committed) lists picked keys and output hashes.

## Consequences

- Invalidation follows graph edges exactly; unrelated edits cost nothing.
- Reproducibility means cached bytes plus manifest; regeneration is an explicit `--retake`.
- Persisting blobs across machines needs a decision (shared cache, LFS, or exports only).
