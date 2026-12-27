import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import ArticlePage from "../components/ArticlePage";
import LengthControl from "../components/LengthControl";
import { ChatHistory, ChatInput } from "../components/ChatBox";
import { useBottomBar } from "../hooks/useBottomBar";
import { setFocusMode, useFocusMode } from "../hooks/useFocusMode";
import type { ChatMessage, SummaryLevel } from "../types";
import * as api from "./api";
import type { Kept, Text } from "./api";
import { blocksOf, BlockView, type Block } from "./blocks";
import { canSpeak, useSpeech } from "./useSpeech";
import { ACCENT, AiLine, LINE, MUTED, Problem, QUIET } from "./ui";

const SELECT = `text-xs rounded-md px-1 py-1 bg-transparent border ${LINE} text-(--color-ink) dark:text-(--color-dark-ink) max-w-28`;
const ROUND = `w-8 h-8 inline-flex items-center justify-center rounded-full border ${LINE} cursor-pointer disabled:opacity-40`;

function Icon({ d, solid }: { d: string; solid?: boolean }) {
  return <svg width="14" height="14" viewBox="0 0 24 24" fill={solid ? "currentColor" : "none"} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={d} /></svg>;
}
const PLAY = "M7 4l13 8-13 8z", PAUSE = "M6 5h4v14H6zM14 5h4v14h-4z", BACK = "M18 5l-9 7 9 7zM6 5v14", NEXT = "M6 5l9 7-9 7zM18 5v14";

/** An article of the visitor's own. An address that isn't in their library may still be one its owner shares with everybody. */
export default function Reader() {
  const { id } = useParams<{ id: string }>();
  const [head, setHead] = useState<Kept | null | undefined>(undefined);
  const [problem, setProblem] = useState(false);
  useEffect(() => { setHead(undefined); setProblem(false); return api.watchKept(id!, setHead, (e) => { console.error(e); setProblem(true); }); }, [id]);
  if (problem) return <main className="page-container py-10"><Problem>This article could not be opened. Load the page again.</Problem></main>;
  if (head === undefined) return <p className={`animate-pulse text-center py-16 ${MUTED}`}>Loading…</p>;
  return head ? <Open key={id} head={head} /> : <Shared key={id} id={id!} />;
}

/** Asks once before the page starts watching: Firestore's client can break down over a watch that is refused. */
function Shared({ id }: { id: string }) {
  const [there, setThere] = useState<boolean | null>(null);
  useEffect(() => { api.isShared(id).then(setThere); }, [id]);
  if (there === null) return <p className={`animate-pulse text-center py-16 ${MUTED}`}>Loading…</p>;
  if (there) return <ArticlePage publicView />;
  return (
    <main className="page-container py-16 text-center text-sm">
      <p className="mb-4">This article isn’t in your library, and nobody shares it at this address.</p>
      <Link to="/" className={`hover:underline ${ACCENT}`}>&larr; Back to reading list</Link>
    </main>
  );
}

