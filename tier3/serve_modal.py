"""
Tier 3 serving — dots.tts fine-tuned voices on Modal (bitsin `selfhosted` provider).

A persistent, shared-secret HTTP endpoint that bitsin's `synthVoiceSkinChunk`
calls for `baseModel: "dots_tts"` voices. The base model for each voice is the
self-contained fine-tuned dir on the `bitsin-tier3` volume (skin.modelPath);
output is mp3, matching every other voice-skin provider. Containers keep loaded
models warm (cached by model_path) and `scaledown_window` idles the GPU to zero
between articles, so cost is pay-per-use.

Deploy:
    modal secret create bitsin-tts-secret BITSIN_SYNTH_SECRET=<random-string>
    modal deploy serve_modal.py
    # -> use the printed *.modal.run URL as the Firebase MODAL_SYNTH_URL secret,
    #    and the same BITSIN_SYNTH_SECRET as MODAL_SHARED_SECRET.

Chatterbox voices are served by a sibling endpoint (separate image) wired in
alongside the M2 training plane; Firebase routes by base_model.
"""

import modal

TIER3 = modal.Volume.from_name("bitsin-tier3")
REPO = "https://github.com/rednote-hilab/dots.tts.git"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git")
    .run_commands(
        f"git clone --depth 1 {REPO} /root/dots",
        "cd /root/dots && pip install -e . -c constraints/recommended.txt",
        "pip install 'fastapi[standard]' soundfile",
    )
    .env({"HF_HOME": "/vol/models/hf"})
)

app = modal.App("bitsin-tts-serve-dots", image=image)

# dots' EOS head stops generation when P(eos) > eos_threshold (upstream default
# 0.8, not exposed via the public generate() API). At 0.8 the fine-tuned voices
# over-run the sentence and re-vocalize the final word ("...nonsense nonsense"),
# i.e. audible end-of-utterance repetition. Lowering it makes EOS fire promptly
# and removes the doubled tail. Tunable; verified via ASR (no duplicated trailing
# word) + duration plausibility (no truncation).
DOTS_EOS_THRESHOLD = 0.6

# Abbreviations whose trailing "." is not a sentence end (avoids micro-fragments
# and keeps pacing natural; mirrors serve_chatterbox_modal.py).
_ABBREV = __import__("re").compile(
    r"(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Rev|Hon|Capt|Sgt|Lt|Col|Gen|vs|etc|al"
    r"|No|Vol|Fig|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)"
    r"|[A-Za-z]\.[A-Za-z]|\b[A-Z])\.$"
)


def _split_sentences(text: str, min_len: int = 24):
    import re

    raw = re.split(r"(?<=[.?!])\s+", text.strip())
    out, buf = [], ""
    for piece in raw:
        piece = piece.strip()
        if not piece:
            continue
        buf = f"{buf} {piece}".strip() if buf else piece
        if len(buf) < min_len or _ABBREV.search(buf):
            continue
        out.append(buf)
        buf = ""
    if buf:
        if out and len(buf) < min_len:
            out[-1] = f"{out[-1]} {buf}"
        else:
            out.append(buf)
    return out or [text.strip()]


@app.cls(
    gpu="a100-40gb",
    volumes={"/vol": TIER3},
    secrets=[modal.Secret.from_name("bitsin-tts-secret")],
    scaledown_window=300,
    timeout=60 * 10,
)
@modal.concurrent(max_inputs=2)
class DotsServe:
    @modal.enter()
    def setup(self):
        self._cache = {}  # model_path -> DotsTtsRuntime (warm reuse across chunks)
        # Patch the EOS gate to use our threshold instead of the hardcoded 0.8,
        # killing the end-of-utterance word repetition. One place, all instances.
        from dots_tts.models.dots_tts.model import DotsTtsModel

        if not getattr(DotsTtsModel, "_bitsin_eos_patched", False):
            _orig_stop = DotsTtsModel._should_stop_after_current_audio

            def _stop(self, state, *, eos_threshold):
                thr = getattr(self, "_bitsin_eos", DOTS_EOS_THRESHOLD)
                return _orig_stop(self, state, eos_threshold=thr)

            DotsTtsModel._should_stop_after_current_audio = _stop
            DotsTtsModel._bitsin_eos_patched = True

    def _runtime(self, model_path: str):
        from dots_tts.runtime import DotsTtsRuntime

        rt = self._cache.get(model_path)
        if rt is None:
            rt = DotsTtsRuntime.from_pretrained(model_path, precision="bfloat16", optimize=False)
            self._cache[model_path] = rt
        return rt

    def _synth_mp3(self, text: str, model_path: str, num_steps: int,
                   eos_threshold: float = DOTS_EOS_THRESHOLD) -> bytes:
        import os
        import re
        import subprocess
        import tempfile
        import numpy as np
        import soundfile as sf

        rt = self._runtime(model_path)
        rt.model._bitsin_eos = float(eos_threshold)  # consumed by the patched EOS gate
        # Sentence-chunk + concat with short pauses (mirrors bitsin's tts.ts).
        sentences = _split_sentences(text)
        sr = None
        parts = []
        for s in sentences:
            res = rt.generate(text=s, num_steps=num_steps, guidance_scale=1.2,
                              normalize_text=True)
            sr = int(res["sample_rate"])
            arr = res["audio"].float().cpu().squeeze().numpy().astype("float32")
            parts.append(arr)
            parts.append(np.zeros(int(0.28 * sr), dtype="float32"))
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype="float32")

        with tempfile.TemporaryDirectory() as d:
            wav = os.path.join(d, "out.wav")
            sf.write(wav, audio, sr)
            return subprocess.run(
                ["ffmpeg", "-nostdin", "-y", "-i", wav, "-f", "mp3", "-b:a", "128k", "-"],
                capture_output=True, check=True,
            ).stdout

    @modal.fastapi_endpoint(method="POST", label="bitsin-dots-synth")
    def synth(self, payload: dict):
        import os
        from fastapi import HTTPException
        from fastapi.responses import Response

        # Shared-secret auth, carried in the JSON body (avoids fastapi type imports
        # at module load, which the local Modal CLI can't satisfy).
        if payload.get("secret") != os.environ["BITSIN_SYNTH_SECRET"]:
            raise HTTPException(status_code=401, detail="bad secret")

        base_model = payload.get("base_model")
        if base_model != "dots_tts":
            raise HTTPException(status_code=400, detail=f"this endpoint serves dots_tts, not {base_model}")
        model_path = payload.get("model_path")
        text = (payload.get("text") or "").strip()
        if not model_path or not text:
            raise HTTPException(status_code=400, detail="model_path and text are required")
        if not os.path.isdir(model_path):
            raise HTTPException(status_code=404, detail=f"model_path not found: {model_path}")

        mp3 = self._synth_mp3(text, model_path, int(payload.get("num_steps", 16)),
                              float(payload.get("eos_threshold", DOTS_EOS_THRESHOLD)))
        return Response(content=mp3, media_type="audio/mpeg")
