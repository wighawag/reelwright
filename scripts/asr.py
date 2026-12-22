# Whisper large-v3 transcripts, run by `scripts/shyrka asr` inside the LongCat image (which ships the weights).
# Args: <words 0|1> <wav>=<original name>...
import sys

import soundfile as sf
import torch
from transformers import pipeline

words = sys.argv[1] == "1"
p = pipeline("automatic-speech-recognition", model="/models/LongCat-Video-Avatar-1.5/whisper-large-v3", torch_dtype=torch.float16, device="cuda:0")
for arg in sys.argv[2:]:
    wav, name = arg.split("=", 1)
    # Whisper takes 30 s at a time: longer files go through the pipeline's chunked long-form mode.
    long = sf.info(wav).duration > 30
    r = p(wav, generate_kwargs={"language": "en"}, return_timestamps="word" if words else False, **({"chunk_length_s": 30} if long else {}))
    print(f"{name} => {r['text'].strip()}", flush=True)
    if words:
        print("   " + " ".join(f"{c['text'].strip()}@{c['timestamp'][0]:.2f}-{(c['timestamp'][1] or -1):.2f}" for c in r["chunks"]), flush=True)
