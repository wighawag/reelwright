#!/usr/bin/env bash
# Runs on shyrka: name<TAB>seed<TAB>refs(comma: sheet, c-back)<TAB>prompt. LoRA dir loras3 (aldric).
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p out5
m=$HOME/image-models/flux2-klein-4b
while IFS=$'\t' read -r n seed refs p; do
  [ -f out5/$n.png ] && continue
  rargs=(); IFS=, read -ra rs <<<"$refs"; for r in "${rs[@]}"; do rargs+=(-r ../$r.png); done
  t0=$(date +%s)
  flock $HOME/image-gen/reel/gpu.lock nix shell github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan -c sd-cli --diffusion-model $m/flux-2-klein-4b-Q8_0.gguf --llm $m/Qwen3-4B-Q8_0.gguf \
    --vae $m/split_files/vae/flux2-vae.safetensors --cfg-scale 1 --steps 4 --sampling-method euler -W 1664 -H 896 -s $seed \
    --lora-model-dir loras3 "${rargs[@]}" -p "$p" -o out5/$n.png --log-level warn </dev/null >/dev/null 2>&1
  echo "$n $(( $(date +%s)-t0 ))s"
done < jobs5.tsv
echo RUN5-DONE
