import { useState, useEffect, useRef } from "react";
import { useMatch } from "react-router-dom";
import { doc, getDoc } from "firebase/firestore";
import { auth, db } from "../firebase";
import { setArticleShared } from "../services/api";

/**
 * Owner-only share control shown in the header on /article/:id. Toggles the
 * article's public `shared` flag and offers a copy-link action. Anyone with
 * the link can read the article (read-only) while the toggle is on.
 */
export default function ShareControl() {
  const match = useMatch("/article/:id");
  const id = match?.params.id ?? null;
  const [open, setOpen] = useState(false);
  const [shared, setShared] = useState<boolean | null>(null);
  const [mine, setMine] = useState(false);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setShared(null);
    setMine(false);
    setOpen(false);
    if (!id) return;
    getDoc(doc(db, "articles", id))
      .then((s) => { setMine(s.exists() && s.data().userId === auth.currentUser?.uid); setShared(s.exists() ? s.data().shared === true : false); })
      .catch(() => setShared(false));
  }, [id]);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [open]);

  if (!id || !mine) return null;

  const url = `${window.location.origin}/article/${id}`;

  const toggle = async () => {
    if (shared === null || busy) return;
    const next = !shared;
    setBusy(true);
    try {
      await setArticleShared(id, next);
      setShared(next);
    } catch (err) {
      console.error("Share toggle failed:", err);
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // ignore clipboard failures
    }
  };

  const active = shared === true;

  return (
    <div ref={popRef} style={{ position: "relative", display: "flex", alignItems: "center" }}>
      <button
        data-story="privacy"
        onClick={() => setOpen((o) => !o)}
        title={active ? "Shared — anyone with the link can view" : "Share this article"}
        className={active
          ? "text-(--color-accent) dark:text-(--color-dark-accent)"
          : "text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) transition-colors"}
        style={{ display: "flex", alignItems: "center", cursor: "pointer" }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <circle cx="18" cy="5" r="3" />
          <circle cx="6" cy="12" r="3" />
          <circle cx="18" cy="19" r="3" />
          <line x1="8.59" y1="13.51" x2="15.42" y2="17.49" />
          <line x1="15.41" y1="6.51" x2="8.59" y2="10.49" />
        </svg>
      </button>

      {open && (
        <div
          className="bg-(--color-paper) dark:bg-(--color-dark-paper) border border-(--color-border) dark:border-(--color-dark-border)"
          style={{
            position: "absolute",
            right: 0,
            top: "1.85rem",
            width: "16rem",
            padding: "0.75rem",
            borderRadius: "0.5rem",
            boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
            zIndex: 60,
            display: "flex",
            flexDirection: "column",
            gap: "0.5rem",
          }}
        >
          <label style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem", cursor: shared === null ? "wait" : "pointer" }}>
            <span className="text-(--color-ink) dark:text-(--color-dark-ink)" style={{ fontSize: "0.8rem", fontWeight: 600 }}>
              Share via link
            </span>
            <input
              type="checkbox"
              checked={active}
              disabled={shared === null || busy}
              onChange={toggle}
              style={{ width: "1rem", height: "1rem", cursor: "pointer" }}
            />
          </label>
          <p className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.7rem", lineHeight: 1.4 }}>
            {active
              ? "Anyone with this link can read this article (read-only). Turn off to revoke."
              : "Turn on to let anyone with the link read this article (read-only)."}
          </p>
          {active && (
            <div style={{ display: "flex", gap: "0.375rem" }}>
              <input
                readOnly
                value={url}
                onFocus={(e) => e.currentTarget.select()}
                className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) text-(--color-muted) dark:text-(--color-dark-muted) border border-(--color-border) dark:border-(--color-dark-border)"
                style={{ flex: 1, minWidth: 0, fontSize: "0.7rem", padding: "0.25rem 0.4rem", borderRadius: "0.35rem" }}
              />
              <button
                onClick={copy}
                className="bg-(--color-accent) dark:bg-(--color-dark-accent)"
                style={{ fontSize: "0.7rem", fontWeight: 600, color: "white", padding: "0.25rem 0.6rem", borderRadius: "0.35rem", cursor: "pointer", flexShrink: 0 }}
              >
                {copied ? "Copied" : "Copy"}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
