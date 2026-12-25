"""
Tier 3 serving — F5-TTS zero-shot voices on Modal (bitsin `selfhosted` provider).

Sibling of serve_modal.py (dots) and serve_chatterbox_modal.py; Firebase routes
by base_model. Unlike those two, F5 needs no fine-tune: `model_path` is the
path to a reference clip (ref.wav) on the tier-3 volume and cloning is
zero-shot. F5 is flow-matching (non-autoregressive): duration is committed up
front, so the early-EOS / truncated-sentence pathologies of the AR backends are
structurally absent. Spike (f5_spike_modal.py, 2026-08-31): byte-for-byte text
of a chatterbox rendition came out 686.0s vs 685.0s, uniform 14.9-15.0
chars/sec, ~3.8x realtime on one A10G, forced-align QA 0.985 median.

Deploy:
    modal deploy serve_f5_modal.py
    # -> use the printed *.modal.run URL as the Firebase MODAL_SYNTH_URL_F5
    #    secret; auth reuses BITSIN_SYNTH_SECRET / MODAL_SHARED_SECRET.
"""

import modal

TIER3 = modal.Volume.from_name("bitsin-tier3")

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install("f5-tts", "soundfile", "fastapi[standard]")
    .env({"HF_HOME": "/vol/models/hf"})
)

app = modal.App("bitsin-tts-serve-f5", image=image)

# Speech on this corpus never runs faster than ~14.5 chars/sec; audio under
# 45% of the implied duration is truncation, not fast delivery. Mirrors the
# client-side floor in batchTts and the chatterbox serve.
MAX_CHARS_PER_SEC = 14.5
MIN_RATIO = 0.45


@app.cls(
    gpu="a10g",
    volumes={"/vol": TIER3},
    secrets=[modal.Secret.from_name("bitsin-tts-secret")],
    scaledown_window=300,
    timeout=60 * 20,
)
class F5Serve:
    @modal.enter()
    def setup(self):
        from f5_tts.api import F5TTS

        self.f5 = F5TTS()
        self._ref_text = {}  # ref path -> transcript (ASR once per container)

    def _ref_transcript(self, ref_path: str) -> str:
        """The ref clip's transcript, cached beside the clip on the volume so
        only the first-ever request pays for ASR."""
        import os

        cached = self._ref_text.get(ref_path)
        if cached is not None:
            return cached
        sidecar = ref_path + ".transcript.txt"
        if os.path.isfile(sidecar):
            with open(sidecar) as f:
                text = f.read().strip()
        else:
            from f5_tts.infer.utils_infer import preprocess_ref_audio_text

            _, text = preprocess_ref_audio_text(ref_path, "")
            try:
                with open(sidecar, "w") as f:
                    f.write(text)
                TIER3.commit()
            except Exception as err:
                print(f"WARN: could not persist ref transcript: {err}")
        self._ref_text[ref_path] = text
        return text

    def _synth_mp3(self, text: str, ref_path: str, seed: int) -> bytes:
        import os
        import subprocess
        import tempfile

        import numpy as np
        import soundfile as sf

        ref_text = self._ref_transcript(ref_path)
        wav, sr, _ = self.f5.infer(
            ref_file=ref_path,
            ref_text=ref_text,
            gen_text=text,
            seed=seed,
            remove_silence=False,
        )
        audio = np.asarray(wav, dtype="float32").squeeze()
        dur = len(audio) / sr
        floor = (len(text) / MAX_CHARS_PER_SEC) * MIN_RATIO
        # Fail loudly rather than return partial audio as success — the exact
        # bug class that shipped truncated "narrated" articles from the
        # chatterbox serve (Aug 2026).
        if dur < floor:
            raise RuntimeError(
                f"truncated synthesis: {dur:.1f}s for {len(text)} chars (floor {floor:.1f}s)"
            )

        with tempfile.TemporaryDirectory() as d:
            wav_path = os.path.join(d, "out.wav")
            sf.write(wav_path, audio, sr)
            return subprocess.run(
                ["ffmpeg", "-nostdin", "-y", "-i", wav_path, "-f", "mp3", "-b:a", "128k", "-"],
                capture_output=True, check=True,
            ).stdout

    @modal.fastapi_endpoint(method="POST", label="bitsin-f5-synth")
    def synth(self, payload: dict):
        import os
        from fastapi import HTTPException
        from fastapi.responses import Response

        if payload.get("secret") != os.environ["BITSIN_SYNTH_SECRET"]:
            raise HTTPException(status_code=401, detail="bad secret")
        base_model = payload.get("base_model")
        if base_model != "f5_tts":
            raise HTTPException(status_code=400,
                                detail=f"this endpoint serves f5_tts, not {base_model}")
        model_path = payload.get("model_path")
        text = (payload.get("text") or "").strip()
        if not model_path or not text:
            raise HTTPException(status_code=400, detail="model_path and text are required")
        if not os.path.isfile(model_path):
            raise HTTPException(status_code=404, detail=f"model_path not found: {model_path}")

        # Deterministic per (voice, text) so retries reproduce rather than reroll.
        seed = (hash(payload.get("voice_id", "")) ^ hash(text)) & 0x7FFFFFFF
        mp3 = self._synth_mp3(text, model_path, seed)
        return Response(content=mp3, media_type="audio/mpeg")
