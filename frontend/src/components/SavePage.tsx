import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import type { User } from "firebase/auth";
import { handed } from "../clip/arrive";
import { clean, pick, type Clean } from "../clip/article";
import { bookmark, early, unpack } from "../clip/bookmark";
import { allow, save } from "../clip/drive";
import { showBox } from "../box";
import { tidy } from "../services/api";
import { AiLine, LINE, MUTED, Problem, QUIET, STRONG } from "./ui";

const PIECE = "figure,img,p,li,h1,h2,h3,h4,h5,h6,blockquote,pre,table,dl,hr";
const TITLE = "Save a page to bitsin";
/** Set once the AI was asked for: from then on it helps without being asked. */
const HELPS = "bitsin:tidy";
const helps = () => { try { return localStorage.getItem(HELPS) === "1"; } catch { return false; } };
const setHelps = (on: boolean) => { try { if (on) localStorage.setItem(HELPS, "1"); else localStorage.removeItem(HELPS); } catch { /* asked for each time */ } };

/** /save: a page that the bookmark handed over, cleaned, to be cut and saved as a PDF. Without one, how to get the bookmark. */
export default function SavePage({ user }: { user: User | null }) {
  const packed = useMemo(handed, []);
  const [page, setPage] = useState<Clean | null>(null);
  const [problem, setProblem] = useState("");
  useEffect(() => {
    document.title = TITLE;
    if (packed) unpack(packed).then(clean).then(setPage).catch((e: Error) => setProblem(e.message));
  }, [packed]);

  if (page) return <Cutting page={page} user={user} old={early(packed)} />;
  return (
    packed && !problem ? <p role="status" className={`px-4 py-6 text-sm animate-pulse ${MUTED}`}>Cleaning the page…</p>
      : <GetBookmark problem={problem} />
  );
}

function Cutting({ page, user, old }: { page: Clean; user: User | null; old: boolean }) {
  const paper = useRef<HTMLDivElement>(null);
  const [cuts, setCuts] = useState<(() => void)[]>([]);
  const [pictures, setPictures] = useState(true);
  const [doing, setDoing] = useState("");
  const [problem, setProblem] = useState("");
  const [saved, setSaved] = useState("");

  /** What the AI made of the page: not asked, being asked, or in use. */
  const [ai, setAi] = useState<"" | "asked" | "used">("");
  const asked = useRef<Promise<void> | null>(null);

  // Put in by hand and then left to the reader's cuts, so React doesn't keep it.
  const show = useCallback((html: string) => { paper.current!.querySelector("[data-body]")!.innerHTML = html; setCuts([]); setSaved(""); }, []);
  useEffect(() => { show(page.html); }, [page, show]);

  const ask = useCallback(() => {
    setProblem(""); setAi("asked");
    asked.current = tidy(page.pieces.map((p) => p.line).join("\n")).then((keep) => {
      const html = pick(page, keep);
      if (!html) throw new Error("The AI left out too much, so this is bitsin’s own cleaning.");
      show(html); setAi("used"); setHelps(true);
    }).catch((e: Error) => { console.error(e); setAi(""); setProblem(e.message || "The AI did not answer. This is bitsin’s own cleaning."); });
  }, [page, show]);
  const alone = () => { setHelps(false); setAi(""); show(page.html); };
  const uid = user?.uid;
  useEffect(() => {
    if (!uid) return;
    if (helps() && !asked.current) ask();
  }, [uid, ask]);

  // The name of a printed file, and no box from the foot of the page on it.
  useEffect(() => {
    document.title = page.title;
    const hide = () => showBox(false), back = () => showBox(true);
    window.addEventListener("beforeprint", hide); window.addEventListener("afterprint", back);
    return () => { window.removeEventListener("beforeprint", hide); window.removeEventListener("afterprint", back); };
  }, [page]);

  const cut = (e: React.MouseEvent) => {
    e.preventDefault();
    if (doing || ai === "asked" || String(window.getSelection())) return;
    const piece = (e.target as Element).closest<HTMLElement>(PIECE);
    if (!piece || !paper.current!.contains(piece)) return;
    const { parentNode, nextSibling } = piece;
    piece.remove();
    setSaved("");
    setCuts((had) => [...had, () => parentNode!.insertBefore(piece, nextSibling)]);
  };
  const undo = () => { cuts[cuts.length - 1]?.(); setCuts(cuts.slice(0, -1)); setSaved(""); };

  const copy = () => {
    const whole = paper.current!.cloneNode(true) as HTMLElement;
    if (!pictures) whole.querySelectorAll("img").forEach((img) => img.remove());
    return whole;
  };
  const keep = async () => {
    setProblem(""); setDoing("Waiting for Google’s window…");
    try {
      const token = await allow();   // first, as a window may only open straight after a click
      if (ai === "asked") { setDoing("Waiting for the AI…"); await asked.current; }
      setSaved(await save(token, { copy, title: page.title, url: page.url, tell: setDoing }));
    } catch (e) { console.error(e); setProblem((e as Error).message || "That did not work. Try again."); } finally { setDoing(""); }
  };

  return (
    <>
      <div className={`cutting sticky top-0 z-40 border-b ${LINE} bg-(--color-paper) dark:bg-(--color-dark-paper) print:hidden`}>
        <div data-public className="flex flex-wrap items-center gap-2 px-3 py-2" style={{ maxWidth: "46rem", margin: "0 auto" }}>
          <button type="button" onClick={() => void keep()} disabled={!!doing || !!saved} className={STRONG}>{saved ? "Saved" : "Save to Google Drive"}</button>
          <button type="button" onClick={undo} disabled={!cuts.length || !!doing} className={QUIET}>Undo</button>
          <button type="button" onClick={() => { setPictures(!pictures); setSaved(""); }} disabled={!!doing} aria-pressed={!pictures} className={QUIET}>{pictures ? "No pictures" : "Pictures"}</button>
          {user && <button type="button" onClick={ai === "used" ? alone : ask} disabled={ai === "asked" || !!doing} aria-pressed={ai === "used"} className={QUIET}>{ai === "used" ? "Without AI" : ai === "asked" ? "AI is looking…" : "Clean with AI"}</button>}
          <button type="button" onClick={() => window.print()} className={QUIET}>Print</button>
          <a href={page.url} className={`text-xs underline underline-offset-2 ml-auto ${MUTED}`}>Back to the page</a>
          <p role="status" className={`w-full text-xs ${MUTED} ${doing ? "animate-pulse" : ""}`}>
            {doing || (saved ? <>
              <a href={saved} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">The PDF</a> is in your folder. It turns up in <Link to="/" className="underline underline-offset-2">bitsin</Link> within a few minutes.
            </> : page.whole ? "bitsin found no article here, so this is the whole page. Tap whatever should go."
              : `${ai === "used" ? "An AI picked what belongs to the article. The words are the page’s own. " : ""}Tap whatever should go.${user ? "" : " Saving signs you in with Google."}`)}
          </p>
          {user && <AiLine className="w-full" />}
          {old && <p className={`w-full text-xs ${MUTED}`}>
            There is a <Link to="/bookmark" className="underline underline-offset-2">newer bookmark</Link>. It also keeps maps, charts and stills of videos.
          </p>}
          {problem && <div className="w-full"><Problem>{problem}</Problem></div>}
        </div>
      </div>
      <main className="px-4 py-6" style={{ maxWidth: "44rem", margin: "0 auto" }}>
        <div ref={paper} onClick={cut} className={`article-prose paper ${pictures ? "" : "no-pictures"}`}>
          <h1>{page.title}</h1>
          <p><a href={page.url}>{page.url}</a></p>
          {page.by && <p>{page.by}</p>}
          <div data-body />
        </div>
      </main>
    </>
  );
}

