#!/usr/bin/env bash
# Runs on shyrka: checkpoint sweep, condition L (LoRA, no refs), shots p-stern and s1, seed 11.
set -euo pipefail
cd "$(dirname "$0")"; mkdir -p sweep sweeploras
o=../output/aldric_vane_klein4b_v1
m=$HOME/image-models/flux2-klein-4b
nix_sd="github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan"
for step in 500 750 1000 1250 1500; do
  ck=$(printf "%s/aldric_vane_klein4b_v1_%09d.safetensors" $o $step); [ $step = 1500 ] && ck=$o/aldric_vane_klein4b_v1.safetensors
  cp "$ck" sweeploras/ck$step.safetensors
  for shot in p-stern s1; do
    f=sweep/$shot-$step.png; [ -f $f ] && continue
    jq -r "select(.shot==\"$shot\" and .cond==\"L\" and .seed==11) | .prompt" jobs.jsonl | sed "s/<lora:aldric:1>/<lora:ck$step:1>/" > /tmp/sweep-prompt.txt
    t0=$(date +%s)
    flock $HOME/image-gen/reel/gpu.lock nix shell "$nix_sd" -c sd-cli --diffusion-model $m/flux-2-klein-4b-Q8_0.gguf --llm $m/Qwen3-4B-Q8_0.gguf \
      --vae $m/split_files/vae/flux2-vae.safetensors --cfg-scale 1 --steps 4 --sampling-method euler -W 1664 -H 896 -s 11 \
      --lora-model-dir sweeploras -p "$(cat /tmp/sweep-prompt.txt)" -o $f --log-level info </dev/null > sweep/$shot-$step.log 2>&1
    echo "$shot $step $(( $(date +%s)-t0 ))s $(grep -i -c lora sweep/$shot-$step.log) lora-lines"
  done
done
echo SWEEP-DONE
