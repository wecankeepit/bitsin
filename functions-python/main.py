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
from datetime import datetime
from html.parser import HTMLParser
from urllib.parse import quote

from firebase_functions import https_fn, scheduler_fn, options
from firebase_functions.params import SecretParam
from firebase_admin import initialize_app, firestore, storage
import google.auth
from googleapiclient.discovery import build as build_service
from googleapiclient.http import MediaIoBaseDownload
import pymupdf
import pymupdf4llm
from google.genai import types as genai_types
from google import genai
from PIL import Image
import markdown as md_lib
import unicodedata

initialize_app()

GEMINI_API_KEY = SecretParam("GEMINI_API_KEY")
DRIVE_FOLDER_ID = SecretParam("DRIVE_FOLDER_ID")
OWNER_UID = SecretParam("OWNER_UID")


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

MAX_PDFS = 20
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
            fields="nextPageToken,files(id,name,createdTime)",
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


def _route_pipeline(ai_client, pdf_bytes: bytes) -> str:
    """Send page 1 to Gemini to decide which extraction pipeline to use."""
    first_page = _extract_page_range(pdf_bytes, 0, 1)

    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp.write(first_page)
        tmp_path = tmp.name

    try:
        uploaded = ai_client.files.upload(file=tmp_path)
        resp = ai_client.models.generate_content(
            model=TEXT_MODEL,
            contents=[uploaded, _ROUTE_PROMPT],
            config=genai_types.GenerateContentConfig(
                temperature=0.0,
                max_output_tokens=16,
                thinking_config=genai_types.ThinkingConfig(thinking_budget=0),
            ),
        )
        ai_client.files.delete(name=uploaded.name)

        answer = (resp.text or "").strip().upper()
        if "COMPLEX" in answer:
            return PIPELINE_DEEP
        return PIPELINE_SIMPLE
    except Exception as e:
        print(f"[route] Classification failed ({e}), defaulting to simple")
        return PIPELINE_SIMPLE
    finally:
        os.unlink(tmp_path)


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

def _triage_image(ai_client, img_path: str) -> dict:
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
    try:
        gemini_file = ai_client.files.upload(file=img_path)
        response = ai_client.models.generate_content(
            model=TRIAGE_MODEL,
            contents=[
                gemini_file,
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
                "that a reader would lose if it were removed? If not, DISCARD.",
            ],
            config=genai_types.GenerateContentConfig(temperature=0.0),
        )
        ai_client.files.delete(name=gemini_file.name)

        text = (response.text or "").strip()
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
    bucket = storage.bucket()
    blob_path = f"articles/{article_id}/images/{img_name}"
    blob = bucket.blob(blob_path)
    blob.upload_from_filename(img_path, content_type="image/png")

    token = str(uuid.uuid4())
    blob.metadata = {"firebaseStorageDownloadTokens": token}
    blob.patch()

    encoded = quote(blob_path, safe="")
    return (
        f"https://firebasestorage.googleapis.com/v0/b/{bucket.name}"
        f"/o/{encoded}?alt=media&token={token}"
    )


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


def _beautify_markdown(ai_client, md_text: str) -> str:
    resp = ai_client.models.generate_content(
        model=TEXT_MODEL,
        contents=[{
            "role": "user",
            "parts": [{"text": f"{_BEAUTIFY_PROMPT}\n\n{md_text}"}],
        }],
        config=genai_types.GenerateContentConfig(
            temperature=0.1,
            max_output_tokens=32768,
        ),
    )
    result = (resp.text or "").strip()
    if result.startswith("```"):
        result = re.sub(r"^```\w*\n?", "", result)
        result = re.sub(r"\n?```$", "", result)
    return result if result else md_text


def _run_simple_pipeline(ai_client, pdf_path: str, img_dir: str,
                         article_id: str) -> tuple[str, list[dict]]:
    """pymupdf4llm extraction with cleanup, image triage, and Gemini beautify."""
    md_text = pymupdf4llm.to_markdown(
        pdf_path, write_images=True, image_path=img_dir, image_format="png"
    )

    extracted = sorted(f for f in os.listdir(img_dir) if f.endswith(".png"))
    kept_images: list[dict] = []
    for img_name in extracted:
        img_path = os.path.join(img_dir, img_name)
        result = _triage_image(ai_client, img_path)
        pattern = r"!\[([^\]]*)\]\([^)]*" + re.escape(img_name) + r"\)"

        if result["action"] == "discard":
            md_text = re.sub(pattern, "", md_text)
        elif result["action"] == "transcribe":
            md_text = re.sub(pattern, f"\n\n{result['content']}\n\n", md_text)
        else:
            url = _upload_image(article_id, img_name, img_path)
            md_text = re.sub(pattern, f"![image]({url})", md_text)
            kept_images.append({"url": url, "page": 0})

    md_text = _clean_markdown(md_text)
    md_text = _beautify_markdown(ai_client, md_text)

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


