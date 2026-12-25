"""
Tier 3 — M2 self-serve training plane (Modal).

A persistent, shared-secret HTTP endpoint (`/train`) that bitsin's
`createFinetuneVoice` callable POSTs to. It validates auth, then **spawns** a
long-running orchestrator and returns a job id immediately (Firebase callables
cannot block for the GPU-hours a fine-tune takes).

The orchestrator chains three tuned, separately-imaged Modal functions over the
shared `bitsin-tier3` volume, then calls back into Firebase:

    prep (A10G)  ->  train_dots (H100) | train_chatterbox (A100)  ->  callback

  * prep             — download the user's source audio from signed GCS URLs,
                       transcribe (faster-whisper, word timestamps), pack
                       sentence-aligned clips with release/silence padding, and
                       write an LJSpeech `metadata.csv` (+ JSONL manifests for
                       dots). Mirrors tier3/prep_dataset.py.
  * train_dots       — full fine-tune dots.tts from the SOAR checkpoint; emits a
                       self-contained model dir loadable by serve_modal.py.
  * train_chatterbox — LoRA fine-tune Chatterbox (PEFT) on the Llama backbone;
                       emits an adapter dir loaded by serve_chatterbox_modal.py.
  * callback         — POST {voiceId, status, modelPath, baseModel, metrics} to
                       Firebase `voiceTrainingCallback`, authed with the
                       per-job callback secret threaded through the request.

Each trained model lands on the volume under
`/vol/users/{uid}/{voiceId}/{base_model}/...`; that path becomes the skin's
`modelPath`, which the matching serve endpoint loads on demand.

Deploy:
    modal deploy tier3/train_modal.py
    # -> use the printed *-train.modal.run URL as Firebase MODAL_TRAIN_URL;
    #    auth reuses the bitsin-tts-secret (== MODAL_SHARED_SECRET).
"""

import modal

TIER3 = modal.Volume.from_name("bitsin-tier3", create_if_missing=True)
SECRET = modal.Secret.from_name("bitsin-tts-secret")  # BITSIN_SYNTH_SECRET

DOTS_SRC = "/opt/dots_tts_src"
DOTS_BASE_REPO = "rednote-hilab/dots.tts-soar"  # SOAR: well-calibrated EOS/timing
DOTS_BASE_DIR = "/vol/models/dots-soar"
CBFT_DIR = "/root/cbft"

# Clip windowing + padding (identical to tier3/prep_dataset.py: whisper word-end
# timestamps clip the final release, so we extend into the source and append a
# short trailing silence — otherwise the fine-tune's EOS head learns clipped tails).
MIN_SEC, TARGET_SEC, MAX_SEC = 3.0, 7.0, 12.0
LEAD_SEC, PAD_END_SEC, TRAIL_SIL_SEC = 0.10, 0.35, 0.15

prep_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg")
    .pip_install(
        "faster-whisper==1.1.1", "requests", "torch", "torchaudio", "soundfile",
        "nvidia-cudnn-cu12==9.1.0.70", "nvidia-cublas-cu12",
    )
)

dots_image = (
    modal.Image.debian_slim(python_version="3.10")
    .apt_install("git", "ffmpeg")
    .run_commands(
        "git clone --depth 1 https://github.com/rednote-hilab/dots.tts " + DOTS_SRC,
        f"cd {DOTS_SRC} && pip install -e .[full] -c constraints/recommended.txt",
        "pip install soundfile huggingface_hub pyyaml",
    )
    .env({"HF_HOME": "/vol/hf_cache", "ACCELERATE_MIXED_PRECISION": "bf16"})
)

cb_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git")
    .run_commands(
        "git clone --depth 1 https://github.com/gokhaneraslan/chatterbox-finetuning.git " + CBFT_DIR,
        f"cd {CBFT_DIR} && pip install -r requirements.txt",
        f"cd {CBFT_DIR} && python setup.py",  # bake base Chatterbox into the image
    )
)

orch_image = modal.Image.debian_slim(python_version="3.11").pip_install("requests")
api_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]")

app = modal.App("bitsin-tts-train")


