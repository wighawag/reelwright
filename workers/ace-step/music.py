"""One ACE-Step 1.5 job: reads /job/job.json {caption, duration, seed, thinking, steps, out}, writes the audio it names."""
import json, shutil, sys, time
from pathlib import Path

job = Path(sys.argv[1] if len(sys.argv) > 1 else "/job")
spec = json.loads((job / "job.json").read_text())
root = Path("/opt/ACE-Step-1.5")
t0 = time.time()

from acestep.handler import AceStepHandler
from acestep.inference import GenerationConfig, GenerationParams, generate_music
from acestep.llm_inference import LLMHandler

dit = AceStepHandler()
status, ok = dit.initialize_service(project_root=str(root), config_path=spec.get("dit", "acestep-v15-turbo"), device="cuda")
if not ok:
    print(json.dumps({"ok": False, "error": f"DiT init failed: {status}"}), flush=True)
    sys.exit(1)
llm = LLMHandler()
if spec.get("thinking", True):
    status, ok = llm.initialize(checkpoint_dir=str(root / "checkpoints"), lm_model_path=spec.get("lm", "acestep-5Hz-lm-1.7B"), backend="pt", device="cuda")
    if not ok:
        print(json.dumps({"ok": False, "error": f"LM init failed: {status}"}), flush=True)
        sys.exit(1)
print(f"loaded in {time.time() - t0:.1f}s", flush=True)

params = GenerationParams(
    caption=spec["caption"],
    lyrics="[Instrumental]",
    instrumental=True,
    duration=float(spec["duration"]),
    seed=int(spec["seed"]),
    inference_steps=int(spec.get("steps", 8)),
    thinking=bool(spec.get("thinking", True)),
)
config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[int(spec["seed"])], audio_format="wav")
out_dir = job / "gen"
res = generate_music(dit, llm, params, config, save_dir=str(out_dir))
if not res.success:
    print(json.dumps({"ok": False, "error": res.error}), flush=True)
    sys.exit(1)
shutil.copy(res.audios[0]["path"], job / spec["out"])
meta = {k: res.audios[0].get(k) for k in ("key", "bpm") if k in res.audios[0]}
print(json.dumps({"ok": True, "elapsed": time.time() - t0, **meta}, default=str), flush=True)