def _correct_chunk(ai_client, pdf_chunk_bytes: bytes, raw_md_chunk: str) -> str:
    """Send PDF chunk + raw markdown to Gemini for correction."""
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=False) as tmp:
        tmp.write(pdf_chunk_bytes)
        tmp_path = tmp.name

    try:
        uploaded = ai_client.files.upload(file=tmp_path)
        resp = ai_client.models.generate_content(
            model=TEXT_MODEL,
            contents=[
                uploaded,
                f"{_CORRECT_PROMPT}\n\n---\n\n"
                f"MACHINE-EXTRACTED TEXT:\n\n{raw_md_chunk}",
            ],
            config=genai_types.GenerateContentConfig(
                temperature=0.0,
                max_output_tokens=65536,
            ),
        )
        ai_client.files.delete(name=uploaded.name)

        result = (resp.text or "").strip()
        if result.startswith("```"):
            result = re.sub(r"^```\w*\n?", "", result)
            result = re.sub(r"\n?```$", "", result)
        return result
    finally:
        os.unlink(tmp_path)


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
    ai_client, pdf_bytes: bytes, pdf_path: str,
    img_dir: str, article_id: str,
) -> tuple[str, str, list[dict]]:
    """Hybrid pipeline: pymupdf4llm → Gemini correction → see + hear HTML.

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
        result = _triage_image(ai_client, img["path"])
        if result["action"] == "keep":
            url = _upload_image(article_id, img["name"], img["path"])
            kept_images.append({"url": url, "page": img["page"]})
    print(f"[deep] Kept {len(kept_images)} image(s)")

    # 3) Gemini correction (chunked)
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

        corrected_chunks.append(_correct_chunk(ai_client, chunk_pdf, raw_chunk))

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
        resp = ai_client.models.generate_content(
            model=TEXT_MODEL,
            contents=[f"{_HEAR_PROMPT}\n\n---\n\nDOCUMENT:\n\n{chunk}"],
            config=genai_types.GenerateContentConfig(
                temperature=0.1,
                max_output_tokens=65536,
            ),
        )
        result = (resp.text or "").strip()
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
# Source URL extraction
# ---------------------------------------------------------------------------

def _extract_source_url(ai_client, md_text: str, drive_file_name: str) -> str:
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

def _process_pdf(ai_client, pdf_bytes: bytes, drive_file_id: str,
                 drive_file_name: str, drive_created_time: str = "",
                 owner_uid: str = "") -> dict:
    with tempfile.TemporaryDirectory() as tmp:
        pdf_path = os.path.join(tmp, "source.pdf")
        img_dir = os.path.join(tmp, "images")
        os.makedirs(img_dir)

        with open(pdf_path, "wb") as f:
            f.write(pdf_bytes)

        db = firestore.client()
        doc_ref = db.collection("articles").document()
        article_id = doc_ref.id

        # --- Route to the appropriate pipeline ---
        pipeline = _route_pipeline(ai_client, pdf_bytes)
        print(f"[process] Router chose: {pipeline}")

        hear_html = None
        if pipeline == PIPELINE_DEEP:
            full_html, hear_html, kept_images = _run_deep_pipeline(
                ai_client, pdf_bytes, pdf_path, img_dir, article_id,
            )
            full_text = _html_to_text(full_html)
            source_url = _extract_source_url(
                ai_client, full_text[:3000], drive_file_name,
            )
        else:
            md_text, kept_images = _run_simple_pipeline(
                ai_client, pdf_path, img_dir, article_id,
            )
            source_url = _extract_source_url(
                ai_client, md_text, drive_file_name,
            )

        # Final safeguard: never store a firebasestorage URL as sourceUrl
        if "firebasestorage" in source_url or "googleapis.com/v0/" in source_url:
            print(f"[process] Rejected firebasestorage sourceUrl, clearing")
            source_url = ""
            full_html = md_lib.markdown(
                md_text, extensions=["tables", "fenced_code"]
            )
            full_text = _html_to_text(full_html)

        # --- Metadata: title + tags + date ---
        excerpt = full_text[:3000]
        meta_resp = ai_client.models.generate_content(
            model=TEXT_MODEL,
            contents=[{
                "role": "user",
                "parts": [{
                    "text": (
                        "You are given the beginning of an article. Return exactly "
                        "three lines:\n"
                        "Line 1: The original headline/title of the article exactly "
                        "as it appears in the text. Do NOT rewrite or paraphrase it.\n"
                        "Line 2: 3-5 short category tags as a comma-separated list.\n"
                        "Line 3: The publication date of the article in YYYY-MM-DD "
                        "format. If no date can be found, write NONE.\n"
                        "Return NOTHING else — no labels, no quotes, no explanation."
                        f"\n\n{excerpt}"
                    ),
                }],
            }],
            config=genai_types.GenerateContentConfig(
                temperature=0.0,
                max_output_tokens=1024,
                thinking_config=genai_types.ThinkingConfig(thinking_budget=0),
            ),
        )

        meta_lines = (meta_resp.text or "").strip().splitlines()
        title = (meta_lines[0].strip().strip("\"'") if meta_lines
                 else drive_file_name.replace(".pdf", ""))
        tags_line = meta_lines[1] if len(meta_lines) > 1 else ""
        tags = [t.strip().lower() for t in tags_line.split(",")
                if t.strip()][:5]

        published_at = None
        date_line = meta_lines[2].strip() if len(meta_lines) > 2 else ""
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
        drudge_title = ""
        try:
            drudge_resp = ai_client.models.generate_content(
                model=TEXT_MODEL,
                contents=[{
                    "role": "user",
                    "parts": [{
                        "text": (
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
                        ),
                    }],
                }],
                config=genai_types.GenerateContentConfig(
                    temperature=0.9,
                    max_output_tokens=100,
                    thinking_config=genai_types.ThinkingConfig(thinking_budget=0),
                ),
            )
            drudge_title = (drudge_resp.text or "").strip().strip("\"'")
        except Exception as e:
            print(f"[process] Drudge title generation failed: {e}")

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
        drive_url = f"https://drive.google.com/file/d/{drive_file_id}/view"

        doc_data = {
            "title": title,
            "drudgeTitle": drudge_title,
            "sourceUrl": source_url,
            "driveUrl": drive_url,
            "fullText": full_text,
            "fullHtml": full_html,
            "tags": tags,
            "imageUrl": None,
            "createdAt": firestore.SERVER_TIMESTAMP,
            "publishedAt": published_at,
            "uploadedAt": uploaded_at,
            "lastReadAt": None,
            "summaries": {},
            "extrapolations": {"before": [], "after": []},
            "ttsLastPosition": {},
            "driveFileId": drive_file_id,
            "driveFileName": drive_file_name,
            "pipeline": pipeline,
            "userId": owner_uid,
        }
        if hear_html:
            doc_data["hearHtml"] = hear_html
            doc_data["hearText"] = _html_to_text(hear_html)
        doc_ref.set(doc_data)

        return {"articleId": article_id, "title": title, "pipeline": pipeline}


# ---------------------------------------------------------------------------
# Shared sync logic
# ---------------------------------------------------------------------------

def _get_existing_drive_ids_fast() -> set:
    """Fetch only driveFileId field from all articles (minimal read)."""
    db = firestore.client()
    docs = db.collection("articles").select(["driveFileId"]).stream()
    return {d.to_dict().get("driveFileId") for d in docs} - {None, ""}


def _sync_impl(scan_limit: int = MAX_PDFS, max_new: int = 0,
               owner_uid: str = "") -> dict:
    """
    scan_limit: how many Drive files to list (for finding new ones).
    max_new: cap on how many new PDFs to process (0 = all found).
    owner_uid: UID stamped on created articles for per-user access control.
    """
    folder_id = DRIVE_FOLDER_ID.value.strip()
    print(f"[sync] Starting sync for folder: {folder_id!r}  "
          f"scan_limit={scan_limit}  max_new={max_new}")

    drive = _get_drive_service()

    files = _list_drive_pdfs(drive, folder_id, limit=scan_limit)
    print(f"[sync] Drive returned {len(files)} PDF(s)")

    existing = _get_existing_drive_ids_fast()
    print(f"[sync] Already ingested: {len(existing)} articles")

    new_files = [f for f in files if f["id"] not in existing]
    total_new = len(new_files)
    if max_new > 0:
        new_files = new_files[:max_new]
    print(f"[sync] New files found: {total_new}, processing: {len(new_files)}")

    if not new_files:
        return {"added": [], "errors": [], "remaining": 0,
                "found": 0, "message": "No new PDFs found."}

    # Only initialize Gemini when there's actual work to do
    ai = genai.Client(api_key=GEMINI_API_KEY.value)

    added: list[dict] = []
    errors: list[dict] = []

    for f in new_files:
        try:
            pdf_bytes = _download_pdf(drive, f["id"])
            result = _process_pdf(
                ai, pdf_bytes, f["id"], f["name"],
                drive_created_time=f.get("createdTime", ""),
                owner_uid=owner_uid,
            )
            added.append(result)
        except Exception as e:
            errors.append({"fileName": f["name"], "error": str(e)})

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
    memory=options.MemoryOption.GB_1,
    timeout_sec=1800,
    min_instances=0,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def sync_drive(req: https_fn.CallableRequest) -> dict:
    """On-demand sync triggered by the frontend Update button."""
    uid = _require_allowed_user(req)
    return _sync_impl(scan_limit=50, owner_uid=uid)


@https_fn.on_call(
    secrets=[GEMINI_API_KEY, DRIVE_FOLDER_ID, OWNER_UID],
    memory=options.MemoryOption.GB_1,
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
    memory=options.MemoryOption.GB_1,
    timeout_sec=1800,
    service_account="your-project-id@appspot.gserviceaccount.com",
)
def sync_drive_scheduled(event: scheduler_fn.ScheduledEvent) -> None:
    """Automatic polling sync running every 5 minutes."""
    _sync_impl(scan_limit=50, owner_uid=OWNER_UID.value)
