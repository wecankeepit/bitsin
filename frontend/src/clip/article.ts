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
}

const DIRTY = { FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "iframe", "object", "embed", "dialog", "audio", "video", "svg", "math", "picture", "source"], FORBID_ATTR: ["id", "name", "style", "class", "srcset", "sizes"], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false };

/** The article in a page, without what stands around it. The page is a stranger's: nothing in it is run or loaded before it is cleaned. */
export function clean({ url, base, title, html }: Handed): Clean {
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("base").forEach((e) => e.remove());
  const at = doc.createElement("base");
  at.href = base;
  doc.head.prepend(at);

  freeHeadings(doc);
  dropPrintNote(doc);
  const full = doc.cloneNode(true) as Document;
  const found = new Readability(doc, { keepClasses: false }).parse();
  let body = new DOMParser().parseFromString(found?.content || "", "text/html");
  // Readability settles on one block of text. Where a site cuts its article into several, with advertisements between them, it loses the others.
  body = everyPart(full.cloneNode(true) as Document, body) || body;
  const whole = (body.body.textContent || "").trim().split(/\s+/).length < 40;
  if (whole) body = full;

  for (const img of body.querySelectorAll("img")) {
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
  const date = /^\d{4}-\d\d-\d\d/.exec(whole ? "" : found!.publishedTime || "")?.[0];
  const line = (s?: string | null) => (s || "").replace(/\s+/g, " ").trim();
  // "Headline | Name of the site" as the headline alone.
  const site = line(found?.siteName), named = line(found?.title) || line(title) || new URL(url).hostname;
  const headline = site && named.endsWith(site) ? named.slice(0, -site.length).replace(/\s+[-–—|:·•]\s*$/, "") : named;
  return {
    title: headline || named,
    by: whole ? "" : [line(found!.byline).slice(0, 200), site, date].filter(Boolean).join(" | "),
    url: tidy(url),
    html: DOMPurify.sanitize(body.body.innerHTML, DIRTY),
    whole,
  };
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
