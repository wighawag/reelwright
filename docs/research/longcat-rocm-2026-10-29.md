# LongCat-Video-Avatar 1.5 on Strix Halo (ROCm): spike notes, 2026-10-29

Hardware: shyrka, AMD Ryzen AI MAX+ 395 with Radeon 8060S (gfx1151), 123 GB system RAM; VRAM carve-out 2 GB, GTT 127 GB (`amdgpu.gttsize=126976`). Container: `rocm/pytorch:rocm10.1.0_ubuntu24.04_py3.12_pytorch_release_2.14.0` (torch 2.14.0+rocm10.1.0, HIP 7.16). Upstream LongCat-Video at commit `6b3f4b85`. All numbers measured on this date with the worker in `workers/longcat-avatar`.

## Problems found and fixed (all in `patch_longcat.py` or the `flash_attn` shim)

| # | Symptom | Cause | Fix | Effect |
| - | - | - | - | - |
| 1 | `ModuleNotFoundError: flash_attn` | FlashAttention-2 has no gfx1151 wheel; upstream imports it in self-, cross- and audio-attention | `shims/flash_attn`: `flash_attn_func` and `flash_attn_varlen_func` on top of torch SDPA (verified identical to reference SDPA, max error 0.0) | runs |
| 2 | `hipErrorProfilerNotInitialized` in the VAE | VAE attention has head dim 384; ROCm fused SDPA kernels (flash, memory-efficient) reject it with this misleading error | math backend for head dim above 256 | runs |
| 3 | one denoising step over 20 min | q and k reach attention as fp32 after RoPE; fp32 SDPA measured 15x slower than bf16 (1.77 s vs 0.12 s at 9,360 tokens) | compute attention in bf16 (as flash-attn would) and cast back | |
| 4 | still slow | non-contiguous q/k/v push SDPA to a slow path: 15.4 s vs 1.47 s at 35k x 37k tokens | `.contiguous()` before SDPA | 336 s per step |
| 5 | `aten::add` 54% of GPU time, about 1 s per residual add | `PatchEmbed3D` returns `flatten(2).transpose(1, 2)`, a channels-first view, so the entire DiT residual stream is strided; strided elementwise ops on GTT memory are 10x to 100x slower than contiguous ones (a contiguous add of the same size: 7.4 ms) | `.contiguous()` once after patch embedding | 132 s per step |

Not the cause (tested): memory pressure (an add stays at 7.4 ms with 80 GB resident), dtype promotion alone (fp32+bf16 add 7.3 ms).

## End-to-end result

First successful run through the real `local/longcat-avatar-1.5` adapter: LongCat's sample portrait plus 4.0 s of its sample audio, 480p (output 768x512 for that aspect ratio), seed 7, 2 segments. **Wall time 2,133 s (35.5 min)**: about 75 s model load and vocal separation, segment 1 at 132 s per step, segment 2 at 111 s per step (8 steps each), then decode and mux. Identity is stable across the clip, head and background motion are natural, mouth shapes follow the audio. Roughly 9 minutes of compute per second of talking video at 480p on this machine.

## Throughput at 480p (832x480, 93 frames per segment at 25 fps = 3.72 s, then 80 new frames = 3.2 s per continuation)

- Model load: about 60 s per job (weights read from local NVMe), plus about 14 s of vocal separation.
- Denoising: 8 distilled steps at 132 s per step, so about 18 minutes per segment.
- So roughly 5 minutes of compute per second of talking video at 480p. 720p is about 2.5x the tokens and attention is quadratic, so expect it to be several times slower again.

Remaining time per step (profile pending): self-attention about 1.4 s x 48 blocks, linear layers about 0.5 s x 48, the rest elementwise and RoPE.

## Implications (first pass)

- Workable as an overnight batch for a short scene at 480p, upscaled to 720p in post; not interactive.
- Options to go faster: profile the remaining strided or fp32 ops; keep the model resident between jobs (saves about 75 s per job); try the INT8 DiT; or run the same MIT worker on a rented NVIDIA GPU, which keeps the licence position unchanged.

## Second pass: profile-driven optimisation (same day, afternoon)

