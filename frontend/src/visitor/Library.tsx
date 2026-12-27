import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import ConfirmModal from "../components/ConfirmModal";
import * as api from "./api";
import type { Kept } from "./api";
import { ACCENT, AiLine, FIELD, LINE, MUTED, Problem, QUIET, STRONG } from "./ui";

const isAddress = (s: string) => /^(https?:\/\/)?[\w-]+(\.[\w-]+)+([/?#]\S*)?$/i.test(s) && !/\s/.test(s);
const domain = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; } };
const minutes = (words: number) => `${Math.max(1, Math.round(words / 230)).toLocaleString()} min`;

function Add({ first }: { first: boolean }) {
  const [input, setInput] = useState("");
  const [doing, setDoing] = useState("");
  const [problem, setProblem] = useState("");
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  /** The article is there at once; its better title and tags come when the AI has read it. Without them it keeps the name it came with. */
  const add = async (what: string, work: () => Promise<{ id: string }>) => {
    setDoing(what); setProblem("");
    try {
      const { id } = await work();
      void api.label(id).catch((e) => console.info("No title from the AI:", e.message));
      return true;
    } catch (e) { setProblem((e as Error).message); return false; } finally { setDoing(""); }
  };
  const submit = async () => {
    const text = input.trim();
    if (!text || doing) return;
    if (await (isAddress(text) ? add("Reading the page…", () => api.addLink(text)) : add("Adding the text…", () => api.addText(input)))) setInput("");
  };
  const files = async (list: FileList | null) => {
    for (const file of Array.from(list || [])) if (!await add(`Reading ${file.name}…`, () => api.addPdf(file))) break;
    if (picker.current) picker.current.value = "";
  };

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length) void files(e.dataTransfer.files); }}
      className={`rounded-xl border ${over ? "border-(--color-accent) dark:border-(--color-dark-accent)" : LINE} p-3 mb-5 space-y-2`}
    >
      {first && <p data-public className="text-sm">Add the first thing you want to read. It stays in your own library, which only you can see.</p>}
      <textarea
        value={input} onChange={(e) => setInput(e.target.value)} rows={input.length > 200 ? 6 : 2} aria-label="A web address or text to add"
        onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && (isAddress(input.trim()) || e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
        placeholder="Paste a web address, or the text itself" className={FIELD} style={{ resize: "vertical" }}
      />
      <div data-public className="flex flex-wrap items-center gap-2">
        <button type="submit" disabled={!input.trim() || !!doing} className={STRONG}>Add</button>
        <button type="button" disabled={!!doing} onClick={() => picker.current?.click()} className={QUIET}>Choose a PDF</button>
        <input ref={picker} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => void files(e.target.files)} />
        <span role="status" className={`text-xs ${MUTED} ${doing ? "animate-pulse" : ""}`}>{doing}</span>
      </div>
      {problem && <Problem>{problem}</Problem>}
    </form>
  );
}

export default function Library() {
  const [all, setAll] = useState<Kept[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [find, setFind] = useState("");
  const [tag, setTag] = useState("");
  const [going, setGoing] = useState<Kept | null>(null);
  const [problem, setProblem] = useState("");

  useEffect(() => api.watchLibrary((got) => { setAll(got); setFailed(false); }, (e) => { console.error(e); setFailed(true); }), []);

  const wanted = find.trim().toLowerCase();
  const shown = (all || []).filter((a) => (!tag || a.tags.includes(tag)) && (!wanted || `${a.title} ${a.tags.join(" ")} ${a.preview} ${domain(a.sourceUrl)}`.toLowerCase().includes(wanted)));

  return (
    <div className="page-container" style={{ paddingTop: "1.5rem", paddingBottom: "2rem" }}>
      <h2 data-public className="font-sans font-bold mb-4" style={{ fontSize: "1.25rem" }}>Reading List</h2>
      {all && <Add first={!all.length} />}
      {failed && <Problem>Your library could not be opened. Load the page again.</Problem>}
      {problem && <Problem>{problem}</Problem>}
      {!all && !failed && <p className={`animate-pulse text-center py-16 ${MUTED}`}>Loading…</p>}
      {all && all.length > 5 && (
        <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find in your library" aria-label="Find in your library" className={`${FIELD} mb-3`} />
      )}
      {tag && <button type="button" onClick={() => setTag("")} className={`${QUIET} mb-3`}>{tag} ×</button>}
      <ul data-private style={{ display: "grid", gap: "0.75rem" }}>
        {shown.map((a) => (
          <li key={a.id} className={`relative rounded-xl bg-(--color-surface) dark:bg-(--color-dark-surface) border ${LINE} hover:border-(--color-accent) dark:hover:border-(--color-dark-accent) transition-colors p-3 sm:p-4`}>
            <Link to={`/article/${a.id}`} className="font-sans font-semibold break-words after:absolute after:inset-0" style={{ fontSize: "0.95rem", opacity: a.lastReadAt ? 0.65 : 1 }}>{a.title}</Link>
            <p className={`text-xs mt-1 ${MUTED}`}>
              {[domain(a.sourceUrl) || (a.kind === "pdf" ? "PDF" : "text"), minutes(a.words), a.createdAt.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })].join(" · ")}
            </p>
            <p className={`card-preview mt-1.5 ${MUTED}`}>{a.preview}</p>
            <div className="relative z-10 flex flex-wrap items-center gap-x-1.5 gap-y-1 mt-2 text-xs pointer-events-none [&>*]:pointer-events-auto">
              {a.tags.map((t) => (
                <button key={t} type="button" onClick={() => setTag(t)} className={`px-2 py-0.5 rounded-full cursor-pointer bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) ${MUTED}`}>{t}</button>
              ))}
              <label className={`ml-auto inline-flex items-center gap-1 cursor-pointer py-1 ${MUTED}`}>
                <input type="checkbox" checked={!!a.lastReadAt} onChange={(e) => void api.markRead(a.id, e.target.checked)} /> read
              </label>
              <button type="button" onClick={() => setGoing(a)} className={`cursor-pointer underline underline-offset-2 py-1 pl-2 ${MUTED}`}>Delete</button>
            </div>
          </li>
        ))}
      </ul>
      {all && all.length > 0 && !shown.length && <p className={`text-center py-10 ${MUTED}`}>Nothing matches.</p>}
      {all && (
        <footer data-public className={`mt-8 pt-4 border-t ${LINE} space-y-1.5`}>
          <AiLine />
          <p className={`text-xs ${MUTED}`}>
            Some free AI services keep what they are sent, so don’t add anything confidential. bitsin keeps the text of what you add, not the PDF itself.{" "}
            <Link to="/settings" className={`underline underline-offset-2 ${ACCENT}`}>Your account</Link>
          </p>
        </footer>
      )}
      {going && (
        <ConfirmModal
          title="Delete this article?" body={`“${going.title}” leaves your library for good.`} confirmLabel="Delete" destructive onCancel={() => setGoing(null)}
          onConfirm={() => { const { id } = going; setGoing(null); setProblem(""); void api.remove(id).catch((e) => setProblem(e.message)); }}
        />
      )}
    </div>
  );
}
