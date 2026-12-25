"""Bitsin Drive Sync – mirrors PDFs from a Google Drive folder into Firestore articles.

Two extraction pipelines are available, selected automatically by an LLM router:

  SIMPLE (pymupdf4llm) — fast, good for single-column articles from news/blog sources:
    pymupdf4llm → cleanup → Gemini beautify → HTML → plain text

  DEEP (hybrid correction) — high-fidelity, for academic/complex PDFs:
    pymupdf4llm → Gemini correction (PDF pages + raw markdown) → LaTeX cleanup
    → see HTML (visual) + Gemini TTS pass → hear HTML (audio-optimised)

Both paths share: source URL extraction, title/tags/date extraction, Firestore write.
"""

import os
import re
import io
import uuid
import tempfile
import base64
import binascii
import hmac
import json
from datetime import datetime, timezone
from html import escape as html_escape, unescape as html_unescape
from html.parser import HTMLParser
from urllib.parse import quote, urlsplit, urlunsplit, parse_qsl, urlencode, urljoin

from firebase_functions import https_fn, scheduler_fn, tasks_fn, options
from firebase_functions.params import SecretParam
from firebase_admin import initialize_app, firestore, storage, auth as fb_auth
from firebase_admin import functions as fb_functions
import google.auth
from googleapiclient.discovery import build as build_service
from googleapiclient.http import MediaIoBaseDownload
import pymupdf
import pymupdf4llm
from google.genai import types as genai_types
from google import genai
from PIL import Image
import markdown as md_lib
import httpx
import nh3
import unicodedata

import openrouter as orc
import cleanr_extract
import ears_describe

initialize_app()

GEMINI_API_KEY = SecretParam("GEMINI_API_KEY")
DRIVE_FOLDER_ID = SecretParam("DRIVE_FOLDER_ID")
OWNER_UID = SecretParam("OWNER_UID")
INGEST_SECRET = SecretParam("BITSIN_INGEST_SECRET")
ARCHIVE_SECRET = SecretParam("BITSIN_ARCHIVE_SECRET")
ARCHIVE_URL = SecretParam("DRIVE_ARCHIVE_URL")


def _require_allowed_user(req: https_fn.CallableRequest) -> str:
    """Verify the caller is authenticated and in the allowedUsers collection."""
    if not req.auth:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.UNAUTHENTICATED,
            message="Authentication required.",
        )
    doc = firestore.client().collection("allowedUsers").document(req.auth.uid).get()
    if not doc.exists:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.PERMISSION_DENIED,
            message="Unauthorized user.",
        )
    return req.auth.uid

MAX_PDFS = 500
IMAGE_MIN_AREA = 15000
IMAGE_MAX_ASPECT_RATIO = 10.0
TRIAGE_MODEL = "gemini-3-flash-preview"
TEXT_MODEL = "gemini-3-flash-preview"
MAX_PAGES_PER_CHUNK = 25

PIPELINE_SIMPLE = "simple"
PIPELINE_DEEP = "deep"


# ---------------------------------------------------------------------------
# Google Drive helpers
# ---------------------------------------------------------------------------

def _get_drive_service():
    credentials, _ = google.auth.default(
        scopes=["https://www.googleapis.com/auth/drive.readonly"]
    )
    return build_service("drive", "v3", credentials=credentials)


def _list_drive_pdfs(service, folder_id: str, limit: int = MAX_PDFS):
    """List PDFs in folder ordered by newest first, with pagination."""
    all_files: list[dict] = []
    page_token = None
    per_page = min(limit, 1000)
    while len(all_files) < limit:
        resp = service.files().list(
            q=f"'{folder_id}' in parents and mimeType='application/pdf' and trashed=false",
            orderBy="createdTime desc",
            pageSize=per_page,
            pageToken=page_token,
            fields="nextPageToken,files(id,name,createdTime,description)",
        ).execute()
        all_files.extend(resp.get("files", []))
        page_token = resp.get("nextPageToken")
        if not page_token:
            break
    return all_files[:limit]


def _download_pdf(service, file_id: str) -> bytes:
    request = service.files().get_media(fileId=file_id)
    buf = io.BytesIO()
    dl = MediaIoBaseDownload(buf, request)
    done = False
    while not done:
        _, done = dl.next_chunk()
    return buf.getvalue()


# ---------------------------------------------------------------------------
# Firestore helpers
# ---------------------------------------------------------------------------

def _get_existing_drive_ids() -> set:
    db = firestore.client()
    docs = db.collection("articles").where("driveFileId", "!=", "").stream()
    return {d.to_dict().get("driveFileId") for d in docs}


# ---------------------------------------------------------------------------
# LLM pipeline router
# ---------------------------------------------------------------------------

_ROUTE_PROMPT = """\
You are a document classifier. Given the first page of a PDF, classify it \
into one of two categories:

SIMPLE — single-column articles, news stories, blog posts, magazine pieces, \
reports with straightforward text layout and minimal math or tables.

COMPLEX — academic papers, scientific articles, multi-column layouts, \
math-heavy documents, technical specifications with complex tables, \
formulas, or figures that require precise structural reconstruction.

Respond with ONLY the single word: SIMPLE or COMPLEX\
"""


def _route_pipeline(owner_uid: str, pdf_bytes: bytes) -> str:
    """Send page 1 to LLM to decide which extraction pipeline to use."""
    first_page = _extract_page_range(pdf_bytes, 0, 1)
    data_uri = orc.pdf_bytes_to_data_uri(first_page)

    try:
        answer = orc.vision_completion(
            owner_uid,
            [{
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": data_uri}},
                    {"type": "text", "text": _ROUTE_PROMPT},
                ],
            }],
            model_key="vision",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.0,
            max_tokens=16,
        )
        if "COMPLEX" in answer.upper():
            return PIPELINE_DEEP
        return PIPELINE_SIMPLE
    except Exception as e:
        print(f"[route] Classification failed ({e}), defaulting to simple")
        return PIPELINE_SIMPLE


# ---------------------------------------------------------------------------
# Image extraction (PyMuPDF direct)
# ---------------------------------------------------------------------------

def _extract_pdf_images(pdf_bytes: bytes, out_dir: str) -> list[dict]:
    """Extract meaningful images from PDF pages, save as PNG."""
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    images = []
    seen_xrefs = set()

    for page_num in range(len(doc)):
        page = doc[page_num]
        for img_idx, img_info in enumerate(page.get_images(full=True)):
            xref = img_info[0]
            if xref in seen_xrefs:
                continue
            seen_xrefs.add(xref)
            try:
                base_image = doc.extract_image(xref)
                if not base_image or not base_image.get("image"):
                    continue
                w, h = base_image["width"], base_image["height"]
                if w * h < IMAGE_MIN_AREA:
                    continue
                ratio = w / h if h > 0 else 999
                if ratio > IMAGE_MAX_ASPECT_RATIO or ratio < 1 / IMAGE_MAX_ASPECT_RATIO:
                    continue

                fname = f"p{page_num}_{img_idx}.png"
                fpath = os.path.join(out_dir, fname)
                img = Image.open(io.BytesIO(base_image["image"]))
                img.save(fpath, format="PNG")

                images.append({
                    "page": page_num,
                    "name": fname,
                    "path": fpath,
                    "width": w,
                    "height": h,
                })
            except Exception:
                continue

    doc.close()
    return images


# ---------------------------------------------------------------------------
# Image triage
# ---------------------------------------------------------------------------

def _triage_image(owner_uid: str, img_path: str) -> dict:
    fname = os.path.basename(img_path)
    try:
        img = Image.open(img_path)
        w, h = img.width, img.height
        if w * h < IMAGE_MIN_AREA:
            print(f"[triage] {fname}: DISCARD (area {w*h} < {IMAGE_MIN_AREA})")
            return {"action": "discard"}
        ratio = w / h if h > 0 else 999
        if ratio > IMAGE_MAX_ASPECT_RATIO or ratio < 1 / IMAGE_MAX_ASPECT_RATIO:
            print(f"[triage] {fname}: DISCARD (ratio {ratio:.1f})")
            return {"action": "discard"}
    except Exception as e:
        print(f"[triage] {fname}: DISCARD (open error: {e})")
        return {"action": "discard"}

    print(f"[triage] {fname} ({w}x{h}) — sending to LLM...")
    triage_prompt = (
        "You are triaging images extracted from an academic PDF.\n"
        "Line 1: Describe what you see in exactly one sentence.\n"
        "Line 2: Respond with ONLY 'KEEP' or 'DISCARD'.\n\n"
        "DISCARD any of: corporate/company logos (e.g. 'Google Research', "
        "'Google DeepMind'), brand marks, publisher emblems, product icons, "
        "app icons (including the Gemini 4-point star), favicons, badges, "
        "Altmetric donuts, journal mastheads, decorative stars or shapes, "
        "gradient swatches, abstract geometric art, loading spinners, "
        "navigation elements, social media icons, or QR codes.\n\n"
        "KEEP only: data charts, scatter plots, line graphs, bar charts, "
        "plots with axes and data points, scientific figures, diagrams "
        "with labels, flowcharts, architecture diagrams, photographs, "
        "maps, or medical images.\n\n"
        "The deciding question: does this image convey DATA or INFORMATION "
        "that a reader would lose if it were removed? If not, DISCARD."
    )
    try:
        data_uri = orc.image_file_to_data_uri(img_path)
        text = orc.vision_completion(
            owner_uid,
            [{
                "role": "user",
                "content": [
                    {"type": "image_url", "image_url": {"url": data_uri}},
                    {"type": "text", "text": triage_prompt},
                ],
            }],
            model_key="vision",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.0,
        )
        print(f"[triage] {fname}: LLM → {text[:120]}")
        if not text or "DISCARD" in text.upper():
            return {"action": "discard"}
        if "KEEP" in text.upper():
            return {"action": "keep"}
        return {"action": "transcribe", "content": text}
    except Exception as e:
        print(f"[triage] {fname}: DISCARD (LLM error: {e})")
        return {"action": "discard"}


# ---------------------------------------------------------------------------
# Firebase Storage upload
# ---------------------------------------------------------------------------

def _upload_image(article_id: str, img_name: str, img_path: str) -> str:
    with open(img_path, "rb") as f:
        return _upload_image_bytes(article_id, img_name, f.read(), "image/png")


