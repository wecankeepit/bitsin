import { memo } from "react";

/** An article is kept as plain blocks (functions-visitor/text.js). They are drawn as elements and never as HTML, so nothing in a stranger's page can run here. */
export interface Block { kind: "h" | "li" | "quote" | "p"; sentences: string[] }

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

export const blocksOf = (text: string): Block[] => text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean).map((b) => {
  const [, mark, rest] = /^(## |- |> )?([\s\S]*)$/.exec(b)!;
  return { kind: mark === "## " ? "h" : mark === "- " ? "li" : mark === "> " ? "quote" : "p", sentences: sentencesOf(rest.replace(/\s*\n\s*/g, " ")) };
});

const TAG = { h: "h2", li: "li", quote: "blockquote", p: "p" } as const;

/** One block. `at` is the sentence being read aloud, or -1. */
export const BlockView = memo(function BlockView({ block, index, at, onPick }: { block: Block; index: number; at: number; onPick?: (block: number, sentence: number) => void }) {
  const Tag = TAG[block.kind];
  return (
    <Tag data-block={index} style={block.kind === "li" ? { listStyle: "disc", marginLeft: "1.5em" } : undefined}>
      {onPick || at >= 0
        ? block.sentences.map((s, i) => (
          <span key={i} className={`synced-sentence ${i === at ? "synced-active" : ""} ${onPick ? "synced-interactive" : ""}`} onClick={onPick && (() => onPick(index, i))}>{s}</span>
        ))
        : block.sentences.join("")}
    </Tag>
  );
});
