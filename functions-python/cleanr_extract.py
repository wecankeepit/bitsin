"""cleanr-extract — deterministic PDF -> reading-order coordinate spine.

Ported from hilink's cleanr-extract service (Cloud Run /spine), trimmed to the
geometric (no ONNX layout model) path so it runs inside bitsin's existing
functions-python environment (pymupdf already a dependency). Produces the
reading-order `text`, a `tokens` index where every token carries page + bbox +
char offsets into `text`, and a `layout` with superscript anchors, page
furniture, and geometrically-detected non-language regions (tables / figures /
images). Because `text` is a verbatim reading-order concatenation, any verbatim
substring of a cleaned output maps to a contiguous run of tokens — exact
page+bbox traceability (see hilink cleanr-v2-plan.md).
"""
import base64
import re
import tempfile
from collections import Counter, defaultdict

import pymupdf  # type: ignore


# ---- lexical dehyphenation -------------------------------------------------
_DEHY_STRIP = ".,;:()[]{}“”‘’\"'?!"
_KEEP_SUFFIX = {
    "based", "wide", "related", "specific", "level", "driven", "free", "scale",
    "fold", "aware", "agnostic", "year", "years", "old", "derived", "induced",
    "dependent", "independent", "positive", "negative", "oriented", "grained",
    "shot", "modal", "resolution", "quality", "performing", "sized", "like",
    "type", "class", "stage", "phase", "ready", "friendly", "term", "wise",
    "enhanced", "guided", "weighted", "ranked", "breaking", "making", "impact",
}
_HYPHEN_PREFIX = {
    "non", "anti", "pre", "post", "multi", "inter", "intra", "sub", "super",
    "semi", "self", "cross", "co", "re", "un", "pro", "quasi", "pseudo", "neo", "mid",
}


# ---- non-language region detection (figures / tables / images) -------------
def _cluster_rects(rects, gap=8.0):
    """Greedy spatial clustering; returns [x0,y0,x1,y1,count] per cluster."""
    boxes = [[r[0], r[1], r[2], r[3], 1] for r in rects if r]
    changed = True
    while changed:
        changed = False
        out = []
        for b in boxes:
            placed = False
            for m in out:
                if (b[0] <= m[2] + gap and b[2] >= m[0] - gap and
                        b[1] <= m[3] + gap and b[3] >= m[1] - gap):
                    m[0] = min(m[0], b[0]); m[1] = min(m[1], b[1])
                    m[2] = max(m[2], b[2]); m[3] = max(m[3], b[3]); m[4] += b[4]
                    placed = True; changed = True; break
            if not placed:
                out.append(b[:])
        boxes = out
    return boxes


def _region_overlap(a, b):
    ix = max(0, min(a[3], b[3]) - max(a[1], b[1])) * max(0, min(a[2], b[2]) - max(a[0], b[0]))
    aa = (a[2]-a[0])*(a[3]-a[1]); bb = (b[2]-b[0])*(b[3]-b[1])
    return ix / min(aa, bb) if min(aa, bb) > 0 else 0


def _merge_regions(regions):
    prio = {"table": 3, "image": 2, "drawing": 1}
    out = []
    for r in sorted(regions, key=lambda r: -((r[3]-r[1])*(r[4]-r[2]))):
        merged = False
        for m in out:
            if _region_overlap(r[1:], m[1:]) > 0.5:
                m[1] = min(m[1], r[1]); m[2] = min(m[2], r[2]); m[3] = max(m[3], r[3]); m[4] = max(m[4], r[4])
                if prio[r[0]] > prio[m[0]]:
                    m[0] = r[0]
                merged = True; break
        if not merged:
            out.append(list(r))
    return out


