"""Described ears variant — multimodal "full non-language -> language".

Ported from hilink's cleanrDescribe (functions/index.js) + the browser
substitution/render. For each detected non-language region (figure/table/
image), a vision model writes a spoken description; descriptions are spliced
into the cleanr `main` text at their reading-order ⟦nl…⟧ markers, producing a
described spoken text + HTML (its own earText/hearHtml, hence its own audio +
sync). Image rendering needs pymupdf, so this whole pass lives in Python rather
than Node.
"""
import html as _html
import re

_MARK_ALL = re.compile("\u27E6[^\u27E7]*\u27E7")


def _esc(s: str) -> str:
    return _html.escape(s or "", quote=False)


def _spoken_nonlang(region: dict, described: bool) -> str:
    if described and region.get("description"):
        return region["description"].strip()
    label = region.get("label") or ("Table" if region.get("kind") == "table" else "Figure")
    cap = (". " + re.sub(r"\s+", " ", region["caption"]).strip()) if region.get("caption") else ""
    return (label + cap).strip()


def substitute_nonlang(main_text: str, regions: list, described: bool) -> str:
    """Replace every ⟦nl…⟧ marker with spoken non-language text (label/caption
    by default, the multimodal description when `described`). Mirrors
    functions/src/cleanr/ears.ts substituteNonlang."""
    out = main_text or ""
    for r in regions or []:
        spoken = _spoken_nonlang(r, described)
        pat = re.compile("\u27E6" + re.escape(r.get("id", "")) + " \u00B7 [^\u27E7]+\u27E7")
        repl = ("\n\n" + spoken + "\n\n") if spoken else "\n\n"
        out = pat.sub(lambda m: repl, out)
    out = _MARK_ALL.sub("", out)
    out = re.sub(r"\n{3,}", "\n\n", out).strip()
    return out


def render_ears_html(spoken_text: str, meta: list) -> str:
    """Paragraphs -> <p>; meta -> a References appendix. Mirrors ears.ts
    renderEarsHtml so the described variant renders identically."""
    paras = [re.sub(r"\n", " ", p).strip() for p in re.split(r"\n{2,}", spoken_text or "")]
    paras = [p for p in paras if p]
    html = "\n".join("<p>%s</p>" % _esc(p) for p in paras)
    if meta:
        items = []
        for r in meta:
            sents = r.get("sents") or []
            cites = ('<div class="ears-meta-cites">%s</div>' % " ".join(_esc(s) for s in sents)) if sents else ""
            items.append('<li><span class="ears-meta-ref">%s</span>%s</li>' % (_esc(r.get("reference", "")), cites))
        html += '\n<section class="ears-meta"><h2>References</h2><ol>%s</ol></section>' % "\n".join(items)
    return html


def build_describe_prompt(kind, label, caption, cited_by, region_text, anchor_context) -> str:
    what = label or ("a table" if kind == "table" else "a figure")
    parts = [
        "You are describing %s from a document to a reader who cannot see it." % (
            label if label else ("a table" if kind == "table" else "a figure"))
    ]
    if cited_by:
        parts.append("They have read the document's prose, which refers to it in these sentences:\n"
                     + "\n".join("- " + s for s in cited_by))
    if caption:
        parts.append("Its caption reads: " + caption)
    if anchor_context:
        parts.append("It appears amid this passage of the document:\n" + anchor_context)
    if region_text:
        parts.append("Raw machine-extracted text of the region (layout may be lost — trust the "
                     "image for structure, this text for exact values):\n" + region_text)
    parts.append(
        "Write a description that: (1) says in one sentence what kind of visual this is and what "
        "it shows overall; (2) describes its structure — panels, axes, columns and rows; "
        "(3) reports the specific values and comparisons that the referring sentences rely on, so "
        "the reader can verify the document's claims; (4) notes any clear pattern a sighted reader "
        "would notice that the prose does not mention.\n"
        "Constraints: complete sentences only — no bullet points, no markdown, no headers (this "
        "text is spliced into the document's prose). Do not repeat the caption. Do not speculate "
        "beyond what is visible. Begin with \"%s shows\" or similar. Aim for 100-200 words; a "
        "large table may take up to 300 to cover the load-bearing rows." % what)
    return "\n\n".join(parts)


def region_text_for(spine: dict, region: dict) -> str:
    """Join the spine tokens whose center falls inside a region's bbox (table
    cell text), capped, so the model gets exact values."""
    try:
        x0, y0, x1, y1 = region["bbox"]
    except Exception:
        return ""
    page = region.get("srcPage", region.get("page"))
    out = []
    for tk in spine.get("tokens", []):
        if tk.get("page") != page:
            continue
        b = tk["bbox"]
        cx = (b[0] + b[2]) / 2.0
        cy = (b[1] + b[3]) / 2.0
        if x0 <= cx <= x1 and y0 <= cy <= y1:
            out.append(tk["text"])
    return re.sub(r"\s+", " ", " ".join(out)).strip()[:5000]


def anchor_context_for(spine: dict, region: dict) -> str:
    pos = region.get("anchorPos")
    if pos is None:
        return ""
    text = spine.get("text", "")
    return re.sub(r"\s+", " ", text[max(0, pos - 400):pos + 400]).strip()
