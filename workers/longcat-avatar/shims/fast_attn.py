"""Flash-attention forward in Triton, autotuned on the machine it runs on.

Why: on gfx1151 (Strix Halo) PyTorch's SDPA uses AOTriton's precompiled flash kernel, measured at
15.4 TFLOPS for LongCat's self-attention shape (q 35,328, kv 36,864 tokens, 32 heads, dim 128) while
a bf16 GEMM reaches 43.9 TFLOPS (2026-10-29). A kernel JIT-tuned for this GPU may do better.

Non-causal, no dropout, bf16 or fp16, q/k/v in (B, H, S, D) layout with unit stride on D.
"""
import os

import torch
import triton
import triton.language as tl


# Chosen by a sweep on gfx1151 (see docs/research/longcat-rocm-2026-10-29.md); override with
# FAST_ATTN_CONFIG="BLOCK_M,BLOCK_N,num_warps,num_stages,waves_per_eu".
CONFIG = dict(BLOCK_M=64, BLOCK_N=32, num_warps=4, num_stages=1, waves_per_eu=0)
if os.environ.get("FAST_ATTN_CONFIG"):
    _v = [int(x) for x in os.environ["FAST_ATTN_CONFIG"].split(",")]
    CONFIG = dict(zip(["BLOCK_M", "BLOCK_N", "num_warps", "num_stages", "waves_per_eu"], _v))


@triton.jit
def _attn_fwd(Q, K, V, O, sm_scale,
              sqz, sqh, sqm, skz, skh, skn, svz, svh, svn, soz, soh, som,
              H, SQ, SK,
              HEAD_DIM: tl.constexpr, BLOCK_M: tl.constexpr, BLOCK_N: tl.constexpr):
    start_m = tl.program_id(0)
    off_hz = tl.program_id(1)
    off_z = off_hz // H
    off_h = off_hz % H
    q_base = Q + off_z * sqz + off_h * sqh
    k_base = K + off_z * skz + off_h * skh
    v_base = V + off_z * svz + off_h * svh
    offs_m = start_m * BLOCK_M + tl.arange(0, BLOCK_M)
    offs_n = tl.arange(0, BLOCK_N)
    offs_d = tl.arange(0, HEAD_DIM)
    mask_m = offs_m < SQ
    q = tl.load(q_base + offs_m[:, None] * sqm + offs_d[None, :], mask=mask_m[:, None], other=0.0)
    m_i = tl.full([BLOCK_M], float("-inf"), dtype=tl.float32)
    l_i = tl.zeros([BLOCK_M], dtype=tl.float32)
    acc = tl.zeros([BLOCK_M, HEAD_DIM], dtype=tl.float32)
    qk_scale = sm_scale * 1.4426950408889634  # log2(e): use exp2
    for start_n in range(0, SK, BLOCK_N):
        cols = start_n + offs_n
        mask_n = cols < SK
        k = tl.load(k_base + cols[None, :] * skn + offs_d[:, None], mask=mask_n[None, :], other=0.0)
        qk = tl.dot(q, k)
        qk = tl.where(mask_n[None, :], qk * qk_scale, float("-inf"))
        m_ij = tl.maximum(m_i, tl.max(qk, 1))
        p = tl.math.exp2(qk - m_ij[:, None])
        alpha = tl.math.exp2(m_i - m_ij)
        l_i = l_i * alpha + tl.sum(p, 1)
        acc = acc * alpha[:, None]
        v = tl.load(v_base + cols[:, None] * svn + offs_d[None, :], mask=mask_n[:, None], other=0.0)
        acc = tl.dot(p.to(v.dtype), v, acc)
        m_i = m_ij
    acc = acc / l_i[:, None]
    o_base = O + off_z * soz + off_h * soh
    tl.store(o_base + offs_m[:, None] * som + offs_d[None, :], acc.to(O.dtype.element_ty), mask=mask_m[:, None])


def attention(q: torch.Tensor, k: torch.Tensor, v: torch.Tensor, scale: float | None = None, config: dict | None = None) -> torch.Tensor:
    """softmax(q k^T * scale) v for (B, H, S, D) tensors; returns a contiguous (B, H, Sq, D) tensor."""
    B, H, SQ, D = q.shape
    SK = k.shape[2]
    assert D in (16, 32, 64, 128) and q.stride(-1) == 1 and k.stride(-1) == 1 and v.stride(-1) == 1
    o = torch.empty((B, H, SQ, D), device=q.device, dtype=q.dtype)
    scale = D ** -0.5 if scale is None else scale

    c = config or CONFIG
    grid = (triton.cdiv(SQ, c["BLOCK_M"]), B * H)
    _attn_fwd[grid](q, k, v, o, scale,
                    q.stride(0), q.stride(1), q.stride(2), k.stride(0), k.stride(1), k.stride(2),
                    v.stride(0), v.stride(1), v.stride(2), o.stride(0), o.stride(1), o.stride(2),
                    H, SQ, SK, HEAD_DIM=D, **c)
    return o
