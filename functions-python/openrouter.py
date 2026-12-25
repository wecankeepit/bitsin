"""OpenRouter API wrapper for Python Cloud Functions.

Reads user settings from Firestore to get the OpenRouter API key and model
preferences. Falls back to direct Google Gemini API (via google-genai) when
no OpenRouter key is configured.
"""

import base64
import os
import re

import httpx
from firebase_admin import firestore

OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions"

DEFAULT_MODELS = {
    "text": "google/gemini-2.5-flash",
    "vision": "google/gemini-2.5-flash",
    "imageGen": "google/gemini-2.5-flash-image-preview",
    "tts": "gemini-3.1-flash-tts-preview",
}

_settings_cache: dict[str, tuple[dict, float]] = {}
_CACHE_TTL = 60.0


def _get_user_settings(uid: str) -> dict:
    import time
    now = time.time()
    if uid in _settings_cache:
        data, ts = _settings_cache[uid]
        if now - ts < _CACHE_TTL:
            return data

    db = firestore.client()
    snap = db.collection("settings").document(uid).get()
    raw = snap.to_dict() or {}
    models_raw = raw.get("models") or {}
    data = {
        "openrouterApiKey": raw.get("openrouterApiKey") or "",
        "driveFolderId": raw.get("driveFolderId") or "",
        "models": {
            "text": models_raw.get("text") or DEFAULT_MODELS["text"],
            "vision": models_raw.get("vision") or DEFAULT_MODELS["vision"],
            "imageGen": models_raw.get("imageGen") or DEFAULT_MODELS["imageGen"],
            "tts": models_raw.get("tts") or DEFAULT_MODELS["tts"],
        },
    }
    _settings_cache[uid] = (data, now)
    return data


def _gemini_model_id(model: str) -> str:
    """OpenRouter ids for Gemini ("google/gemini-2.5-flash", alias form
    "~google/gemini-flash-latest") map onto Gemini API ids by dropping the prefix."""
    return model.lstrip("~").split("/")[-1]


def _get_api_key_and_model(
    uid: str, model_key: str, gemini_api_key: str,
) -> tuple[str, str, bool]:
    """Returns (api_key, model_id, is_openrouter).

    Gemini models go straight to the Gemini API (billed to the project behind
    GEMINI_API_KEY); OpenRouter only carries non-Google models."""
    settings = _get_user_settings(uid)
    or_key = settings["openrouterApiKey"]
    model = settings["models"].get(model_key, DEFAULT_MODELS.get(model_key, ""))
    if or_key and not _gemini_model_id(model).startswith("gemini"):
        return or_key, model, True
    return gemini_api_key, model, False


def _thinking_off(gemini_model: str):
    """Flash models think by default and the thinking counts against
    max_output_tokens, truncating short answers (routing labels, headlines)."""
    from google.genai import types as genai_types
    if "flash" in gemini_model:
        return genai_types.ThinkingConfig(thinking_budget=0)
    return None


def chat_completion(
    uid: str,
    messages: list[dict],
    model_key: str = "text",
    *,
    gemini_api_key: str = "",
    temperature: float = 0.3,
    max_tokens: int = 4096,
) -> str:
    """Text chat completion via OpenRouter or Gemini fallback."""
    api_key, model, is_or = _get_api_key_and_model(uid, model_key, gemini_api_key)

    if not is_or:
        return _gemini_text_fallback(
            api_key, model, messages, temperature, max_tokens,
        )

    resp = httpx.post(
        OPENROUTER_API_URL,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://your-project-id.web.app",
            "X-Title": "bitsin",
        },
        json={
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        },
        timeout=120,
    )
    resp.raise_for_status()
    data = resp.json()
    return data.get("choices", [{}])[0].get("message", {}).get("content", "")


def vision_completion(
    uid: str,
    messages: list[dict],
    model_key: str = "vision",
    *,
    gemini_api_key: str = "",
    temperature: float = 0.0,
    max_tokens: int = 4096,
) -> str:
    """Vision chat completion (text + images) via OpenRouter or Gemini fallback.

    Image parts in messages should use the OpenAI vision format:
    {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
    """
    api_key, model, is_or = _get_api_key_and_model(uid, model_key, gemini_api_key)

    if not is_or:
        return _gemini_vision_fallback(
            api_key, model, messages, temperature, max_tokens,
        )

    resp = httpx.post(
        OPENROUTER_API_URL,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "HTTP-Referer": "https://your-project-id.web.app",
            "X-Title": "bitsin",
        },
        json={
            "model": model,
            "messages": messages,
            "temperature": temperature,
            "max_tokens": max_tokens,
        },
        timeout=180,
    )
    resp.raise_for_status()
    data = resp.json()
    return data.get("choices", [{}])[0].get("message", {}).get("content", "")


