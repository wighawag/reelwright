#!/usr/bin/env bash
# Runs on shyrka: dataset images for the Aldric LoRA spike with FLUX.2 [klein] 4B (distilled) and sheet crops as refs.
set -euo pipefail
cd "$(dirname "$0")"
m=$HOME/image-models/flux2-klein-4b
desc="a broad-shouldered human man of about 58, close-cropped iron-grey hair and a short well-kept grey beard, weathered fatherly face with deep smile lines, kind pale-blue eyes, a small scar through the left eyebrow, polished steel plate pauldrons over a royal-blue tabard embroidered with a gold sunburst, a heavy oxblood cloak fastened with a gold clasp"
i=0
while IFS=$'\t' read -r id w h var; do
  i=$((i+1)); [ -f "$id.png" ] && continue
  p="Photographic film still of Lord-Marshal Aldric Vane, $desc. $var.
Reference images: image 1 is his front view, image 2 is his face close-up, image 3 is his side view. Keep his face, hair, beard, build and costume identical to them; compose a new single frame, do not copy their layout or backdrop."
  t0=$(date +%s)
  flock $HOME/image-gen/reel/gpu.lock nix shell github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan -c sd-cli \
    --diffusion-model $m/flux-2-klein-4b-Q8_0.gguf --llm $m/Qwen3-4B-Q8_0.gguf --vae $m/split_files/vae/flux2-vae.safetensors \
    --cfg-scale 1 --steps 4 --sampling-method euler -W $w -H $h -s $((1000+i)) \
    -r ../ref-front.png -r ../ref-smile.png -r ../ref-side.png -p "$p" -o "$id.png" --log-level warn </dev/null
  echo "$id $(( $(date +%s)-t0 ))s"
done < prompts.tsv
echo GEN-DONE