def _upload_image_bytes(article_id: str, img_name: str, data: bytes,
                        content_type: str) -> str:
    bucket = storage.bucket()
    blob_path = f"articles/{article_id}/images/{img_name}"
    blob = bucket.blob(blob_path)
    blob.upload_from_string(data, content_type=content_type)

    token = str(uuid.uuid4())
    blob.metadata = {"firebaseStorageDownloadTokens": token}
    blob.patch()

    encoded = quote(blob_path, safe="")
    return (
        f"https://firebasestorage.googleapis.com/v0/b/{bucket.name}"
        f"/o/{encoded}?alt=media&token={token}"
    )


def _build_and_upload_spine(article_id: str, pdf_bytes: bytes) -> bool:
    """Deterministic cleanr spine extraction → articles/{id}/spine.json in
    Storage. The Node `generateEars` callable consumes this to build the
    main/meta ears artifact. Best-effort: a failure here must not break
    ingestion (the article still has its eyes/hear HTML)."""
    import json
    try:
        spine = cleanr_extract.extract_spine(pdf_bytes)
    except Exception as e:  # noqa: BLE001
        print(f"[spine] extraction failed for {article_id}: {e}")
        return False
    try:
        bucket = storage.bucket()
        blob = bucket.blob(f"articles/{article_id}/spine.json")
        blob.upload_from_string(
            json.dumps(spine, ensure_ascii=False),
            content_type="application/json",
        )
        src = spine.get("source", {})
        print(
            f"[spine] {article_id}: {src.get('tokenCount')} tokens, "
            f"{src.get('nonlangCount')} nonlang, {src.get('rawCharCount')} chars"
        )
        return True
    except Exception as e:  # noqa: BLE001
        print(f"[spine] upload failed for {article_id}: {e}")
        return False


# ===================================================================
# SIMPLE PIPELINE  (pymupdf4llm → cleanup → Gemini beautify)
# ===================================================================

_JUNK_PATTERNS = [
    re.compile(r"^\s*SKIP ADVERTISEMENT\s*$", re.MULTILINE),
    re.compile(r"^\s*ADVERTISEMENT\s*$", re.MULTILINE),
    re.compile(r"^\s*\d{1,3}\s*/\s*\d{1,3}\s*$", re.MULTILINE),
    re.compile(r"^\s*Page \d+ of \d+\s*$", re.MULTILINE),
    re.compile(r"^\s*printerfriendly\.com\s*$", re.MULTILINE | re.IGNORECASE),
    re.compile(r"^\s*Continue reading the main story\s*$", re.MULTILINE),
    re.compile(r"^\s*Share full article\s*$", re.MULTILINE | re.IGNORECASE),
    re.compile(r"^\s*\[Sign up for .*?\]\s*$", re.MULTILINE),
]

_HEADER_PATTERNS = [
    re.compile(r"^https?://\S+\s*$", re.MULTILINE),
    re.compile(r"^\S+\.(com|org|net|gov|edu)\s+/\S+.*$", re.MULTILINE),
]


def _clean_markdown(md_text: str) -> str:
    for pat in _JUNK_PATTERNS:
        md_text = pat.sub("", md_text)

    lines = md_text.split("\n")
    header_end = 0
    for i, line in enumerate(lines[:15]):
        stripped = line.strip()
        if any(p.match(stripped) for p in _HEADER_PATTERNS):
            header_end = i + 1
            if header_end < len(lines):
                nxt = lines[header_end].strip()
                if (nxt and not nxt.startswith("#")
                        and not nxt.startswith("**") and len(nxt) < 200):
                    header_end += 1
    if header_end:
        lines = lines[header_end:]

    md_text = "\n".join(lines)
    md_text = re.sub(r"\n{3,}", "\n\n", md_text)
    return md_text.strip()


_BEAUTIFY_PROMPT = """\
You are a document formatter. Reformat the following article as clean, \
well-structured Markdown that will render beautifully as HTML.

Rules:
- Preserve ALL article content word-for-word. Do NOT summarize, paraphrase, \
or omit any sentences.
- Preserve ALL Markdown hyperlinks [text](url) exactly as they appear. \
Links are extremely important and must never be removed.
- Convert any bare URLs (e.g. https://example.com/path) into clickable \
Markdown links: [domain.com/…](https://example.com/path). Use the domain \
and a short path hint as the link text.
- Preserve ALL Markdown image references ![...](url) exactly as they appear. \
Place images on their own line for proper rendering.
- Keep the original article headline/title as an ## heading at the top.
- Add ### subheadings where the article has clear section breaks or topic \
shifts. Use short, descriptive subheadings (2-5 words).
- Include a byline line right after the title (author | source | date) if \
that information appears in the text. Format as: *Author Name | Source | Date*
- Use **bold** for emphasis the original clearly intended (names introduced for \
the first time, key statistics, important terms).
- Use > blockquotes for direct quotations from people.
- Format any enumerated items as proper Markdown lists.
- Ensure clean paragraph separation (one blank line between paragraphs).
- Remove ONLY obvious website artifacts: cookie notices, "share this article", \
subscription prompts, ad placeholders, or stray page numbers.
- Do NOT remove any hyperlinks or references to other articles.
- Do NOT add any commentary, introduction, or metadata of your own.

Return ONLY the reformatted Markdown.\
"""


_BEAUTIFY_CHUNK_LIMIT = 8_000  # chars — keep small to prevent LLM early-stop truncation


def _beautify_one_chunk(owner_uid: str, chunk: str) -> str:
    result = orc.chat_completion(
        owner_uid,
        [{"role": "user", "content": f"{_BEAUTIFY_PROMPT}\n\n{chunk}"}],
        model_key="text",
        gemini_api_key=GEMINI_API_KEY.value,
        temperature=0.1,
        max_tokens=65536,
    )
    result = result.strip()
    if result.startswith("```"):
        result = re.sub(r"^```\w*\n?", "", result)
        result = re.sub(r"\n?```$", "", result)
    if result and len(result) < len(chunk) * 0.5:
        print(f"[beautify] WARNING: output ({len(result)} chars) much shorter "
              f"than input ({len(chunk)} chars) — possible truncation")
    return result if result else chunk


def _split_markdown_chunks(md_text: str, limit: int) -> list[str]:
    """Split markdown into chunks at paragraph boundaries."""
    paragraphs = re.split(r"\n{2,}", md_text)
    chunks: list[str] = []
    current: list[str] = []
    current_len = 0

    for para in paragraphs:
        para_len = len(para) + 2  # +2 for the "\n\n" separator
        if current and current_len + para_len > limit:
            chunks.append("\n\n".join(current))
            current = [para]
            current_len = para_len
        else:
            current.append(para)
            current_len += para_len

    if current:
        chunks.append("\n\n".join(current))
    return chunks


def _beautify_markdown(owner_uid: str, md_text: str) -> str:
    if len(md_text) <= _BEAUTIFY_CHUNK_LIMIT:
        return _beautify_one_chunk(owner_uid, md_text)

    chunks = _split_markdown_chunks(md_text, _BEAUTIFY_CHUNK_LIMIT)
    print(f"[beautify] Long article ({len(md_text)} chars) → {len(chunks)} chunks")
    results = []
    for i, chunk in enumerate(chunks):
        print(f"[beautify] Processing chunk {i+1}/{len(chunks)} ({len(chunk)} chars)")
        results.append(_beautify_one_chunk(owner_uid, chunk))
    return "\n\n".join(results)


def _extract_pdf_links(pdf_path: str) -> dict[str, str]:
    """Extract URI hyperlinks from PDF annotations.

    Returns a dict mapping anchor text → URL.  When the same text links
    to different URLs across pages, the first occurrence wins.
    """
    links: dict[str, str] = {}
    try:
        doc = pymupdf.open(pdf_path)
        for page in doc:
            for link in page.get_links():
                if link.get("kind") != 2:  # kind 2 = URI
                    continue
                uri = link.get("uri", "").strip()
                if not uri:
                    continue
                rect = link.get("from")
                if not rect:
                    continue
                words = page.get_text("words", clip=pymupdf.Rect(rect))
                if not words:
                    continue
                anchor = " ".join(w[4] for w in sorted(words, key=lambda w: (w[1], w[0])))
                anchor = anchor.strip()
                if anchor and anchor not in links:
                    links[anchor] = uri
        doc.close()
    except Exception as exc:
        print(f"[links] Warning: link extraction failed: {exc}")
    print(f"[links] Extracted {len(links)} hyperlinks from PDF")
    return links


def _inject_links(md_text: str, links: dict[str, str]) -> str:
    """Replace plain-text occurrences of link anchors with Markdown links."""
    for anchor, url in links.items():
        if len(anchor) < 3:
            continue
        escaped = re.escape(anchor)
        # Only replace if the anchor text isn't already inside a Markdown link
        pattern = rf"(?<!\[)({escaped})(?!\]\()"
        replacement = f"[{anchor}]({url})"
        md_text = re.sub(pattern, replacement, md_text, count=1)
    return md_text


def _run_simple_pipeline(owner_uid: str, pdf_path: str, img_dir: str,
                         article_id: str) -> tuple[str, list[dict]]:
    """pymupdf4llm extraction with cleanup, image triage, and Gemini beautify."""
    pdf_links = _extract_pdf_links(pdf_path)

    md_text = pymupdf4llm.to_markdown(
        pdf_path, write_images=True, image_path=img_dir, image_format="png"
    )

    extracted = sorted(f for f in os.listdir(img_dir) if f.endswith(".png"))
    kept_images: list[dict] = []
    for img_name in extracted:
        img_path = os.path.join(img_dir, img_name)
        pattern = r"!\[([^\]]*)\]\([^)]*" + re.escape(img_name) + r"\)"

        try:
            img = Image.open(img_path)
            w, h = img.width, img.height
            area = w * h
            ratio = w / h if h > 0 else 999
            if area < IMAGE_MIN_AREA or ratio > IMAGE_MAX_ASPECT_RATIO or ratio < 1 / IMAGE_MAX_ASPECT_RATIO:
                print(f"[simple] {img_name}: DISCARD (area={area}, ratio={ratio:.1f})")
                md_text = re.sub(pattern, "", md_text)
                continue
        except Exception:
            md_text = re.sub(pattern, "", md_text)
            continue

        url = _upload_image(article_id, img_name, img_path)
        md_text = re.sub(pattern, f"![image]({url})", md_text)
        kept_images.append({"url": url, "page": 0})
        print(f"[simple] {img_name}: KEEP ({w}x{h})")

    md_text = _clean_markdown(md_text)
    if pdf_links:
        md_text = _inject_links(md_text, pdf_links)
    md_text = _beautify_markdown(owner_uid, md_text)

    return md_text, kept_images


# ===================================================================
# DEEP PIPELINE  (pymupdf4llm + Gemini correction → see + hear HTML)
# ===================================================================

