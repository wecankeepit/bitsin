"""Bitsin Drive Sync – mirrors PDFs from a Google Drive folder into Firestore articles.

Two extraction pipelines are available, selected automatically by an LLM router:

  SIMPLE (pymupdf4llm) — fast, good for single-column articles from news/blog sources:
    pymupdf4llm → cleanup → AI beautify → HTML → plain text

  DEEP (hybrid correction) — high-fidelity, for academic/complex PDFs:
    pymupdf4llm → AI correction (page pictures + raw markdown) → LaTeX cleanup
    → see HTML (visual) + listening pass → hear HTML (audio-optimised)

Both paths share: source URL extraction, title/tags/date extraction, Firestore write.
"""

import os
import re
import io
import uuid
import tempfile
import time
import base64
import binascii
import hashlib
import hmac
import json
from datetime import datetime, timedelta, timezone
from html import escape as html_escape, unescape as html_unescape
from html.parser import HTMLParser
from urllib.parse import quote, urlsplit, urlunsplit, parse_qsl, urlencode, urljoin

from firebase_functions import https_fn, scheduler_fn, tasks_fn, options
from firebase_functions.params import SecretParam
from firebase_admin import initialize_app, firestore, storage, auth as fb_auth
from firebase_admin import functions as fb_functions
import google.auth
from google.cloud.firestore_v1.base_query import FieldFilter
from googleapiclient.discovery import build as build_service
from googleapiclient.http import MediaIoBaseDownload
import pymupdf
import pymupdf4llm
from PIL import Image
import markdown as md_lib
import httpx
import nh3
import unicodedata

import ai
import people
import cleanr_extract
import ears_describe

initialize_app()

DRIVE_FOLDER_ID = SecretParam("DRIVE_FOLDER_ID")
OWNER_UID = ai.OWNER_UID
INGEST_SECRET = SecretParam("BITSIN_INGEST_SECRET")
ARCHIVE_SECRET = SecretParam("BITSIN_ARCHIVE_SECRET")
ARCHIVE_URL = SecretParam("DRIVE_ARCHIVE_URL")


def _require_own_article(uid: str, article: dict | None) -> None:
    """Every article belongs to one person (same rule as functions/src/auth.ts)."""
    if not article or article.get("userId") != uid:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND, message="Article not found")


MAX_PDFS = 500
IMAGE_MIN_AREA = 15000
IMAGE_MAX_ASPECT_RATIO = 10.0
MAX_PAGES_PER_CHUNK = 6  # corrected word for word in one answer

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
            supportsAllDrives=True,
            includeItemsFromAllDrives=True,
            fields="nextPageToken,files(id,name,createdTime,description,size)",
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
# LLM pipeline router
# ---------------------------------------------------------------------------

_ROUTE_PROMPT = """\
You are a document classifier. Given a picture of the first page of a PDF, classify it \
into one of two categories:

SIMPLE — single-column articles, news stories, blog posts, magazine pieces, \
reports with straightforward text layout and minimal math or tables.

COMPLEX — academic papers, scientific articles, multi-column layouts, \
math-heavy documents, technical specifications with complex tables, \
formulas, or figures that require precise structural reconstruction.

Respond with ONLY the single word: SIMPLE or COMPLEX\
"""


def _page_pictures(pdf_bytes: bytes, start: int, end: int) -> list[bytes]:
    """Pages [start, end) as JPEGs."""
    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
        shots = [doc[n].get_pixmap(dpi=170) for n in range(start, min(end, len(doc)))]
        return [ai.jpeg(Image.frombytes("RGB", (s.width, s.height), s.samples)) for s in shots]


def _route_pipeline(who: ai.Who, pdf_bytes: bytes) -> str:
    """Show page 1 to a model to decide which extraction pipeline to use."""
    if who.on == "none":
        return PIPELINE_SIMPLE
    try:
        answer = ai.ask(who, _ROUTE_PROMPT, _page_pictures(pdf_bytes, 0, 1), level=1)
        return PIPELINE_DEEP if "COMPLEX" in answer.upper() else PIPELINE_SIMPLE
    except ai.Unavailable:
        raise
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

_TRIAGE_PROMPT = """\
You are triaging the attached images, extracted from an academic PDF. For each \
one, in the order attached, write one line: its number, then KEEP or DISCARD, \
such as "1 KEEP".

DISCARD any of: corporate/company logos (e.g. 'Google Research', 'Google \
DeepMind'), brand marks, publisher emblems, product icons, app icons (including \
the Gemini 4-point star), favicons, badges, Altmetric donuts, journal mastheads, \
decorative stars or shapes, gradient swatches, abstract geometric art, loading \
spinners, navigation elements, social media icons, or QR codes.

KEEP only: data charts, scatter plots, line graphs, bar charts, plots with axes \
and data points, scientific figures, diagrams with labels, flowcharts, \
architecture diagrams, photographs, maps, or medical images.

The deciding question: does this image convey DATA or INFORMATION that a reader \
would lose if it were removed? If not, DISCARD.\
"""


