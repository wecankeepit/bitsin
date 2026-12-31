/** Text as sentences, for the browser's own voice. */
const MOST = 240;   // Some browsers stop a voice in the middle of a longer stretch.

export function sentencesOf(text: string): string[] {
  const out: string[] = [];
  for (let s of text.match(/[^.!?。！？]+(?:[.!?。！？]+["'”’)\]]*(?=\s|$)|[.!?。！？]+(?=\S)|$)\s*/g) || [text]) {
    // "e.g. this", "3.5", "J. Smith": a stop that ends no sentence.
    const last = out[out.length - 1];
    if (last !== undefined && last.length + s.length < MOST && (/(?:^|\s)(?:\p{Lu}|e\.g|i\.e|etc|al|cf|vs|Dr|Mr|Mrs|Ms|Prof|St|Fig|No)\.\s*$/u.test(last) || !/\s$/.test(last) || /^\p{Ll}/u.test(s))) { out[out.length - 1] = last + s; continue; }
    while (s.length > MOST) {
      const cut = Math.max(s.lastIndexOf(", ", MOST), s.lastIndexOf("; ", MOST)) + 2;
      const at = cut > 60 ? cut : s.lastIndexOf(" ", MOST) + 1 || MOST;
      out.push(s.slice(0, at));
      s = s.slice(at);
    }
    if (s) out.push(s);
  }
  return out;
}