/** /bookmark: how to get it. */
export function GetBookmark({ problem }: { problem?: string }) {
  const code = useMemo(() => bookmark(window.location.origin), []);
  const [copied, setCopied] = useState(false);
  const link = useRef<HTMLAnchorElement>(null);
  // React takes such an address out of a link, so it is put in by hand.
  useEffect(() => { link.current!.setAttribute("href", code); }, [code]);
  const phone = useMemo(() => window.matchMedia("(pointer: coarse)").matches, []);

  const computer = (
    <section key="computer" className="mb-8">
      <h2 className="font-sans font-semibold text-base mb-2">On a computer</h2>
      <p className="text-sm mb-3">Drag this button to your bookmarks bar:{" "}
        <a ref={link} onClick={(e) => e.preventDefault()} draggable className={`${STRONG} mx-1`} style={{ cursor: "grab" }}>Save to bitsin</a>
      </p>
      <p className="text-sm">Then click it on any page you want to keep. If you don’t see the bar, press Ctrl+Shift+B, or ⌘+Shift+B on a Mac.</p>
    </section>
  );
  const mobile = (
    <section key="phone" className="mb-8">
      <h2 className="font-sans font-semibold text-base mb-2">On a phone</h2>
      <ol className="text-sm list-decimal pl-5 space-y-2">
        <li>
          <button type="button" onClick={() => { void navigator.clipboard.writeText(code).then(() => setCopied(true), () => {}); }} className={STRONG}>{copied ? "Copied" : "Copy the bookmark"}</button>
        </li>
        <li>Bookmark this page with the star in Chrome’s menu, then edit that bookmark. Give it a short name that you type nowhere else, such as <b>zzz</b>, and paste over its address.</li>
        <li>On any page you want to keep, type that name into the address bar and tap the bookmark in the list below it. Opening it from the bookmarks menu doesn’t work.</li>
      </ol>
    </section>
  );
  return (
    <main data-public className="px-4 py-6" style={{ maxWidth: "40rem", margin: "0 auto" }}>
      {problem && <div className="mb-6"><Problem>{problem}</Problem></div>}
      <p className="text-sm mb-6"><Link to="/" className="font-sans font-bold" style={{ letterSpacing: "-0.025em", textDecoration: "none" }}>bitsin</Link></p>
      <h1 className="font-sans font-bold text-xl mb-2">{TITLE}</h1>
      <p className="text-sm mb-6">
        A bookmark that turns the page you are reading into a clean PDF, without ads and menus, and saves it to the Google Drive folder that bitsin watches.
        Nothing to install. It also works on pages that you have to sign in to.
      </p>
      {phone ? [mobile, computer] : [computer, mobile]}
      <p className={`text-xs ${MUTED}`}>
        Your browser does the cleaning, and Google makes the PDF in your own Drive. The first time, Google asks whether bitsin may save there: it can then see only the files it
        made and the folder you pick for it. If you have no folder yet, it makes one called “bitsin”. The text never passes through bitsin’s server on the way, unless you press “Clean with AI”: then its words
        go through it to the AI that you use here, and bitsin keeps nothing of them. Free AI services may keep what they are sent. A picture may pass through the server when its site hands it to nobody else.
      </p>
    </main>
  );
}
