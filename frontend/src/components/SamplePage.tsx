import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { canSpeak, useSpeech, type Block } from "../hooks/useSpeech";
import { sentencesOf } from "../services/sentences";

/**
 * /sample: an article to read, shorten and hear before signing in. Everything is in this file: nothing is asked of a server or an
 * AI, so it costs nothing, and the page says that its shorter versions were written beforehand.
 */
const TITLE = "A lamp, a chair and a shelf";
const LENGTHS: { name: string; paragraphs: string[] }[] = [
  {
    name: "Full",
    paragraphs: [
      "A reading room needs very little. A lamp bright enough for small print, a chair that lets you forget it, and a shelf where things wait until you come back. Libraries have built grand versions of this for centuries, with domes and long oak tables, but the part that matters fits in the corner of a bedroom.",
      "Most of what we mean to read never reaches such a corner. It sits in open tabs, in downloads with names like paper-final-2, in messages that say you have to see this. The wish to read it is real. What is missing is the place, and the twenty quiet minutes that the place would protect.",
      "Length is the second obstacle. A report of forty pages asks for an evening before it has shown that it deserves one. So we skim, and skimming is a kind of guessing: the eye lands on headings and first lines and hopes that the rest agrees with them. A good short version is more honest. It says in a minute what the whole argues, and lets you decide whether to go on.",
      "Then there are the hours when the eyes are busy. Dishes, trains, a walk around the block: an article read aloud fits into all of them. Listening is slower than reading, and that is not always a loss. A sentence that you would have run past has to be heard to its end.",
      "None of this replaces the lamp and the chair. It brings the shelf to wherever you happen to be, and leaves the reading to you.",
    ],
  },
  {
    name: "Half",
    paragraphs: [
      "A reading room needs little: a lamp, a comfortable chair, and a shelf where things wait for you. Yet most of what we mean to read sits in open tabs and downloads, because the place and the quiet minutes are missing.",
      "Length is another obstacle. A long report asks for an evening before it has earned one, so we skim and guess. A good short version says what the whole argues and lets you decide whether to go on.",
      "And an article read aloud fits into hours when the eyes are busy. Listening is slower, which is not always a loss.",
    ],
  },
  {
    name: "Paragraph",
    paragraphs: [
      "We save far more than we read, for want of a quiet place and because long texts ask for time before they have earned it. An honest short version helps you choose, and listening fits reading into busy hours; the reading itself stays yours.",
    ],
  },
  { name: "Sentence", paragraphs: ["A shelf that comes along, a short version and a voice make room for the reading that we keep putting off."] },
];

const BUTTON = `min-h-10 pointer-coarse:min-h-11 min-w-10 px-3 rounded-lg text-sm font-sans font-medium cursor-pointer transition-opacity hover:opacity-80
  disabled:opacity-40 disabled:cursor-default border border-(--color-border) dark:border-(--color-dark-border)`;
const ON = "bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper)";

export default function SamplePage() {
  const [which, setWhich] = useState(0);
  const blocks = useMemo<Block[]>(() => LENGTHS[which].paragraphs.map((p) => ({ sentences: sentencesOf(p) })), [which]);
  const { at, playing, problem, play, stop, skip } = useSpeech(blocks, noop);
  const heard = useRef<HTMLSpanElement>(null);
  const show = useCallback(() => heard.current?.scrollIntoView({ block: "center", behavior: "smooth" }), []);

  // While it reads, the sentence stays in the window.
  useEffect(() => {
    if (playing) heard.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [at, playing]);

  return (
    <main data-public className="screen bg-(--color-paper) dark:bg-(--color-dark-paper) text-(--color-ink) dark:text-(--color-dark-ink)">
      <div className="mx-auto px-5 py-6" style={{ maxWidth: "42rem" }}>
        <Link to="/" className="inline-flex items-center min-h-10 font-sans font-bold text-lg">bitsin</Link>
        <p className="mt-1 text-sm text-(--color-muted) dark:text-(--color-dark-muted)">
          A sample, to try without an account. Its shorter versions were written beforehand; for your own articles an AI writes them.
        </p>
        <div className="sticky top-0 z-10 py-3 mt-3 flex flex-wrap items-center gap-2 bg-(--color-paper) dark:bg-(--color-dark-paper)">
          <div role="group" aria-label="Length" className="flex flex-wrap gap-2">
            {LENGTHS.map((l, i) => (
              <button key={l.name} type="button" aria-pressed={i === which} onClick={() => setWhich(i)} className={`${BUTTON} ${i === which ? ON : ""}`}>{l.name}</button>
            ))}
          </div>
          {canSpeak && (
            <div role="group" aria-label="Listen" className="flex flex-wrap gap-2">
              <button type="button" disabled={!at} onClick={() => skip(-1)} className={BUTTON} aria-label="Previous sentence">«</button>
              <button type="button" onClick={() => (playing ? stop() : play(at || { block: 0, sentence: 0 }))} className={BUTTON}>{playing ? "Pause" : "Listen"}</button>
              <button type="button" disabled={!at} onClick={() => skip(1)} className={BUTTON} aria-label="Next sentence">»</button>
              {at && <button type="button" onClick={show} className={BUTTON}>Show the sentence</button>}
            </div>
          )}
        </div>
        {problem && <p role="status" className="text-sm text-red-700 dark:text-red-300">{problem}</p>}
        <article className="mt-3 text-lg leading-relaxed">
          <h1 className="font-bold text-2xl mb-4">{TITLE}</h1>
          {blocks.map((b, i) => (
            <p key={i} className="mb-4">
              {b.sentences.map((s, j) => {
                const now = at?.block === i && at.sentence === j;
                return <span key={j} ref={now ? heard : undefined} style={{ scrollMarginTop: "9rem", ...(now && { background: "rgba(245, 190, 60, 0.35)", borderRadius: 3 }) }}>{s}{" "}</span>;
              })}
            </p>
          ))}
        </article>
        <p className="mt-8 mb-16">
          <Link to="/" className={`inline-flex items-center ${BUTTON} ${ON}`}>Read your own articles: sign in</Link>
        </p>
      </div>
    </main>
  );
}

const noop = () => {};
