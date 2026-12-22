#!/usr/bin/env bash
# Judge Varrak Wan LoRA checkpoints on Wan2.2 VACE-Fun (sd.cpp, the same settings as local/wan22-vace-fun) with
# conquest test-varrak-walk s3's own inputs: its depth control clip (eval/ctrl, 848x480 at 16 fps), its opening
# keyframe (eval/s3-ref.jpg) and its prompt (eval/s3-prompt.txt), seed 271340472. Usage on shyrka, from
# ~/reelwright/lora-wan:  bash eval.sh FRAMES STEP[:STRENGTH] ...   (STEP "none" = no character LoRA; FRAMES 4n+1)
# Writes eval/<step>-<strength>-<frames>f.webm. Takes the sd.cpp GPU lock, so it waits for training to end.
set -euo pipefail
cd "$HOME/reelwright/lora-wan"
frames=$1; shift
m="$HOME/image-models/wan-vace/wan22-vace-fun-a14b"
out="$PWD/output/varrak_wan22_v1"
guide=' The reference image shows the opening frame: keep its characters, costumes, set, light and rendering exactly.'
for spec in "$@"; do
  step=${spec%%:*}; s=1; [[ $spec == *:* ]] && s=${spec#*:}
  if [[ $step == none ]]; then trig=''; tags=''; else
    f="$out/varrak_wan22_v1_$(printf %09d "$step")"
    [[ $step == final ]] && f="$out/varrak_wan22_v1"
    trig='vrk7q, '; tags="<lora:${f}_low_noise:$s><lora:|high_noise|${f}_high_noise:$s>"
  fi
  prompt="${trig}$(cat eval/s3-prompt.txt)${guide}<lora:wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217:1><lora:|high_noise|wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217:1>${tags}"
  t0=$(date +%s)
  flock "$HOME/image-gen/reel/gpu.lock" nix shell github:NixOS/nixpkgs/9d3b8db48266c17be0b5f9c6360c3ecfbac3d1f5#stable-diffusion-cpp-vulkan -c sd-cli \
    -M vid_gen --diffusion-model "$m/LowNoise/Wan2.2-VACE-Fun-A14B-low-noise-Q6_K.gguf" \
    --high-noise-diffusion-model "$m/HighNoise/Wan2.2-VACE-Fun-A14B-high-noise-Q6_k.gguf" \
    --vae "$HOME/image-models/wan22-i2v-a14b/split_files/vae/wan_2.1_vae.safetensors" \
    --t5xxl "$HOME/image-models/wan22-ti2v-5b/umt5-xxl-encoder-Q8_0.gguf" --lora-model-dir "$m/loras" \
    -i eval/s3-ref.jpg --control-video eval/ctrl --vace-strength 0.6 -p "$prompt" \
    --cfg-scale 1 --high-noise-cfg-scale 1 --sampling-method euler --high-noise-sampling-method euler \
    --steps 4 --high-noise-steps 4 -W 848 -H 480 --video-frames "$frames" --fps 16 -s 271340472 --vae-tiling \
    --log-level warn -o "eval/${step}-${s}-${frames}f.webm" < /dev/null
  echo "$spec: $(( $(date +%s) - t0 )) s"
done
echo EVAL-DONE