_CORRECT_PROMPT = """\
You are a meticulous proofreader. Below is machine-extracted Markdown from \
the attached PDF. The extraction is approximately correct but contains errors.

Compare the extracted text against the visual PDF page by page and fix \
ALL errors you find:

1. VERBATIM TEXT: Every sentence must match the source PDF word-for-word. \
Restore any text that was garbled, truncated, merged, or lost. If a sentence \
in the PDF is missing from the extraction, add it in the correct position.
2. READING ORDER: If multi-column text was merged incorrectly, reorder to \
match the natural reading flow of the source.
3. MATH: Replace any mangled math or LaTeX ($...$) with Unicode equivalents: \
R², β̂, p < 0.001, ∑, σ², ≤, ≥, ≠, ∈, →, ×, etc. \
Write fractions as a/b, superscripts as x² or x^n, subscripts as x_i.
4. HEADINGS: Correct heading levels to match the source hierarchy \
(# title, ## sections, ### subsections).
5. TABLES: Fix any broken table formatting into proper Markdown tables. \
After each table, add: *Table summary: [one-to-two sentence summary]*
6. FIGURES: Where a figure appears in the PDF, ensure there is a description: \
> *[Figure: Describe what the figure shows in one to three natural \
sentences, including key data points. Write for text-to-speech.]*
7. LINKS: Preserve all hyperlinks as [text](url).
8. CLEANUP: Remove only page numbers, running headers/footers, and \
copyright boilerplate. Do NOT remove any article content.

CRITICAL RULES:
- Where the extraction is already correct, keep it EXACTLY as-is. \
Do not rephrase correct text.
- NEVER summarize, condense, or paraphrase. Every word in the source \
PDF must appear in your output.
- NEVER add commentary or content not in the source.
- Do NOT wrap output in ```markdown``` fences.

Return the COMPLETE corrected Markdown for these pages.\
"""

_HEAR_PROMPT = """\
You are a text-to-speech preprocessor. Edit this Markdown so it reads \
naturally when spoken aloud. The content must stay faithful to the source — \
do NOT remove sections, paragraphs, or ideas. Only transform how things are \
expressed for listening.

Apply these transformations:

1. MATH → SPOKEN ENGLISH
   R² → "R squared", β̂=−0.404 → "beta hat equals negative 0.404", \
   p < 0.001 → "p less than 0.001", σ² → "sigma squared", × → "times", \
   ≤ → "less than or equal to", ≥ → "greater than or equal to", \
   O(n²) → "order n squared", subscripts like Eᶜ → "E sub c". \
   Render ALL math and symbols as natural spoken English.

2. CITATIONS → ABBREVIATED
   "Zhu et al. (2025)" → "Zhu". Remove ALL parenthetical citation clusters \
   like "(Wang et al., 2024a; Du et al., 2023)" entirely. \
   Keep first author surname only; drop "et al." and year.

3. SUPERSCRIPT MARKERS → REMOVE
   Remove footnote markers (¹²³ etc.), affiliation numbers, dagger symbols.

4. TABLES → SPOKEN SUMMARY
   Replace Markdown tables with their table summary text. Remove raw table markup.

5. FIGURE DESCRIPTIONS → KEEP as-is (already TTS-friendly).

6. STRUCTURAL
   Keep all headings for navigation. Keep paragraph structure. \
   Remove the author list and affiliation block. \
   Remove the References/Bibliography section entirely. \
   Remove the Appendix section entirely.

7. DO NOT add commentary, summarize paragraphs, or wrap in fences.

Return the COMPLETE edited Markdown, optimized for listening.\
"""


def _extract_page_range(pdf_bytes: bytes, start: int, end: int) -> bytes:
    """Extract pages [start, end) from a PDF as a new PDF document."""
    src = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    dst = pymupdf.open()
    dst.insert_pdf(src, from_page=start, to_page=end - 1)
    out = dst.tobytes()
    dst.close()
    src.close()
    return out


def _correct_chunk(owner_uid: str, pdf_chunk_bytes: bytes, raw_md_chunk: str) -> str:
    """Send PDF chunk + raw markdown to LLM for correction."""
    data_uri = orc.pdf_bytes_to_data_uri(pdf_chunk_bytes)
    result = orc.vision_completion(
        owner_uid,
        [{
            "role": "user",
            "content": [
                {"type": "image_url", "image_url": {"url": data_uri}},
                {"type": "text", "text": (
                    f"{_CORRECT_PROMPT}\n\n---\n\n"
                    f"MACHINE-EXTRACTED TEXT:\n\n{raw_md_chunk}"
                )},
            ],
        }],
        model_key="vision",
        gemini_api_key=GEMINI_API_KEY.value,
        temperature=0.0,
        max_tokens=65536,
    )
    result = result.strip()
    if result.startswith("```"):
        result = re.sub(r"^```\w*\n?", "", result)
        result = re.sub(r"\n?```$", "", result)
    return result


# ---------------------------------------------------------------------------
# LaTeX → Unicode post-processor
# ---------------------------------------------------------------------------


_LATEX_UNICODE = {
    r"\alpha": "α", r"\beta": "β", r"\gamma": "γ", r"\delta": "δ",
    r"\epsilon": "ε", r"\zeta": "ζ", r"\eta": "η", r"\theta": "θ",
    r"\kappa": "κ", r"\lambda": "λ", r"\mu": "μ", r"\nu": "ν",
    r"\xi": "ξ", r"\pi": "π", r"\rho": "ρ", r"\sigma": "σ",
    r"\tau": "τ", r"\phi": "φ", r"\chi": "χ", r"\psi": "ψ",
    r"\omega": "ω", r"\Gamma": "Γ", r"\Delta": "Δ", r"\Theta": "Θ",
    r"\Lambda": "Λ", r"\Sigma": "Σ", r"\Phi": "Φ", r"\Psi": "Ψ",
    r"\Omega": "Ω", r"\infty": "∞", r"\sum": "∑", r"\prod": "∏",
    r"\sqrt": "√", r"\leq": "≤", r"\geq": "≥", r"\neq": "≠",
    r"\approx": "≈", r"\sim": "∼", r"\pm": "±", r"\times": "×",
    r"\cdot": "·", r"\in": "∈", r"\notin": "∉", r"\subset": "⊂",
    r"\cup": "∪", r"\cap": "∩", r"\rightarrow": "→",
    r"\leftarrow": "←", r"\Rightarrow": "⇒", r"\dagger": "†",
    r"\hat": "", r"\bar": "", r"\tilde": "",
    r"\mathbf": "", r"\mathrm": "", r"\text": "", r"\textit": "",
    r"\mathcal": "", r"\boldsymbol": "",
}

_BARE_LATEX = {
    r"\forall": "∀", r"\exists": "∃", r"\dots": "…", r"\cdots": "···",
    r"\ldots": "…", r"\ne": "≠", r"\le": "≤", r"\ge": "≥",
    r"\langle": "⟨", r"\rangle": "⟩", r"\partial": "∂", r"\nabla": "∇",
    r"\oplus": "⊕", r"\otimes": "⊗", r"\circ": "∘",
    r"\quad": " ", r"\qquad": "  ", r"\,": " ", r"\;": " ", r"\!": "",
    r"\left": "", r"\right": "", r"\Big": "", r"\big": "",
    r"\log": "log", r"\ln": "ln", r"\exp": "exp", r"\max": "max",
    r"\min": "min", r"\sup": "sup", r"\inf": "inf", r"\sin": "sin",
    r"\cos": "cos", r"\tan": "tan", r"\lim": "lim", r"\arg": "arg",
    r"\mathbb": "", r"\textbf": "", r"\emph": "",
    r"\begin{cases}": "", r"\end{cases}": "",
    r"\begin{align}": "", r"\end{align}": "",
    r"\nonumber": "", r"\%": "%", r"\&": "&", r"\#": "#",
}

_SUPER_MAP = str.maketrans("0123456789+-=()ni", "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ")
_SUB_MAP = str.maketrans(
    "0123456789aeioruvx", "₀₁₂₃₄₅₆₇₈₉ₐₑᵢₒᵣᵤᵥₓ"
)


def _latex_sup(m):
    c = m.group(1).strip("{}")
    out = ""
    for ch in c:
        if ch == "†":
            out += "†"
        elif ch == ",":
            out += "˙"
        elif ch in "0123456789+-=()ni":
            out += ch.translate(_SUPER_MAP)
        else:
            out += ch
    return out


def _latex_sub(m):
    c = m.group(1).strip("{}")
    return "".join(ch.translate(_SUB_MAP) for ch in c)


def _strip_latex(text: str) -> str:
    """Convert remaining LaTeX fragments to Unicode."""
    def _unwrap(m):
        inner = m.group(1)
        for k, v in sorted(_LATEX_UNICODE.items(), key=lambda x: -len(x[0])):
            inner = inner.replace(k, v)
        for k, v in sorted(_BARE_LATEX.items(), key=lambda x: -len(x[0])):
            inner = inner.replace(k, v)
        inner = re.sub(r"\^(\{[^}]+\}|[a-zA-Z0-9])", _latex_sup, inner)
        inner = re.sub(r"_(\{[^}]+\}|[a-zA-Z0-9])", _latex_sub, inner)
        inner = inner.replace("{", "").replace("}", "")
        return inner.strip()

    text = re.sub(r"\$([^$]+)\$", _unwrap, text)
    for k, v in sorted(_LATEX_UNICODE.items(), key=lambda x: -len(x[0])):
        text = text.replace(k, v)
    for k, v in sorted(_BARE_LATEX.items(), key=lambda x: -len(x[0])):
        text = text.replace(k, v)
    text = re.sub(r"\\frac\{?([^{}]*?)\}?\{?([^{}]*?)\}?(?=\s|[^a-zA-Z{]|$)",
                  r"\1/\2", text)
    text = re.sub(r"\\([a-zA-Z]{1,2})(?=[^a-zA-Z])", r"\1", text)
    text = text.replace("\\{", "{").replace("\\}", "}")
    text = text.replace("\\(", "(").replace("\\)", ")")
    return text


# ---------------------------------------------------------------------------
# Heading anchors for see HTML
# ---------------------------------------------------------------------------

def _slugify(text: str) -> str:
    text = unicodedata.normalize("NFKD", text)
    text = re.sub(r"[^\w\s-]", "", text.lower())
    return re.sub(r"[-\s]+", "-", text).strip("-")