def _page_nonlang(page, d):
    """Detect distinct non-language regions on a page using geometric signals:
    raster image blocks (always, from the PDF structure), gridded tables, and
    dense drawing clusters. Near-full-page regions are rejected. Returns
    (regions, caption_boxes); caption_boxes is empty in the geometric path."""
    W, H = page.rect.width, page.rect.height
    parea = W * H

    def not_fullpage(x0, y0, x1, y1):
        return not ((x1 - x0) > 0.88 * W and (y1 - y0) > 0.85 * H)

    regions = []
    for b in d["blocks"]:
        if b.get("type") == 1:
            x0, y0, x1, y1 = b["bbox"]
            if (x1-x0)*(y1-y0) > parea * 0.004 and not_fullpage(x0, y0, x1, y1):
                regions.append(["image", x0, y0, x1, y1])
    try:
        for tb in page.find_tables().tables:
            if tb.row_count >= 2 and tb.col_count >= 2:
                x0, y0, x1, y1 = tb.bbox
                if (x1-x0)*(y1-y0) > parea*0.01 and not_fullpage(x0, y0, x1, y1):
                    regions.append(["table", x0, y0, x1, y1])
    except Exception:
        pass
    rects = [dr["rect"] for dr in page.get_drawings() if dr.get("rect")]
    rects = [r for r in rects if (r[2]-r[0]) > 2 and (r[3]-r[1]) > 2]
    for c in _cluster_rects(rects, gap=8):
        w, h, n = c[2]-c[0], c[3]-c[1], c[4]
        if n >= 25 and w > 80 and h > 60 and 0.015*parea < w*h < 0.65*parea and not_fullpage(c[0], c[1], c[2], c[3]):
            regions.append(["drawing", c[0], c[1], c[2], c[3]])
    return _merge_regions(regions), []


# ---- caption + referencing-sentence enrichment -----------------------------
_CAPTION_HEAD = re.compile(
    r"^\s*(?:extended\s+data\s+)?(table|tab\.?|figure|fig\.?|chart|scheme)\s*(\d+)", re.I)


def _attach_caption(page, region_bbox, caption_boxes):
    rx0, ry0, rx1, ry1 = region_bbox
    best, best_gap = None, 60.0
    for c in caption_boxes:
        cx0, cy0, cx1, cy1 = c[:4]
        if min(rx1, cx1) - max(rx0, cx0) < 0.3 * min(rx1 - rx0, cx1 - cx0 or 1):
            continue
        gap = min(abs(cy0 - ry1), abs(ry0 - cy1))
        if gap < best_gap:
            best, best_gap = c, gap
    if best is not None:
        txt = re.sub(r"\s+", " ", page.get_text("text", clip=best[:4])).strip()
        if txt:
            return txt
    bands = (pymupdf.Rect(rx0 - 10, ry1, rx1 + 10, min(page.rect.height, ry1 + 70)),
             pymupdf.Rect(rx0 - 10, max(0, ry0 - 70), rx1 + 10, ry0),
             pymupdf.Rect(rx0 - 10, ry0, rx1 + 10, min(ry1, ry0 + 60)))
    for bi, band in enumerate(bands):
        txt = re.sub(r"\s+", " ", page.get_text("text", clip=band)).strip()
        if txt and _CAPTION_HEAD.match(txt):
            if bi == 2:
                m = re.search(r"\.\s", txt)
                txt = txt[:m.end()].strip() if m else txt
            return txt[:600]
    return None


def _label_of(caption):
    if not caption:
        return None
    m = _CAPTION_HEAD.match(caption)
    if not m:
        return None
    word = m.group(1).lower()
    kind = "table" if word.startswith("tab") else "figure"
    num = int(m.group(2))
    ext = bool(re.match(r"\s*extended\s+data\b", caption, re.I))
    disp = ("Table %d" % num) if kind == "table" else ("Figure %d" % num)
    if ext:
        disp = "Extended Data " + disp
    return kind, num, disp, ext


