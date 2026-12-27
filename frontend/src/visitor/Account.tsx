import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import type { User } from "firebase/auth";
import ConfirmModal from "../components/ConfirmModal";
import * as api from "./api";
import { ACCENT, AiLine, LINE, MUTED, Problem, QUIET } from "./ui";

export default function Account({ user }: { user: User }) {
  const [count, setCount] = useState<number | null>(null);
  const [sure, setSure] = useState(false);
  const [doing, setDoing] = useState(false);
  const [problem, setProblem] = useState("");
  useEffect(() => api.watchLibrary((all) => setCount(all.length), () => {}), []);
  const leave = async () => {
    setSure(false); setDoing(true); setProblem("");
    try { await api.leave(); } catch (e) { setProblem((e as Error).message); setDoing(false); }
  };
  const part = `py-4 border-t ${LINE} space-y-2 text-sm`;
  return (
    <main className="page-container" style={{ maxWidth: "40rem", paddingTop: "1.5rem", paddingBottom: "2rem" }}>
      <h2 className="font-sans font-bold mb-3" style={{ fontSize: "1.25rem" }}>Your account</h2>
      <section className={part}>
        <p data-private>Signed in as {user.email}.{count !== null && ` Your library holds ${count} of at most 200 articles.`}</p>
        <button type="button" className={QUIET} onClick={() => void api.signOutHere()}>Sign out</button>
      </section>
      <section className={part}>
        <h3 className="font-semibold">Who answers</h3>
        <AiLine />
        <p className={`text-xs ${MUTED}`}>Free AI has a daily limit that all readers share, and some of its services keep what they are sent. With AI you already pay for, your questions go to that account instead.</p>
      </section>
      <section className={part}>
        <h3 className="font-semibold">Leave bitsin</h3>
        <p className={`text-xs ${MUTED}`}>This deletes your library and your account here, at once and for good.</p>
        <button type="button" disabled={doing} className={`${QUIET} text-red-700 dark:text-red-300`} onClick={() => setSure(true)}>{doing ? "Deleting…" : "Delete my library and account"}</button>
        {problem && <Problem>{problem}</Problem>}
      </section>
      <Link to="/" className={`text-sm hover:underline ${ACCENT}`}>&larr; Back to reading list</Link>
      {sure && <ConfirmModal title="Delete everything?" body="All your articles and your account here go for good." confirmLabel="Delete everything" destructive onCancel={() => setSure(false)} onConfirm={() => void leave()} />}
    </main>
  );
}
