import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { addLink, addPdf, addText } from "../services/api";
import { FIELD, LINE, MUTED, Problem, QUIET, STRONG } from "./ui";

const isAddress = (s: string) => /^(https?:\/\/)?[\w-]+(\.[\w-]+)+([/?#]\S*)?$/i.test(s) && !/\s/.test(s);

/** Adds an article by its web address, as text or as a PDF. `onAdded` gets its id, and whether it is a PDF that still has to be read. */
export default function AddBox({ onAdded }: { onAdded: (id: string, unread: boolean) => void }) {
  const [input, setInput] = useState("");
  const [doing, setDoing] = useState("");
  const [problem, setProblem] = useState("");
  const [over, setOver] = useState(false);
  const picker = useRef<HTMLInputElement>(null);

  const add = async (what: string, work: () => Promise<{ id: string; unread: boolean }>) => {
    setDoing(what); setProblem("");
    try {
      const { id, unread } = await work();
      onAdded(id, unread);
      return true;
    } catch (e) { setProblem((e as Error).message); return false; } finally { setDoing(""); }
  };
  const submit = async () => {
    const text = input.trim();
    if (!text || doing) return;
    if (await (isAddress(text) ? add("Reading the page…", () => addLink(text)) : add("Adding the text…", () => addText(input)))) setInput("");
  };
  const files = async (list: FileList | null) => {
    for (const file of Array.from(list || [])) if (!await add(`Sending ${file.name}…`, () => addPdf(file))) break;
    if (picker.current) picker.current.value = "";
  };

  return (
    <form
      onSubmit={(e) => { e.preventDefault(); void submit(); }}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (e.dataTransfer.files.length && !doing) void files(e.dataTransfer.files); }}
      className={`rounded-xl border ${over ? "border-(--color-accent) dark:border-(--color-dark-accent)" : LINE} p-2 mb-4 space-y-2`}
    >
      <div className="flex flex-wrap items-start gap-2">
        <textarea
          value={input} onChange={(e) => setInput(e.target.value)} rows={input.length > 200 ? 6 : 1} aria-label="A web address or text to add"
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && (isAddress(input.trim()) || e.metaKey || e.ctrlKey)) { e.preventDefault(); void submit(); } }}
          placeholder="Add a web address, or paste the text itself" className={FIELD} style={{ resize: "vertical", flex: "1 1 14rem", width: "auto", minHeight: "2.25rem" }}
        />
        <span data-public data-story="add" className="flex gap-2">
        <button type="submit" disabled={!input.trim() || !!doing} className={STRONG} style={{ height: "2.25rem" }}>Add</button>
        <button type="button" disabled={!!doing} onClick={() => picker.current?.click()} className={QUIET} style={{ height: "2.25rem" }}>Choose a PDF</button>
        <input ref={picker} type="file" accept="application/pdf,.pdf" multiple hidden onChange={(e) => void files(e.target.files)} />
        </span>
      </div>
      <p className={`text-xs ${MUTED}`}>Reading something in your browser? <Link to="/bookmark" className="underline underline-offset-2">Save it from there</Link> with a bookmark, as a clean PDF.</p>
      {doing && <p role="status" className={`text-xs ${MUTED} animate-pulse`}>{doing}</p>}
      {problem && <Problem>{problem}</Problem>}
    </form>
  );
}
