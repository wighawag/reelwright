"""Minimal stand-in for the `flash_attn` package, implemented with torch SDPA.

FlashAttention-2 has no wheel for ROCm gfx1151 (Strix Halo); LongCat-Video imports
`flash_attn_func` and `flash_attn_varlen_func` directly in a few places. This shim keeps
upstream code unchanged. Layouts follow flash-attn: dense (B, S, H, D), varlen (total, H, D).
Head dims above 256 use the math backend (the fused ROCm kernels reject them).
"""
import torch
import torch.nn.functional as F

__version__ = "2.0.0-reelwright-sdpa-shim"


def _sdpa(q, k, v, scale, causal):
    # q, k, v: (B, H, S, D). Like real flash-attn, compute in half precision (fp32 is ~15x slower on ROCm).
    dt = q.dtype
    if dt == torch.float32:
        return _sdpa(q.to(torch.bfloat16), k.to(torch.bfloat16), v.to(torch.bfloat16), scale, causal).to(dt)
    # Non-contiguous inputs hit a ~10x slower ROCm path (measured 2026-10-29).
    q, k, v = q.contiguous(), k.contiguous(), v.contiguous()
    if q.shape[-1] > 256:
        from torch.nn.attention import SDPBackend, sdpa_kernel

        with sdpa_kernel(SDPBackend.MATH):
            return F.scaled_dot_product_attention(q, k, v, scale=scale, is_causal=causal)
    return F.scaled_dot_product_attention(q, k, v, scale=scale, is_causal=causal)


def flash_attn_func(q, k, v, dropout_p=0.0, softmax_scale=None, causal=False, *args, **kwargs):
    out = _sdpa(q.transpose(1, 2), k.transpose(1, 2), v.transpose(1, 2), softmax_scale, causal)
    return out.transpose(1, 2).contiguous()


def flash_attn_varlen_func(q, k, v, cu_seqlens_q, cu_seqlens_k, max_seqlen_q=None, max_seqlen_k=None, dropout_p=0.0, softmax_scale=None, causal=False, *args, **kwargs):
    cq = cu_seqlens_q.tolist()
    ck = cu_seqlens_k.tolist()
    outs = []
    for i in range(len(cq) - 1):
        qi = q[cq[i] : cq[i + 1]].transpose(0, 1).unsqueeze(0)  # (1, H, Sq, D)
        ki = k[ck[i] : ck[i + 1]].transpose(0, 1).unsqueeze(0)
        vi = v[ck[i] : ck[i + 1]].transpose(0, 1).unsqueeze(0)
        outs.append(_sdpa(qi, ki, vi, softmax_scale, causal)[0].transpose(0, 1))
    return torch.cat(outs, 0)