# ---------------------------------------------------------------------------
# Stage 1 — data prep (A10G)
# ---------------------------------------------------------------------------
@app.function(image=prep_image, gpu="a10g", volumes={"/vol": TIER3}, timeout=60 * 90)
def prep(source_urls: list[str], out_dir: str, out_sr: int, want_manifest: bool,
         prefix: str = "voice", valid_size: int = 60) -> dict:
    import os
    import glob
    import json
    import subprocess
    import urllib.parse

    import requests

    # CTranslate2 (faster-whisper backend) needs cuDNN/cuBLAS on the lib path.
    import nvidia

    nvidia_root = os.path.dirname(nvidia.__file__)
    lib_dirs = glob.glob(os.path.join(nvidia_root, "*", "lib"))
    os.environ["LD_LIBRARY_PATH"] = ":".join(lib_dirs) + ":" + os.environ.get("LD_LIBRARY_PATH", "")

    import numpy as np
    import soundfile as sf
    from faster_whisper import WhisperModel

    raw_dir = os.path.join(out_dir, "raw")
    wavs_dir = os.path.join(out_dir, "wavs")
    os.makedirs(raw_dir, exist_ok=True)
    os.makedirs(wavs_dir, exist_ok=True)

    # 1. Download the user's source audio from the signed GCS URLs.
    local_sources = []
    for idx, url in enumerate(source_urls):
        path_part = urllib.parse.urlparse(url).path
        ext = os.path.splitext(path_part)[1] or ".audio"
        dst = os.path.join(raw_dir, f"src_{idx:03d}{ext}")
        with requests.get(url, stream=True, timeout=600) as r:
            r.raise_for_status()
            with open(dst, "wb") as f:
                for chunk in r.iter_content(chunk_size=1 << 20):
                    f.write(chunk)
        local_sources.append(dst)
    print(f"Downloaded {len(local_sources)} source files", flush=True)

    def decode_mono(path, sr):
        out = subprocess.run(
            ["ffmpeg", "-nostdin", "-i", path, "-f", "f32le", "-acodec", "pcm_f32le",
             "-ac", "1", "-ar", str(sr), "-"],
            capture_output=True, check=True,
        ).stdout
        return np.frombuffer(out, dtype=np.float32)

    model = WhisperModel("large-v3", device="cuda", compute_type="float16",
                         download_root="/vol/models/fw")

    rows, total_dur, clip_idx = [], 0.0, 0
    for src in local_sources:
        stem = os.path.splitext(os.path.basename(src))[0]
        print(f"\n=== {stem} ===", flush=True)
        segments, _info = model.transcribe(
            src, language="en", word_timestamps=True, vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 300},
        )
        words = []
        for seg in segments:
            for w in (seg.words or []):
                words.append((float(w.start), float(w.end), w.word))

        wav = decode_mono(src, out_sr)
        i, n, kept_here = 0, len(words), 0
        while i < n:
            start = words[i][0]
            j, text = i, ""
            while j < n:
                end = words[j][1]
                text += words[j][2]
                dur = end - start
                ends_sentence = words[j][2].strip().endswith((".", "?", "!", "\u201d", '"'))
                if dur >= TARGET_SEC and ends_sentence:
                    j += 1
                    break
                if dur >= MAX_SEC:
                    j += 1
                    break
                j += 1
            end = words[min(j, n) - 1][1]
            dur = end - start
            text = " ".join(text.split())
            if MIN_SEC <= dur <= MAX_SEC and len(text) > 1:
                start_pad = max(0.0, start - LEAD_SEC)
                end_pad = end + PAD_END_SEC
                if j < n:
                    end_pad = min(end_pad, words[j][0])
                s0 = max(0, int(start_pad * out_sr))
                s1 = min(len(wav), int(end_pad * out_sr))
                clip = wav[s0:s1]
                if TRAIL_SIL_SEC > 0:
                    clip = np.concatenate(
                        [clip, np.zeros(int(TRAIL_SIL_SEC * out_sr), dtype=clip.dtype)]
                    )
                name = f"{prefix}_{stem}_{clip_idx:05d}"
                sf.write(f"{wavs_dir}/{name}.wav", clip, out_sr, subtype="PCM_16")
                rows.append(f"{name}|{text}|{text}")
                total_dur += dur
                clip_idx += 1
                kept_here += 1
            i = j
        print(f"  -> kept {kept_here} clips ({clip_idx} total, {total_dur/60:.1f} min)", flush=True)

    if clip_idx == 0:
        raise RuntimeError("No usable clips produced from the source audio.")

    with open(os.path.join(out_dir, "metadata.csv"), "w") as f:
        f.write("\n".join(rows) + "\n")

    if want_manifest:
        recs = []
        for r in rows:
            name, text = r.split("|", 1)
            text = text.split("|", 1)[0]
            recs.append(json.dumps({"fid": name, "audio": f"{wavs_dir}/{name}.wav",
                                    "text": text}, ensure_ascii=False))
        import random

        random.Random(42).shuffle(recs)
        vsize = min(valid_size, max(1, len(recs) // 10))
        valid, train = recs[:vsize], recs[vsize:]
        with open(os.path.join(out_dir, "manifest_train.jsonl"), "w") as f:
            f.write("\n".join(train) + "\n")
        with open(os.path.join(out_dir, "manifest_valid.jsonl"), "w") as f:
            f.write("\n".join(valid) + "\n")
        print(f"manifest: {len(train)} train / {len(valid)} valid", flush=True)

    stats = {"clips": clip_idx, "hours": round(total_dur / 3600, 2),
             "avg_sec": round(total_dur / max(clip_idx, 1), 1)}
    with open(os.path.join(out_dir, "stats.json"), "w") as f:
        json.dump(stats, f, indent=2)
    TIER3.commit()
    print(f"\nDONE prep: {stats}", flush=True)
    return stats


# ---------------------------------------------------------------------------
# Stage 2a — dots.tts full fine-tune (H100)
# ---------------------------------------------------------------------------
def _write_dots_config(path: str, data_dir: str, out_dir: str, base_dir: str,
                       max_train_steps: int):
    import yaml

    train_m = f"{data_dir}/manifest_train.jsonl"
    valid_m = f"{data_dir}/manifest_valid.jsonl"

    def sources(manifest, shuffle):
        tag = "t" if shuffle else "v"
        return [
            {"name": f"voice_basic_{tag}", "weight": 1.0, "pipeline": "basic",
             "adapter": {"class_name": "JsonlManifestSourceAdapter",
                         "params": {"manifest_path": manifest, "shuffle": shuffle}}},
            {"name": f"voice_interleave_{tag}", "weight": 1.0, "pipeline": "interleave",
             "adapter": {"class_name": "JsonlManifestSourceAdapter",
                         "params": {"manifest_path": manifest, "shuffle": shuffle}}},
        ]

    cfg = {
        "train_data": {
            "train_audio_sample_rate": 48000, "audio_samples_per_llm_token": 7680,
            "sources": sources(train_m, True), "num_tokens_per_epoch": 2000000,
            "num_workers": 8, "pin_memory": True, "max_audio_seconds_in_batch": 30.0,
            "max_text_tokens_in_batch": 2048, "max_samples_per_batch": None,
            "bucketing_pool_size": 100,
        },
        "val_data": {
            "train_audio_sample_rate": 48000, "audio_samples_per_llm_token": 7680,
            "sources": sources(valid_m, False), "num_workers": 4, "pin_memory": True,
            "max_audio_seconds_in_batch": 30.0, "max_text_tokens_in_batch": 2048,
            "max_samples_per_batch": None, "bucketing_pool_size": 64,
        },
        "train": {
            "pretrained_model_path": base_dir, "output_dir": out_dir, "seed": 42,
            "learning_rate": 1.0e-05, "weight_decay": 0.01, "warmup_steps": 50,
            "max_train_steps": max_train_steps, "gradient_accumulation_steps": 2,
            "grad_clip_norm": 1, "save_interval": 400, "max_checkpoints_to_keep": 3,
            "log_interval": 10, "eval_interval": 200, "max_eval_batches": 20,
            "run_eval_on_start": False,
        },
        "loss": {"ce_weight": 1.0, "fm_weight": 1.0, "eos_weight": 1.0},
    }
    with open(path, "w") as f:
        yaml.safe_dump(cfg, f, sort_keys=False)


@app.function(image=dots_image, gpu="h100", volumes={"/vol": TIER3}, timeout=60 * 60 * 3)
def train_dots(data_dir: str, out_dir: str, max_train_steps: int = 1200) -> str:
    import os
    import subprocess

    from huggingface_hub import snapshot_download

    TIER3.reload()
    if not os.path.isdir(DOTS_BASE_DIR) or not os.listdir(DOTS_BASE_DIR):
        print(f"Downloading {DOTS_BASE_REPO} -> {DOTS_BASE_DIR} ...", flush=True)
        snapshot_download(repo_id=DOTS_BASE_REPO, local_dir=DOTS_BASE_DIR)
        TIER3.commit()

    for m in ("manifest_train.jsonl", "manifest_valid.jsonl"):
        if not os.path.isfile(f"{data_dir}/{m}"):
            raise FileNotFoundError(f"missing {data_dir}/{m}")

    cfg_path = "/tmp/dots.yaml"
    _write_dots_config(cfg_path, data_dir, out_dir, DOTS_BASE_DIR, max_train_steps)
    os.makedirs(out_dir, exist_ok=True)
    subprocess.run(
        ["accelerate", "launch", "--num_processes", "1", "--mixed_precision", "bf16",
         f"{DOTS_SRC}/scripts/train_dots_tts.py", "--config", cfg_path],
        cwd=DOTS_SRC, check=True,
    )
    TIER3.commit()

    model_path = f"{out_dir}/latest/model"
    if not os.path.isdir(model_path):
        raise RuntimeError(f"training finished but {model_path} is missing")
    print(f"DONE dots: {model_path}", flush=True)
    return model_path


# ---------------------------------------------------------------------------
# Stage 2b — Chatterbox LoRA fine-tune (A100)
# ---------------------------------------------------------------------------
def _write_cb_config(data_dir: str, out_dir: str, batch_size: int, num_epochs: int,
                     preprocess: bool, lora_r: int = 64, lora_alpha: int = 128,
                     lr: float = 1e-4):
    from typing import List  # noqa: F401 (referenced inside the emitted file)

    cfg = f'''from dataclasses import dataclass, field
from typing import List

@dataclass
class TrainConfig:
    model_dir: str = "./pretrained_models"
    csv_path: str = "{data_dir}/metadata.csv"
    wav_dir: str = "{data_dir}/wavs"
    preprocessed_dir = "{data_dir}/preprocess"
    output_dir: str = "{out_dir}"

    is_inference = False
    inference_prompt_path: str = "{data_dir}/wavs/ref.wav"
    inference_test_text: str = "This is my own voice, finally my own."

    ljspeech = True
    json_format = False
    preprocess = {preprocess}

    is_turbo: bool = False
    is_lora: bool = True

    lora_r: int = {lora_r}
    lora_alpha: int = {lora_alpha}
    turbo_lora_target_modules: List[str] = field(default_factory=lambda: ["c_attn", "c_proj", "c_fc", "spkr_enc"])
    lora_target_modules: List[str] = field(default_factory=lambda: ["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj", "spkr_enc"])
    lora_modules_to_save: List[str] = field(default_factory=lambda: ["text_emb", "text_head"])

    new_vocab_size: int = 52260 if is_turbo else 2454

    batch_size: int = {batch_size}
    grad_accum: int = 1
    learning_rate: float = {lr}
    num_epochs: int = {num_epochs}

    save_steps: int = 300
    save_total_limit: int = 3
    dataloader_num_workers: int = 8

    start_text_token = 255
    stop_text_token = 0
    max_text_len: int = 256
    max_speech_len: int = 850
    prompt_duration: float = 3.0
'''
    with open(f"{CBFT_DIR}/src/config.py", "w") as f:
        f.write(cfg)


@app.function(image=cb_image, gpu="a100-80gb", volumes={"/vol": TIER3}, timeout=60 * 60 * 5)
def train_chatterbox(data_dir: str, out_dir: str, batch_size: int = 16,
                     num_epochs: int = 4) -> str:
    import os
    import glob
    import subprocess

    TIER3.reload()
    # A clean reference clip for the in-training callback / later cloning.
    os.makedirs(f"{data_dir}/wavs", exist_ok=True)
    if not os.path.exists(f"{data_dir}/wavs/ref.wav"):
        cand = sorted(glob.glob(f"{data_dir}/wavs/*.wav"))
        if cand:
            subprocess.run(["cp", cand[len(cand) // 2], f"{data_dir}/wavs/ref.wav"], check=True)

    _write_cb_config(data_dir, out_dir, batch_size, num_epochs, preprocess=True)
    subprocess.run(["python", "train.py"], cwd=CBFT_DIR, check=True)
    TIER3.commit()

    adapter = f"{out_dir}/new_lang_adapter"
    if not os.path.isdir(adapter):
        raise RuntimeError(f"training finished but {adapter} is missing")
    # Make the adapter self-contained: serving reads its prompt clip from here.
    if os.path.isfile(f"{data_dir}/wavs/ref.wav"):
        subprocess.run(["cp", f"{data_dir}/wavs/ref.wav", f"{adapter}/ref.wav"], check=True)
        TIER3.commit()
    print(f"DONE chatterbox: {adapter}", flush=True)
    return adapter


# ---------------------------------------------------------------------------
# Orchestrator (CPU) — prep -> train -> Firebase callback
# ---------------------------------------------------------------------------
@app.function(image=orch_image, volumes={"/vol": TIER3}, timeout=60 * 60 * 9)
def run_job(job: dict):
    import requests

    uid = job["uid"]
    voice_id = job["voice_id"]
    base_model = job["base_model"]
    callback_url = job["callback_url"]
    callback_secret = job["callback_secret"]

    voice_root = f"/vol/users/{uid}/{voice_id}"
    data_dir = f"{voice_root}/data"

    def callback(status: str, model_path: str = "", error: str = "", metrics: dict | None = None):
        try:
            requests.post(callback_url, json={
                "secret": callback_secret, "uid": uid, "voiceId": voice_id,
                "baseModel": base_model, "status": status, "modelPath": model_path,
                "error": error, "metrics": metrics or {},
            }, timeout=60)
        except Exception as e:  # noqa: BLE001
            print(f"callback POST failed: {e}", flush=True)

    try:
        if base_model == "dots_tts":
            stats = prep.remote(job["source_urls"], data_dir, out_sr=48000,
                                want_manifest=True, prefix=voice_id)
            out_dir = f"{voice_root}/dots_tts_out"
            model_path = train_dots.remote(data_dir, out_dir,
                                           max_train_steps=int(job.get("max_train_steps", 1200)))
        elif base_model == "chatterbox":
            stats = prep.remote(job["source_urls"], data_dir, out_sr=24000,
                                want_manifest=False, prefix=voice_id)
            out_dir = f"{voice_root}/chatterbox_out"
            model_path = train_chatterbox.remote(data_dir, out_dir,
                                                 num_epochs=int(job.get("num_epochs", 4)))
        else:
            raise ValueError(f"unknown base_model {base_model}")
        callback("ready", model_path=model_path, metrics=stats)
    except Exception as e:  # noqa: BLE001
        import traceback

        traceback.print_exc()
        callback("failed", error=str(e))
        raise


@app.function(image=api_image, secrets=[SECRET], timeout=60)
@modal.fastapi_endpoint(method="POST")
def train(payload: dict):
    import os

    from fastapi import HTTPException

    if payload.get("secret") != os.environ["BITSIN_SYNTH_SECRET"]:
        raise HTTPException(status_code=401, detail="bad secret")

    required = ["uid", "voice_id", "base_model", "source_urls", "callback_url", "callback_secret"]
    missing = [k for k in required if not payload.get(k)]
    if missing:
        raise HTTPException(status_code=400, detail=f"missing fields: {missing}")
    if payload["base_model"] not in ("dots_tts", "chatterbox"):
        raise HTTPException(status_code=400, detail=f"bad base_model {payload['base_model']}")

    call = run_job.spawn(payload)
    return {"job_id": call.object_id}
