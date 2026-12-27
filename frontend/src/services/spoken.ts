import { sentencesOf } from "../visitor/blocks";
import type { WordTimestamp } from "./api";

/**
 * What the browser's own voice reads, a sentence at a time, and where each sentence starts in the text.
 *
 * Its "seconds" are letters: a sentence starts at the time that equals its place in the text. So the pages that follow recorded
 * audio by time (SyncedHtml, SyncedText) follow this voice too, and a click on a sentence finds it.
 */
export interface Spoken { sentences: string[]; starts: number[]; length: number }

const SKIPPED = "script,style,noscript,svg,math annotation";
const BLOCK = "p,li,h1,h2,h3,h4,h5,h6,blockquote,figcaption,td,th,dt,dd,pre,div,section,article,figure";

function gather(parts: { text: string; at: number }[], length: number): Spoken {
  const sentences: string[] = [], starts: number[] = [];
  for (const { text, at } of parts) {
    let from = at;
    for (const s of sentencesOf(text)) {
      if (/[\p{L}\p{N}]/u.test(s)) { sentences.push(s); starts.push(from + s.length - s.trimStart().length); }
      from += s.length;
    }
  }
  return { sentences, starts, length };
}

/** Text in lines. The marks of a heading or a rule aren't read. */
export function spokenText(text: string): Spoken {
  const parts: { text: string; at: number }[] = [];
  for (const m of text.matchAll(/[^\n]+/g)) {
    const mark = /^\s*(#{1,6}|[-*>])\s+/.exec(m[0])?.[0].length ?? 0;
    parts.push({ text: m[0].slice(mark), at: m.index + mark });
  }
  return gather(parts, text.length);
}

/** Markup, with places counted as in its `textContent`, where a heading runs into the next paragraph; here each is read on its own. */
export function spokenHtml(html: string): Spoken {
  // In a document of its own, where nothing is loaded or run.
  const root = document.implementation.createHTMLDocument("").createElement("div");
  root.innerHTML = html;
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: { text: string; at: number }[] = [];
  let at = 0, last: Element | null | undefined;
  while (walker.nextNode()) {
    const node = walker.currentNode as Text, block = node.parentElement?.closest(BLOCK) ?? null;
    if (!node.parentElement?.closest(SKIPPED)) {
      const open = parts[parts.length - 1];
      if (open && block === last && open.at + open.text.length === at) open.text += node.data;
      else parts.push({ text: node.data, at });
      last = block;
    }
    at += node.data.length;
  }
  return gather(parts, at);
}

/** The sentence that holds this place. */
export function sentenceAt(starts: number[], place: number): number {
  let i = starts.length - 1;
  while (i > 0 && starts[i] > place) i -= 1;
  return Math.max(0, i);
}

export const timesOf = ({ sentences, starts }: Spoken): WordTimestamp[] =>
  sentences.map((word, i) => ({ word, start: starts[i], end: starts[i] + word.length, charStart: starts[i], charEnd: starts[i] + word.length }));
