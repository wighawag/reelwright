#!/usr/bin/env bash
# Runs on shyrka: detail views of the war room, each with only its relevant crop as reference and no table in the text.
set -euo pipefail
cd "$(dirname "$0")"
m=$HOME/image-models/flux2-klein-4b
i=0
while IFS=$'\t' read -r id w h refs text; do
  i=$((i+1)); [ -f "$id.png" ] && continue
  rargs=(); n=0; names=()
  IFS=, read -ra rs <<<"$refs"; for r in "${rs[@]}"; do n=$((n+1)); rargs+=(-r "$r"); names+=("image $n"); done
  p="Photographic film still, the war room of the Realm in a medieval stone keep, nobody in the room. $text.
The reference image$( [ $n -gt 1 ] && echo s || true) show$( [ $n -eq 1 ] && echo s || true) details of this room: keep every material and colour identical; compose the new view described, do not copy the reference framing."
  t0=$(date +%s)
  flock $HOME/image-gen/reel/gpu.lock nix shell github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan -c sd-cli \
    --diffusion-model $m/flux-2-klein-4b-Q8_0.gguf --llm $m/Qwen3-4B-Q8_0.gguf --vae $m/split_files/vae/flux2-vae.safetensors \
    --cfg-scale 1 --steps 4 --sampling-method euler -W $w -H $h -s $((3000+i)) "${rargs[@]}" -p "$p" -o "$id.png" --log-level warn </dev/null
  echo "$id $(( $(date +%s)-t0 ))s"
done < prompts2.tsv
echo GEN-DONE
