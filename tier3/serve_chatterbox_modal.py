"""
Tier 3 serving — Chatterbox LoRA fine-tuned voices on Modal (bitsin `selfhosted`
provider, `baseModel: "chatterbox"`). Sibling of serve_modal.py (which serves
dots_tts); Firebase routes to the right endpoint by base_model.

The base Chatterbox (Standard English) is baked into the image; each voice's
`modelPath` is the LoRA adapter dir produced by train_modal.py::train_chatterbox
(`/vol/users/{uid}/{voiceId}/chatterbox_out/new_lang_adapter`). Chatterbox is
prompt-conditioned, so we also load the reference clip the trainer stashed at
`{voiceRoot}/data/wavs/ref.wav`. Output is mp3; warm containers cache the loaded
adapter per model_path and `scaledown_window` idles the GPU to zero.

Deploy:
    modal deploy tier3/serve_chatterbox_modal.py
    # -> use the printed URL as Firebase MODAL_SYNTH_URL_CHATTERBOX;
    #    auth reuses bitsin-tts-secret (== MODAL_SHARED_SECRET).
"""

import modal

TIER3 = modal.Volume.from_name("bitsin-tier3")
CBFT_DIR = "/root/cbft"
REPO = "https://github.com/gokhaneraslan/chatterbox-finetuning.git"

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git")
    .run_commands(
        f"git clone --depth 1 {REPO} {CBFT_DIR}",
        f"cd {CBFT_DIR} && pip install -r requirements.txt",
        f"cd {CBFT_DIR} && python setup.py",  # bake base Chatterbox into the image
        "pip install 'fastapi[standard]' soundfile",
    )
)

app = modal.App("bitsin-tts-serve-chatterbox", image=image)

# Abbreviations whose trailing "." is not a sentence end (would otherwise produce
# micro-fragments like "Mr." that crash Chatterbox's alignment analyzer with
# "max(): Expected reduction dim 1 to have non-zero size").
_ABBREV = __import__("re").compile(
    r"(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Rev|Hon|Capt|Sgt|Lt|Col|Gen|vs|etc|al"
    r"|No|Vol|Fig|Inc|Ltd|Co|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)"
    r"|[A-Za-z]\.[A-Za-z]|\b[A-Z])\.$"
)


def _split_sentences(text: str, min_len: int = 24):
    """Sentence-chunk for synthesis, merging tiny fragments and abbreviation
    breaks so no chunk is too short for the model (mirrors bitsin's pacing)."""
    import re

    raw = re.split(r"(?<=[.?!])\s+", text.strip())
    out, buf = [], ""
    for piece in raw:
        piece = piece.strip()
        if not piece:
            continue
        buf = f"{buf} {piece}".strip() if buf else piece
        if len(buf) < min_len or _ABBREV.search(buf):
            continue  # keep accumulating: too short, or a false (abbrev) break
        out.append(buf)
        buf = ""
    if buf:
        if out and len(buf) < min_len:
            out[-1] = f"{out[-1]} {buf}"
        else:
            out.append(buf)
    return out or [text.strip()]


def _patched_asa_step(self, logits, next_token=None):
    """Drop-in for AlignmentStreamAnalyzer.step with a corrected token-repetition
    guard. The upstream fork fires `token_repetition` when merely the last *2*
    tokens are equal and *before* alignment completes (the `self.complete` guard
    is commented out), so two normal consecutive identical audio tokens early in
    an utterance force an immediate EOS — truncating whole sentences to <0.2s.
    We require 3-in-a-row AND completion, restoring the intended "excessive
    repetition" semantics. Everything else mirrors upstream verbatim.
    """
    import torch

    aligned_attn = torch.stack(self.last_aligned_attns).mean(dim=0)
    i, j = self.text_tokens_slice
    if self.curr_frame_pos == 0:
        A_chunk = aligned_attn[j:, i:j].clone().cpu()
    else:
        A_chunk = aligned_attn[:, i:j].clone().cpu()
    A_chunk[:, self.curr_frame_pos + 1:] = 0
    self.alignment = torch.cat((self.alignment, A_chunk), dim=0)
    A = self.alignment
    T, S = A.shape

    cur_text_posn = A_chunk[-1].argmax()
    discontinuity = not (-4 < cur_text_posn - self.text_position < 7)
    if not discontinuity:
        self.text_position = cur_text_posn

    false_start = (not self.started) and (A[-2:, -2:].max() > 0.1 or A[:, :4].max() < 0.5)
    self.started = not false_start
    if self.started and self.started_at is None:
        self.started_at = T

    self.complete = self.complete or self.text_position >= S - 3
    if self.complete and self.completed_at is None:
        self.completed_at = T

    long_tail = self.complete and (A[self.completed_at:, -3:].sum(dim=0).max() >= 5)
    alignment_repetition = self.complete and (A[self.completed_at:, :-5].max(dim=1).values.sum() > 5)

    if next_token is not None:
        if isinstance(next_token, torch.Tensor):
            token_id = next_token.item() if next_token.numel() == 1 else next_token.view(-1)[0].item()
        else:
            token_id = next_token
        self.generated_tokens.append(token_id)
        if len(self.generated_tokens) > 8:
            self.generated_tokens = self.generated_tokens[-8:]

    # Corrected: 3 identical in a row AND only once alignment is complete.
    token_repetition = (
        self.complete
        and len(self.generated_tokens) >= 3
        and len(set(self.generated_tokens[-3:])) == 1
    )

    if cur_text_posn < S - 3 and S > 5:
        logits[..., self.eos_idx] = -2 ** 15

    if long_tail or alignment_repetition or token_repetition:
        import logging
        logging.getLogger(__name__).warning(
            f"forcing EOS, {long_tail=}, {alignment_repetition=}, {token_repetition=}")
        logits = -(2 ** 15) * torch.ones_like(logits)
        logits[..., self.eos_idx] = 2 ** 15

    self.curr_frame_pos += 1
    return logits