def _add_heading_anchors(md_text: str) -> str:
    heading_map: dict[str, str] = {}

    def _collect(m):
        hashes, title = m.group(1), m.group(2).strip()
        slug = _slugify(title)
        num = re.match(r"^([A-Z0-9]+(?:\.\d+)*\.?)\s", title)
        if num:
            heading_map[num.group(1).rstrip(".")] = slug
        heading_map[title.lower()] = slug
        return f'{hashes} <a id="{slug}"></a>{title}'

    md_text = re.sub(r"^(#{1,6})\s+(.+)$", _collect, md_text,
                     flags=re.MULTILINE)

    def _link_ref(m):
        prefix, number = m.group(1), m.group(2)
        key = number.rstrip(".")
        if key in heading_map:
            return f"[{prefix} {number}](#{heading_map[key]})"
        search = f"{prefix.lower()} {number}".rstrip(".")
        for tk, slug in heading_map.items():
            if search in tk or number in tk:
                return f"[{prefix} {number}](#{slug})"
        return m.group(0)

    md_text = re.sub(
        r"\b(Section|Table|Figure|Fig\.|Appendix|Eq\.|Equation)"
        r"\s+([A-Z0-9]+(?:\.\d+)*)",
        _link_ref, md_text,
    )
    return md_text


# ---------------------------------------------------------------------------
# Deep pipeline orchestration
# ---------------------------------------------------------------------------

def _run_deep_pipeline(
    owner_uid: str, pdf_bytes: bytes, pdf_path: str,
    img_dir: str, article_id: str,
) -> tuple[str, str, list[dict]]:
    """Hybrid pipeline: pymupdf4llm → LLM correction → see + hear HTML.

    Returns (see_html, hear_html, kept_images).
    """
    # 1) pymupdf4llm extraction
    raw_md = pymupdf4llm.to_markdown(pdf_path, write_images=False)
    print(f"[deep] pymupdf4llm: {len(raw_md)} chars")

    # 2) Image extraction + triage
    raw_images = _extract_pdf_images(pdf_bytes, img_dir)
    print(f"[deep] Extracted {len(raw_images)} image(s)")
    kept_images: list[dict] = []
    for img in raw_images:
        result = _triage_image(owner_uid, img["path"])
        if result["action"] == "keep":
            url = _upload_image(article_id, img["name"], img["path"])
            kept_images.append({"url": url, "page": img["page"]})
    print(f"[deep] Kept {len(kept_images)} image(s)")

    # 3) LLM correction (chunked)
    pdoc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    page_count = len(pdoc)
    pdoc.close()

    corrected_chunks: list[str] = []
    for start in range(0, page_count, MAX_PAGES_PER_CHUNK):
        end = min(start + MAX_PAGES_PER_CHUNK, page_count)
        print(f"[deep] Correcting pages {start+1}–{end}")
        chunk_pdf = _extract_page_range(pdf_bytes, start, end)

        frac_s = start / page_count
        frac_e = end / page_count
        cs = int(frac_s * len(raw_md))
        ce = int(frac_e * len(raw_md))
        if cs > 0:
            nl = raw_md.rfind("\n\n", 0, cs + 200)
            if nl > cs - 500:
                cs = nl + 2
        if ce < len(raw_md):
            nl = raw_md.find("\n\n", ce - 200)
            if 0 < nl < ce + 500:
                ce = nl
        raw_chunk = raw_md[cs:ce]

        corrected_chunks.append(_correct_chunk(owner_uid, chunk_pdf, raw_chunk))

    see_md = "\n\n".join(corrected_chunks)
    print(f"[deep] Corrected markdown: {len(see_md)} chars")

    # 4) LaTeX cleanup + heading anchors → see HTML
    see_md = _strip_latex(see_md)
    if kept_images:
        see_md += "\n\n---\n\n## Figures\n\n"
        for i, img in enumerate(kept_images, 1):
            see_md += f"![Figure {i}]({img['url']})\n\n"
    see_md_linked = _add_heading_anchors(see_md)
    see_html = md_lib.markdown(see_md_linked, extensions=["tables", "fenced_code"])

    # 5) TTS pass → hear HTML
    print("[deep] Generating hear markdown...")
    hear_chunks: list[str] = []
    _HEAR_CHUNK = 60000
    pos = 0
    while pos < len(see_md):
        chunk_end = min(pos + _HEAR_CHUNK, len(see_md))
        if chunk_end < len(see_md):
            nl = see_md.rfind("\n\n", pos, chunk_end)
            if nl > pos + _HEAR_CHUNK // 2:
                chunk_end = nl + 2
        chunk = see_md[pos:chunk_end]
        result = orc.chat_completion(
            owner_uid,
            [{"role": "user", "content": f"{_HEAR_PROMPT}\n\n---\n\nDOCUMENT:\n\n{chunk}"}],
            model_key="text",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.1,
            max_tokens=65536,
        )
        result = result.strip()
        if result.startswith("```"):
            result = re.sub(r"^```\w*\n?", "", result)
            result = re.sub(r"\n?```$", "", result)
        hear_chunks.append(result)
        pos = chunk_end

    hear_md = "\n\n".join(hear_chunks)
    print(f"[deep] Hear markdown: {len(hear_md)} chars")
    hear_html = md_lib.markdown(hear_md, extensions=["tables", "fenced_code"])

    return see_html, hear_html, kept_images


# ---------------------------------------------------------------------------
# HTML ↔ plain-text
# ---------------------------------------------------------------------------

class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__()
        self._parts: list[str] = []

    def handle_data(self, d):
        self._parts.append(d)

    def get_text(self):
        return " ".join(self._parts).strip()


def _html_to_text(html: str) -> str:
    ex = _TextExtractor()
    ex.feed(html)
    return re.sub(r" {2,}", " ", ex.get_text())


# ---------------------------------------------------------------------------
# Ear-text extractor — TTS-optimised plain text
# ---------------------------------------------------------------------------

_SKIP_TAGS = frozenset({
    "figcaption", "figure", "nav", "footer", "aside", "style", "script",
    "noscript",
})

_CREDIT_RE = re.compile(
    r"(?:credit|photo|image|photograph|illustration)\s*[:—–-]?\s*"
    r"(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+)*\s*/\s*)*"
    r"[A-Z][A-Za-z\s/,.'&-]+",
    re.IGNORECASE,
)
_ALLCAPS_CREDIT_RE = re.compile(
    r"\b[A-Z]{2,}(?:[/\s]+[A-Z]{2,}){1,}\b"
)
_BARE_URL_STRIP_RE = re.compile(
    r"https?://\S+"
)


class _EarTextExtractor(HTMLParser):
    """HTMLParser that skips non-narrative elements and photo credits."""

    def __init__(self):
        super().__init__()
        self._parts: list[str] = []
        self._skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in _SKIP_TAGS:
            self._skip_depth += 1
        if tag in ("p", "div", "br", "li", "tr", "blockquote",
                    "h1", "h2", "h3", "h4", "h5", "h6"):
            self._parts.append("\n")

    def handle_endtag(self, tag):
        if tag in _SKIP_TAGS and self._skip_depth > 0:
            self._skip_depth -= 1
        if tag in ("p", "div", "li", "tr", "blockquote",
                    "h1", "h2", "h3", "h4", "h5", "h6"):
            self._parts.append("\n")

    def handle_data(self, data):
        if self._skip_depth > 0:
            return
        self._parts.append(data)

    def get_text(self) -> str:
        return "".join(self._parts)


def _extract_ear_text(html: str) -> str:
    """Produce clean, TTS-ready plain text from article HTML.

    Strips: title heading, non-narrative tags (figcaption, nav, footer,
    figure, aside, script, style), bare URLs, photo/image credits,
    all-caps credit lines, and excess whitespace.
    """
    body = re.sub(r"^\s*<h[12][^>]*>[\s\S]*?</h[12]>\s*", "", html,
                  count=1, flags=re.IGNORECASE)
    body = re.sub(r"<img[^>]*>", "", body)

    ex = _EarTextExtractor()
    ex.feed(body)
    text = ex.get_text()

    text = _BARE_URL_STRIP_RE.sub("", text)
    text = _CREDIT_RE.sub("", text)
    text = _ALLCAPS_CREDIT_RE.sub("", text)

    lines = []
    for line in text.split("\n"):
        stripped = line.strip()
        if not stripped:
            if lines and lines[-1] != "":
                lines.append("")
            continue
        lines.append(stripped)

    text = "\n".join(lines).strip()
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text


_BARE_URL_RE = re.compile(
    r'(?<!["\'>=/])(?<!\bhref=["\'])(?<!\bsrc=["\'])'
    r"(https?://[^\s<>\"')\]]+)",
)

def _autolink_html(html: str) -> str:
    """Wrap bare URLs in HTML that aren't already inside <a> or <img> tags."""
    def _replace(m: re.Match) -> str:
        url = m.group(1).rstrip(".,;:)")
        return f'<a href="{url}" target="_blank" rel="noopener noreferrer">{url}</a>'

    parts = re.split(r"(<a\b[^>]*>.*?</a>|<img\b[^>]*>)", html, flags=re.DOTALL)
    result = []
    for i, part in enumerate(parts):
        if i % 2 == 0:  # outside existing <a>/<img> tags
            part = _BARE_URL_RE.sub(_replace, part)
        result.append(part)
    return "".join(result)


# ---------------------------------------------------------------------------
# Source URL extraction
# ---------------------------------------------------------------------------

def _extract_source_url(md_text: str, drive_file_name: str) -> str:
    # Strip embedded image markdown and HTML img tags before scanning
    clean = re.sub(r"!\[.*?\]\(https?://\S+?\)", "", md_text[:4000])
    clean = re.sub(r'<img[^>]+src="[^"]*"[^>]*>', "", clean)
    clean = re.sub(r"[*_\[\]!]", "", clean)

    arxiv_m = re.search(r"(\d{4}\.\d{4,5})(v\d+)?", drive_file_name)
    if not arxiv_m:
        arxiv_m = re.search(r"arXiv[:\s]*(\d{4}\.\d{4,5})(v\d+)?", clean, re.IGNORECASE)
    if arxiv_m:
        return f"https://arxiv.org/abs/{arxiv_m.group(1)}"

    for m in re.finditer(r"https?://\S+", clean):
        url = m.group(0)
        url = re.sub(r"[)\]]+$", "", url).rstrip(".,;:")
        if "firebasestorage" in url or "googleapis.com" in url:
            continue
        return url

    m = re.search(r"(\w[\w.-]+\.(?:com|org|net|gov|edu|io)/\S+)", clean)
    if m:
        url = re.sub(r"[)\]]+$", "", m.group(1)).rstrip(".,;:")
        if "firebasestorage" not in url and "googleapis.com" not in url:
            return "https://" + url

    name_match = re.match(
        r"([\w.-]+\.(?:com|org|net|gov|edu|io))[-–—\s]+(.+?)\.pdf$",
        drive_file_name, re.IGNORECASE,
    )
    if not name_match:
        return ""

    domain = name_match.group(1)
    title_hint = name_match.group(2).replace("-", " ")

    try:
        ai_client = genai.Client(api_key=GEMINI_API_KEY.value)
        resp = ai_client.models.generate_content(
            model=TEXT_MODEL,
            contents=[{
                "role": "user",
                "parts": [{
                    "text": (
                        f"Find the exact URL for this article on {domain}:\n"
                        f'"{title_hint}"\n\n'
                        "Return ONLY the full URL (https://…), nothing else."
                    ),
                }],
            }],
            config=genai_types.GenerateContentConfig(
                temperature=0.0,
                max_output_tokens=256,
                thinking_config=genai_types.ThinkingConfig(thinking_budget=0),
                tools=[genai_types.Tool(google_search=genai_types.GoogleSearch())],
            ),
        )
        found = (resp.text or "").strip()
        url_m = re.search(r"https?://\S+", found)
        if url_m:
            return url_m.group(0).rstrip(".,;:)")
    except Exception as e:
        print(f"[url] Grounded search failed for {drive_file_name}: {e}")

    return "https://" + domain