def _sentence_around(text, start, end):
    a = max(text.rfind(". ", 0, start), text.rfind("\n", 0, start))
    a = 0 if a < 0 else a + 1
    b = len(text)
    for m in (".  ", ". ", ".\n"):
        i = text.find(m, end)
        if 0 <= i and i + 1 < b:
            b = i + 1
    return re.sub(r"\s+", " ", text[a:b]).strip()


def _referencing_sentences(text, label, caption, exclude_ranges, cap=8):
    kind, num, _, ext = label
    base = (r"tab(?:le|\.)\s*%d(?!\d)" % num) if kind == "table" else (r"fig(?:ure|s)?\.?\s*%d(?!\d)" % num)
    pat = re.compile((r"\bextended\s+data\s+" + base) if ext else (r"\b" + base), re.I)
    cap_head = re.sub(r"\s+", " ", (caption or ""))[:30]
    out = []
    for m in pat.finditer(text):
        if any(s <= m.start() < e for s, e in exclude_ranges):
            continue
        if not ext and re.search(r"extended\s+data\s*$", text[max(0, m.start() - 18):m.start()], re.I):
            continue
        sent = _sentence_around(text, m.start(), m.end())
        if not sent or (cap_head and cap_head in sent) or sent in out:
            continue
        out.append(sent)
        if len(out) >= cap:
            break
    return out