def get_drive_folder_id(uid: str, secret_value: str) -> str:
    """Return driveFolderId from user settings, falling back to the secret."""
    settings = _get_user_settings(uid)
    folder = settings.get("driveFolderId", "")
    return folder if folder else secret_value


def get_tts_model(uid: str) -> str:
    """Return the user's preferred TTS model."""
    settings = _get_user_settings(uid)
    return settings["models"].get("tts", DEFAULT_MODELS["tts"])


# ---------------------------------------------------------------------------
# Helpers for building OpenAI-format vision messages
# ---------------------------------------------------------------------------

def image_file_to_data_uri(path: str) -> str:
    """Read an image file and return a data URI."""
    ext = os.path.splitext(path)[1].lower()
    mime = {"png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
            "gif": "image/gif", "webp": "image/webp"}.get(ext.lstrip("."), "image/png")
    with open(path, "rb") as f:
        b64 = base64.b64encode(f.read()).decode()
    return f"data:{mime};base64,{b64}"


def pdf_bytes_to_data_uri(pdf_bytes: bytes) -> str:
    """Encode PDF bytes as a data URI."""
    b64 = base64.b64encode(pdf_bytes).decode()
    return f"data:application/pdf;base64,{b64}"


# ---------------------------------------------------------------------------
# Gemini fallback (direct Google API, no OpenRouter)
# ---------------------------------------------------------------------------

def _gemini_text_fallback(
    api_key: str, model: str, messages: list[dict],
    temperature: float, max_tokens: int,
) -> str:
    from google import genai
    from google.genai import types as genai_types

    client = genai.Client(api_key=api_key)
    gemini_model = _gemini_model_id(model)

    system_instruction = None
    contents = []
    for msg in messages:
        if msg["role"] == "system":
            system_instruction = msg.get("content", "")
            continue
        content = msg.get("content", "")
        role = "model" if msg["role"] == "assistant" else "user"
        if isinstance(content, str):
            contents.append({"role": role, "parts": [{"text": content}]})
        elif isinstance(content, list):
            text_parts = " ".join(
                p.get("text", "") for p in content if p.get("type") == "text"
            )
            contents.append({"role": role, "parts": [{"text": text_parts}]})

    resp = client.models.generate_content(
        model=gemini_model,
        contents=contents,
        config=genai_types.GenerateContentConfig(
            system_instruction=system_instruction,
            temperature=temperature,
            max_output_tokens=max_tokens,
            thinking_config=_thinking_off(gemini_model),
        ),
    )
    return (resp.text or "").strip()


def _gemini_vision_fallback(
    api_key: str, model: str, messages: list[dict],
    temperature: float, max_tokens: int,
) -> str:
    from google import genai
    from google.genai import types as genai_types

    client = genai.Client(api_key=api_key)
    gemini_model = _gemini_model_id(model)

    contents = []
    for msg in messages:
        role = "model" if msg["role"] == "assistant" else "user"
        content = msg.get("content", "")

        if isinstance(content, str):
            contents.append(genai_types.Content(
                role=role, parts=[genai_types.Part.from_text(text=content)]))
        elif isinstance(content, list):
            parts = []
            for part in content:
                if part.get("type") == "text":
                    parts.append(genai_types.Part.from_text(text=part["text"]))
                elif part.get("type") == "image_url":
                    url = part.get("image_url", {}).get("url", "")
                    m = re.match(r"data:([^;]+);base64,(.+)", url, re.DOTALL)
                    if m:
                        mime = m.group(1)
                        data = base64.b64decode(m.group(2))
                        parts.append(genai_types.Part.from_bytes(
                            data=data, mime_type=mime))
            contents.append(genai_types.Content(role=role, parts=parts))

    resp = client.models.generate_content(
        model=gemini_model,
        contents=contents,
        config=genai_types.GenerateContentConfig(
            temperature=temperature,
            max_output_tokens=max_tokens,
            thinking_config=_thinking_off(gemini_model),
        ),
    )
    return (resp.text or "").strip()
