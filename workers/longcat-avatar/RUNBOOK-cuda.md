# Running the LongCat worker on a rented NVIDIA GPU

The same MIT model and the same worker (`server.py`, `runner.py`, same job API) on an 80 GB-class NVIDIA GPU, built from `Containerfile.cuda`. The licence position does not change: only compute is rented. Nothing in this runbook has been run yet; **do not rent anything without the user's go-ahead and an estimate.**

Goal from the user: start a GPU for a batch, run it, stop it, and pay nothing for the hours in between. So the design is: weights live on cheap persistent storage, the GPU machine is created for a batch and destroyed afterwards, and the worker port is only reachable through an SSH tunnel.

## Prices (checked live 2026-10-29)

Hourly on-demand, one GPU. "Monthly" is the always-on equivalent (730 h), shown only for comparison: with start and stop you pay for the hours used plus storage.

| Provider | GPU | Per hour | Always-on month | Billing | Stop without losing data | Weights storage (57 GB) | Link |
| - | - | - | - | - | - | - | - |
| RunPod Secure Cloud | H100 SXM 80 GB | $3.99 | $2,913 | per second | network volume survives terminate | $0.07/GB/mo, about $4.20/mo | [runpod.io/pricing](https://www.runpod.io/pricing) |
| RunPod Secure Cloud | H100 PCIe 80 GB | $2.89 | $2,110 | per second | same | same | [runpod.io/pricing](https://www.runpod.io/pricing) |
| RunPod Secure Cloud | A100 80 GB (PCIe or SXM) | $1.79 | $1,307 | per second | same | same | [runpod.io/pricing](https://www.runpod.io/pricing) |
| RunPod Community Cloud | H100 PCIe / H100 SXM | $1.99 / $2.69 | $1,453 / $1,964 | per second | same | same | [runpod.io/pricing](https://www.runpod.io/pricing) |
| RunPod Community Cloud | A100 PCIe / A100 SXM 80 GB | $1.19 / $1.39 | $869 / $1,015 | per second | same | same | [runpod.io/pricing](https://www.runpod.io/pricing) |
| Lambda | H100 SXM 80 GB (1x) | $4.29 | $3,132 | per minute | no stop, only terminate; filesystem survives | $0.20/GiB/mo, about $11.40/mo | [lambda.ai/pricing](https://lambda.ai/pricing), [billing](https://docs.lambda.ai/public-cloud/billing/) |
| Lambda | H100 PCIe 80 GB (1x) | $3.29 | $2,402 | per minute | same | same | same |
| Modal (serverless) | H100 SXM5 | $3.95 ($0.001097/s) | $2,883 | per second, scales to zero | Volume survives | $0.09/GiB/mo, first 1 TiB free, so $0 | [modal.com/pricing](https://modal.com/pricing) |
| Modal (serverless) | A100 80 GB | $2.50 ($0.000694/s) | $1,825 | same | same | same | [modal.com/pricing](https://modal.com/pricing) |

Notes: RunPod's network volume is $0.07/GB/month under 1 TB ([storage types](https://docs.runpod.io/pods/storage/types)); a pod's own volume disk costs $0.20/GB/month while the pod is stopped, so keep weights on a network volume, not the pod disk. RunPod Serverless is per second and scales to zero ([serverless pricing](https://docs.runpod.io/serverless/pricing)). Modal adds CPU ($0.0000131/core/s) and memory ($0.00000222/GiB/s) on top of the GPU rate, and its Starter plan includes $30/month of credits. Lambda prices exclude VAT. Community Cloud machines are third-party hosts: fine for this (inputs are our own generated images and audio), but slower to start and less available.

## Which option fits "start, run, stop"

1. **RunPod Pod plus network volume (recommended first).** Create the pod when a batch starts, tunnel in, run, terminate it. Per-second billing, weights on a network volume ($4.20/month), works with the existing worker and adapter unchanged. The only cost when idle is the volume.
2. **Modal or RunPod Serverless (best fit later).** True scale-to-zero: you pay only while a job runs, nothing to start or stop by hand. Needs a small adapter or handler that maps our job API onto their function call, and cold starts reload 57 GB of weights each time a worker spins up (minutes), so batches should be grouped. Worth building once the pod path is proven.
3. **Lambda.** Reliable, but per-minute billing, no stop (terminate only) and the dearest storage. No advantage here.

## Rough estimate (to be measured on the first run)

Expected speed on an H100 is not measured. Upstream targets these GPUs; from the FLOP count (about 2.3 PFLOP per denoising step at 480p) and typical H100 rates, expect roughly 5 to 10 s per step against 132 s on shyrka, so a 4 s talking clip (2 segments of 8 steps) in about 2 to 3 minutes plus 3 to 5 minutes of startup and model load per batch. Scene A's talking shots at 2 takes are roughly 16 segments: **about 30 to 50 GPU minutes per pass, so about $1.50 to $3.50 on a RunPod Secure H100 SXM, or $1 to $2 on Community Cloud**, plus $4.20/month for the volume. 720p is about 2.5x the tokens and somewhat more than 2.5x the time.

## One-time setup (RunPod)

1. **Image.** Build and push to a private registry the pod can pull from (needs the user's registry credentials; ask first):
   ```sh
   cd workers/longcat-avatar
   podman build -f Containerfile.cuda -t ghcr.io/<owner>/reelwright-longcat-avatar:1-cuda .
   podman push ghcr.io/<owner>/reelwright-longcat-avatar:1-cuda
   ```
   Add the registry credential to RunPod (Settings, Container Registry Auth).
2. **Network volume.** Create a 60 GB network volume in a datacenter that lists the chosen GPU (Storage, New Network Volume). It mounts at `/workspace` in every pod that uses it.
3. **Weights.** Start the cheapest pod in that datacenter with the volume attached (any CPU or small GPU pod; the download is the only work) and fetch exactly the files shyrka has (`weights-manifest.txt`, path and size of each of the 64 files), so the worker's weights fingerprint matches. From LongCat-Video only the text encoder, tokenizer, VAE, scheduler and configs are needed (the base DiT is not); from the Avatar repo everything except the INT8 shards:
   ```sh
   pip install -U "huggingface_hub[cli]"
   hf download meituan-longcat/LongCat-Video --local-dir /workspace/models/LongCat-Video \
     --include config.json --include model_index.json --include "scheduler/*" --include "tokenizer/*" \
     --include "text_encoder/*" --include "vae/*" --include dit/config.json --include "dit/*.index.json"  # one flag per pattern
   hf download meituan-longcat/LongCat-Video-Avatar-1.5 --local-dir /workspace/models/LongCat-Video-Avatar-1.5 --exclude "base_model_int8/*.safetensors"
   cd /workspace/models && find LongCat-Video-Avatar-1.5 LongCat-Video -type f -not -path "*/.cache/*" -printf "%p:%s\n" | LC_ALL=C sort | diff - /path/to/weights-manifest.txt && echo identical
   ```
   Terminate that pod. The worker's `/health` `weights` value should then equal shyrka's (`3d420ed2e9078f8d`).
4. **SSH key.** Add your public key in RunPod (Settings, SSH Public Keys).

## Each batch

1. Create the pod from the image, with the network volume, GPU of choice, and **only TCP 22 exposed** (no HTTP ports). Environment: `MODELS_DIR=/workspace/models`, `WORK_DIR=/workspace/work`. The image starts the worker bound inside the container on 7860; nothing else is published. Note the pod's SSH IP and port from the Connect panel.
2. Tunnel from the machine that runs `reel`:
   ```sh
   ssh -N -L 127.0.0.1:7861:127.0.0.1:7860 -p <ssh-port> root@<pod-ip>
   ```
3. Point reelwright at the tunnel for this run, without editing the project:
   ```sh
   REELWRIGHT_WORKER_LONGCAT=http://127.0.0.1:7861 node src/cli/main.ts adapters --check -C examples/arts   # worker identity
   ```
   (`workers.longcat.url` must be `env:REELWRIGHT_WORKER_LONGCAT` for this; the arts example currently pins the shyrka URL, so either switch it or pass a project copy.) If the identity differs from `adapterOptions.workerIdentity`, the talking shots get new cache keys: that is intended, since a different build produced them.
4. Generate (`reel generate video <scene> --only ...`). Jobs are journalled, so a dropped tunnel only means re-running the same command to resume polling.
5. **Terminate the pod as soon as the batch is done.** Job outputs already downloaded by the adapter are in the local cache; `/workspace/work` keeps worker-side copies on the volume (delete old job dirs to keep the volume small).

## Safety

- The worker has no authentication, so its port must never be public: publish nothing but SSH, bind the tunnel to 127.0.0.1 on your side.
- Set a RunPod spend limit; the default is $80/hour across all resources.
- A forgotten pod is the main cost risk: an H100 SXM left running over a weekend is about $190. Terminate, do not just close the terminal.
