import { useState, useRef, useEffect } from "react";
import { SUMMARY_LEVELS, SUMMARY_LABELS, type SummaryLevel } from "../types";

interface Props {
  currentLevel: SummaryLevel;
  onLevelChange: (level: SummaryLevel) => void;
  onExtrapolate: (direction: "before" | "after") => void;
  loadingLevel: SummaryLevel | null;
  loadingExtrapolation: "before" | "after" | null;
}

export default function LengthControl({
  currentLevel,
  onLevelChange,
  onExtrapolate,
  loadingLevel,
  loadingExtrapolation,
}: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onOutside = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [open]);

  const busy = loadingLevel !== null || loadingExtrapolation !== null;
  const triggerLabel = loadingLevel ? "…" : SUMMARY_LABELS[currentLevel];

  const rowBase =
    "w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-md text-xs font-medium text-left transition-colors cursor-pointer disabled:cursor-wait";

  return (
    <div ref={ref} style={{ position: "relative", display: "flex", alignItems: "center" }}>
      <button
        onClick={() => setOpen((o) => !o)}
        title="Summary length"
        data-story="lengths"
        className="flex items-center gap-1 px-2 sm:px-2.5 py-0.5 sm:py-1 pointer-coarse:min-h-10 rounded-md text-[10px] sm:text-xs font-medium transition-all cursor-pointer
          bg-(--color-surface-dim) dark:bg-(--color-dark-surface)
          text-(--color-ink) dark:text-(--color-dark-ink)
          hover:bg-(--color-border) dark:hover:bg-(--color-dark-border)"
      >
        <span className="text-(--color-muted) dark:text-(--color-dark-muted)">Length</span>
        <span>{triggerLabel}</span>
        <span style={{ fontSize: "0.6em", opacity: 0.7 }}>▾</span>
      </button>

      {open && (
        <div
          className="bg-(--color-paper) dark:bg-(--color-dark-paper) border border-(--color-border) dark:border-(--color-dark-border)"
          style={{
            position: "absolute",
            left: 0,
            bottom: "2.2rem",
            width: "12rem",
            padding: "0.375rem",
            borderRadius: "0.5rem",
            boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
            zIndex: 60,
            display: "flex",
            flexDirection: "column",
            gap: "0.125rem",
          }}
        >
          {SUMMARY_LEVELS.map((level) => {
            const isActive = currentLevel === level;
            const isLoading = loadingLevel === level;
            return (
              <button
                key={level}
                onClick={() => {
                  onLevelChange(level);
                  setOpen(false);
                }}
                disabled={isLoading}
                className={`${rowBase} ${
                  isActive
                    ? "bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper)"
                    : "text-(--color-ink) dark:text-(--color-dark-ink) hover:bg-(--color-surface-dim) dark:hover:bg-(--color-dark-surface)"
                }`}
              >
                <span>{SUMMARY_LABELS[level]}</span>
                {isLoading && <span className="animate-spin text-[10px]">↻</span>}
              </button>
            );
          })}

          <div className="border-t border-(--color-border) dark:border-(--color-dark-border)" style={{ margin: "0.25rem 0" }} />

          <button
            onClick={() => onExtrapolate("before")}
            disabled={busy}
            className={`${rowBase} text-(--color-muted) dark:text-(--color-dark-muted) hover:bg-(--color-surface-dim) dark:hover:bg-(--color-dark-surface) disabled:opacity-40`}
          >
            <span>Extend before</span>
            {loadingExtrapolation === "before" && <span className="animate-spin text-[10px]">↻</span>}
          </button>
          <button
            onClick={() => onExtrapolate("after")}
            disabled={busy}
            className={`${rowBase} text-(--color-muted) dark:text-(--color-dark-muted) hover:bg-(--color-surface-dim) dark:hover:bg-(--color-dark-surface) disabled:opacity-40`}
          >
            <span>Extend after</span>
            {loadingExtrapolation === "after" && <span className="animate-spin text-[10px]">↻</span>}
          </button>
        </div>
      )}
    </div>
  );
}