def _triage(who: ai.Who, images: list[dict]) -> list[dict]:
    """The images worth keeping."""
    def look(group: list[dict]) -> list[dict]:
        pictures = []
        for img in group:
            with Image.open(img["path"]) as opened:
                pictures.append(ai.jpeg(opened, 1024))
        try:
            answer = ai.ask(who, _TRIAGE_PROMPT, pictures, level=1)
        except ai.Unavailable:
            raise
        except Exception as e:
            print(f"[triage] {len(group)} image(s) left out: {e}")
            return []
        keep = {int(n) for n in re.findall(r"(\d+)\W*KEEP", answer.upper())}
        return [img for i, img in enumerate(group, 1) if i in keep]

    groups = [images[i:i + ai.MAX_IMAGES] for i in range(0, len(images), ai.MAX_IMAGES)]
    return [img for kept in ai.in_parallel(look, groups) for img in kept]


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
# SIMPLE PIPELINE  (pymupdf4llm → cleanup → AI beautify)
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


def _beautify_one_chunk(who: ai.Who, chunk: str) -> str:
    result = ai.ask(who, f"{_BEAUTIFY_PROMPT}\n\n{chunk}")
    if len(result) < len(chunk) * 0.5:
        # Shortened or cut off: the words matter more than their form.
        print(f"[beautify] {len(result)} chars came back for {len(chunk)}; keeping the original")
        return chunk
    return result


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


def _beautify_markdown(who: ai.Who, md_text: str) -> str:
    chunks = _split_markdown_chunks(md_text, _BEAUTIFY_CHUNK_LIMIT)
    print(f"[beautify] {len(md_text)} chars in {len(chunks)} chunk(s)")
    return "\n\n".join(ai.in_parallel(lambda chunk: _beautify_one_chunk(who, chunk), chunks))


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


def _run_simple_pipeline(who: ai.Who, pdf_path: str, img_dir: str,
                         article_id: str) -> tuple[str, list[dict]]:
    """pymupdf4llm extraction with cleanup, small images dropped, and AI beautify."""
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
    if who.on != "none":
        md_text = _beautify_markdown(who, md_text)

    return md_text, kept_images


# ===================================================================
# DEEP PIPELINE  (pymupdf4llm + AI correction → see + hear HTML)
# ===================================================================

_CORRECT_PROMPT = """\
You are a meticulous proofreader. Below is machine-extracted Markdown from \
a PDF, and pictures of its pages are attached in order. The extraction is approximately correct but contains errors.

Compare the extracted text against the pictures page by page and fix \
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

_HEAR_CHUNK_LIMIT = 20_000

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


def _cut_near(text: str, at: int, reach: int = 500) -> int:
    """The paragraph break nearest to `at`. A chunk's end and the next one's start are the same cut, so no text is lost or doubled."""
    if at <= 0 or at >= len(text):
        return max(0, min(at, len(text)))
    before = text.rfind("\n\n", max(0, at - reach), at)
    after = text.find("\n\n", at, at + reach)
    breaks = [b + 2 for b in (before, after) if b >= 0]
    return min(breaks, key=lambda b: abs(b - at)) if breaks else at


def _correct_chunk(who: ai.Who, pictures: list[bytes], raw_md_chunk: str) -> str:
    """Page pictures + raw markdown to a model for correction."""
    result = ai.ask(who, f"{_CORRECT_PROMPT}\n\n---\n\nMACHINE-EXTRACTED TEXT:\n\n{raw_md_chunk}", pictures)
    if len(result) < len(raw_md_chunk) * 0.5:
        print(f"[deep] {len(result)} chars came back for {len(raw_md_chunk)}; keeping the extraction")
        return raw_md_chunk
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
    who: ai.Who, pdf_bytes: bytes, pdf_path: str,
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
    for img in _triage(who, raw_images):
        url = _upload_image(article_id, img["name"], img["path"])
        kept_images.append({"url": url, "page": img["page"]})
    print(f"[deep] Kept {len(kept_images)} image(s)")

    # 3) LLM correction (chunked)
    pdoc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    page_count = len(pdoc)
    pdoc.close()

    def correct(start: int) -> str:
        end = min(start + MAX_PAGES_PER_CHUNK, page_count)
        print(f"[deep] Correcting pages {start+1}–{end}")

        cs, ce = (_cut_near(raw_md, page * len(raw_md) // page_count) for page in (start, end))
        raw_chunk = raw_md[cs:ce]

        return _correct_chunk(who, _page_pictures(pdf_bytes, start, end), raw_chunk)

    see_md = "\n\n".join(ai.in_parallel(correct, range(0, page_count, MAX_PAGES_PER_CHUNK)))
    print(f"[deep] Corrected markdown: {len(see_md)} chars")

    # 4) LaTeX cleanup + heading anchors → see HTML
    see_md = _strip_latex(see_md)
    if kept_images:
        see_md += "\n\n---\n\n## Figures\n\n"
        for i, img in enumerate(kept_images, 1):
            see_md += f"![Figure {i}]({img['url']})\n\n"
    see_md_linked = _add_heading_anchors(see_md)
    see_html = md_lib.markdown(see_md_linked, extensions=["tables", "fenced_code"])

    # 5) Listening pass → hear HTML
    print("[deep] Generating hear markdown...")
    hear_md = "\n\n".join(ai.in_parallel(
        lambda chunk: ai.ask(who, f"{_HEAR_PROMPT}\n\n---\n\nDOCUMENT:\n\n{chunk}"),
        _split_markdown_chunks(see_md, _HEAR_CHUNK_LIMIT)))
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

def _extract_source_url(who: ai.Who, md_text: str, drive_file_name: str) -> str:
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
    if who.on == "none":
        return "https://" + domain
    title_hint = name_match.group(2).replace("-", " ")

    try:
        found = ai.ask(who, (
            f"Search the web for the exact URL of this article on {domain}:\n"
            f'"{title_hint}"\n\n'
            "Return ONLY the full URL (https://…), nothing else."
        ), level=1)
        url_m = re.search(r"https?://\S+", found)
        if url_m:
            return url_m.group(0).rstrip(".,;:)")
    except Exception as e:
        print(f"[url] Web search failed for {drive_file_name}: {e}")

    return "https://" + domain


# ---------------------------------------------------------------------------
# Core: process a single PDF
# ---------------------------------------------------------------------------

def _named(pdf_bytes: bytes, file_name: str) -> str:
    """A title without AI: the one the PDF carries, else its file's name."""
    with pymupdf.open(stream=pdf_bytes, filetype="pdf") as doc:
        own = " ".join((doc.metadata.get("title") or "").split())
    if len(own) > 3 and not re.match(r"(?i)(untitled|microsoft word|.*\.(docx?|pdf|indd|tex|dvi)$)", own):
        return own[:300]
    return re.sub(r"(?i)\.pdf$", "", file_name)


