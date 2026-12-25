"""
Forced alignment for bitsin narration — replaces the STT-then-fuzzy-match path.

`ttsSync.generateWordTimestamps` currently transcribes the *generated* audio with
Google STT and then greedily matches the transcript back onto the article text.
That discards the strongest constraint available: we already know exactly what
was spoken. Measured on the live corpus, the greedy matcher holds up under ~15
min of audio and then collapses (median coverage 22% for 25min+ renditions),
because every desync makes its cursor jump forward and silently drop the words
it skipped.

Forced alignment is constrained by the known text, so it cannot skip runs. This
endpoint takes the article text plus the rendered audio and returns a timestamp
for (essentially) every word.

Two modes:

  spans   Exact. `batchTts` synthesizes one buffer per text chunk and
          concatenates them at a constant bitrate, so each chunk's byte offset
          converts directly to a time offset. Given those spans, each chunk is
          aligned independently inside its own known audio window — small,
          bounded, and exact.

  window  Backfill. Existing audio predates span recording, so we walk the file
          in windows, deliberately under-filling each with text and appending a
          star token to absorb the leftover audio. Every word we accept is
          inside a window that had more audio than text, and each window
          re-anchors on the previous one's end, so drift cannot accumulate.

The wav2vec2 emission is computed once over the whole file in chunks and then
sliced per window, so a 45-minute article costs one linear forward pass rather
than one pass per window.

Deploy:
    modal deploy align_modal.py
    # -> use the printed *.modal.run URL as the Firebase MODAL_ALIGN_URL secret;
    #    auth reuses the existing MODAL_SHARED_SECRET / bitsin-tts-secret.
"""

import modal

TIER3 = modal.Volume.from_name("bitsin-tier3")

image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install(
        "torch==2.5.1",
        "torchaudio==2.5.1",
        "numpy<2",
        "requests",
        "fastapi[standard]",
    )
    .env({"TORCH_HOME": "/vol/models/torch"})
)

app = modal.App("bitsin-align", image=image)

SAMPLE_RATE = 16000
# wav2vec2 stride: one emission frame per 320 input samples => 50 fps at 16 kHz.
FRAMES_PER_SEC = SAMPLE_RATE / 320.0
# Seconds of audio per forward pass. Bounded so peak activation memory stays flat
# regardless of article length; 1s of overlap is trimmed to avoid edge effects.
FORWARD_CHUNK_SEC = 60.0
FORWARD_OVERLAP_SEC = 1.0
# Window mode: audio per window, and how much of the estimated text to actually
# supply. Under-filling is deliberate — see module docstring.
WINDOW_SEC = 40.0
WINDOW_FILL = 0.75


def _norm_word(w: str, charset: frozenset) -> str:
    """Lowercase and drop anything outside the model's character set.

    NFKD first: PDF-derived text carries typographic ligatures (U+FB01 "ﬁ" in
    "ﬁle", "certiﬁcation"), which are single codepoints outside the charset and
    would otherwise be silently deleted -- turning "file" into "le" and
    guaranteeing a mismatch against audio that says the word correctly.
    """
    import unicodedata

    w = unicodedata.normalize("NFKD", w.lower().replace("’", "'"))
    return "".join(c for c in w if c in charset)


def _tokenize(text: str, charset: frozenset):
    """Words of `text` as (normalized, char_start, char_end), skipping any that
    normalize away entirely (pure punctuation, bare numerals, emoji)."""
    import re

    out = []
    for m in re.finditer(r"\S+", text):
        n = _norm_word(m.group(0), charset)
        if n:
            out.append((n, m.start(), m.end()))
    return out


def _unflatten(items, lengths):
    out, i = [], 0
    for n in lengths:
        out.append(items[i : i + n])
        i += n
    return out


