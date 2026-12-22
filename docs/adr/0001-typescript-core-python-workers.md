# 0001: TypeScript core, Python only inside worker containers

Status: accepted (2026-10-29)

## Context

The pipeline logic (graph, hashing, cache, ledger, CLI, review pages, FFmpeg orchestration) has no ML dependency and benefits from the web-tech toolchain the consumer games already use. The local open-weight models (LongCat-Video-Avatar, Wan, Qwen-Image-Edit, ACE-Step) are Python/PyTorch projects, and on shyrka they need ROCm builds.

## Decision

The core and CLI are TypeScript on Node with pnpm. Every local model runs in its own container (podman), exposing a small HTTP job API (`POST /jobs`, `GET /jobs/:id`, files, `/health`). A `local/*` adapter is an HTTP client to that API. The same container can run on shyrka (ROCm) or a rented NVIDIA box.

## Consequences

- No Python in the core install; tests run without a GPU.
- Each worker pins its model weights hash and image digest, reported by `/health` and folded into the adapter version, so cache keys change when the model does.
- Containers must be built per GPU vendor (ROCm vs CUDA), which is extra maintenance per worker.
