import { Readability } from "@mozilla/readability";
import DOMPurify from "dompurify";
import type { Handed } from "./bookmark";

export interface Clean {
  title: string;
  /** Who wrote it, where and when, as far as the page says. */
  by: string;
  url: string;
  html: string;
  /** No article was found in it, so this is the whole page. */
  whole: boolean;
  /** All that can be seen on the page, piece by piece in reading order, for an AI to say which of them belong. */
  pieces: Piece[];
}
export interface Piece {
  html: string; line: string; letters: number;
  kind: string; text: string;
  /** Stands in a side column or the like, or is mostly links. */
  beside: boolean;
}

const DIRTY = { FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "dialog", "audio", "video", "svg", "math", "picture", "source"], FORBID_ATTR: ["id", "name", "style", "class", "srcset", "sizes"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false };

/** The article in a page, without what stands around it. The page is a stranger's: nothing in it is run or loaded before it is cleaned. */
export function clean({ url, base, title, html }: Handed): Clean {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("base").forEach((e) => e.remove());
  const at = doc.createElement("base");
  at.href = base;
  doc.head.prepend(at);

  dropUnseen(doc);
  freeHeadings(doc);
  dropPrintNote(doc);
  parted(doc);
  // The headline a reader sees, rather than the one for search engines.
  const seen = [...doc.querySelectorAll("h1")].filter((h) => length(h) > 9), shown = seen.length === 1 ? words(seen[0]) : "";
  const full = doc.cloneNode(true) as Document;
  const found = new Readability(doc, { keepClasses: false }).parse();
  let body = new DOMParser().parseFromString(found?.content || "", "text/html");
  // Readability settles on one block of text. Where a site cuts its article into several, with advertisements between them, it loses the others.
  body = everyPart(full.cloneNode(true) as Document, body) || body;
  dropTail(body);
  const whole = length(body.body) < 200;   // letters, as not every script puts spaces between words
  if (whole) body = full;

  address(body, base);
  const date = /^\d{4}-\d\d-\d\d/.exec(whole ? "" : found!.publishedTime || "")?.[0];
  const line = (s?: string | null) => (s || "").replace(/\s+/g, " ").trim();
  // "Headline | Name of the site" as the headline alone.
  const site = line(found?.siteName), named = line(found?.title) || line(title) || new URL(url).hostname;
  const told = site && named.endsWith(site) ? named.slice(0, -site.length).replace(/\s+[-–—|:·•]\s*$/, "") : named;
  const headline = shown && alike(shown, told) ? shown : told;
  // The page's own copy of the headline stands under ours otherwise.
  for (const h of body.querySelectorAll(HEADING)) if (words(h) === headline) h.remove();
  const { pieces, author } = piecesOf(full, base, headline);
  const by = [line(found?.byline).slice(0, 200)].map((b) => /^by$/i.test(b) || b === site ? "" : b)[0] || author;
  return {
    title: headline || named,
    by: whole ? "" : [by, site, date].filter(Boolean).join(" | "),
    url: tidy(url),
    html: DOMPurify.sanitize(body.body.innerHTML, DIRTY),
    whole,
    pieces,
  };
}

/** The addresses in a page as whole ones, and the pictures as files that can be loaded. */
function address(body: Document, base: string): void {
  for (const img of body.querySelectorAll("img")) {
    if (/^data:image\/jpeg;base64,.{999}/.test(img.getAttribute("src") || "")) continue;   // the bookmark's own, of a map or a video
    // A picture that wasn't loaded yet names its files in a list; the last one is the largest.
    const listed = (img.getAttribute("srcset") || "").split(/,\s+/).pop()!.trim().split(/\s+/)[0];
    const src = absolute(/^data:/.test(img.getAttribute("src") || "") ? listed : img.getAttribute("src") || listed, base);
    if (src) img.setAttribute("src", src); else img.remove();
    img.setAttribute("referrerpolicy", "no-referrer");
  }
  for (const a of body.querySelectorAll("a[href]")) {
    const to = absolute(a.getAttribute("href")!, base);
    if (to) a.setAttribute("href", to); else a.removeAttribute("href");
  }
}

