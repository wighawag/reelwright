#!/usr/bin/env bash
# Train the Varrak Wan2.2 A14B LoRA on shyrka (2026-11-28). Run from ~/reelwright/lora-wan, which holds train/
# (images and captions, made from conquest-cutscenes' picks) and train.yaml (train-varrak-wan22.yaml). Start detached:
#   (setsid nohup bash train.sh > train.log 2>&1 < /dev/null &)
# shim/ is a copy of workers/ai-toolkit/shims (newer than the image's: it encodes umt5 without autograd). Holds
# the sd.cpp GPU lock for the whole run, so no reel job renders while it trains. GPU memory on this unified-memory
# box is not charged to the process, so a global OOM picked the user's systemd and dbus instead of the trainer
# (three times): --oom-score-adj=1000 makes the trainer the OOM killer's first choice, and a watchdog kills it
# when MemAvailable falls under 15 GB (logging free memory and GTT use every second to mem.log).
set -euo pipefail
cd "$HOME/reelwright/lora-wan"
mkdir -p output "$HOME/reelwright/aitk-models" # ai-toolkit fetches Comfy-Org's Wan files into /opt/ai-toolkit/models: keep them
(
  while sleep 1; do
    avail=$(awk '/MemAvailable/ {print int($2/1048576)}' /proc/meminfo)
    echo "$(date +%T) ${avail} $(( $(cat /sys/class/drm/card0/device/mem_info_gtt_used) / 1073741824 ))" >> mem.log
    if (( avail < 15 )); then echo "watchdog: MemAvailable ${avail} GB, killing the trainer" >&2; pkill -9 -f '^python3 /opt/ai-toolkit/run.py'; fi
  done
) &
watchdog=$!
trap 'kill $watchdog 2>/dev/null' EXIT
flock "$HOME/image-gen/reel/gpu.lock" podman run --rm --oom-score-adj=1000 --name reelwright-lora-wan \
  --device /dev/kfd --device /dev/dri --group-add keep-groups --security-opt seccomp=unconfined --shm-size=8g \
  -v "$HOME/.cache/huggingface:/root/.cache/huggingface" -v "$PWD:/work" -v "$PWD/shim:/opt/reelwright/shims" -v "$HOME/reelwright/aitk-models:/opt/ai-toolkit/models" \
  -e PYTORCH_HIP_ALLOC_CONF=expandable_segments:True localhost/reelwright-ai-toolkit:1 python3 /opt/ai-toolkit/run.py /work/train.yaml
