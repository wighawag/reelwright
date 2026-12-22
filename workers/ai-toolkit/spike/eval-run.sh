#!/usr/bin/env bash
# Runs on shyrka: eval keyframes. Usage: run.sh <lora.safetensors|-> <cond filter regex> <outdir>
set -euo pipefail
cd "$(dirname "$0")"; lora="$1"; filt="$2"; out="$3"; mkdir -p "$out" loras
[ "$lora" != - ] && cp "$lora" loras/aldric.safetensors
m=$HOME/image-models/flux2-klein-4b
nix_sd="github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan"
while read -r line; do
  shot=$(jq -r .shot <<<"$line"); cond=$(jq -r .cond <<<"$line"); seed=$(jq -r .seed <<<"$line"); refs=$(jq -r .refs <<<"$line")
  [[ $cond =~ ^($filt)$ ]] || continue
  f="$out/$shot-$cond-$seed.png"; [ -f "$f" ] && continue
  rargs=(); [[ $refs == *sheet* ]] && rargs+=(-r ../sheet.png); [[ $refs == *set* ]] && rargs+=(-r ../set.png)
  t0=$(date +%s)
  jq -r .prompt <<<"$line" > /tmp/eval-prompt.txt
  flock $HOME/image-gen/reel/gpu.lock nix shell "$nix_sd" -c sd-cli --diffusion-model $m/flux-2-klein-4b-Q8_0.gguf --llm $m/Qwen3-4B-Q8_0.gguf \
    --vae $m/split_files/vae/flux2-vae.safetensors --cfg-scale 1 --steps 4 --sampling-method euler -W 1664 -H 896 -s $seed \
    --lora-model-dir loras "${rargs[@]}" -p "$(cat /tmp/eval-prompt.txt)" -o "$f" --log-level warn </dev/null
  echo "$shot $cond $seed $(( $(date +%s)-t0 ))s"
done < jobs.jsonl
echo EVAL-DONE