const HEADING = "h1,h2,h3,h4,h5,h6";
const BESIDE = "nav,aside,footer,form,dialog,[role=dialog],[role=navigation],[role=complementary],[role=search],[aria-hidden=true],[hidden]";
const BESIDE_NAMED = /(^|[-_\s])(ads?|advert\w*|banner|breadcrumbs?|comments?|consent|cookies?|modal|newsletter|outbrain|popup|promo\w*|recirc\w*|recommend\w*|related|share|sharing|sidebar|social|sponsor\w*|subscri\w*|taboola|toolbar)($|[-_\s])/i;

const length = (e: Element) => (e.textContent || "").trim().length;
const linked = (e: Element) => [...e.querySelectorAll("a")].reduce((n, a) => n + length(a), 0) / (length(e) || 1);
/** The paragraphs that tell something, as against labels and lists of links. */
const telling = (at: ParentNode) => [...at.querySelectorAll("p")].filter((p) => length(p) >= 60 && linked(p) < 0.5);
/** Readability takes a heading in a box of its own for page furniture, and one with an unlucky class name too. */
function freeHeadings(doc: Document): void {
  for (const h of doc.querySelectorAll(HEADING)) {
    h.removeAttribute("class"); h.removeAttribute("id");
    for (let box = h.parentElement; box?.tagName === "DIV" && box.querySelectorAll(HEADING).length === 1 && !box.querySelector("p,img") && length(box) - length(h) < 20; box = h.parentElement) box.replaceWith(h);
  }
}

/** What only the page's own style keeps apart: a caption from its credit, and the labels of a map's or chart's key, which are to stand in one line. */
function parted(doc: Document): void {
  for (const e of doc.querySelectorAll("span + span")) {
    const before = e.previousSibling;
    if (before?.nodeName === "SPAN" && /[.!?;:)]$/.test(before.textContent || "") && /^[\p{L}“‘]/u.test(e.textContent || "")) e.before(" ");
  }
  for (const figure of doc.querySelectorAll("figure")) {
    const labels = [...figure.querySelectorAll("p")].filter((p) => length(p) > 0 && length(p) < 12 && !p.closest("table"));
    if (labels.length < 3) continue;
    labels[0].textContent = labels.map(words).join("  ");
    labels.slice(1).forEach((p) => p.remove());
  }
}

/** Where a newspaper says in which printed edition an article stood, with links to buy it: a few labels that look like text. */
function dropPrintNote(doc: Document): void {
  for (const a of doc.querySelectorAll("a")) {
    if (!/^order reprints$/i.test((a.textContent || "").trim())) continue;
    const others = (e: Element) => [...e.querySelectorAll("p")].some((p) => length(p) >= 60 && !/in print|edition|order reprints/i.test(p.textContent || ""));
    let note: Element = a;
    while (note.parentElement && note.parentElement !== doc.body && length(note.parentElement) < 500 && !others(note.parentElement)) note = note.parentElement;
    if (/in print|edition/i.test(note.textContent || "")) note.remove();
  }
}

const words = (e: Element) => (e.textContent || "").replace(/\s+/g, " ").trim();
const TEXT_NAMED = /content|article|body|entry|post|story|text/i;

/** Two headlines of one article: most of the longer words of the shorter one stand in the other. */
function alike(a: string, b: string): boolean {
  const [x, y] = [a, b].map((t) => new Set(t.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) || [])).sort((p, q) => p.size - q.size);
  return x.size > 0 && [...x].filter((w) => y.has(w)).length >= x.size / 3;
}

/**
 * Takes out what the browser didn't show (the bookmark marks it `hidden`), but not text that only waits: paragraphs behind "read more", which
 * stand beside others that are shown, or a whole article under a notice.
 */
function dropUnseen(doc: Document): void {
  const shown = telling(doc).filter((p) => !p.closest("[hidden]")), beside = new Set(shown.map((p) => p.parentElement)), texts = new Set(shown.map(words));
  for (const e of doc.body.querySelectorAll("[hidden]")) {
    if (!e.isConnected || e.parentElement?.closest("[hidden]")) continue;
    const waiting = (e.matches("p") ? [e] : telling(e)).filter((p) => length(p) >= 60 && !texts.has(words(p)));
    if (waiting.length && (!shown.length || beside.has(e.parentElement))) { e.removeAttribute("hidden"); e.querySelectorAll("[hidden]").forEach((x) => x.removeAttribute("hidden")); } else e.remove();
  }
}

