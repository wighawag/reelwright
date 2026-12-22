"""Loaded at interpreter start (PYTHONPATH). On ROCm gfx1151 (torch 2.14, ROCm 10.1) the flash and memory-efficient
SDPA kernels fail at run time for head dims above 256 ("CUDA error: profiler is not initialized") instead of being
skipped by the dispatcher. The FLUX.2 VAE's mid-block attention has head dim 512, so those calls go to the math
kernel; everything else (the transformer's head dim is 128) keeps the fused kernels."""
import torch
import torch.nn.functional as F
from torch.nn.attention import SDPBackend, sdpa_kernel

_sdpa = F.scaled_dot_product_attention


def _patched(query, key, value, *args, **kwargs):
    if query.shape[-1] > 256:
        with sdpa_kernel([SDPBackend.MATH]):
            return _sdpa(query, key, value, *args, **kwargs)
    return _sdpa(query, key, value, *args, **kwargs)


F.scaled_dot_product_attention = _patched
torch.nn.functional.scaled_dot_product_attention = _patched


# Wan (2026-11-28): ai-toolkit caches text embeddings through diffusers' WanPipeline without torch.no_grad, so the
# umt5-xxl forward kept its whole autograd graph (attention scores for 16 prompts x 512 tokens in 24 layers): about
# 70 GB extra on the unified-memory box, enough for a global OOM. The encoder is frozen; encode without a graph.
try:
    from diffusers.pipelines.wan import pipeline_wan as _pipeline_wan

    _t5 = _pipeline_wan.WanPipeline._get_t5_prompt_embeds

    def _t5_no_grad(self, *args, **kwargs):
        with torch.no_grad():
            return _t5(self, *args, **kwargs)

    _pipeline_wan.WanPipeline._get_t5_prompt_embeds = _t5_no_grad
except Exception:  # diffusers without Wan: nothing to patch
    pass