Method: `workers/longcat-avatar/runner.py --bench` loads the models once and runs N denoising steps of segment 1 of the sample job (LongCat's `assets/avatar/single` portrait and audio, 4.0 s, 480p, seed 7, prompt from the first run), timing every DiT call with a device sync. `--module-times K` adds synchronised timing hooks on every submodule type for call K; `--profile-step K` wraps call K in `torch.profiler` (CPU + CUDA, grouped by input shape). Step 1 of each run includes one-off JIT compilation, so the figure quoted is the mean of the later (warm) steps. Tokens at this aspect ratio: 24 latent frames x 1,536 = 36,864; self-attention is 35,328 noisy queries against 36,864 keys, 32 heads, dim 128. One forward per step (the distilled path uses no classifier-free guidance).

### Where the 132 s went (baseline profile)

| Component | s per step | Note |
| - | - | - |
| Self-attention kernel (AOTriton `attn_fwd`, via SDPA) | 67.6 | 1.41 s per block, 15.1 TFLOPS |
| GEMMs (qkv, projections, FFN, cross-attention q/o) | about 26 | 39 to 44 TFLOPS, already good |
| Distillation LoRA applied at run time | about 7 | two rank-128 matmuls, a scale `mul`, an `add` and (for qkv) a `cat` on every one of 336 linears |
| q/k RMSNorm (fp32) and 3D RoPE (fp32, `rotate_half` via `stack`) | 12.8 | about 10 full-size passes per block; RoPE also re-uploads its frequency table from the CPU every call |
| Cross-attention overheads, LayerNorm modulation, gating, layout copies | the rest | |

The "unexplained 40 s" of the first pass was this elementwise tail: `copy_` 11.4 s, `mul` 7.6, `cat` 6.6, `add` 6.4, `mean` 2.8, norms 1.4.

### Attention kernel options (microbenchmark at the real shape, bf16)

| Kernel | ms | TFLOPS |
| - | - | - |
| SDPA default (AOTriton flash), (B, H, S, D) contiguous | 1,385 | 15.4 |
| SDPA forced flash / memory-efficient | 1,365 / 1,412 | 15.6 / 15.1 |
| SDPA on (B, S, H, D) storage seen through a transpose | 33,694 | 0.6 (so the existing `.contiguous()` is essential) |
| CK flash backend | not available | "architecture supported for CK SDPA: 0" on gfx1151 |
| **Triton flash-attention forward written for this worker (`shims/fast_attn.py`)** | **651** | **32.7** |
| Reference: bf16 GEMM 36,864 x 4,096 x 11,008 | 75.8 | 43.9 |

The Triton kernel is a standard online-softmax flash forward (exp2, fp32 accumulators), non-causal, compiled by the Triton 3.8 that ships in the ROCm PyTorch image. Max abs difference against SDPA: 2.4e-4 (mean 5e-7). Block sizes were chosen by a sweep of 156 configurations (BLOCK_M 32/64/128, BLOCK_N 16/32/64, 2/4/8 warps, 1/2 stages, waves_per_eu 0/2/4): a plateau around 650 ms, best BLOCK_M 64, BLOCK_N 32, 4 warps, 1 stage (fixed in the code, so there is no per-shape autotuning; Triton's autotuner took 248 s for one shape). Small attention shapes keep SDPA.

### Changes and measured effect (warm s per denoising step, same job)

| # | Change (environment flag in the worker) | s per step | vs baseline |
| - | - | - | - |
| 0 | Baseline: upstream code plus the five fixes above, persistent runner | 132.3 (133.0, 131.8, 132.9) | |
| 1 | Merge the distillation LoRA into the base weights at load (`LONGCAT_MERGE_LORA=1`; delta computed in fp32 on the GPU, rounded once to bf16) | 124.8 | -6% |
| 2 | + Triton attention for large self-attention (`LONGCAT_ATTN=triton`) | 87.8 | -34% |
| 3 | + fused q/k RMSNorm and RoPE, one compiled kernel each (`LONGCAT_FUSE=1`), RoPE cos/sin cached on the GPU | 75.2 | -43% |
| 4 | + fused cross-attention RMSNorms and LayerNorm modulation (same flag) | **70.0** | **-47% (1.89x)** |
| alt | 4 with the DiT quantised to INT8 weight-only in memory (`LONGCAT_INT8=1`), measured on top of 3 | 75.7 vs 75.0 | no speed gain; peak memory 37.5 GB instead of 52.3 GB; load +35 s for quantising |

The fusions keep upstream's arithmetic and dtype chain (norm in fp32, round to bf16, multiply by the bf16 weight, RoPE in fp32, round to bf16); each installs only after a self-check against the original modules on random input (max abs difference 0.031, i.e. one bf16 ulp at magnitude 4 to 8, for norm+RoPE; 0 and 0.016 for the others). The q/k norm moves from before the KV-cache copy into the RoPE kernel; both are per-token, so caching un-normalised keys and normalising them with the rest gives the same values.

INT8 here is upstream's weight-only `QuantizedLinear`: it dequantises every weight to bf16 on every call and then runs the same GEMM, so it saves memory, not time. Worth turning on only if the llama.cpp router needs the 15 GB.

After step 4, per step: attention kernel 31 s, GEMMs about 23 s, remaining elementwise and layout copies about 10 s (upstream's `.contiguous()` slices and concatenations around attention, residual gating in fp32 autocast). Those need deeper patching of upstream's attention and block code for a few more seconds each; stopped here.

### Keeping the model resident

The worker now runs one persistent `runner.py --serve` process instead of `torchrun` per job: models load on the first job (37.8 to 46.5 s measured with the runner; the first-pass job spent about 75 s in load plus vocal separation) and stay in memory. The runner exits after `LONGCAT_IDLE_UNLOAD_S` idle seconds (default 1,800) to give the unified memory back, and the server starts a new one on the next job. Vocal separation (about 14 s) and the audio embedding (about 4.7 s) remain per job.

### End to end through the worker (image `reelwright-longcat-avatar:2`, all of the above on)

Two identical jobs submitted back to back to the HTTP worker (sample portrait and 4.0 s audio, 480p, seed 7, 2 segments):

| | First pass (morning) | Job 1, cold | Job 2, model resident |
| - | - | - | - |
| Wall time | 2,133 s (35.5 min) | **1,246 s (20.8 min)** | **1,100 s (18.3 min)** |
| Model load | about 60 s | 47.8 s | 0 |
| Vocal separation + audio embedding | about 19 s | 18.5 s | 2.4 s |
| Segment 1 (8 steps, decode) | 132 s per step | 654 s (70 s per step) | 587 s |
| Segment 2 (KV-cache pass + 8 steps, decode) | 111 s per step | 524 s (59 s per step) | 510 s |

So about 4.6 minutes of compute per second of talking video at 480p when the model is resident (was about 9). Quality: same identity, pose and motion as the first-pass video for the same seed; mean SSIM 0.939 over all 100 frames against it (small drift late in the clip from bf16 rounding differences), and job 2 is bit-identical to job 1 (SSIM 1.000), so a take is reproducible on the same worker build.

### 720p (one data point, rocm-2)

The first real arts job asked for 720p (the delivery resolution): a 768 x 1,280 latent grid of about 92,000 tokens, 2.5x the 480p count. The first denoising step took **273 s** (including JIT compilation, so warm is perhaps 265 s), 3.9x the 480p step, with about 103 GB of the 123 GB in use. A 6 s line (2 segments) would take about 75 minutes. Cancelled in favour of 480p; the LongCat adapter now takes `adapterOptions.resolution` (480p in the arts example), and assembly upscales to 720p.

### What this means for the arts example

Scene A has about 29 s of dialogue in 5 talking shots (each shot is one job of about 2 segments), Scene B about 9 s in 1 shot (3 segments). At 2 takes that is about 26 segments at about 9 minutes each when resident: **roughly 4 hours on shyrka at 480p for both scenes**. Overnight remains the mode of use, now with room for both scenes and a retake round in one night; 480p plus upscaling in post stays the accepted fallback. For anything interactive, see `workers/longcat-avatar/RUNBOOK-cuda.md` (rented NVIDIA GPU, created per batch).
