# Speaker similarity, run by `scripts/shyrka voicesim` inside the LongCat image: WavLM base-plus SV x-vectors,
# cosine similarity of every file against every other. Microsoft's model card gives 0.86 as its same-speaker
# threshold; treat the numbers as relative (compare pairs), not as proof.
# Args: <wav>=<original name>...
import sys

import soundfile as sf
import torch
from transformers import AutoFeatureExtractor, WavLMForXVector

d = "/models/wavlm-base-plus-sv"
fe = AutoFeatureExtractor.from_pretrained(d)
m = WavLMForXVector.from_pretrained(d).eval()
names, embs = [], []
for arg in sys.argv[1:]:
    wav, name = arg.split("=", 1)
    a, sr = sf.read(wav, dtype="float32")
    x = fe(a, sampling_rate=sr, return_tensors="pt")
    with torch.no_grad():
        e = torch.nn.functional.normalize(m(**x).embeddings, dim=-1)[0]
    names.append(name)
    embs.append(e)
for i, n in enumerate(names):
    print(f"[{i}] {n}")
print("     " + " ".join(f"[{j}]  " for j in range(len(names))))
for i in range(len(names)):
    print(f"[{i}]  " + " ".join(f"{float(embs[i] @ embs[j]):.3f}" for j in range(len(names))))