def extract_spine(pdf_bytes):
    """Return the reading-order coordinate spine.

    Returns a dict: {text, tokens[], layout{}, source{}}.
    """
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=True) as tf:
        tf.write(pdf_bytes)
        tf.flush()
        doc = pymupdf.open(tf.name)
        try:
            page_count = len(doc)

            # ---- PASS 1: geometry scan ----
            SUP_FLAG = 1  # span flags bit 0 = superscripted
            sizes = Counter()
            sup_cands = defaultdict(list)   # pno -> [(bbox, size, text)]
            band_lines = []                 # (pno, side, norm, bbox, line_size, is_rule)
            nonlang = []                    # [{page, kind, bbox, caption}]
            for pno in range(page_count):
                page = doc[pno]
                H = page.rect.height
                d = page.get_text("dict")
                for b in d["blocks"]:
                    if b.get("type") != 0:
                        continue
                    for l in b["lines"]:
                        line_text = "".join(sp["text"] for sp in l["spans"])
                        ly = l["bbox"][1]
                        line_sz = 0.0
                        for sp in l["spans"]:
                            t = sp["text"].strip()
                            if not t:
                                continue
                            sz = round(sp["size"], 1)
                            sizes[sz] += len(t)
                            line_sz = max(line_sz, sz)
                            if (sp["flags"] & SUP_FLAG) and re.fullmatch(r"[\d,–—\-]+", t):
                                sup_cands[pno].append((tuple(sp["bbox"]), sz, t))
                        stripped = line_text.strip()
                        norm = re.sub(r"\d+", "#", stripped)
                        if norm:
                            side = "t" if ly < H * 0.20 else ("b" if ly > H * 0.86 else None)
                            if side:
                                is_rule = bool(re.fullmatch(r"[\W_]+", stripped))
                                band_lines.append((pno, side, norm, tuple(l["bbox"]), line_sz, is_rule))
                page_regions, page_captions = _page_nonlang(page, d)
                for kind, x0, y0, x1, y1 in page_regions:
                    cap = _attach_caption(page, (x0, y0, x1, y1), page_captions)
                    nonlang.append({"page": pno, "kind": kind,
                                    "bbox": [round(x0, 1), round(y0, 1), round(x1, 1), round(y1, 1)],
                                    "caption": cap})

            body_size = sizes.most_common(1)[0][0] if sizes else 0.0
            anchor_spans = {p: [(bb, tx) for (bb, sz, tx) in c if sz < body_size * 0.9]
                            for p, c in sup_cands.items()}
            thresh = max(2, int(page_count * 0.30))
            band_pages = defaultdict(set)
            for (pno, side, norm, bbox, lsz, is_rule) in band_lines:
                if lsz < body_size * 0.95:
                    band_pages[(side, norm)].add(pno)
            furniture_pats = {k for k, ps in band_pages.items() if len(ps) >= thresh}
            top_header_pages = {pno for (pno, side, norm, bbox, lsz, is_rule) in band_lines
                                if side == "t" and lsz < body_size * 0.95 and (side, norm) in furniture_pats}
            furniture_bboxes = defaultdict(list)
            for (pno, side, norm, bbox, lsz, is_rule) in band_lines:
                small = lsz < body_size * 0.95
                if is_rule:
                    furniture_bboxes[pno].append(bbox)
                elif small and ((side, norm) in furniture_pats or (side == "t" and pno in top_header_pages)):
                    furniture_bboxes[pno].append(bbox)

            def _center_in(cx, cy, bb):
                return bb[0] - 0.6 <= cx <= bb[2] + 0.6 and bb[1] - 0.6 <= cy <= bb[3] + 0.6

            # ---- PASS 1.5: lexical-dehyphenation vocabulary ----
            page_words = []
            vocab_word = set(); vocab_hyph = set()
            for pno in range(page_count):
                ws = doc[pno].get_text("words")
                ws.sort(key=lambda w: (w[5], w[6], w[7]))
                page_words.append(ws)
                skip = set()
                for i in range(len(ws) - 1):
                    wt = ws[i][4]
                    if wt.endswith("-") and len(wt) > 1 and wt[-2].isalpha():
                        skip.add(i); skip.add(i + 1)
                for i, w in enumerate(ws):
                    if i in skip:
                        continue
                    x = w[4].strip(_DEHY_STRIP).lower()
                    if not x or any(not (c.isalpha() or c == "-") for c in x):
                        continue
                    if "-" in x[1:-1] and not x.endswith("-"):
                        vocab_hyph.add(x)
                    elif x.isalpha():
                        vocab_word.add(x)

            def _dehyph_keep(stem, sufraw):
                suf = sufraw.strip(_DEHY_STRIP).lower(); st = stem.lower()
                if (st + "-" + suf) in vocab_hyph:
                    return True
                if (st + suf) in vocab_word:
                    return False
                if suf in _KEEP_SUFFIX:
                    return True
                if st in vocab_word and suf in vocab_word and len(st) >= 4 and len(suf) >= 4:
                    return True
                return False

            # ---- PASS 2: build body text from words (reading order + offsets) ----
            tokens = []; parts = []; pos = 0
            anchors = []; furniture = []
            for pno in range(page_count):
                page = doc[pno]
                raw = page_words[pno]
                words = []
                wi = 0
                while wi < len(raw):
                    w = raw[wi]; t = w[4]
                    if (t.endswith("-") and len(t) > 1 and t[-2].isalpha() and wi + 1 < len(raw)
                            and raw[wi + 1][5] == w[5]):
                        nxt = raw[wi + 1]; nt = nxt[4]; stem = t[:-1]
                        joined = None
                        if nt[:1].isalpha() and nt[:1].islower():
                            joined = (stem + "-" + nt) if _dehyph_keep(stem, nt) else (stem + nt)
                        elif nt[:1].isalpha() and stem.lower() in _HYPHEN_PREFIX:
                            joined = stem + "-" + nt
                        if joined is not None:
                            words.append((w[0], w[1], w[2], w[3], joined, w[5], w[6], w[7]))
                            wi += 2
                            continue
                    words.append(w); wi += 1
                asp = anchor_spans.get(pno, [])
                fbx = furniture_bboxes.get(pno, [])
                prev_block = prev_line = None
                for (x0, y0, x1, y1, w, bno, lno, wno) in words:
                    t = w.strip()
                    if not t:
                        continue
                    cx = (x0 + x1) / 2.0; cy = (y0 + y1) / 2.0
                    bb = [round(x0, 2), round(y0, 2), round(x1, 2), round(y1, 2)]
                    if any(_center_in(cx, cy, f) for f in fbx):
                        furniture.append({"page": pno, "bbox": bb, "text": t})
                        continue
                    anchor_hit = None
                    for (abb, atext) in asp:
                        if abb[0] >= x0 - 1.5 and abb[2] <= x1 + 1.5 and not (abb[3] < y0 - 1 or abb[1] > y1 + 1):
                            idx = t.rfind(atext)
                            if idx >= 0:
                                anchor_hit = (abb, atext, idx); break
                    if anchor_hit:
                        abb, atext, idx = anchor_hit
                        body_t = t[:idx] + t[idx + len(atext):]
                        if not body_t:
                            anchors.append({"page": pno, "bbox": bb, "text": atext, "pos": pos})
                            continue
                        t = body_t
                    if prev_block is None:
                        sep = ""
                    elif bno != prev_block:
                        sep = "\n\n"
                    else:
                        sep = " "
                    if sep:
                        parts.append(sep); pos += len(sep)
                    start = pos
                    parts.append(t); pos += len(t)
                    tokens.append({
                        "i": len(tokens), "text": t, "page": pno,
                        "bbox": bb, "start": start, "end": pos,
                    })
                    prev_block, prev_line = bno, lno
                    if anchor_hit:
                        anchors.append({
                            "page": pno,
                            "bbox": [round(c, 2) for c in anchor_hit[0]],
                            "text": anchor_hit[1], "pos": pos,
                        })
                parts.append("\n\n"); pos += 2

            # link annotations (hrefs)
            links = []
            _lt_by_page = {}
            for tk in tokens:
                _lt_by_page.setdefault(tk["page"], []).append(tk)
            for pno in range(page_count):
                for lk in doc[pno].get_links():
                    uri = lk.get("uri")
                    r = lk.get("from")
                    if not uri or r is None:
                        continue
                    toks = [tk for tk in _lt_by_page.get(pno, [])
                            if not (tk["bbox"][2] < r.x0 or tk["bbox"][0] > r.x1 or tk["bbox"][3] < r.y0 or tk["bbox"][1] > r.y1)]
                    if not toks:
                        continue
                    s = min(tk["start"] for tk in toks); e = max(tk["end"] for tk in toks)
                    links.append({"uri": uri, "page": pno,
                                  "bbox": [round(r.x0, 1), round(r.y0, 1), round(r.x1, 1), round(r.y1, 1)],
                                  "start": s, "end": e, "text": "".join(t["text"] for t in toks)})
        finally:
            doc.close()

    # nonlang: ids + reading-order anchor + label + referencing sentences
    by_page = {}
    for tk in tokens:
        by_page.setdefault(tk["page"], []).append(tk)
    full_text = "".join(parts)
    region_ranges = []
    for r in nonlang:
        x0, y0, x1, y1 = r["bbox"]
        run, prev_end = None, None
        for tk in by_page.get(r["page"], []):
            cx = (tk["bbox"][0] + tk["bbox"][2]) / 2
            cy = (tk["bbox"][1] + tk["bbox"][3]) / 2
            if not (x0 <= cx <= x1 and y0 <= cy <= y1):
                continue
            if run is not None and tk["start"] <= prev_end + 1:
                run = (run[0], tk["end"])
            else:
                if run:
                    region_ranges.append(run)
                run = (tk["start"], tk["end"])
            prev_end = tk["end"]
        if run:
            region_ranges.append(run)
    for i, r in enumerate(nonlang):
        r["id"] = "nl{}".format(i + 1)
        cand = [tk for tk in by_page.get(r["page"], []) if tk["bbox"][1] >= r["bbox"][3] - 1]
        if cand:
            r["anchorPos"] = min(cand, key=lambda tk: tk["bbox"][1])["start"]
        else:
            prev = [tk for tk in by_page.get(r["page"], []) if tk["bbox"][3] <= r["bbox"][1] + 1]
            r["anchorPos"] = (max(prev, key=lambda tk: tk["bbox"][3])["end"] if prev else None)
        label = _label_of(r.get("caption"))
        r["label"] = label[2] if label else None
        r["citedBy"] = _referencing_sentences(full_text, label, r.get("caption"), region_ranges) if label else []

    layout = {
        "bodySize": body_size,
        "anchors": anchors,
        "furniture": furniture,
        "nonlang": nonlang,
        "nonlangDetector": "geometric",
        "links": links,
    }
    return {
        "text": full_text,
        "tokens": tokens,
        "layout": layout,
        "source": {
            "kind": "pdf",
            "engine": "pymupdf",
            "pages": page_count,
            "byteCount": len(pdf_bytes),
            "rawCharCount": len(full_text),
            "tokenCount": len(tokens),
            "bodySize": body_size,
            "anchorCount": len(anchors),
            "furnitureCount": len(furniture),
            "nonlangCount": len(nonlang),
        },
    }


