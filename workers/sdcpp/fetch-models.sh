#!/usr/bin/env bash
# Runs ON the GPU box (shyrka): `ssh shyrka.local bash -s < workers/sdcpp/fetch-models.sh`.
# Downloads the weights for local/sdcpp-image and local/wan22-i2v into ~/image-models (the same tree as
# human-photo-generator, so Z-Image-Turbo is shared). Idempotent: hf skips complete files.
set -euo pipefail
root="${SDCPP_MODELS:-$HOME/image-models}"

# Text-to-image (cast and set sheets): Z-Image-Turbo Q8_0, Apache-2.0.
mkdir -p "$root/z-image-turbo" && cd "$root/z-image-turbo"
hf download leejet/Z-Image-Turbo-GGUF z_image_turbo-Q8_0.gguf --local-dir .
hf download unsloth/Qwen3-4B-Instruct-2507-GGUF Qwen3-4B-Instruct-2507-Q8_0.gguf --local-dir .
hf download Comfy-Org/z_image_turbo split_files/vae/ae.safetensors --local-dir .

# Reference-guided edits (keyframes): FLUX.2 [klein] 4B Q8_0, Apache-2.0 (the 9B is non-commercial).
mkdir -p "$root/flux2-klein-4b" && cd "$root/flux2-klein-4b"
hf download leejet/FLUX.2-klein-4B-GGUF flux-2-klein-4b-Q8_0.gguf --local-dir .
hf download unsloth/Qwen3-4B-GGUF Qwen3-4B-Q8_0.gguf --local-dir .
hf download Comfy-Org/Flux-2-Klein-4B split_files/vae/flux2-vae.safetensors --local-dir .

# Motion shots (local/wan22-i2v): Wan2.2 I2V-A14B Q6_K experts + lightx2v 4-step LoRAs (all Apache-2.0),
# the Wan 2.1 VAE, and the umt5-xxl encoder (shared with human-photo-generator's TI2V-5B). ~26 GB.
mkdir -p "$root/wan22-i2v-a14b" && cd "$root/wan22-i2v-a14b"
hf download QuantStack/Wan2.2-I2V-A14B-GGUF HighNoise/Wan2.2-I2V-A14B-HighNoise-Q6_K.gguf --local-dir .
hf download QuantStack/Wan2.2-I2V-A14B-GGUF LowNoise/Wan2.2-I2V-A14B-LowNoise-Q6_K.gguf --local-dir .
hf download lightx2v/Wan2.2-Distill-Loras wan2.2_i2v_A14b_high_noise_lora_rank64_lightx2v_4step_1022.safetensors --local-dir loras
hf download lightx2v/Wan2.2-Distill-Loras wan2.2_i2v_A14b_low_noise_lora_rank64_lightx2v_4step_1022.safetensors --local-dir loras
hf download Comfy-Org/Wan_2.1_ComfyUI_repackaged split_files/vae/wan_2.1_vae.safetensors --local-dir .
mkdir -p "$root/wan22-ti2v-5b" && cd "$root/wan22-ti2v-5b"
hf download city96/umt5-xxl-encoder-gguf umt5-xxl-encoder-Q8_0.gguf --local-dir .

# Motion shots that follow a moving blocking (local/wan22-vace-fun, ADR 0012): Wan2.2 VACE-Fun A14B Q6_K experts and
# the lightx2v T2V 4-step LoRAs (all Apache-2.0); the VAE and the encoder above are shared. ~31 GB.
mkdir -p "$root/wan-vace/wan22-vace-fun-a14b" && cd "$root/wan-vace/wan22-vace-fun-a14b"
hf download QuantStack/Wan2.2-VACE-Fun-A14B-GGUF HighNoise/Wan2.2-VACE-Fun-A14B-high-noise-Q6_k.gguf --local-dir .
hf download QuantStack/Wan2.2-VACE-Fun-A14B-GGUF LowNoise/Wan2.2-VACE-Fun-A14B-low-noise-Q6_K.gguf --local-dir .
hf download lightx2v/Wan2.2-Distill-Loras wan2.2_t2v_A14b_high_noise_lora_rank64_lightx2v_4step_1217.safetensors --local-dir loras
hf download lightx2v/Wan2.2-Distill-Loras wan2.2_t2v_A14b_low_noise_lora_rank64_lightx2v_4step_1217.safetensors --local-dir loras

echo "models ready in $root"