const AFTER = /^(related (content|articles?|stories|coverage)|more (in|from|on|stories|news)\b|explore our\b|editors[’']? picks|trending\b|most (read|popular|viewed)|recommended( for you)?$|read (next|more)$|up next$|you (may|might) also\b|sign up (for|to)\b|get our newsletter|share this\b)/i;

/** What follows the last paragraph of an article from the first label on that announces other stories. */
function dropTail(body: Document): void {
  const last = [...body.querySelectorAll("p,li,blockquote,pre,td,dd")].filter((e) => length(e) >= 90 && linked(e) < 0.5).pop();
  if (!last) return;
  const after = (e: Element) => !!(last.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING);
  const first = [...body.body.querySelectorAll("*")].find((e) => after(e) && length(e) < 60 && AFTER.test(words(e)));
  if (first) [first, ...[...body.body.querySelectorAll("*")].filter((e) => first.compareDocumentPosition(e) & Node.DOCUMENT_POSITION_FOLLOWING)].forEach((e) => { if (!e.contains(last)) e.remove(); });
}

// --- The page in pieces ---

const PIECE = "p,h1,h2,h3,h4,h5,h6,blockquote,pre,table,dl,figure,img,ul,ol,hr";
const BLOCK = `${PIECE},div,section,article,main,header,footer,aside,nav,li,form,fieldset,details,center`;

/** Every piece once, cleaned. `line` tells an AI what it is: its number, kind, place on the page, and how it begins and ends. */
function piecesOf(doc: Document, base: string, headline: string): { pieces: Piece[]; author: string } {
  address(doc, base);
  const pieces: Piece[] = [];
  let author = "";
  const add = (kind: string, e: Element, near: Element) => {
    const text = words(e), pictures = e.matches("img") ? 1 : e.querySelectorAll("img").length;
    if (!text && !pictures || text === headline) return;
    const html = DOMPurify.sanitize(e.outerHTML, DIRTY);
    if (!html) return;
    const at = (near.closest("[data-at]")?.getAttribute("data-at") || "").split(",").map(Number);
    // The author, their portrait and description, and a player: shown already, or useless on paper. A small AI keeps them, so it isn't asked.
    if (kind === "img" && at.length === 4 && at[2] > 0 && at[2] <= 80 && at[3] <= 80) return;
    const byline = text.length < 80 && /^by\s+(\p{Lu}[^,|]*)/iu.exec(text)?.[1];
    if (byline && linked(e) > 0.6) { author = byline.trim(); return; }
    if (author && text.length < 300 && [" is ", " was ", " covers ", " writes ", " reports "].some((is) => text.startsWith(author + is))) return;
    if (/^listen\b.{0,20}\d:\d\d/i.test(text) && text.length < 60) return;
    const aside = near.closest("aside,footer,nav,form,[role=dialog]")?.tagName.toLowerCase();
    const said = text.length > 170 ? `${text.slice(0, 110)} … ${text.slice(-40)}` : text;
    pieces.push({ html, letters: text.length, kind, text, beside: !!aside || linked(e) > 0.6, line: [
      `${pieces.length} ${kind}`, at.length === 4 && `x${at[0]} y${at[1]} ${at[2]}x${at[3]}`, aside && `in ${aside}`, pictures && kind !== "img" && `${pictures} picture${pictures > 1 ? "s" : ""}`,
      text && linked(e) > 0.6 && "link", said && JSON.stringify(said), kind === "img" && e.getAttribute("alt") && `alt ${JSON.stringify(e.getAttribute("alt")!.slice(0, 90))}`, text.length > 170 && `(${text.length} letters)`,
    ].filter(Boolean).join(" ") });
  };
  const walk = (at: Element) => {
    let run: ChildNode[] = [];
    const flush = () => {
      if (run.some((n) => (n.textContent || "").trim())) { const p = doc.createElement("p"); p.append(...run.map((n) => n.cloneNode(true))); add("text", p, at); }
      run = [];
    };
    for (const n of [...at.childNodes]) {
      if (!(n instanceof Element) && n.nodeType !== 1) { if (n.nodeType === 3) run.push(n); continue; }
      const e = n as Element;
      if (!e.matches(BLOCK) && !e.querySelector(BLOCK)) { if (/^(BR|WBR)$/.test(e.tagName) || length(e)) run.push(e); continue; }
      flush();
      // A list or a table can also be what holds a whole page together.
      const holds = !e.matches("p,h1,h2,h3,h4,h5,h6,img") && telling(e).length > 3;
      if (e.matches(PIECE) && !holds) add(e.tagName.toLowerCase(), e, e); else walk(e);
    }
    flush();
  };
  walk(doc.body);
  return { pieces, author };
}

/**
 * The article from the numbers of its pieces, or null where they can't be right. `ours` is the article found without an AI, and the two correct each
 * other: a small AI jumps over a heading or a chart in the middle, or over the summary and the picture at the top, and takes short labels along that stand between the paragraphs.
 */
export function pick({ pieces, html: ours, whole }: Clean, keep: [number, number][]): string | null {
  const had = words(new DOMParser().parseFromString(ours, "text/html").body), tight = had.replace(/\s/g, "");
  const chosen = (i: number) => keep.some(([from, to]) => i >= from && i <= to);
  const known = (p: Piece) => !whole && tight.includes(p.text.replace(/\s/g, ""));
  const first = Math.min(...keep.map(([from]) => from));
  const kept = pieces.filter((p, i) => {
    if (i < first) return !p.beside && p.text !== "" && known(p) && (p.kind === "figure" || p.letters >= 60);
    if (chosen(i)) return whole || p.html.includes("<img") || !/^(text|ul|ol)$/.test(p.kind) || p.letters >= 60 && !p.beside || known(p);
    if (!chosen(i - 1) || p.beside) return false;
    return chosen(i + 1) && (p.kind === "figure" || known(p)) || p.letters < 200 && /\bcontributed (reporting|research|to this)\b/.test(p.text);
  });
  return kept.reduce((n, p) => n + p.letters, 0) >= Math.min(had.length / 3, 1500) && kept.length ? kept.map((p) => p.html).join("\n") : null;
}

/** The whole article, where `found` holds only some of the like-named blocks it is cut into; else null. It changes `doc`. */
function everyPart(doc: Document, found: Document): Document | null {
  const have = new Set(telling(found).map(words));
  if (!have.size) return null;
  doc.querySelectorAll(BESIDE).forEach((e) => { if (!telling(e).some((p) => have.has(words(p)))) e.remove(); });
  for (const e of doc.body.querySelectorAll("[class],[id]")) {
    if (BESIDE_NAMED.test(`${e.getAttribute("class") || ""} ${e.id}`) && !telling(e).some((p) => have.has(words(p)))) e.remove();
  }
  const all = telling(doc), blocks = new Set(all.filter((p) => have.has(words(p))).map((p) => p.parentElement!));
  const names = new Set([...blocks].flatMap((b) => [...b.classList].filter((c) => TEXT_NAMED.test(c))));
  const lost = all.filter((p) => !have.has(words(p)) && !blocks.has(p.parentElement!) && [...p.parentElement!.classList].some((c) => names.has(c)));
  if (!lost.length) return null;
  lost.forEach((p) => blocks.add(p.parentElement!));
  let at: Element = [...blocks][0];
  while (![...blocks].every((b) => at.contains(b))) at = at.parentElement!;
  // Several articles under each other are not one article in parts.
  if (at.querySelectorAll("article").length > 1) return null;
  for (const e of at.querySelectorAll("div,section,ul,ol,header")) if (length(e) && !telling(e).length && linked(e) > 0.5) e.remove();
  at.querySelectorAll("h1,button").forEach((e) => e.remove());
  const page = doc.implementation.createHTMLDocument("");
  page.body.append(...at.childNodes);
  return page;
}

function absolute(address: string, base: string): string {
  try { const url = new URL(address, base); return /^https?:$/.test(url.protocol) ? url.href : ""; } catch { return ""; }
}

/** An address without the marks that only tell where a reader came from. */
function tidy(address: string): string {
  const url = new URL(address);
  for (const key of [...url.searchParams.keys()]) if (/^(utm_.*|fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
  url.hash = "";
  return url.href;
}