def _drudge_headline(who: ai.Who, title: str) -> str:
    if who.on == "none":
        return ""
    try:
        return ai.ask(who, (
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
        ), level=1).strip("\"'")
    except Exception as e:
        print(f"[process] Drudge title generation failed: {e}")
        return ""


def _process_pdf(pdf_bytes: bytes, drive_file_id: str,
                 drive_file_name: str, drive_created_time: str = "",
                 *, who: ai.Who,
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
        pipeline = _route_pipeline(who, pdf_bytes)
        print(f"[process] Router chose: {pipeline}")

        hear_html = None
        if pipeline == PIPELINE_DEEP:
            full_html, hear_html, kept_images = _run_deep_pipeline(
                who, pdf_bytes, pdf_path, img_dir, article_id,
            )
            full_text = _html_to_text(full_html)
            source_url = overrides.get("sourceUrl") or _extract_source_url(
                who, full_text[:3000], drive_file_name,
            )
        else:
            md_text, kept_images = _run_simple_pipeline(
                who, pdf_path, img_dir, article_id,
            )
            full_html = md_lib.markdown(
                md_text, extensions=["tables", "fenced_code"]
            )
            full_html = _autolink_html(full_html)
            full_text = _html_to_text(full_html)
            source_url = overrides.get("sourceUrl") or _extract_source_url(
                who, md_text, drive_file_name,
            )

        # Final safeguard: never store a firebasestorage URL as sourceUrl
        if "firebasestorage" in source_url or "googleapis.com/v0/" in source_url:
            print(f"[process] Rejected firebasestorage sourceUrl, clearing")
            source_url = ""

        # --- Metadata: title + tags + date ---
        print(f"[process] Extracting metadata (title, tags, date)…")
        excerpt = full_text[:3000]
        meta_text = _named(pdf_bytes, drive_file_name) if who.on == "none" else ai.ask(who, (
                "You are given the beginning of an article. Return exactly "
                "three lines:\n"
                "Line 1: The original headline/title of the article exactly "
                "as it appears in the text. Do NOT rewrite or paraphrase it.\n"
                "Line 2: 3-5 short category tags as a comma-separated list.\n"
                "Line 3: The publication date of the article in YYYY-MM-DD "
                "format. If no date can be found, write NONE.\n"
                "Return NOTHING else — no labels, no quotes, no explanation."
                f"\n\n{excerpt}"
        ), level=1)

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
        drudge_title = _drudge_headline(who, title)

        if not existing_article_id:
            # --- Store PDF in Storage ---
            bucket = storage.bucket()
            pdf_blob = bucket.blob(f"pdfs/{article_id}/{drive_file_name}")
            pdf_blob.upload_from_string(pdf_bytes, content_type="application/pdf")

            # --- Guard against concurrent sync writing the same Drive file ---
            dup = (
                db.collection("articles")
                .where("driveFileId", "==", drive_file_id)
                .where("userId", "==", who.uid)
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
            "userId": who.uid,
            **({} if people.of_the_house(who.uid) else {
                "guest": True, "bytes": len(pdf_bytes) + 2 * len(full_html)}),
            **({"unlabelled": True} if who.on == "none" else {}),  # the page asks free AI for a title and tags
            "spineReady": spine_ready,
            # cleanr ears artifact not built yet; generateEars (Node) fills it in.
            "earsStatus": "pending" if spine_ready else "unavailable",
        }
        if hear_html:
            doc_data["hearHtml"] = hear_html
            doc_data["hearText"] = _html_to_text(hear_html)
        if overrides or existing_article_id:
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

def _get_existing_drive_ids_fast(uid: str) -> set:
    """Fetch only driveFileId field from a person's articles (minimal read)."""
    db = firestore.client()
    docs = db.collection("articles").where(
        filter=FieldFilter("userId", "==", uid)).select(["driveFileId"]).stream()
    return {d.to_dict().get("driveFileId") for d in docs} - {None, ""}


MAX_SYNC_FAILURES = 3  # skip a file after this many consecutive failures


def _failure_ref(uid: str, drive_file_id: str):
    """The record of a file that was tried, or that its reader deleted here. The owner's are named by the file alone."""
    name = drive_file_id if uid == ai.OWNER_UID.value.strip() else f"{uid}_{drive_file_id}"
    return firestore.client().collection("syncFailures").document(name)


def _failures_of(uid: str) -> dict[str, dict]:
    """{driveFileId: record} for one person's files."""
    records = firestore.client().collection("syncFailures")
    theirs = records if uid == ai.OWNER_UID.value.strip() else records.where(filter=FieldFilter("uid", "==", uid))
    found = [(d.id, d.to_dict()) for d in theirs.stream()]
    # What its reader deleted here is recorded beside a failure of the same file and counts for more.
    return {had.get("fileId") or name: had for name, had in sorted(found, key=lambda one: one[1].get("count", 0))
            if had.get("uid", uid) == uid}


SYNC_BUSY = timedelta(minutes=31)  # longer than any sync function lives


def _claim_file(uid: str, drive_file_id: str, file_name: str) -> int:
    """Counts a try and holds the file, so that a sync that starts meanwhile leaves it alone. 0: not to be tried now.
    The count is written first, so a try that ends the whole function still counts."""
    ref = _failure_ref(uid, drive_file_id)
    now = datetime.now(timezone.utc)

    @firestore.transactional
    def claim(transaction) -> int:
        had = ref.get(transaction=transaction).to_dict() or {}
        count = had.get("count", 0)
        if count >= MAX_SYNC_FAILURES or (had.get("busyUntil") or now) > now:
            return 0
        transaction.set(ref, {
            "uid": uid,
            "fileId": drive_file_id,
            "count": count + 1,
            "fileName": file_name,
            "lastError": "in_progress (possible OOM)",
            "lastAttempt": firestore.SERVER_TIMESTAMP,
            "busyUntil": now + SYNC_BUSY,
        }, merge=True)
        return count + 1

    return claim(firestore.client().transaction())


def _explain_sync_failure(uid: str, drive_file_id: str, error: str):
    """What went wrong with the try that _claim_file counted."""
    _failure_ref(uid, drive_file_id).update(
        {"lastError": error[:500], "busyUntil": firestore.DELETE_FIELD, "queuedUntil": firestore.DELETE_FIELD})


def _forget_attempt(uid: str, drive_file_id: str, count: int):
    """Takes back the try that _claim_file counted."""
    _failure_ref(uid, drive_file_id).update(
        {"count": count - 1, "busyUntil": firestore.DELETE_FIELD, "queuedUntil": firestore.DELETE_FIELD})


def _clear_sync_failure(uid: str, drive_file_id: str):
    """Remove failure record after successful processing."""
    _failure_ref(uid, drive_file_id).delete()


def _asked_again(service, failures: dict[str, dict], listed: set) -> list[dict]:
    """Files to try whatever their age: those with { retry: true } in syncFailures. The listing shows only the newest."""
    files = []
    for file_id, record in failures.items():
        if not record.get("retry") or file_id in listed or record.get("count", 0) >= MAX_SYNC_FAILURES:
            continue
        try:
            f = service.files().get(fileId=file_id, fields="id,name,createdTime,description,size,trashed").execute()
        except Exception as e:
            print(f"[sync] {file_id} was asked for again but can't be read: {e}")
            continue
        if not f.pop("trashed", False):
            files.append(f)
    return files


DRIVE_ACCOUNT = "your-project-id@appspot.gserviceaccount.com"  # a folder is shared with this address


def _drive_folder(drive, uid: str) -> str:
    """The folder watched for this person. Whether it is theirs is checked each time: a folder can change hands."""
    saved = firestore.client().collection("settings").document(uid).get().to_dict() or {}
    if uid == ai.OWNER_UID.value.strip():
        return saved.get("driveFolderId") or DRIVE_FOLDER_ID.value.strip()
    folder = saved.get("driveFolderId") or ""
    if not folder:
        raise people.refuse(people.Code.FAILED_PRECONDITION, "Choose a Google Drive folder in Settings first.")
    try:
        people.folder_of(drive, uid, folder, ai.OPENROUTER_SEAL.value.strip(), DRIVE_ACCOUNT)
    except people.NotTheirs as e:
        raise people.refuse(people.Code.FAILED_PRECONDITION, str(e)) from e
    return folder


def _new_files(drive, uid: str, scan_limit: int, unless_seen: bool = False) -> list[dict]:
    """The PDFs in a person's folder that aren't in their library, newest first.

    With `unless_seen` a folder that holds what it held when nothing in it was new is
    left alone: finding out what is new reads every article of the library, and every
    five minutes that costs more than all the rest of bitsin.
    """
    files = _list_drive_pdfs(drive, _drive_folder(drive, uid), limit=scan_limit)
    print(f"[sync] Drive returned {len(files)} PDF(s)")
    seen = firestore.client().collection("driveSeen").document(uid)
    holds = hashlib.sha256("|".join(sorted(f["id"] for f in files)).encode()).hexdigest()
    if unless_seen and (seen.get().to_dict() or {}).get("holds") == holds and not any(
            (d.to_dict() or {}).get("count", 0) < MAX_SYNC_FAILURES
            for d in firestore.client().collection("syncFailures").where(
                filter=FieldFilter("retry", "==", True)).stream()):
        return []
    failures = _failures_of(uid)
    files += _asked_again(drive, failures, {f["id"] for f in files})
    existing = _get_existing_drive_ids_fast(uid)
    print(f"[sync] Already ingested: {len(existing)} articles")
    blocked = {fid for fid, had in failures.items() if had.get("count", 0) >= MAX_SYNC_FAILURES}
    if blocked:
        print(f"[sync] Skipping {len(blocked)} file(s) with >= {MAX_SYNC_FAILURES} failures")
    now = datetime.now(timezone.utc)
    waiting = {fid for fid, had in failures.items() if (had.get("queuedUntil") or now) > now}
    new = [f for f in files
           if f["id"] not in existing and f["id"] not in blocked
           and not (f.get("description") or "").startswith(ARCHIVE_MARKER)]
    if not new:
        seen.set({"holds": holds, "at": firestore.SERVER_TIMESTAMP})
    return [f for f in new if f["id"] not in waiting]


def _import_file(drive, who: ai.Who, f: dict, count: int) -> dict:
    """Reads one claimed file into the library, and settles its record."""
    uid = who.uid
    try:
        size = int(f.get("size") or 0)
        if not people.of_the_house(uid):
            if size > people.MAX_PDF:
                raise ai.NoAnswer("This PDF is over 20 MB, which is the most.")
            full = people.no_room(uid, size)
            if full:
                raise ai.Unavailable(full)
        with people.metered(uid):
            result = _process_pdf(
                _download_pdf(drive, f["id"]), f["id"], f["name"],
                drive_created_time=f.get("createdTime", ""), who=who)
        _clear_sync_failure(uid, f["id"])
        return result
    except https_fn.HttpsError as e:
        if isinstance(e, ai.Unavailable) or e.code == people.Code.RESOURCE_EXHAUSTED:
            # Not this file's fault: it keeps its count, and the next sync tries again.
            _forget_attempt(uid, f["id"], count)
        else:
            _explain_sync_failure(uid, f["id"], str(e))
        raise
    except Exception as e:
        _explain_sync_failure(uid, f["id"], str(e))
        raise


SYNC_START_S = 15 * 60  # no further file is begun after this: the function ends at 30 minutes


def _sync_impl(who: ai.Who, scan_limit: int = MAX_PDFS, max_new: int = 0) -> dict:
    """
    scan_limit: how many Drive files to list (for finding new ones).
    max_new: cap on how many new PDFs to process (0 = all found).
    who: owns the created articles, and whose AI reads them.
    """
    print(f"[sync] Starting sync  scan_limit={scan_limit}  max_new={max_new}")
    drive = _get_drive_service()
    new_files = _new_files(drive, who.uid, scan_limit)
    total_new = len(new_files)
    if max_new > 0:
        new_files = new_files[:max_new]
    print(f"[sync] New files found: {total_new}, processing: {len(new_files)}")

    if not new_files:
        return {"added": [], "errors": [], "remaining": 0,
                "found": 0, "message": "No new PDFs found."}

    added: list[dict] = []
    errors: list[dict] = []
    begun = time.monotonic()

    for i, f in enumerate(new_files):
        if time.monotonic() - begun > SYNC_START_S:
            break
        print(f"[sync] Processing {i+1}/{len(new_files)}: {f['name'][:70]}")
        cnt = _claim_file(who.uid, f["id"], f["name"])
        if not cnt:
            print("[sync] Another sync is reading it")
            continue
        if next(firestore.client().collection("articles").where(
                filter=FieldFilter("driveFileId", "==", f["id"])).where(
                filter=FieldFilter("userId", "==", who.uid)).limit(1).stream(), None):
            _clear_sync_failure(who.uid, f["id"])  # another sync finished it since this one looked
            continue
        try:
            added.append(_import_file(drive, who, f, cnt))
        except Exception as e:
            errors.append({"fileName": f["name"], "error": str(e), "failCount": cnt})
            if isinstance(e, ai.Unavailable) or getattr(e, "code", None) == people.Code.RESOURCE_EXHAUSTED:
                print(f"[sync] Stopped: {e}")
                break
            print(f"[sync] ✗ Failed ({cnt}/{MAX_SYNC_FAILURES}): "
                  f"{f['name'][:60]} — {e}")

    remaining = total_new - len(added)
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
    secrets=[*ai.SECRETS, DRIVE_FOLDER_ID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def sync_drive(req: https_fn.CallableRequest) -> dict:
    """On-demand sync triggered by the frontend Update button."""
    uid = people.require_person(req)
    return _sync_impl(ai.who_asks(uid, req.data), scan_limit=500, max_new=10)


@https_fn.on_call(
    secrets=[*ai.SECRETS, DRIVE_FOLDER_ID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def bulk_sync(req: https_fn.CallableRequest) -> dict:
    """Bulk import: scans more Drive files, processes up to batch_size new ones."""
    uid = people.require_person(req)
    data = req.data or {}
    scan_limit = min(int(data.get("scanLimit", 500)), 3500)
    batch_size = min(int(data.get("batchSize", 25)), 50)
    return _sync_impl(ai.who_asks(uid, data), scan_limit=scan_limit, max_new=batch_size)


@https_fn.on_call(
    secrets=ai.SECRETS,
    memory=options.MemoryOption.MB_512,
    timeout_sec=60,
    service_account=DRIVE_ACCOUNT,
)
def set_drive_folder(req: https_fn.CallableRequest) -> dict:
    """Which Drive folder is watched for the caller. Empty: none (for the owner, the one set up here)."""
    uid = people.require_person(req)
    said = str((req.data or {}).get("folder") or "")
    settings = firestore.client().collection("settings").document(uid)
    if not said.strip():
        settings.set({"driveFolderId": firestore.DELETE_FIELD, "driveFolderName": firestore.DELETE_FIELD,
                      "driveWatch": firestore.DELETE_FIELD, "driveProblem": firestore.DELETE_FIELD}, merge=True)
        return {"folderId": "", "name": "", "found": 0}
    folder = people.folder_id(said)
    if not folder:
        raise people.refuse(people.Code.INVALID_ARGUMENT,
                            "That is not the address of a Google Drive folder. Open the folder and copy the address of the page.")
    drive = _get_drive_service()
    try:
        name = people.folder_of(drive, uid, folder, ai.OPENROUTER_SEAL.value.strip(), DRIVE_ACCOUNT)
    except people.NotTheirs as e:
        raise people.refuse(people.Code.FAILED_PRECONDITION, str(e)) from e
    found = len(_list_drive_pdfs(drive, folder, limit=people.ARTICLES))
    settings.set({"driveFolderId": folder, "driveFolderName": name, "driveProblem": firestore.DELETE_FIELD,
                  "driveWatch": True}, merge=True)
    return {"folderId": folder, "name": name, "found": found}


NEW_AT_ONCE = 5  # for one person, each time their folder is looked at
QUEUED = timedelta(hours=3)


@scheduler_fn.on_schedule(
    schedule="every 5 minutes",
    secrets=[*ai.SECRETS, DRIVE_FOLDER_ID],
    memory=options.MemoryOption.MB_512,
    timeout_sec=280,
    max_instances=1,
    service_account=DRIVE_ACCOUNT,
)
def watch_folders(event: scheduler_fn.ScheduledEvent) -> None:
    """Looks in everybody's folder and hands what is new to importDropped, so that nobody waits for another's papers."""
    db = firestore.client()
    watched = {OWNER_UID.value.strip()}
    if (db.document("config/visitors").get().to_dict() or {}).get("closed") is not True:
        watched |= {d.id for d in db.collection("settings").where(
            filter=FieldFilter("driveWatch", "==", True)).select([]).stream()}
    drive, queue = _get_drive_service(), fb_functions.task_queue("importDropped")
    until = time.monotonic() + 240
    # Another order each time, so that whoever comes last when time runs out isn't always the same.
    for uid in sorted(watched, key=lambda u: hash((u, int(time.time())))):
        if time.monotonic() > until:
            break
        settings = db.collection("settings").document(uid)
        try:
            why = people.no_time_left(uid)
            for f in [] if why else _new_files(drive, uid, 500, unless_seen=True)[:NEW_AT_ONCE]:
                _failure_ref(uid, f["id"]).set({"uid": uid, "fileId": f["id"], "fileName": f["name"],
                                                "queuedUntil": datetime.now(timezone.utc) + QUEUED}, merge=True)
                queue.enqueue({"data": {"uid": uid, "fileId": f["id"]}})
            settings.set({"driveProblem": why or firestore.DELETE_FIELD}, merge=True)
        except https_fn.HttpsError as e:
            print(f"[watch] {uid}: {e.message}")
            settings.set({"driveProblem": e.message}, merge=True)
        except Exception as e:  # noqa: BLE001 - one person's folder never stops the others'
            print(f"[watch] {uid}: {type(e).__name__}: {e}")


@tasks_fn.on_task_dispatched(
    retry_config=options.RetryConfig(max_attempts=1),
    rate_limits=options.RateLimits(max_concurrent_dispatches=2),
    secrets=[*ai.SECRETS, DRIVE_FOLDER_ID],
    memory=options.MemoryOption.GB_2,
    timeout_sec=1800,
    service_account=DRIVE_ACCOUNT,
)
def importDropped(req: tasks_fn.CallableRequest) -> None:
    """One new file from somebody's folder."""
    uid, file_id = ((req.data or {}).get(k, "") for k in ("uid", "fileId"))
    drive = _get_drive_service()
    try:
        folder = _drive_folder(drive, uid)
        f = drive.files().get(fileId=file_id, supportsAllDrives=True,
                              fields="id,name,createdTime,size,parents,trashed").execute()
    except Exception as e:  # noqa: BLE001
        print(f"[import] {uid}/{file_id} can't be read now: {e}")
        return
    moved = uid != OWNER_UID.value.strip() and folder not in (f.get("parents") or [])
    if f.get("trashed") or moved or file_id in _get_existing_drive_ids_fast(uid):
        _clear_sync_failure(uid, file_id)
        return
    count = _claim_file(uid, file_id, f["name"])
    if not count:
        return
    try:
        _import_file(drive, ai.who_asks(uid), f, count)
    except Exception as e:  # noqa: BLE001 - the record says why, and the next look tries again
        print(f"[import] ✗ {uid}/{file_id}: {e}")


@https_fn.on_call(
    secrets=ai.SECRETS,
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
    uid = people.require_person(req)
    article_id = (req.data or {}).get("articleId", "")
    if not article_id:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.INVALID_ARGUMENT,
            message="articleId is required",
        )

    who = ai.who_asks(uid, req.data)
    if who.on == "none":
        raise ai.NoAnswer("This needs an AI account of yours. Add one in Settings, under \"Who answers\".")
    db = firestore.client()
    doc_ref = db.collection("articles").document(article_id)
    snap = doc_ref.get()
    if not snap.exists:
        raise https_fn.HttpsError(
            code=https_fn.FunctionsErrorCode.NOT_FOUND, message="Article not found")
    article = snap.to_dict()
    _require_own_article(uid, article)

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
        try:
            desc = ai.ask(who, prompt, [base64.b64decode(b) for b in imgs[:4]])
        except ai.Unavailable:
            raise
        except Exception as e:  # noqa: BLE001
            print(f"[describe] region {r0.get('id')} failed: {e}")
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
    secrets=[*ai.SECRETS, DRIVE_FOLDER_ID],
    memory=options.MemoryOption.GB_1,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def reprocess_article(req: https_fn.CallableRequest) -> dict:
    """Re-run PDF processing for an existing article, overwriting in-place."""
    uid = people.require_person(req)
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
    _require_own_article(uid, article)
    drive_file_name = article.get("driveFileName", "")
    drive_file_id = article.get("driveFileId", "")
    bucket = storage.bucket()
    meta = article.get("ingestMeta") or {}

    if article.get("addedBy") == "hand" and not drive_file_name:
        return {"articleId": article_id, "title": article.get("title", ""), "pipeline": "text"}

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

    waiting = article.get("status") in ("processing", "failed")  # added by hand, and not read yet
    own = article.get("ingestSource") == "onebrowser"
    try:
        with people.metered(uid):
            return _process_pdf(
                pdf_bytes, drive_file_id, drive_file_name,
                drive_created_time=article.get("uploadedAt", {}).isoformat()
                if hasattr(article.get("uploadedAt"), "isoformat") else "",
                who=ai.who_asks(uid, req.data),
                existing_article_id=article_id,
                overrides={
                    "sourceUrl": article.get("sourceUrl", ""),
                    **({"title": meta.get("title", ""),
                        "publishedAt": meta.get("publishedAt", "")} if own else {}),
                } if own or article.get("addedBy") == "hand" else None,
            )
    except Exception as e:
        if waiting:
            doc_ref.update({"status": "failed", "ingestError": str(e)[:500]})
        raise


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


def _who_saves(key: str) -> str:
    """Whose library a key saves into; empty when it is nobody's."""
    if not key:
        return ""
    if hmac.compare_digest(key.encode(), INGEST_SECRET.value.strip().encode()):
        return OWNER_UID.value.strip()
    if not re.fullmatch(r"bitsin_[\w-]{43}", key):
        return ""
    found = firestore.client().collection("keys").where(filter=FieldFilter(
        "savingHash", "==", hashlib.sha256(key.encode()).hexdigest())).limit(1).get()
    if not found:
        return ""
    closed = firestore.client().document("config/visitors").get().to_dict() or {}
    return "" if closed.get("closed") is True and not people.of_the_house(found[0].id) else found[0].id


@https_fn.on_request(
    secrets=[*ai.SECRETS, INGEST_SECRET],
    memory=options.MemoryOption.MB_512,
    timeout_sec=120,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def ingest_external(req: https_fn.Request) -> https_fn.Response:
    """POST a reader-view PDF; returns the article id immediately and queues
    processing. GET ?id=<id> reports processing status. The bearer key says whose
    library it goes into: the site's secret is the owner's, and anybody else makes
    a key of their own in Settings."""
    uid = _who_saves((req.headers.get("Authorization") or "").removeprefix("Bearer ").strip())
    if not uid:
        return _json({"error": "unauthorized"}, 401)
    db = firestore.client()

    if req.method == "GET":
        article_id = (req.args.get("id") or "").strip()
        if not article_id:
            return _json({"error": "id is required"}, 400)
        snap = db.collection("articles").document(article_id).get()
        data = snap.to_dict() or {}
        if data.get("userId") != uid:
            return _json({"error": "not found"}, 404)
        body = {"status": _ingest_status(data)}
        if data.get("ingestError"):
            body["error"] = data["ingestError"]
        return _json(body)

    if req.method != "POST":
        return _json({"error": "method not allowed"}, 405)

    payload = req.get_json(silent=True) or {}
    reader_email = (payload.get("readerEmail") or "").strip().lower()
    if reader_email:
        owner_email = (fb_auth.get_user(uid).email or "").lower()
        if reader_email != owner_email:
            return _json({"error": "this key belongs to another reader"}, 403)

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

    size = len(pdf_bytes) + sum(len(im["data"]) for im in images)
    full = people.no_time_left(uid) or people.no_room(uid, size)
    if full:
        return _json({"error": full}, 429)

    norm_url = _normalize_source_url(source_url)
    candidates = list({norm_url, source_url})
    dup = (db.collection("articles")
           .where(filter=FieldFilter("userId", "==", uid))
           .where(filter=FieldFilter("sourceUrl", "in", candidates)).limit(1).get())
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
        "userId": uid,
        **({} if people.of_the_house(uid) else {"guest": True, "bytes": size}),
        **({"unlabelled": True} if ai.who_asks(uid).on == "none" else {}),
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
    who = ai.who_asks(data["userId"])
    if who.on == "none":
        return  # the page asks free AI for a title and tags
    update = {}
    try:
        tags_text = ai.ask(who, (
                "Given the beginning of an article, return 3-5 short category "
                "tags (single words or two-word phrases) as a comma-separated "
                "list. Return NOTHING else.\n\n" + (data.get("fullText") or "")[:3000]
        ), level=1)
        update["tags"] = [t.strip().strip(".").lower() for t in tags_text.split(",")
                          if t.strip()][:5]
    except Exception as e:
        print(f"[ingest] tags failed for {doc_ref.id}: {e}")
    drudge = _drudge_headline(who, data.get("title", ""))
    if drudge:
        update["drudgeTitle"] = drudge
    if update:
        doc_ref.update(update)


def _archive_to_drive(doc_ref, uid: str, article_id: str, filename: str,
                      pdf_bytes: bytes, source_url: str) -> None:
    """Best effort: copy the PDF into a Drive folder of its reader's through their
    own Apps Script web app (scripts/drive-archive.gs) and link it."""
    if uid == OWNER_UID.value.strip():
        url, secret = ARCHIVE_URL.value.strip(), ARCHIVE_SECRET.value.strip()
    else:
        own = ai.brought(uid, "archive")
        url, secret = own.get("address", ""), own.get("secret", "")
    if not url.startswith("https://script.google.com/"):
        return
    try:
        resp = httpx.post(url, json={
            "secret": secret,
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
    secrets=[*ai.SECRETS, ARCHIVE_SECRET, ARCHIVE_URL],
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
    uid = data["userId"]
    if data.get("eyesSource") == "html":
        _enrich_reader_article(doc_ref, data)
        pdf_bytes = storage.bucket().blob(
            f"pdfs/{article_id}/{data['driveFileName']}").download_as_bytes()
        _archive_to_drive(doc_ref, uid, article_id, data["driveFileName"], pdf_bytes,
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
        with people.metered(uid):
            _process_pdf(
                pdf_bytes, "", filename,
                who=ai.who_asks(uid),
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
    _archive_to_drive(doc_ref, uid, article_id, filename, pdf_bytes,
                      data.get("sourceUrl", ""))