# One request per container: a full 4,000-char chunk is ~30 sentences of
# serial ~12s generations, and two of those interleaving on a 24GB A10G is
# exactly the overload that produced silent partial output (the Aug 2026 stub
# renditions). Parallel chunk requests fan out to separate containers instead.
# timeout covers one full chunk with margin (~6-7 min alone).
@app.cls(
    gpu="a10g",
    volumes={"/vol": TIER3},
    secrets=[modal.Secret.from_name("bitsin-tts-secret")],
    scaledown_window=300,
    timeout=60 * 20,
)
class ChatterboxServe:
    @modal.enter()
    def setup(self):
        import sys

        sys.path.insert(0, CBFT_DIR)
        self._cache = {}  # adapter_path -> (model, ref_path) warm reuse across chunks

        # Relax the over-aggressive token-repetition forced-EOS that truncates
        # whole sentences (see _patched_asa_step). One place, all instances.
        from src.chatterbox_.models.t3.inference.alignment_stream_analyzer import (
            AlignmentStreamAnalyzer,
        )

        if not getattr(AlignmentStreamAnalyzer, "_bitsin_patched", False):
            AlignmentStreamAnalyzer.step = _patched_asa_step
            AlignmentStreamAnalyzer._bitsin_patched = True

    def _model(self, adapter_path: str):
        import os

        cached = self._cache.get(adapter_path)
        if cached is not None:
            return cached

        import torch  # noqa: F401

        # One resident model: a second full ChatterboxTTS (T3+s3gen+ve) does
        # not fit alongside the first on a 24GB card. Evict before loading.
        if self._cache:
            self._cache.clear()
            torch.cuda.empty_cache()
        from peft import PeftModel
        from src.chatterbox_.tts import ChatterboxTTS
        from src.chatterbox_.models.t3.t3 import T3
        from src.model import resize_and_load_t3_weights
        from src.config import TrainConfig

        os.chdir(CBFT_DIR)
        new_vocab = TrainConfig().new_vocab_size  # 2454 (standard grapheme tokenizer)
        device = "cuda"

        # Rebuild T3 with the resized text vocab the adapter trained against
        # (everything on CPU first, then move), mirroring the toolkit's loader.
        tmp = ChatterboxTTS.from_local("./pretrained_models", device="cpu")
        base_state = tmp.t3.state_dict()
        cfg = tmp.t3.hp
        cfg.text_tokens_dict_size = new_vocab
        if hasattr(cfg, "use_cache"):
            cfg.use_cache = False
        new_t3 = T3(hp=cfg)
        new_t3 = resize_and_load_t3_weights(new_t3, base_state)
        del tmp, base_state

        model = ChatterboxTTS.from_local("./pretrained_models", device="cpu")
        model.t3 = new_t3
        model.t3 = PeftModel.from_pretrained(model.t3, adapter_path, is_trainable=False)
        model.t3.to(device).eval()
        model.s3gen.to(device).eval()
        model.ve.to(device).eval()
        model.device = device

        # Chatterbox is prompt-conditioned. Prefer a self-contained ref.wav inside
        # the adapter dir; fall back to the self-serve {voiceRoot}/data/wavs/ref.wav.
        voice_root = os.path.dirname(os.path.dirname(adapter_path))
        candidates = [
            os.path.join(adapter_path, "ref.wav"),
            os.path.join(voice_root, "data", "wavs", "ref.wav"),
        ]
        ref_path = next((c for c in candidates if os.path.isfile(c)), "")
        if not ref_path:
            raise RuntimeError(f"missing reference clip; looked in {candidates}")

        self._cache[adapter_path] = (model, ref_path)
        return self._cache[adapter_path]

    def _gen_sentence(self, model, sentence: str, ref_path: str):
        """Generate one sentence, retrying Chatterbox's stochastic early-EOS.

        Chatterbox intermittently emits EOS after a few words, truncating a whole
        sentence to <1s (e.g. a 4-sentence passage collapsing to "Thank you.").
        Generation is sampled (temperature), so a retry usually recovers. We
        accept the first attempt that clears a length floor scaled to the word
        count, else keep the longest of N tries.
        """
        import numpy as np

        nwords = max(1, len(sentence.split()))
        # ~0.18s/word is well under natural pace (~0.34s/word); anything shorter
        # is a truncation, not just brisk delivery.
        floor_sec = max(0.45, 0.18 * nwords)
        best = None
        for attempt in range(4):
            try:
                wav = model.generate(sentence, audio_prompt_path=ref_path,
                                     temperature=0.6, repetition_penalty=1.2)
            except Exception as e:
                # Chatterbox's alignment analyzer occasionally fails on a
                # degenerate fragment. Don't 500; try again / skip.
                print(f"WARN: generate failed (attempt {attempt}) for {sentence[:60]!r}: {e}")
                continue
            if isinstance(wav, tuple):
                wav = wav[0]
            arr = wav.squeeze().detach().cpu().numpy().astype("float32")
            dur = len(arr) / model.sr
            if best is None or len(arr) > len(best):
                best = arr
            if dur >= floor_sec:
                return arr
            print(f"WARN: short synth {dur:.2f}s < floor {floor_sec:.2f}s "
                  f"({nwords}w, attempt {attempt}); retrying: {sentence[:60]!r}")
        return best

    def _synth_mp3(self, text: str, adapter_path: str) -> bytes:
        import os
        import re
        import subprocess
        import tempfile
        import numpy as np
        import soundfile as sf

        model, ref_path = self._model(adapter_path)
        sentences = _split_sentences(text)
        pause = np.zeros(int(0.28 * model.sr), dtype=np.float32)
        parts = []
        skipped = 0
        for s in sentences:
            arr = self._gen_sentence(model, s, ref_path)
            if arr is None:
                skipped += 1
                continue
            parts.append(arr)
            parts.append(pause)

        # Never return partial audio as success — that is exactly how truncated
        # "narrated" articles shipped (Aug 2026 stubs). Every sentence failing
        # means this container's CUDA state is likely poisoned: die so the next
        # request lands on a fresh container instead of failing here forever.
        if not parts:
            print(f"FATAL: all {len(sentences)} sentences failed to generate; recycling container")
            os._exit(1)
        audio = np.concatenate(parts)
        dur = len(audio) / model.sr
        # Floor mirrors the client's: speech never exceeds ~14.5 chars/sec, so
        # under 45% of that implied duration is truncation, not fast delivery.
        floor = (len(text) / 14.5) * 0.45
        # One skipped sentence is tolerated (a degenerate fragment can be
        # legitimately unspeakable and would otherwise permafail the chunk);
        # more than that, or a short total, is a truncated chunk.
        if skipped > 1 or dur < floor:
            raise RuntimeError(
                f"partial synthesis: {skipped}/{len(sentences)} sentences failed, "
                f"{dur:.1f}s audio for {len(text)} chars (floor {floor:.1f}s)"
            )
        if skipped:
            print(f"WARN: 1/{len(sentences)} sentences skipped; duration floor passed ({dur:.1f}s)")

        with tempfile.TemporaryDirectory() as d:
            wav_path = os.path.join(d, "out.wav")
            sf.write(wav_path, audio, model.sr)
            return subprocess.run(
                ["ffmpeg", "-nostdin", "-y", "-i", wav_path, "-f", "mp3", "-b:a", "128k", "-"],
                capture_output=True, check=True,
            ).stdout

    @modal.fastapi_endpoint(method="POST", label="bitsin-cb-synth")
    def synth(self, payload: dict):
        import os
        from fastapi import HTTPException
        from fastapi.responses import Response

        if payload.get("secret") != os.environ["BITSIN_SYNTH_SECRET"]:
            raise HTTPException(status_code=401, detail="bad secret")

        base_model = payload.get("base_model")
        if base_model != "chatterbox":
            raise HTTPException(status_code=400,
                                detail=f"this endpoint serves chatterbox, not {base_model}")
        model_path = payload.get("model_path")
        text = (payload.get("text") or "").strip()
        if not model_path or not text:
            raise HTTPException(status_code=400, detail="model_path and text are required")
        if not os.path.isdir(model_path):
            raise HTTPException(status_code=404, detail=f"model_path not found: {model_path}")

        mp3 = self._synth_mp3(text, model_path)
        return Response(content=mp3, media_type="audio/mpeg")