# ---------------------------------------------------------------------------
# Core: process a single PDF
# ---------------------------------------------------------------------------

def _drudge_headline(owner_uid: str, title: str) -> str:
    try:
        return orc.chat_completion(
            owner_uid,
            [{"role": "user", "content": (
                "You are the editor of the Drudge Report. Given an article "
                "title, rewrite it as a punchy Drudge Report-style headline. "
                "Rules:\n"
                "- ALL CAPS\n"
                "- Short (3-8 words ideal, never more than 12)\n"
                "- Dramatic, urgent, attention-grabbing\n"
                "- Use ellipsis (...) sparingly\n"
                "- Can drop articles (a, the) for punch\n"
                "- Lean tabloid: provocative but not misleading\n"
                "- Return ONLY the headline, nothing else\n\n"
                f"Original title: {title}"
            )}],
            model_key="text",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.9,
            max_tokens=100,
        ).strip().strip("\"'")
    except Exception as e:
        print(f"[process] Drudge title generation failed: {e}")
        return ""


def _process_pdf(pdf_bytes: bytes, drive_file_id: str,
                 drive_file_name: str, drive_created_time: str = "",
                 owner_uid: str = "",
                 existing_article_id: str = "",
                 overrides: dict | None = None) -> dict:
    """overrides (direct ingest): sourceUrl/title/publishedAt supplied by the
    sender are used as given instead of extracted or LLM-guessed."""
    overrides = overrides or {}
    with tempfile.TemporaryDirectory() as tmp:
        pdf_path = os.path.join(tmp, "source.pdf")
        img_dir = os.path.join(tmp, "images")
        os.makedirs(img_dir)

        with open(pdf_path, "wb") as f:
            f.write(pdf_bytes)

        # Compute raw PDF word count before any LLM processing
        raw_md_for_wc = pymupdf4llm.to_markdown(pdf_path, write_images=False)
        pdf_word_count = len(raw_md_for_wc.split())
        print(f"[process] Raw PDF word count: {pdf_word_count}")
        del raw_md_for_wc

        db = firestore.client()
        if existing_article_id:
            doc_ref = db.collection("articles").document(existing_article_id)
            article_id = existing_article_id
        else:
            doc_ref = db.collection("articles").document()
            article_id = doc_ref.id

        # --- Route to the appropriate pipeline ---
        pipeline = _route_pipeline(owner_uid, pdf_bytes)
        print(f"[process] Router chose: {pipeline}")

        hear_html = None
        if pipeline == PIPELINE_DEEP:
            full_html, hear_html, kept_images = _run_deep_pipeline(
                owner_uid, pdf_bytes, pdf_path, img_dir, article_id,
            )
            full_text = _html_to_text(full_html)
            source_url = overrides.get("sourceUrl") or _extract_source_url(
                full_text[:3000], drive_file_name,
            )
        else:
            md_text, kept_images = _run_simple_pipeline(
                owner_uid, pdf_path, img_dir, article_id,
            )
            full_html = md_lib.markdown(
                md_text, extensions=["tables", "fenced_code"]
            )
            full_html = _autolink_html(full_html)
            full_text = _html_to_text(full_html)
            source_url = overrides.get("sourceUrl") or _extract_source_url(
                md_text, drive_file_name,
            )

        # Final safeguard: never store a firebasestorage URL as sourceUrl
        if "firebasestorage" in source_url or "googleapis.com/v0/" in source_url:
            print(f"[process] Rejected firebasestorage sourceUrl, clearing")
            source_url = ""

        # --- Metadata: title + tags + date ---
        print(f"[process] Extracting metadata (title, tags, date)…")
        excerpt = full_text[:3000]
        meta_text = orc.chat_completion(
            owner_uid,
            [{"role": "user", "content": (
                "You are given the beginning of an article. Return exactly "
                "three lines:\n"
                "Line 1: The original headline/title of the article exactly "
                "as it appears in the text. Do NOT rewrite or paraphrase it.\n"
                "Line 2: 3-5 short category tags as a comma-separated list.\n"
                "Line 3: The publication date of the article in YYYY-MM-DD "
                "format. If no date can be found, write NONE.\n"
                "Return NOTHING else — no labels, no quotes, no explanation."
                f"\n\n{excerpt}"
            )}],
            model_key="text",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.0,
            max_tokens=1024,
        )

        meta_lines = meta_text.strip().splitlines()
        title = (meta_lines[0].strip().strip("\"'") if meta_lines
                 else drive_file_name.replace(".pdf", ""))
        if overrides.get("title"):
            title = overrides["title"]
        tags_line = meta_lines[1] if len(meta_lines) > 1 else ""
        tags = [t.strip().lower() for t in tags_line.split(",")
                if t.strip()][:5]

        published_at = None
        date_line = meta_lines[2].strip() if len(meta_lines) > 2 else ""
        if overrides.get("publishedAt"):
            date_line = overrides["publishedAt"]
        if date_line and date_line.upper() != "NONE":
            try:
                published_at = datetime.fromisoformat(date_line)
            except ValueError:
                pass

        uploaded_at = None
        if drive_created_time:
            try:
                uploaded_at = datetime.fromisoformat(
                    drive_created_time.replace("Z", "+00:00")
                )
            except ValueError:
                pass

        # --- Drudge-style headline ---
        print(f"[process] Generating drudge headline…")
        drudge_title = _drudge_headline(owner_uid, title)

        if not existing_article_id:
            # --- Store PDF in Storage ---
            bucket = storage.bucket()
            pdf_blob = bucket.blob(f"pdfs/{article_id}/{drive_file_name}")
            pdf_blob.upload_from_string(pdf_bytes, content_type="application/pdf")

            # --- Guard against concurrent sync writing the same Drive file ---
            dup = (
                db.collection("articles")
                .where("driveFileId", "==", drive_file_id)
                .limit(1)
                .get()
            )
            if dup:
                print(f"[process] Skipping {drive_file_name!r} – already ingested by concurrent sync")
                return {"articleId": dup[0].id, "title": "duplicate-skipped", "pipeline": pipeline}

        # --- Write Firestore doc ---
        drive_url = (f"https://drive.google.com/file/d/{drive_file_id}/view"
                     if drive_file_id else None)

        ear_text = ""
        if hear_html:
            ear_text = _html_to_text(hear_html)
        elif full_html:
            ear_text = _extract_ear_text(full_html)
        print(f"[process] earText: {len(ear_text)} chars")

        # --- cleanr spine for the ears artifact (deterministic, best-effort) ---
        spine_ready = _build_and_upload_spine(article_id, pdf_bytes)

        doc_data = {
            "title": title,
            "drudgeTitle": drudge_title,
            "sourceUrl": source_url,
            "driveUrl": drive_url,
            "fullText": full_text,
            "fullHtml": full_html,
            "earText": ear_text,
            "tags": tags,
            "imageUrl": None,
            "createdAt": firestore.SERVER_TIMESTAMP,
            "processedAt": firestore.SERVER_TIMESTAMP,
            "publishedAt": published_at,
            "uploadedAt": uploaded_at,
            "lastReadAt": None,
            "pdfWordCount": pdf_word_count,
            "summaries": {},
            "extrapolations": {"before": [], "after": []},
            "ttsLastPosition": {},
            "driveFileId": drive_file_id,
            "driveFileName": drive_file_name,
            "pipeline": pipeline,
            "userId": owner_uid,
            "spineReady": spine_ready,
            # cleanr ears artifact not built yet; generateEars (Node) fills it in.
            "earsStatus": "pending" if spine_ready else "unavailable",
        }
        if hear_html:
            doc_data["hearHtml"] = hear_html
            doc_data["hearText"] = _html_to_text(hear_html)
        if overrides:
            doc_data["status"] = "ready"
            doc_data["ingestError"] = firestore.DELETE_FIELD

        if existing_article_id:
            # Reprocessing: preserve createdAt/uploadedAt/lastReadAt, clear old artifacts
            doc_data.pop("createdAt", None)
            doc_data.pop("uploadedAt", None)
            doc_data.pop("lastReadAt", None)
            doc_data["imageUrl"] = None
            doc_data["summaries"] = {}
            doc_data["extrapolations"] = {"before": [], "after": []}
            doc_data["ttsLastPosition"] = {}
            doc_data["ttsFiles"] = {}
            doc_data["ttsStyleInstruction"] = firestore.DELETE_FIELD
            # Clear prior cleanr ears artifact so generateEars rebuilds it
            doc_data["cleanrMeta"] = firestore.DELETE_FIELD
            doc_data["cleanrNonlang"] = firestore.DELETE_FIELD
            doc_data["earsDescribed"] = firestore.DELETE_FIELD
            # Clear ttsSync subcollection
            for sync_doc in doc_ref.collection("ttsSync").stream():
                sync_doc.reference.delete()
            print(f"[process] Reprocessing article '{title[:50]}' in-place…")
            doc_ref.update(doc_data)
        else:
            print(f"[process] Writing article '{title[:50]}' to Firestore…")
            doc_ref.set(doc_data)

        print(f"[process] ✓ Article saved: {article_id} — '{title[:50]}'")
        return {"articleId": article_id, "title": title, "pipeline": pipeline}


# ---------------------------------------------------------------------------
# Shared sync logic
# ---------------------------------------------------------------------------

