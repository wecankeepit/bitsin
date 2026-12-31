/**
 * text.js: what a reader brings, as plain blocks of text.
 *
 * A block is a paragraph; blocks are apart by an empty line. Three beginnings mean
 * something: "## " a heading, "- " an entry of a list, "> " a quotation. The markup of a
 * stranger's page stops here, so nothing in it can run in a reader's browser. PDFs are
 * read by functions-python/main.py.
 */
const { Readability } = require("@mozilla/readability");
const { parseHTML } = require("linkedom");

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

const wordsIn = (text) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];

module.exports = { fromPaste, fromHtml, wordsIn, oneLine };
