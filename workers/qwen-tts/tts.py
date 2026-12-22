"""One Qwen3-TTS job: reads /job/job.json, writes the wav it names. Two modes:

design: VoiceDesign model speaks `text` in a voice made from the natural-language `instruct`
        (used once per character to make a reference clip).
clone:  Base model speaks `text` in the voice of `ref_audio` (with its transcript `ref_text`),
        so every line of a character has the same voice. This is Qwen's recommended
        workflow for a consistent designed voice.
"""
import json, sys, time
from pathlib import Path

import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel

job = Path(sys.argv[1] if len(sys.argv) > 1 else "/job")
spec = json.loads((job / "job.json").read_text())
models = Path("/models")
t0 = time.time()
torch.manual_seed(int(spec["seed"]))
name = {"design": "Qwen3-TTS-12Hz-1.7B-VoiceDesign", "clone": "Qwen3-TTS-12Hz-1.7B-Base"}[spec["mode"]]
model = Qwen3TTSModel.from_pretrained(str(models / name), device_map="cuda:0", dtype=torch.bfloat16, attn_implementation="sdpa")
print(f"loaded {name} in {time.time() - t0:.1f}s", flush=True)
kw = dict(text=spec["text"], language=spec.get("language", "English"))
if spec["mode"] == "design":
    wavs, sr = model.generate_voice_design(instruct=spec["instruct"], **kw)
else:
    wavs, sr = model.generate_voice_clone(ref_audio=str(job / spec["ref_audio"]), ref_text=spec["ref_text"], **kw)
sf.write(str(job / spec["out"]), wavs[0], sr)
print(json.dumps({"ok": True, "model": name, "sr": sr, "seconds": len(wavs[0]) / sr, "elapsed": time.time() - t0}), flush=True)
