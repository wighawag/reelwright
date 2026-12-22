"""Small, idempotent patches so upstream LongCat-Video runs on ROCm without flash-attn.

1. Attention: when LONGCAT_ATTN=sdpa (or triton, which sends large self-attention to shims/fast_attn.py,
   2.2x faster than SDPA on gfx1151), use torch's scaled_dot_product_attention (q, k, v are B H S D),
   computed in bf16 like flash-attn would (q/k reach attention as fp32 after RoPE, and fp32 SDPA on
   gfx1151 was measured 15x slower than bf16 at 9k tokens), and on contiguous tensors (non-contiguous
   inputs were measured 10x slower: 15.4 s vs 1.47 s at 35k x 37k tokens, torch 2.14.0+rocm10.1.0).
2. Seed: read LONGCAT_SEED instead of the hard-coded 42, so takes are reproducible and distinct.
4. Patch embedding: PatchEmbed3D returns `x.flatten(2).transpose(1, 2)`, a channels-first view, so
   the whole DiT residual stream is strided and every residual add ran ~1 s instead of ~8 ms on
   gfx1151 GTT memory (profiled 2026-10-29: aten::add was 54% of GPU time). Make it contiguous once.
3. VAE attention: its head dimension is 384, which the fused ROCm SDPA kernels (flash and
   memory-efficient) reject with hipErrorProfilerNotInitialized on gfx1151; use the math backend
   for head dims above 256 (measured 2026-10-29, torch 2.14.0+rocm10.1.0).
"""
import re
import sys
from pathlib import Path

root = Path(sys.argv[1])
# --cuda: NVIDIA build with real flash-attn. Skip the ROCm-only VAE workaround (it would force the
# slow math backend); the SDPA attention path is gated on LONGCAT_ATTN=sdpa and stays inert.
CUDA = "--cuda" in sys.argv[2:]
SDPA = (
    "        import os as _os\n"
    "        if _os.environ.get('LONGCAT_ATTN') in ('sdpa', 'triton'):\n"
    "            import torch.nn.functional as _F\n"
    "            _dt = q.dtype\n"
    "            if _dt == torch.float32:\n"
    "                q, k, v = q.to(torch.bfloat16), k.to(torch.bfloat16), v.to(torch.bfloat16)\n"
    "            q, k, v = q.contiguous(), k.contiguous(), v.contiguous()\n"
    "            if _os.environ.get('LONGCAT_ATTN') == 'triton' and q.shape[-1] in (64, 128) and q.shape[2] * k.shape[2] >= (1 << 22):\n"
    "                import fast_attn\n"
    "                return fast_attn.attention(q, k, v, scale=self.scale).to(_dt)\n"
    "            return _F.scaled_dot_product_attention(q, k, v, scale=self.scale).to(_dt)\n"
)
for rel in ["longcat_video/modules/attention.py", "longcat_video/modules/avatar/attention.py"]:
    p = root / rel
    s = p.read_text()
    if "fast_attn" in s:
        continue
    if "LONGCAT_ATTN" in s:
        sys.exit(f"{rel} carries an older reelwright patch; patch a fresh checkout")
    s, n = re.subn(r"(    def _process_attn\(self, q, k, v, shape\):\n(?:        \"\"\"[\s\S]*?\"\"\"\n)?)", lambda m: m.group(1) + SDPA, s, count=1)
    if n != 1:
        sys.exit(f"could not patch attention in {rel}")
    p.write_text(s)
    print(f"patched attention: {rel}")

VAE_OLD = "        x = F.scaled_dot_product_attention(q, k, v)\n"
VAE_NEW = (
    "        if q.shape[-1] > 256:\n"
    "            from torch.nn.attention import sdpa_kernel, SDPBackend\n"
    "            with sdpa_kernel(SDPBackend.MATH):\n"
    "                x = F.scaled_dot_product_attention(q, k, v)\n"
    "        else:\n"
    "            x = F.scaled_dot_product_attention(q, k, v)\n"
)
p = root / "longcat_video/modules/autoencoder_kl_wan.py"
s = p.read_text()
if CUDA:
    print("skipped VAE attention patch (--cuda)")
elif "SDPBackend.MATH" not in s:
    if s.count(VAE_OLD) != 1:
        sys.exit("could not patch VAE attention")
    p.write_text(s.replace(VAE_OLD, VAE_NEW))
    print("patched VAE attention")

p = root / "longcat_video/modules/blocks.py"
s = p.read_text()
if "transpose(1, 2).contiguous()" not in s:
    s, n = re.subn(r"x = x\.flatten\(2\)\.transpose\(1, 2\)", "x = x.flatten(2).transpose(1, 2).contiguous()", s)
    if n < 1:
        sys.exit("could not patch PatchEmbed3D")
    p.write_text(s)
    print(f"patched patch embedding ({n} sites)")

for rel in ["run_demo_avatar_single_audio_to_video.py"]:
    p = root / rel
    s = p.read_text()
    if "LONGCAT_SEED" not in s:
        s, n = re.subn(r"global_seed = 42", "global_seed = int(os.environ.get('LONGCAT_SEED', '42'))", s)
        if n < 1:
            sys.exit(f"could not patch seed in {rel}")
        p.write_text(s)
        print(f"patched seed: {rel}")