def region_images(pdf_bytes, maxside=1024, jpg_quality=80):
    """Stage-4 input: one raw render per nonlang region (no burned-in text),
    ~maxside px on the long side, plus the enriched index fields. Region
    ids/order match extract_spine by construction."""
    spine = extract_spine(pdf_bytes)
    layout = spine["layout"]
    out = []
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=True) as tf:
        tf.write(pdf_bytes); tf.flush()
        src = pymupdf.open(tf.name)
        try:
            for r in layout.get("nonlang", []):
                page = src[r["page"]]
                x0, y0, x1, y1 = r["bbox"]
                zoom = min(4.0, maxside / max(1.0, x1 - x0, y1 - y0))
                pix = page.get_pixmap(clip=pymupdf.Rect(x0, y0, x1, y1), matrix=pymupdf.Matrix(zoom, zoom))
                if not pix.width or not pix.height:
                    continue
                out.append({"id": r["id"], "kind": r["kind"], "srcPage": r["page"],
                            "label": r.get("label"), "caption": r.get("caption"),
                            "citedBy": r.get("citedBy", []), "bbox": r["bbox"],
                            "jpegBase64": base64.b64encode(pix.tobytes("jpeg", jpg_quality=jpg_quality)).decode("ascii")})
        finally:
            src.close()
    return out