@app.cls(
    gpu="t4",
    volumes={"/vol": TIER3},
    secrets=[modal.Secret.from_name("bitsin-tts-secret")],
    scaledown_window=300,
    timeout=60 * 20,
)
class Aligner:
    @modal.enter()
    def setup(self):
        import time

        t0 = time.perf_counter()
        import torch
        import torchaudio

        self.torch = torch
        self.bundle = torchaudio.pipelines.MMS_FA
        # MMS_FA's model already carries the <star> feature dimension and its
        # dict already maps "*" -- do not append either by hand.
        self.model = self.bundle.get_model().cuda().eval()
        self.dict = dict(self.bundle.get_dict())
        self.star_id = self.dict["*"]
        # "-" is the CTC blank at index 0, not a usable character.
        self.charset = frozenset(k for k in self.dict if len(k) == 1 and k not in ("*", "-"))
        self.load_sec = time.perf_counter() - t0
        print(f"align: dict={len(self.dict)} star={self.star_id} "
              f"charset={''.join(sorted(self.charset))}")

    # ---------- audio ----------

    def _load_audio(self, audio_url: str = None, audio_b64: str = None,
                    audio_headers: dict = None):
        import base64
        import subprocess
        import numpy as np
        import requests

        if audio_b64:
            raw = base64.b64decode(audio_b64)
        else:
            r = requests.get(audio_url, timeout=300, headers=audio_headers or {})
            r.raise_for_status()
            raw = r.content
        # Decode whatever container/codec arrives into 16 kHz mono float32.
        p = subprocess.run(
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0",
             "-ar", str(SAMPLE_RATE), "-ac", "1", "-f", "f32le", "pipe:1"],
            input=raw, capture_output=True, check=True,
        )
        return np.frombuffer(p.stdout, dtype="<f4").copy(), len(raw)

    # ---------- emission ----------

    def _emission(self, wav):
        """Log-probs for the whole file, (T, C) on GPU. Computed in fixed-size
        chunks so peak memory is independent of article length."""
        torch = self.torch
        step = int((FORWARD_CHUNK_SEC - FORWARD_OVERLAP_SEC) * SAMPLE_RATE)
        chunk = int(FORWARD_CHUNK_SEC * SAMPLE_RATE)
        trim = int((FORWARD_OVERLAP_SEC / 2) * FRAMES_PER_SEC)
        parts = []
        with torch.inference_mode():
            for start in range(0, len(wav), step):
                seg = wav[start : start + chunk]
                if len(seg) < 400:  # shorter than the receptive field
                    break
                t = torch.from_numpy(seg).unsqueeze(0).cuda()
                em, _ = self.model(t)
                em = em[0]
                # Trim the overlap from interior chunk edges only.
                lo = trim if start > 0 else 0
                hi = em.size(0) - trim if start + chunk < len(wav) else em.size(0)
                parts.append(em[lo:hi])
        return torch.cat(parts, dim=0)

    # ---------- alignment ----------

    def _align_slice(self, emission, words):
        """Force-align `words` (list of normalized strings) against `emission`
        (T, C). Returns [(start_frame, end_frame, score)] per input word, or
        None if the slice cannot hold the tokens.

        The word list is wrapped in stars at BOTH ends. Forced alignment cannot
        skip text, so without a leading star any audio at the head of the slice
        that isn't in `words` -- TTS lead-in, or spill from a previous window's
        mis-anchor -- drags the first word earlier than it belongs, and the
        error compounds across windows. A trailing star does the same for the
        tail. Both are discarded before returning.
        """
        import torchaudio.functional as F

        torch = self.torch
        padded = ["*"] + list(words) + ["*"]
        tokens = [[self.dict[c] for c in w] for w in padded]
        flat = [t for ts in tokens for t in ts]
        if not flat or len(flat) > emission.size(0):
            return None
        targets = torch.tensor([flat], dtype=torch.int32, device=emission.device)
        aligned, scores = F.forced_align(emission.unsqueeze(0), targets, blank=0)
        spans = F.merge_tokens(aligned[0], scores[0].exp(), blank=0)
        per_word = _unflatten(spans, [len(t) for t in tokens])
        out = []
        for w, sp in zip(padded[1:-1], per_word[1:-1]):  # drop the wrapping stars
            if not sp:
                out.append(None)
                continue
            total = sum(len(s) for s in sp) or 1
            out.append((
                sp[0].start,
                sp[-1].end,
                sum(s.score * len(s) for s in sp) / total,
            ))
        return out

    def _align_spans(self, emission, toks, spans, text):
        """Exact mode: each chunk's text aligned inside its own audio window."""
        results = []
        for sp in spans:
            f0 = int(sp["t_start"] * FRAMES_PER_SEC)
            f1 = min(emission.size(0), int(round(sp["t_end"] * FRAMES_PER_SEC)))
            if f1 - f0 < 2:
                continue
            sel = [t for t in toks if sp["char_start"] <= t[1] < sp["char_end"]]
            if not sel:
                continue
            got = self._align_slice(emission[f0:f1], [t[0] for t in sel])
            if got is None:
                continue
            for (norm, cs, ce), r in zip(sel, got):
                if r is None:
                    continue
                results.append({
                    "word": text[cs:ce], "charStart": cs, "charEnd": ce,
                    "start": (f0 + r[0]) / FRAMES_PER_SEC,
                    "end": (f0 + r[1]) / FRAMES_PER_SEC,
                    "score": round(float(r[2]), 4),
                })
        return results

    def _align_windows(self, emission, toks, text):
        """Backfill mode: walk the file, under-filling each window with text and
        letting a trailing star absorb the surplus audio. Each window re-anchors
        on the last word the previous one placed, so drift cannot accumulate."""
        total_frames = emission.size(0)
        win_frames = int(WINDOW_SEC * FRAMES_PER_SEC)
        words_per_frame = len(toks) / max(1.0, float(total_frames))
        results = []
        cursor, f0, stalls = 0, 0, 0
        while cursor < len(toks) and f0 < total_frames and stalls < 3:
            f1 = min(total_frames, f0 + win_frames)
            take = max(1, int((f1 - f0) * words_per_frame * WINDOW_FILL))
            sel = toks[cursor : cursor + take]
            got = self._align_slice(emission[f0:f1], [t[0] for t in sel])
            if got is None:
                # Window too short for the tokens; give it more audio.
                f1 = min(total_frames, f0 + win_frames * 2)
                got = self._align_slice(emission[f0:f1], [t[0] for t in sel])
            placed = 0
            last_end = 0
            last_idx = -1
            if got:
                for i, ((norm, cs, ce), r) in enumerate(zip(sel, got[: len(sel)])):
                    if r is None:
                        continue
                    results.append({
                        "word": text[cs:ce], "charStart": cs, "charEnd": ce,
                        "start": (f0 + r[0]) / FRAMES_PER_SEC,
                        "end": (f0 + r[1]) / FRAMES_PER_SEC,
                        "score": round(float(r[2]), 4),
                    })
                    placed += 1
                    last_idx = i
                    last_end = max(last_end, r[1])
            if placed == 0:
                # Nothing landed — skip this window's worth of audio and text so
                # a pathological stretch cannot wedge the walk.
                stalls += 1
                f0 += win_frames
                cursor += take
                continue
            stalls = 0
            # Advance past the last word actually placed, not the count placed,
            # so a gap in the middle of a window cannot desync the cursor.
            cursor += last_idx + 1
            f0 += max(last_end, 1)
        return results

    # ---------- entry points ----------

    def _run(self, payload: dict) -> dict:
        import time

        t0 = time.perf_counter()
        wav, nbytes = self._load_audio(
            payload.get("audio_url"), payload.get("audio_b64"),
            payload.get("audio_headers"),
        )
        t_load = time.perf_counter() - t0
        duration = len(wav) / SAMPLE_RATE

        text = payload["text"]
        toks = _tokenize(text, self.charset)

        t1 = time.perf_counter()
        emission = self._emission(wav)
        self.torch.cuda.synchronize()
        t_emit = time.perf_counter() - t1

        t2 = time.perf_counter()
        spans = payload.get("spans")
        mode = "spans" if spans else "window"
        if spans:
            words = self._align_spans(emission, toks, spans, text)
        else:
            words = self._align_windows(emission, toks, text)
        self.torch.cuda.synchronize()
        t_align = time.perf_counter() - t2

        words.sort(key=lambda w: (w["start"], w["charStart"]))
        wall = time.perf_counter() - t0
        return {
            "words": words,
            "stats": {
                "mode": mode,
                "audioSec": round(duration, 1),
                "audioBytes": nbytes,
                "textWords": len(toks),
                "alignedWords": len(words),
                "coverage": round(len(words) / max(1, len(toks)) * 100, 1),
                "downloadSec": round(t_load, 2),
                "emissionSec": round(t_emit, 2),
                "alignSec": round(t_align, 2),
                "gpuSec": round(t_emit + t_align, 2),
                "wallSec": round(wall, 2),
                "rtfGpu": round(duration / max(0.001, t_emit + t_align), 1),
                "modelLoadSec": round(self.load_sec, 2),
            },
        }

    @modal.method()
    def align(self, payload: dict) -> dict:
        return self._run(payload)

    @modal.fastapi_endpoint(method="POST", label="bitsin-align")
    def endpoint(self, payload: dict):
        import os
        from fastapi import HTTPException

        if payload.get("secret") != os.environ["BITSIN_SYNTH_SECRET"]:
            raise HTTPException(status_code=401, detail="bad secret")
        if not payload.get("text"):
            raise HTTPException(status_code=400, detail="text is required")
        if not payload.get("audio_url") and not payload.get("audio_b64"):
            raise HTTPException(status_code=400, detail="audio_url or audio_b64 is required")
        return self._run(payload)


@app.local_entrypoint()
def main(audio_url: str, text_file: str):
    """Measurement harness: modal run align_modal.py --audio-url URL --text-file F"""
    import json

    with open(text_file) as f:
        text = f.read()
    res = Aligner().align.remote({"audio_url": audio_url, "text": text})
    print(json.dumps(res["stats"], indent=2))
    print(f"first 5: {json.dumps(res['words'][:5], indent=2)}")