def _get_existing_drive_ids_fast() -> set:
    """Fetch only driveFileId field from all articles (minimal read)."""
    db = firestore.client()
    docs = db.collection("articles").select(["driveFileId"]).stream()
    return {d.to_dict().get("driveFileId") for d in docs} - {None, ""}


MAX_SYNC_FAILURES = 3  # skip a file after this many consecutive failures


def _get_sync_failures() -> dict[str, int]:
    """Return {driveFileId: failCount} for files that have failed processing."""
    db = firestore.client()
    docs = db.collection("syncFailures").stream()
    return {d.id: d.to_dict().get("count", 0) for d in docs}


def _record_sync_failure(drive_file_id: str, file_name: str, error: str):
    """Increment failure counter for a Drive file so it gets skipped later."""
    db = firestore.client()
    ref = db.collection("syncFailures").document(drive_file_id)
    snap = ref.get()
    count = (snap.to_dict().get("count", 0) if snap.exists else 0) + 1
    ref.set({
        "count": count,
        "fileName": file_name,
        "lastError": error[:500],
        "lastAttempt": firestore.SERVER_TIMESTAMP,
    })
    return count


def _clear_sync_failure(drive_file_id: str):
    """Remove failure record after successful processing."""
    db = firestore.client()
    db.collection("syncFailures").document(drive_file_id).delete()


def _sync_impl(scan_limit: int = MAX_PDFS, max_new: int = 0,
               owner_uid: str = "") -> dict:
    """
    scan_limit: how many Drive files to list (for finding new ones).
    max_new: cap on how many new PDFs to process (0 = all found).
    owner_uid: UID stamped on created articles for per-user access control.
    """
    folder_id = orc.get_drive_folder_id(owner_uid, DRIVE_FOLDER_ID.value.strip())
    print(f"[sync] Starting sync for folder: {folder_id!r}  "
          f"scan_limit={scan_limit}  max_new={max_new}")

    drive = _get_drive_service()

    files = _list_drive_pdfs(drive, folder_id, limit=scan_limit)
    print(f"[sync] Drive returned {len(files)} PDF(s)")

    existing = _get_existing_drive_ids_fast()
    print(f"[sync] Already ingested: {len(existing)} articles")

    failures = _get_sync_failures()
    blocked = {fid for fid, cnt in failures.items() if cnt >= MAX_SYNC_FAILURES}
    if blocked:
        print(f"[sync] Skipping {len(blocked)} file(s) with >= {MAX_SYNC_FAILURES} failures")

    new_files = [f for f in files
                 if f["id"] not in existing and f["id"] not in blocked
                 and not (f.get("description") or "").startswith(ARCHIVE_MARKER)]
    total_new = len(new_files)
    if max_new > 0:
        new_files = new_files[:max_new]
    print(f"[sync] New files found: {total_new}, processing: {len(new_files)}")

    if not new_files:
        return {"added": [], "errors": [], "remaining": 0,
                "found": 0, "message": "No new PDFs found."}

    added: list[dict] = []
    errors: list[dict] = []

    for i, f in enumerate(new_files):
        print(f"[sync] Processing {i+1}/{len(new_files)}: {f['name'][:70]}")
        # Record attempt *before* processing so OOM crashes still get tracked
        _record_sync_failure(f["id"], f["name"], "in_progress (possible OOM)")
        try:
            pdf_bytes = _download_pdf(drive, f["id"])
            result = _process_pdf(
                pdf_bytes, f["id"], f["name"],
                drive_created_time=f.get("createdTime", ""),
                owner_uid=owner_uid,
            )
            added.append(result)
            _clear_sync_failure(f["id"])
        except Exception as e:
            cnt = _record_sync_failure(f["id"], f["name"], str(e))
            errors.append({"fileName": f["name"], "error": str(e),
                           "failCount": cnt})
            print(f"[sync] ✗ Failed ({cnt}/{MAX_SYNC_FAILURES}): "
                  f"{f['name'][:60]} — {e}")

    remaining = total_new - len(new_files)
    msg = f"Added {len(added)} article(s)."
    if errors:
        msg += f" {len(errors)} failed."
    if remaining > 0:
        msg += f" {remaining} more new PDFs waiting."
    return {"added": added, "errors": errors, "remaining": remaining,
            "found": total_new, "message": msg}


# ---------------------------------------------------------------------------
# Cloud Functions
# ---------------------------------------------------------------------------