function Open({ head }: { head: Kept }) {
  const { id } = head;
  const [text, setText] = useState<Text | null>(null);
  const [failed, setFailed] = useState("");
  const [level, setLevel] = useState<SummaryLevel>("full");
  const [loadingLevel, setLoadingLevel] = useState<SummaryLevel | null>(null);
  const [extending, setExtending] = useState<"before" | "after" | null>(null);
  const [problem, setProblem] = useState<{ words: string; again: () => void } | null>(null);
  const [tidying, setTidying] = useState("");
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [thinking, setThinking] = useState(false);
  const [unanswered, setUnanswered] = useState("");
  const focus = useFocusMode();
  const bar = useBottomBar();
  const stopTidying = useRef(false);
  const end = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.fetchText(id).then((got) => (got ? setText(got) : setFailed("The text of this article is gone."))).catch((e) => { console.error(e); setFailed("The text could not be opened. Load the page again."); });
    return () => { stopTidying.current = true; };
  }, [id]);

  const whole = useMemo(() => (text ? (level === "full" ? text.parts.join("\n\n") : text.summaries[level] || "") : ""), [text, level]);
  const blocks = useMemo(() => blocksOf(whole), [whole]);
  const full = level === "full";
  const speech = useSpeech(blocks, useCallback((block: number) => { if (full) void api.keepPlace(id, block).catch(() => {}); }, [id, full]));

  // The sentence that is heard stays in view.
  const heard = speech.playing ? speech.at?.block : undefined;
  useEffect(() => {
    const el = heard === undefined ? null : document.querySelector(`[data-block="${heard}"]`), at = el?.getBoundingClientRect();
    if (at && (at.top < 60 || at.bottom > innerHeight - 160)) el!.scrollIntoView({ block: at.height > innerHeight / 2 ? "start" : "center" });
  }, [heard]);

  // Read is what was scrolled to its end.
  const unread = !head.lastReadAt, reached = useRef(false);
  useEffect(() => {
    if (!text || !unread || reached.current || !end.current) return;
    const start = Date.now();
    const seen = new IntersectionObserver(([e]) => { if (e.isIntersecting && !reached.current && Date.now() - start > 3000) { reached.current = true; void api.markRead(id, true).catch(() => {}); } });
    seen.observe(end.current);
    return () => seen.disconnect();
  }, [text, unread, id]);

  const pick = useCallback((block: number, sentence: number) => { if (!getSelection()?.toString()) speech.play({ block, sentence }); }, [speech.play]);
  const press = () => (speech.playing ? speech.stop() : speech.play(speech.at || { block: full && head.place < blocks.length ? head.place : 0, sentence: 0 }));

  const showLevel = async (next: SummaryLevel) => {
    setProblem(null);
    if (next === "full" || text!.summaries[next]) { setLevel(next); return; }
    setLoadingLevel(next);
    try {
      const got = await api.shorten(id, next);
      setText((t) => t && { ...t, summaries: { ...t.summaries, [next]: got.text } });
      setLevel(next);
    } catch (e) { setProblem({ words: (e as Error).message, again: () => void showLevel(next) }); } finally { setLoadingLevel(null); }
  };
  const extend = async (direction: "before" | "after") => {
    setProblem(null); setExtending(direction);
    try {
      const got = await api.extend(id, direction);
      setText((t) => t && { ...t, [direction]: [...t[direction], got.text] });
      setLevel("full");
    } catch (e) { setProblem({ words: (e as Error).message, again: () => void extend(direction) }); } finally { setExtending(null); }
  };
  const tidy = async () => {
    setProblem(null); setLevel("full"); stopTidying.current = false;
    const todo = text!.parts.map((_, i) => i).filter((i) => !text!.tidied.includes(i));
    let missed = 0, last = "";
    for (const [n, part] of todo.entries()) {
      if (stopTidying.current) break;
      setTidying(`Tidying part ${n + 1} of ${todo.length}`);
      try {
        const got = await api.tidy(id, part);
        setText((t) => t && { ...t, parts: t.parts.map((p, i) => (i === part ? got.text : p)), tidied: [...t.tidied, part] });
        missed = 0;
      } catch (e) { last = (e as Error).message; missed += 1; if (missed === 2) break; }
    }
    setTidying("");
    if (last) setProblem({ words: `Not every part could be tidied. ${last}`, again: () => void tidy() });
  };
  const send = async (question: string, before = messages) => {
    const talk: ChatMessage[] = [...before, { role: "user", content: question } as ChatMessage];
    setMessages(talk); setThinking(true); setUnanswered("");
    try {
      const got = await api.chat(id, level, talk);
      setMessages([...talk, { role: "assistant", content: got.text } as ChatMessage]);
    } catch (e) { setUnanswered((e as Error).message); } finally { setThinking(false); }
  };

  const imagined = (direction: "before" | "after") => text![direction].length > 0 && full && (
    <section className={`article-prose my-6 pl-4 border-l-2 ${LINE} opacity-80`} aria-label={direction === "before" ? "Imagined beginning" : "Imagined continuation"}>
      <p className={`font-sans text-xs ${MUTED}`}>{direction === "before" ? "What might have come before, imagined by the AI" : "What might come next, imagined by the AI"}</p>
      {(direction === "before" ? [...text!.before].reverse() : text!.after).flatMap((t, n) => blocksOf(t).map((b: Block, i) => <BlockView key={`${n}.${i}`} block={b} index={-1} at={-1} />))}
    </section>
  );

  return (
    <>
      <main data-private style={{ maxWidth: "48rem", margin: "0 auto", padding: "0 0.75rem 1rem", overflowX: "hidden" }}>
        <h1 className="font-sans font-bold article-title" style={{ marginTop: "1rem", marginBottom: "0.5rem", lineHeight: 1.3 }}>{head.title}</h1>
        <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-xs mb-4 ${MUTED}`}>
          {/^https?:/.test(head.sourceUrl) && <a href={head.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 break-all">{new URL(head.sourceUrl).hostname.replace(/^www\./, "")}</a>}
          {head.publishedAt && <span>published {head.publishedAt.toLocaleDateString()}</span>}
          <span>{head.words.toLocaleString()} words</span>
          <label className="inline-flex items-center gap-1 cursor-pointer"><input type="checkbox" checked={!unread} onChange={(e) => { reached.current = true; void api.markRead(id, e.target.checked); }} /> read</label>
          {text && text.tidied.length < text.parts.length && !tidying && (
            <button type="button" onClick={() => void tidy()} title="Repairs broken lines, headings and lists. The words stay as they are." className="underline underline-offset-2 cursor-pointer">Tidy up the layout</button>
          )}
          {tidying && <span role="status">{tidying}… <button type="button" onClick={() => { stopTidying.current = true; }} className="underline underline-offset-2 cursor-pointer">Stop</button></span>}
        </div>
        {failed && <Problem>{failed}</Problem>}
        {!text && !failed && <p className={`animate-pulse py-10 ${MUTED}`}>Loading…</p>}
        {text && imagined("before")}
        {text && (
          <article className="article-prose">
            {!full && <p className={`font-sans text-xs ${MUTED}`}>Shortened by the AI. <button type="button" onClick={() => setLevel("full")} className={`underline underline-offset-2 cursor-pointer ${ACCENT}`}>Show the full text</button></p>}
            {blocks.map((b, i) => <BlockView key={i} block={b} index={i} at={speech.at?.block === i ? speech.at.sentence : -1} onPick={speech.at ? pick : undefined} />)}
          </article>
        )}
        {text && imagined("after")}
        <div ref={end} />
        {(messages.length > 0 || thinking) && (
          <div className={`border-t ${LINE} mt-6 pt-3`}>
            <ChatHistory messages={messages} loading={thinking} />
            {unanswered && <Problem again={() => void send(messages[messages.length - 1].content, messages.slice(0, -1))}>{unanswered}</Problem>}
          </div>
        )}
        <div className={`border-t ${LINE} mt-6 pt-3`}><Link to="/" className={`text-sm hover:underline ${ACCENT}`}>&larr; Back to reading list</Link></div>
      </main>

      {!focus && (
        <footer
          ref={bar} data-public
          className={`bg-(--color-paper)/95 dark:bg-(--color-dark-paper)/95 border-t ${LINE}`}
          style={{ position: "fixed", bottom: "var(--wikiware-room, 0px)", left: 0, right: 0, zIndex: 50, backdropFilter: "blur(12px)", WebkitBackdropFilter: "blur(12px)" }}
        >
          <div className="flex flex-col gap-1.5 px-3 py-2 mx-auto" style={{ maxWidth: "48rem" }}>
            {problem && <Problem again={problem.again}>{problem.words}</Problem>}
            {speech.problem && <Problem>{speech.problem}</Problem>}
            <div className="flex flex-wrap items-center gap-2">
              {text && <LengthControl currentLevel={level} onLevelChange={(l) => void showLevel(l)} onExtrapolate={(d) => void extend(d)} loadingLevel={loadingLevel} loadingExtrapolation={extending} />}
              {(loadingLevel || extending) && <span role="status" className={`text-xs animate-pulse ${MUTED}`}>{loadingLevel ? "Shortening…" : "Imagining…"}</span>}
              {canSpeak && blocks.length > 0 ? (
                <div className="ml-auto flex items-center gap-1.5">
                  {speech.at && <button type="button" className={ROUND} onClick={() => speech.skip(-1)} aria-label="Previous sentence" title="Previous sentence"><Icon d={BACK} /></button>}
                  <button type="button" className={ROUND} onClick={press} aria-label={speech.playing ? "Pause" : "Read aloud"} title={speech.playing ? "Pause" : "Read aloud"}><Icon d={speech.playing ? PAUSE : PLAY} solid /></button>
                  {speech.at && <button type="button" className={ROUND} onClick={() => speech.skip(1)} aria-label="Next sentence" title="Next sentence"><Icon d={NEXT} /></button>}
                  <select className={SELECT} value={speech.rate} onChange={(e) => speech.pickRate(Number(e.target.value))} aria-label="Speed" title="Speed">
                    {[0.8, 1, 1.2, 1.5, 1.75, 2].map((r) => <option key={r} value={r}>{r}×</option>)}
                  </select>
                  {speech.voices.length > 1 && (
                    <select className={SELECT} value={speech.voice} onChange={(e) => speech.pickVoice(e.target.value)} aria-label="Voice" title="A voice of this browser">
                      <option value="">Voice</option>
                      {speech.voices.map((v) => <option key={v.voiceURI} value={v.name}>{v.name} ({v.lang})</option>)}
                    </select>
                  )}
                </div>
              ) : !canSpeak && <span className={`ml-auto text-xs ${MUTED}`}>This browser has no voice to read aloud.</span>}
            </div>
            <ChatInput onSend={(q) => send(q)} loading={thinking || !text} placeholder="Ask about this article..." />
            <AiLine className="hidden sm:block" />
          </div>
        </footer>
      )}
      {focus && (
        <div className="fixed right-3 bottom-3 z-60 flex gap-1.5">
          {canSpeak && blocks.length > 0 && <button type="button" className={`${ROUND} bg-(--color-paper) dark:bg-(--color-dark-paper)`} onClick={press} aria-label={speech.playing ? "Pause" : "Read aloud"}><Icon d={speech.playing ? PAUSE : PLAY} solid /></button>}
          <button type="button" className={QUIET} onClick={() => setFocusMode(false)}>Exit focus mode</button>
        </div>
      )}
    </>
  );
}