def region_images_for(pdf_bytes, regions, maxside=1024, jpg_quality=80):
    """Like region_images, but crops the regions handed in (id/bbox/page from the
    persisted cleanr artifact) instead of re-detecting. Used when the artifact's
    nonlang comes from an external extractor (the cleanr `assemble` API), so the
    cropped image ids match the ⟦nl…⟧ markers in mainText by construction."""
    out = []
    with tempfile.NamedTemporaryFile(suffix=".pdf", delete=True) as tf:
        tf.write(pdf_bytes); tf.flush()
        src = pymupdf.open(tf.name)
        try:
            for r in (regions or []):
                bbox = r.get("bbox")
                page_no = r.get("page")
                if not bbox or page_no is None or page_no < 0 or page_no >= src.page_count:
                    continue
                x0, y0, x1, y1 = bbox
                if x1 <= x0 or y1 <= y0:
                    continue
                page = src[page_no]
                zoom = min(4.0, maxside / max(1.0, x1 - x0, y1 - y0))
                pix = page.get_pixmap(clip=pymupdf.Rect(x0, y0, x1, y1), matrix=pymupdf.Matrix(zoom, zoom))
                if not pix.width or not pix.height:
                    continue
                out.append({"id": r["id"], "kind": r.get("kind"), "srcPage": page_no,
                            "label": r.get("label"), "caption": r.get("caption"),
                            "citedBy": r.get("citedBy", []), "bbox": bbox,
                            "jpegBase64": base64.b64encode(pix.tobytes("jpeg", jpg_quality=jpg_quality)).decode("ascii")})
        finally:
            src.close()
    return out