@https_fn.on_call(
    secrets=[GEMINI_API_KEY, DRIVE_FOLDER_ID, OWNER_UID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    min_instances=1,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def sync_drive(req: https_fn.CallableRequest) -> dict:
    """On-demand sync triggered by the frontend Update button."""
    uid = _require_allowed_user(req)
    return _sync_impl(scan_limit=500, max_new=10, owner_uid=uid)


@https_fn.on_call(
    secrets=[GEMINI_API_KEY, DRIVE_FOLDER_ID, OWNER_UID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def bulk_sync(req: https_fn.CallableRequest) -> dict:
    """Bulk import: scans more Drive files, processes up to batch_size new ones."""
    uid = _require_allowed_user(req)
    data = req.data or {}
    scan_limit = min(int(data.get("scanLimit", 500)), 3500)
    batch_size = min(int(data.get("batchSize", 25)), 50)
    return _sync_impl(scan_limit=scan_limit, max_new=batch_size, owner_uid=uid)


@scheduler_fn.on_schedule(
    schedule="every 5 minutes",
    secrets=[GEMINI_API_KEY, DRIVE_FOLDER_ID, OWNER_UID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def sync_drive_scheduled(event: scheduler_fn.ScheduledEvent) -> None:
    """Automatic polling sync running every 5 minutes."""
    _sync_impl(scan_limit=500, max_new=5, owner_uid=OWNER_UID.value.strip())


@https_fn.on_call(
    secrets=[GEMINI_API_KEY],
    memory=options.MemoryOption.GB_1,
    timeout_sec=900,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def describe_ears(req: https_fn.CallableRequest) -> dict:
    """Build the "full non-language -> language" ears variant: render each
    detected region, have a vision model describe it, splice descriptions into
    the cleanr main text, and overwrite hearHtml/earText with the described
    version (its audio + sync regenerate on next pre-process/playback)."""
    import json
    uid = _require_allowed_user(req)
    article_id = (req.data or {}).get("articleId", "")
    if not article_id:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.INVALID_ARGUMENT,
            message="articleId is required",
        )

    db = firestore.client()
    doc_ref = db.collection("articles").document(article_id)
    snap = doc_ref.get()
    if not snap.exists:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND, message="Article not found")
    article = snap.to_dict()

    main_raw = article.get("cleanrMain")
    regions = article.get("cleanrNonlang") or []
    meta = article.get("cleanrMeta") or []
    if not main_raw:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.FAILED_PRECONDITION,
            message="Ears artifact not built yet; build ears first.")
    if not regions:
        # nothing to describe — described variant equals the default ears
        return {"described": True, "count": 0, "reason": "no-nonlang"}

    bucket = storage.bucket()

    # spine.json (tokens/text) powers regionText + anchorContext
    spine = {}
    try:
        spine_blob = bucket.blob(f"articles/{article_id}/spine.json")
        if spine_blob.exists():
            spine = json.loads(spine_blob.download_as_text())
    except Exception as e:  # noqa: BLE001
        print(f"[describe] spine load failed: {e}")

    drive_file_name = article.get("driveFileName", "")
    pdf_blob = bucket.blob(f"pdfs/{article_id}/{drive_file_name}")
    if not pdf_blob.exists():
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND, message="PDF not found in Storage")
    pdf_bytes = pdf_blob.download_as_bytes()

    # Crop figures from the regions persisted on the artifact (now sourced from
    # the cleanr `assemble` API), so image ids match the ⟦nl…⟧ markers in main.
    images = cleanr_extract.region_images_for(pdf_bytes, regions)
    by_id = {im["id"]: im for im in images}

    # group regions by label (multi-panel figures share one description) else id
    groups: dict[str, list] = {}
    for r in regions:
        key = r.get("label") or r.get("id")
        groups.setdefault(key, []).append(r)

    described_count = 0
    for _, group in groups.items():
        imgs = [by_id[r["id"]]["jpegBase64"] for r in group if r.get("id") in by_id]
        if not imgs:
            continue
        r0 = group[0]
        region_text = ears_describe.region_text_for(spine, by_id.get(r0["id"], {})) \
            if r0.get("kind") == "table" else None
        anchor_ctx = None
        if not r0.get("label") and not r0.get("caption"):
            anchor_ctx = ears_describe.anchor_context_for(spine, r0)
        prompt = ears_describe.build_describe_prompt(
            r0.get("kind"), r0.get("label"), r0.get("caption"),
            r0.get("citedBy") or [], region_text, anchor_ctx)
        content = [{"type": "text", "text": prompt}]
        for b in imgs[:4]:
            content.append({"type": "image_url",
                            "image_url": {"url": "data:image/jpeg;base64," + b}})
        try:
            desc = orc.vision_completion(
                uid, [{"role": "user", "content": content}], model_key="vision",
                gemini_api_key=GEMINI_API_KEY.value, temperature=0.2, max_tokens=8000,
            ).strip()
        except Exception as e:  # noqa: BLE001
            print(f"[describe] region {r0.get('id')} failed: {e}")
            continue
        if not desc:
            continue
        for r in group:
            r["description"] = desc
        described_count += 1

    spoken = ears_describe.substitute_nonlang(main_raw, regions, True)
    ears_html = ears_describe.render_ears_html(spoken, meta)

    update = {
        "hearHtml": ears_html,
        "hearText": spoken,
        "earText": spoken,
        "cleanrNonlang": regions,
        "earsDescribed": True,
    }
    if article.get("ttsFiles"):
        update["ttsFiles"] = {}
    doc_ref.update(update)
    for sync_doc in doc_ref.collection("ttsSync").stream():
        sync_doc.reference.delete()

    print(f"[describe] {article_id}: described {described_count}/{len(groups)} region groups")
    return {"described": True, "count": described_count}


@https_fn.on_call(
    secrets=[GEMINI_API_KEY, DRIVE_FOLDER_ID, OWNER_UID],
    memory=options.MemoryOption.GB_1,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def reprocess_article(req: https_fn.CallableRequest) -> dict:
    """Re-run PDF processing for an existing article, overwriting in-place."""
    uid = _require_allowed_user(req)
    article_id = (req.data or {}).get("articleId", "")
    if not article_id:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.INVALID_ARGUMENT,
            message="articleId is required",
        )

    db = firestore.client()
    doc_ref = db.collection("articles").document(article_id)
    snap = doc_ref.get()
    if not snap.exists:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND,
            message="Article not found",
        )

    article = snap.to_dict()
    drive_file_name = article.get("driveFileName", "")
    drive_file_id = article.get("driveFileId", "")
    bucket = storage.bucket()
    meta = article.get("ingestMeta") or {}

    if article.get("eyesSource") == "html":
        raw = bucket.blob(f"pdfs/{article_id}/reader.html").download_as_text()
        doc_ref.update(_reader_eyes(_build_reader_html(
            raw, article.get("readerImages") or {}, article.get("title", ""), meta,
            article.get("sourceUrl", ""))))
        return {"articleId": article_id, "title": article.get("title", ""),
                "pipeline": "reader-html"}

    # Download the stored PDF from Firebase Storage
    pdf_blob = bucket.blob(f"pdfs/{article_id}/{drive_file_name}")
    if not pdf_blob.exists():
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND,
            message="PDF not found in Storage",
        )
    pdf_bytes = pdf_blob.download_as_bytes()

    result = _process_pdf(
        pdf_bytes, drive_file_id, drive_file_name,
        drive_created_time=article.get("uploadedAt", {}).isoformat()
        if hasattr(article.get("uploadedAt"), "isoformat") else "",
        owner_uid=uid,
        existing_article_id=article_id,
        overrides={
            "sourceUrl": article.get("sourceUrl", ""),
            "title": meta.get("title", ""),
            "publishedAt": meta.get("publishedAt", ""),
        } if article.get("ingestSource") == "onebrowser" else None,
    )
    return result


# ---------------------------------------------------------------------------
# Direct ingest (onebrowser): PDF in, article id out at once
# ---------------------------------------------------------------------------

MAX_INGEST_BYTES = 20 * 1024 * 1024
MIN_READER_WORDS = 50  # thinner reader HTML falls back to the PDF pipeline
_READER_IMAGE_TYPES = {"image/jpeg": "jpg", "image/png": "png",
                       "image/webp": "webp", "image/gif": "gif",
                       "image/avif": "avif"}
# Non-standard types some servers send (Chrome reports what the server said).
_READER_IMAGE_ALIASES = {"image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg",
                         "image/x-png": "image/png"}
_READER_TAGS = {
    "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "a", "ul", "ol", "li",
    "blockquote", "em", "i", "strong", "b", "u", "s", "sub", "sup", "code",
    "pre", "figure", "figcaption", "img", "table", "thead", "tbody", "tfoot",
    "tr", "th", "td", "caption", "dl", "dt", "dd", "abbr", "cite", "q",
    "small", "mark", "time", "span", "div", "section", "article", "header",
}
_READER_ATTRS = {
    "a": {"href", "title"}, "img": {"src", "alt", "title", "width", "height"},
    "td": {"colspan", "rowspan"}, "th": {"colspan", "rowspan", "scope"},
    "time": {"datetime"}, "abbr": {"title"}, "ol": {"start"},
}
_IMG_TAG_RE = re.compile(r"<img\b[^>]*>", re.IGNORECASE)
_IMG_SRC_RE = re.compile(r'\ssrc="([^"]*)"')
_ARTICLE_RE = re.compile(r"<article\b[^>]*>([\s\S]*)</article>", re.IGNORECASE)
_BASE_HREF_RE = re.compile(r'<base\b[^>]*\bhref="([^"]+)"', re.IGNORECASE)
_HREF_RE = re.compile(r'\shref="([^"]*)"')
_EMPTY_BLOCK_RE = re.compile(r"<(p|div|section|span|header)>\s*</\1>")
_HEADING_RE = re.compile(r"<h([1-6])>([\s\S]*?)</h\1>")
_TRAILING_CLOSERS_RE = re.compile(r"^(?:\s*</[a-z0-9]+>)*\s*$")


def _prune_empty_sections(body: str) -> str:
    """Drop page-chrome leftovers Readability keeps: empty blocks, and
    headings with no content before the next same-or-higher heading or the
    end ("RECOMMENDED FOR YOU", "MORE FROM …")."""
    while True:
        prev = body
        body = _EMPTY_BLOCK_RE.sub("", body)
        for m in _HEADING_RE.finditer(body):
            rest = body[m.end():]
            nxt = _HEADING_RE.search(rest)
            between = rest[:nxt.start()] if nxt else rest
            if re.sub(r"<[^>]+>", "", between).strip():
                continue
            if nxt is None and _TRAILING_CLOSERS_RE.match(between) or (
                    nxt and int(nxt.group(1)) <= int(m.group(1))):
                body = body[:m.start()] + body[m.end():]
                break
        if body == prev:
            return body
ARCHIVE_MARKER = "bitsin-ingested"
STALE_INGEST_SEC = 30 * 60
_TRACKING_PARAMS = {"fbclid", "gclid"}


def _normalize_source_url(url: str) -> str:
    """https, lowercase host, no fragment, no utm_*/fbclid/gclid, no trailing
    slash — the same normalisation onebrowser applies before sending."""
    parts = urlsplit(url.strip())
    query = urlencode([
        (k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True)
        if not k.lower().startswith("utm_") and k.lower() not in _TRACKING_PARAMS
    ])
    path = parts.path.rstrip("/") if parts.path not in ("", "/") else ""
    return urlunsplit(("https", parts.netloc.lower(), path, query, ""))


def _decode_reader_images(raw) -> tuple[list[dict], str | None]:
    """Validate the contract-v2 `images` array; unsupported types (e.g. SVG,
    which can carry script) are dropped, and their <img> tags with them."""
    if raw is None:
        return [], None
    if not isinstance(raw, list):
        return [], "images must be an array"
    out = []
    for i, im in enumerate(raw):
        if not isinstance(im, dict) or not str(im.get("cid") or "").strip():
            return [], f"images[{i}] needs a cid"
        ctype = str(im.get("contentType") or "").lower().split(";")[0].strip()
        ctype = _READER_IMAGE_ALIASES.get(ctype, ctype)
        if ctype not in _READER_IMAGE_TYPES:
            continue
        try:
            data = base64.b64decode(im.get("base64") or "", validate=True)
        except (binascii.Error, ValueError):
            return [], f"images[{i}].base64 is not valid base64"
        out.append({"cid": str(im["cid"]).strip(), "contentType": ctype, "data": data})
    return out, None


def _store_reader_images(article_id: str, images: list[dict]) -> dict:
    """Upload each image as its own blob; returns cid → download URL."""
    urls = {}
    for n, im in enumerate(images):
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", im["cid"])[:60]
        name = f"reader-{n:03d}-{safe}.{_READER_IMAGE_TYPES[im['contentType']]}"
        urls[im["cid"]] = _upload_image_bytes(article_id, name, im["data"], im["contentType"])
    return urls


def _build_reader_html(raw_html: str, image_urls: dict, title: str,
                       meta: dict, source_url: str = "") -> str:
    """Readability HTML → bitsin eyes HTML: allowlist-sanitised (it is
    arbitrary web content), cid: images pointed at Storage, and the same
    title + byline head the PDF pipeline produces (ear text strips the title)."""
    # onebrowser sends its whole reader page; the article body is the
    # <article> element (title/byline/date arrive as fields and are rebuilt).
    base = _BASE_HREF_RE.search(raw_html)
    base_url = html_unescape(base.group(1)) if base else source_url
    article = _ARTICLE_RE.search(raw_html)
    clean = nh3.clean(
        article.group(1) if article else raw_html,
        tags=_READER_TAGS, attributes=_READER_ATTRS,
        url_schemes={"http", "https", "mailto", "cid"},
        clean_content_tags={"script", "style", "noscript", "template", "head", "title"},
    )

    def absolute_href(m: re.Match) -> str:
        href = html_unescape(m.group(1))
        if not base_url or not href or href.startswith(("#", "mailto:")) or re.match(r"https?:", href):
            return m.group(0)
        return f' href="{html_escape(urljoin(base_url, href))}"'

    clean = _HREF_RE.sub(absolute_href, clean)

    def point_at_storage(m: re.Match) -> str:
        tag = m.group(0)
        src = _IMG_SRC_RE.search(tag)
        if not src or not src.group(1).lower().startswith("cid:"):
            return ""  # only images sent with the request; no hotlinking
        url = image_urls.get(html_unescape(src.group(1)[4:]))
        if not url:
            return ""
        return tag.replace(src.group(0), f' src="{html_escape(url)}"')

    body = _prune_empty_sections(_IMG_TAG_RE.sub(point_at_storage, clean)).strip()
    byline = " | ".join(x for x in (meta.get("byline"), meta.get("publication"),
                                    meta.get("publishedAt")) if x)
    head = f"<h2>{html_escape(title)}</h2>\n"
    if byline:
        head += f"<p><em>{html_escape(byline)}</em></p>\n"
    return head + body


def _reader_eyes(full_html: str) -> dict:
    full_text = _html_to_text(full_html)
    return {
        "fullHtml": full_html,
        "fullText": full_text,
        "earText": _extract_ear_text(full_html),
        "htmlWordCount": len(full_text.split()),
        "processedAt": firestore.SERVER_TIMESTAMP,
    }


def _json(body: dict, status: int = 200) -> https_fn.Response:
    return https_fn.Response(json.dumps(body), status=status,
                             mimetype="application/json")


def _article_url(article_id: str) -> str:
    return f"https://your-project-id.web.app/article/{article_id}"


def _ingest_retryable(data: dict) -> bool:
    """Failed, or stuck in processing past any plausible run (a lost task)."""
    status = _ingest_status(data)
    if status == "failed":
        return True
    uploaded = data.get("uploadedAt")
    return (status == "processing" and uploaded is not None
            and (datetime.now(timezone.utc) - uploaded).total_seconds() > STALE_INGEST_SEC)


def _ingest_status(data: dict) -> str:
    status = data.get("status")
    if status in ("processing", "failed"):
        return status
    return "ready"


@https_fn.on_request(
    secrets=[INGEST_SECRET, OWNER_UID],
    memory=options.MemoryOption.MB_512,
    timeout_sec=120,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def ingest_external(req: https_fn.Request) -> https_fn.Response:
    """POST a reader-view PDF; returns the article id immediately and queues
    processing. GET ?id=<id> reports processing status. Bearer-secret auth."""
    supplied = (req.headers.get("Authorization") or "").removeprefix("Bearer ").strip()
    if not supplied or not hmac.compare_digest(
            supplied.encode(), INGEST_SECRET.value.strip().encode()):
        return _json({"error": "unauthorized"}, 401)

    owner_uid = OWNER_UID.value.strip()
    db = firestore.client()

    if req.method == "GET":
        article_id = (req.args.get("id") or "").strip()
        if not article_id:
            return _json({"error": "id is required"}, 400)
        snap = db.collection("articles").document(article_id).get()
        if not snap.exists:
            return _json({"error": "not found"}, 404)
        data = snap.to_dict()
        body = {"status": _ingest_status(data)}
        if data.get("ingestError"):
            body["error"] = data["ingestError"]
        return _json(body)

    if req.method != "POST":
        return _json({"error": "method not allowed"}, 405)

    payload = req.get_json(silent=True) or {}
    reader_email = (payload.get("readerEmail") or "").strip().lower()
    if reader_email:
        owner_email = (fb_auth.get_user(owner_uid).email or "").lower()
        if reader_email != owner_email:
            return _json({"error": "reader is not a bitsin user"}, 403)

    filename = (payload.get("filename") or "").replace("/", "-").strip()
    source_url = (payload.get("sourceUrl") or "").strip()
    pdf_b64 = payload.get("pdfBase64") or ""
    if not filename or not source_url or not pdf_b64:
        return _json({"error": "pdfBase64, filename and sourceUrl are required"}, 400)
    if not source_url.lower().startswith(("http://", "https://")):
        return _json({"error": "sourceUrl must be an http(s) URL"}, 400)
    if len(pdf_b64) > MAX_INGEST_BYTES * 4 // 3 + 4:
        return _json({"error": "PDF exceeds 20 MB"}, 413)
    try:
        pdf_bytes = base64.b64decode(pdf_b64, validate=True)
    except (binascii.Error, ValueError):
        return _json({"error": "pdfBase64 is not valid base64"}, 400)
    if len(pdf_bytes) > MAX_INGEST_BYTES:
        return _json({"error": "PDF exceeds 20 MB"}, 413)
    if not pdf_bytes.startswith(b"%PDF"):
        return _json({"error": "payload is not a PDF"}, 400)
    if not filename.lower().endswith(".pdf"):
        filename += ".pdf"
    reader_html = payload.get("readerHtml")
    if not isinstance(reader_html, str) or not reader_html.strip():
        reader_html = ""
    images, image_error = _decode_reader_images(payload.get("images")) if reader_html else ([], None)
    if image_error:
        return _json({"error": image_error}, 400)
    if len(pdf_bytes) + sum(len(im["data"]) for im in images) > MAX_INGEST_BYTES:
        return _json({"error": "PDF and images exceed 20 MB"}, 413)

    norm_url = _normalize_source_url(source_url)
    candidates = list({norm_url, source_url})
    dup = (db.collection("articles")
           .where("sourceUrl", "in", candidates).limit(1).get())
    if dup and not _ingest_retryable(dup[0].to_dict()):
        return _json({"articleId": dup[0].id, "status": "exists",
                      "url": _article_url(dup[0].id)})

    # A failed or stuck earlier attempt is retried in place, keeping its id.
    doc_ref = dup[0].reference if dup else db.collection("articles").document()
    article_id = doc_ref.id

    bucket = storage.bucket()
    bucket.blob(f"pdfs/{article_id}/{filename}").upload_from_string(
        pdf_bytes, content_type="application/pdf")
    if reader_html:
        bucket.blob(f"pdfs/{article_id}/reader.html").upload_from_string(
            reader_html, content_type="text/html; charset=utf-8")

    published_at = None
    published_raw = (payload.get("publishedAt") or "").strip()
    if published_raw:
        try:
            published_at = datetime.fromisoformat(published_raw[:10])
        except ValueError:
            published_raw = ""

    title = (payload.get("title") or "").strip()
    display_title = title or re.sub(r"\.pdf$", "", filename, flags=re.IGNORECASE)
    ingest_meta = {
        "title": title,
        "byline": (payload.get("byline") or "").strip(),
        "publication": (payload.get("publication") or "").strip(),
        "publishedAt": published_raw,
    }

    # Contract v2: readerHtml is the eyes source — ready at once, no PDF
    # extraction. The PDF is kept for the Drive archive (and the fallback).
    eyes = None
    if reader_html:
        image_urls = _store_reader_images(article_id, images)
        eyes = _reader_eyes(_build_reader_html(reader_html, image_urls,
                                               display_title, ingest_meta, norm_url))
        if eyes["htmlWordCount"] < MIN_READER_WORDS:
            print(f"[ingest] {article_id}: reader HTML has {eyes['htmlWordCount']} "
                  f"words; falling back to the PDF pipeline")
            eyes = None
        else:
            eyes.update({
                "status": "ready", "eyesSource": "html", "pipeline": "reader-html",
                "readerImages": image_urls, "spineReady": False,
                "earsStatus": "unavailable",
            })

    doc_ref.set({
        "title": display_title,
        "drudgeTitle": "",
        "sourceUrl": norm_url,
        "driveUrl": None,
        "fullText": "",
        "fullHtml": "",
        "earText": "",
        "tags": [],
        "imageUrl": None,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "uploadedAt": datetime.now(timezone.utc),
        "publishedAt": published_at,
        "lastReadAt": None,
        "summaries": {},
        "extrapolations": {"before": [], "after": []},
        "ttsLastPosition": {},
        "driveFileName": filename,
        "userId": owner_uid,
        "status": "processing",
        "ingestSource": "onebrowser",
        "ingestMeta": ingest_meta,
        **(eyes or {}),
    })

    try:
        # The Python admin SDK posts task data unwrapped, but the Python task
        # handler reads it from a "data" key — wrap it here.
        fb_functions.task_queue("processIngested").enqueue(
            {"data": {"articleId": article_id}})
    except Exception as e:
        print(f"[ingest] enqueue failed for {article_id}: {e}")
        doc_ref.update({"status": "failed", "ingestError": f"could not queue processing: {e}"})
        return _json({"error": "could not queue processing"}, 500)

    if eyes:
        print(f"[ingest] ready {article_id} from reader HTML "
              f"({eyes['htmlWordCount']} words, {len(images)} images) ← {norm_url}")
        return _json({"articleId": article_id, "status": "ready",
                      "url": _article_url(article_id)})
    print(f"[ingest] queued {article_id} ← {norm_url}")
    return _json({"articleId": article_id, "status": "processing",
                  "url": _article_url(article_id)}, 202)


def _enrich_reader_article(doc_ref, data: dict) -> None:
    """Reader-HTML articles are readable on arrival; tags and the drudge
    headline follow here. Best effort — reading never waits on them."""
    owner_uid = OWNER_UID.value.strip()
    update = {}
    try:
        tags_text = orc.chat_completion(
            owner_uid,
            [{"role": "user", "content": (
                "Given the beginning of an article, return 3-5 short category "
                "tags (single words or two-word phrases) as a comma-separated "
                "list. Return NOTHING else.\n\n" + (data.get("fullText") or "")[:3000]
            )}],
            model_key="text",
            gemini_api_key=GEMINI_API_KEY.value,
            temperature=0.0,
            max_tokens=100,
        )
        update["tags"] = [t.strip().strip(".").lower() for t in tags_text.split(",")
                          if t.strip()][:5]
    except Exception as e:
        print(f"[ingest] tags failed for {doc_ref.id}: {e}")
    drudge = _drudge_headline(owner_uid, data.get("title", ""))
    if drudge:
        update["drudgeTitle"] = drudge
    if update:
        doc_ref.update(update)


def _archive_to_drive(doc_ref, article_id: str, filename: str,
                      pdf_bytes: bytes, source_url: str) -> None:
    """Best effort: copy the PDF into the PrinterFriendly folder through the
    owner's Apps Script web app (scripts/drive-archive.gs) and link it."""
    url = ARCHIVE_URL.value.strip()
    if not url.startswith("https://"):
        return
    try:
        resp = httpx.post(url, json={
            "secret": ARCHIVE_SECRET.value.strip(),
            "articleId": article_id,
            "filename": filename,
            "sourceUrl": source_url,
            "pdfBase64": base64.b64encode(pdf_bytes).decode(),
        }, follow_redirects=True, timeout=120)
        result = resp.json()
        if not result.get("fileId"):
            raise RuntimeError(result.get("error") or f"HTTP {resp.status_code}")
        doc_ref.update({
            "driveFileId": result["fileId"],
            "driveUrl": f"https://drive.google.com/file/d/{result['fileId']}/view",
            "archiveError": firestore.DELETE_FIELD,
        })
        print(f"[ingest] archived {article_id} → Drive {result['fileId']}")
    except Exception as e:
        print(f"[ingest] archive failed for {article_id}: {e}")
        doc_ref.update({"archiveError": str(e)[:300]})


@tasks_fn.on_task_dispatched(
    retry_config=options.RetryConfig(max_attempts=1),
    rate_limits=options.RateLimits(max_concurrent_dispatches=2),
    secrets=[GEMINI_API_KEY, OWNER_UID, ARCHIVE_SECRET, ARCHIVE_URL],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def processIngested(req: tasks_fn.CallableRequest) -> None:
    article_id = (req.data or {}).get("articleId", "")
    db = firestore.client()
    doc_ref = db.collection("articles").document(article_id)
    snap = doc_ref.get()
    if not snap.exists:
        print(f"[ingest] {article_id} vanished before processing")
        return
    data = snap.to_dict()
    if data.get("eyesSource") == "html":
        _enrich_reader_article(doc_ref, data)
        pdf_bytes = storage.bucket().blob(
            f"pdfs/{article_id}/{data['driveFileName']}").download_as_bytes()
        _archive_to_drive(doc_ref, article_id, data["driveFileName"], pdf_bytes,
                          data.get("sourceUrl", ""))
        return
    if data.get("status") != "processing":
        print(f"[ingest] {article_id} is {data.get('status')!r}, skipping")
        return

    filename = data["driveFileName"]
    meta = data.get("ingestMeta") or {}
    try:
        pdf_bytes = storage.bucket().blob(
            f"pdfs/{article_id}/{filename}").download_as_bytes()
        _process_pdf(
            pdf_bytes, "", filename,
            owner_uid=OWNER_UID.value.strip(),
            existing_article_id=article_id,
            overrides={
                "sourceUrl": data.get("sourceUrl", ""),
                "title": meta.get("title", ""),
                "publishedAt": meta.get("publishedAt", ""),
            },
        )
    except Exception as e:
        print(f"[ingest] ✗ {article_id}: {e}")
        doc_ref.update({"status": "failed", "ingestError": str(e)[:500]})
        return
    _archive_to_drive(doc_ref, article_id, filename, pdf_bytes,
                      data.get("sourceUrl", ""))
