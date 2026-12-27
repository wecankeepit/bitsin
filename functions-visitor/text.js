/**
 * text.js: what a visitor brings, as plain blocks of text.
 *
 * A block is a paragraph; blocks are apart by an empty line. Three beginnings mean
 * something: "## " a heading, "- " an entry of a list, "> " a quotation. Nothing is
 * ever kept as HTML, so nothing a stranger's page or PDF holds can run in a reader's
 * browser.
 */
const { Readability } = require("@mozilla/readability");
const { parseHTML } = require("linkedom");

const MOST_PAGES = 400;
const PART_CHARS = 9_000;

const plain = (s) => String(s || "")
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b\ufeff]/g, "")
  .replace(/[\t\u00a0\u2000-\u200a\u202f]/g, " ");
const oneLine = (s) => plain(s).replace(/\s+/g, " ").trim();

/** Pasted text: paragraphs stay; lines broken by an email or a terminal are joined. */
function fromPaste(raw) {
  return plain(raw).replace(/\r\n?/g, "\n").split(/\n\s*\n/).flatMap((para) => {
    const lines = para.split("\n").map((l) => l.trim()).filter(Boolean);
    const out = [];
    for (const line of lines) {
      const last = out[out.length - 1];
      const starts = /^([-*•]\s|\d+[.)]\s|#{1,6}\s|>\s)/.test(line);
      const wrapped = last && !starts && !/^#{1,6}\s/.test(last) && lines[out.length - 1]?.length > 55 && lines.every((l) => l.length < 110);
      if (wrapped) out[out.length - 1] = `${last} ${line}`;
      else out.push(line.replace(/^[*•]\s+/, "- ").replace(/^#{1,6}\s+/, "## "));
    }
    return out;
  }).join("\n\n");
}

/* ── PDFs ── */

/** The lines of one page: { text, size, y, x, right }. */
function linesOf(items) {
  const lines = [];
  let line = null;
  for (const it of items) {
    const str = plain(it.str), size = it.fontSize || it.height || 0;
    if (!str.trim()) { if (line && str) line.text += " "; if (it.hasEOL) line = null; continue; }
    const same = line && Math.abs(line.y - it.y) < Math.max(line.size, size) * 0.6 && it.x >= line.right - size;
    if (!same) { line = { text: "", size: 0, y: it.y, x: it.x, right: it.x, weight: 0 }; lines.push(line); }
    if (line.text && !line.text.endsWith(" ") && it.x - line.right > size * 0.15) line.text += " ";
    line.text += str;
    line.right = it.x + (it.width || 0);
    // A line is as large as most of its letters are.
    if (str.trim().length > line.weight) { line.size = size; line.weight = str.trim().length; }
    if (it.hasEOL) line = null;
  }
  return lines.map((l) => ({ ...l, text: oneLine(l.text) })).filter((l) => l.text);
}

/** Pages of a PDF's text items as blocks: running heads and page numbers go, broken words and lines are joined. */
function fromPdfPages(pages) {
  const all = pages.map(linesOf);
  const letters = new Map();
  for (const l of all.flat()) { const k = Math.round(l.size * 2) / 2; letters.set(k, (letters.get(k) || 0) + l.text.length); }
  const body = [...letters].sort((a, b) => b[1] - a[1])[0]?.[0] || 10;
  const same = (t) => t.replace(/\d+/g, "#").toLowerCase();
  const edges = new Map();
  for (const lines of all) for (const t of new Set([...lines.slice(0, 2), ...lines.slice(-2)].map((l) => same(l.text)))) edges.set(t, (edges.get(t) || 0) + 1);
  const running = (l, i, n) => (i < 2 || i >= n - 2)
    && (/^(page\s+)?\d{1,4}(\s*(\/|of)\s*\d{1,4})?$/i.test(l.text) || (all.length > 2 && edges.get(same(l.text)) >= Math.max(3, all.length * 0.4)));

  const blocks = [];
  let last = null;   // the line before, of the running text
  for (const lines of all) {
    const kept = lines.filter((l, i) => !running(l, i, lines.length));
    const wide = Math.max(0, ...kept.map((l) => l.right - l.x));
    let newPage = true;
    for (const l of kept) {
      const heading = l.size > body * 1.15 && l.text.length < 160;
      const entry = /^([•▪◦‣]|[-–]\s)\s*/.test(l.text);
      const block = blocks[blocks.length - 1];
      const gap = last && !newPage ? last.y - l.y : 0;
      const goesOn = block && last && !entry && heading === block.heading
        && (newPage || gap < 0 // the next column
          ? !/[.!?:"”’)]$/.test(block.text) && !heading
          : gap < Math.max(l.size, last.size) * 1.75 && !(l.x - last.x > l.size * 0.8 && l.x - last.x < l.size * 4 && /[.!?"”]$/.test(block.text))
            && !(!heading && last.right - last.x < wide * 0.6 && /[.!?"”]$/.test(block.text)));
      if (goesOn) {
        block.text = /[a-z]-$/.test(block.text) && /^[a-z]/.test(l.text) ? block.text.slice(0, -1) + l.text : `${block.text} ${l.text}`;
      } else blocks.push({ heading, text: entry ? `- ${l.text.replace(/^([•▪◦‣]|[-–]\s)\s*/, "")}` : l.text });
      last = l;
      newPage = false;
    }
  }
  return blocks.map((b) => (b.heading ? `## ${b.text}` : b.text)).join("\n\n");
}

async function fromPdf(bytes) {
  const { getDocumentProxy, extractTextItems } = await import("unpdf");
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  try {
    if (doc.numPages > MOST_PAGES) throw Object.assign(new Error(`That PDF has ${doc.numPages} pages, and ${MOST_PAGES} is the most.`), { say: true });
    const info = await doc.getMetadata().catch(() => null);
    const { items } = await extractTextItems(doc);
    const text = fromPdfPages(items);
    const named = oneLine(info?.info?.Title);
    const first = /^## (.{4,200})$/m.exec(text.slice(0, 1500))?.[1];
    const title = /^(untitled|microsoft word|.*\.(docx?|pdf|indd|tex|dvi)$)/i.test(named) ? "" : named;
    return { text, title: title || first || "" };
  } finally { await doc.loadingTask?.destroy?.().catch(() => {}); }
}

/* ── Web pages ── */
const HEADING = /^H[1-6]$/, SKIP = /^(SCRIPT|STYLE|NOSCRIPT|SVG|IFRAME|BUTTON|FORM|FIGURE|TEMPLATE)$/;
const INLINE = /^(A|ABBR|B|BDI|BDO|CITE|CODE|DFN|EM|FONT|I|KBD|MARK|Q|S|SAMP|SMALL|SPAN|STRONG|SUB|SUP|TIME|U|VAR|WBR|LABEL|INS|DEL)$/;

function blocksOf(root) {
  const out = [];
  let words = "";
  const end = (mark = "") => { const t = oneLine(words); if (t) out.push(mark + t); words = ""; };
  (function walk(node, mark) {
    for (const kid of [...node.childNodes]) {
      if (kid.nodeType === 3) { words += kid.data; continue; }
      if (kid.nodeType !== 1) continue;
      const tag = kid.tagName.toUpperCase();
      if (SKIP.test(tag)) continue;
      if (INLINE.test(tag)) { walk(kid, mark); continue; }
      if (tag === "BR") { words += " "; continue; }
      end(mark);
      const own = HEADING.test(tag) ? "## " : tag === "LI" ? "- " : tag === "BLOCKQUOTE" ? "> " : mark;
      walk(kid, own);
      end(own);
    }
  })(root, "");
  end();
  return out.join("\n\n");
}

/** The article in a web page, without its menus. Null when there is none. */
function fromHtml(html, address) {
  const { document } = parseHTML(html);
  const got = new Readability(document, { maxElemsToParse: 40_000 }).parse();
  if (!got || !got.content) return null;
  const { document: inner } = parseHTML(`<!doctype html><html><body>${got.content}</body></html>`);
  const text = blocksOf(inner.body);
  const at = Date.parse(got.publishedTime || "");
  return { text, title: oneLine(got.title), sourceUrl: address, publishedAt: Number.isFinite(at) ? new Date(at) : null };
}

/* ── Parts ── */

/** Text in parts of about `most` letters, cut between blocks, so that a model can work through a long one. */
function partsOf(text, most = PART_CHARS) {
  const parts = [];
  for (let block of text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean)) {
    while (block.length > most) {
      const cut = Math.max(block.lastIndexOf(". ", most) + 1, block.lastIndexOf(" ", most), 0) || most;
      parts.push(block.slice(0, cut).trim());
      block = block.slice(cut).trim();
    }
    if (!block) continue;
    const last = parts.length - 1;
    if (last >= 0 && parts[last].length + block.length + 2 <= most) parts[last] += `\n\n${block}`;
    else parts.push(block);
  }
  return parts;
}

const wordsIn = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

/** Whether `after` still says what `before` said: nearly every word is there and hardly any was added. */
function sameWords(before, after) {
  const count = new Map(), a = wordsIn(before), b = wordsIn(after);
  if (!a.length || !b.length) return false;
  for (const w of b) count.set(w, (count.get(w) || 0) + 1);
  let found = 0;
  for (const w of a) { const n = count.get(w); if (n) { found += 1; count.set(w, n - 1); } }
  return found / a.length >= 0.92 && (b.length - found) / b.length <= 0.06;
}

module.exports = { fromPaste, fromPdf, fromPdfPages, fromHtml, partsOf, sameWords, wordsIn, oneLine, MOST_PAGES };
