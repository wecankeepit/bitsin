import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { voiceSuffix, type TtsFileMeta } from "../types";

export interface VoiceOption {
  /** "browser" (its own voice), "saved" (audio from before voices had names), "voice:{id}" or "model:{id}". */
  selector: string;
  label: string;
  /** What making this article's audio would cost, about. */
  cost?: string;
  isDefault?: boolean;
}

interface Props {
  level: string;
  ttsFiles?: Record<string, TtsFileMeta>;
  voices: VoiceOption[];
  activeVoice: string;
  publicView: boolean;
  /** Selectors with an in-flight generation. */
  generatingVoices?: Record<string, boolean>;
  onSelect: (selector: string) => void;
  onGenerate?: (selector: string) => void;
  /** Active voice has audio but no word-timing sync yet (STT is non-fatal). */
  activeNeedsSync?: boolean;
  onRetrySync?: () => void;
  problem?: string;
}

/** The stored full-TTS audio for a given voice selector, if any. */
export function voiceAudio(
  files: Record<string, TtsFileMeta> | undefined,
  level: string,
  selector: string,
): TtsFileMeta | undefined {
  if (!files) return undefined;
  const suffix = voiceSuffix(selector);
  if (suffix) return files[`full-${level}${suffix}`];
  // Audio from before voices had names: modern `full-` key or the legacy `gemini-` alias.
  return files[`full-${level}`] || files[`gemini-${level}`];
}

function fmtDuration(sec: number): string {
  if (!isFinite(sec) || sec <= 0) return "";
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function VoicePicker({
  level,
  ttsFiles,
  voices,
  activeVoice,
  publicView,
  generatingVoices,
  onSelect,
  onGenerate,
  activeNeedsSync,
  onRetrySync,
  problem,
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

  // It hangs from the button's right edge; where that would cut it off, as on a phone, it moves in.
  const list = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = list.current;
    if (!open || !el) return;
    const out = 12 - el.getBoundingClientRect().left;
    if (out > 0) el.style.right = `${-out}px`;
  }, [open]);

  if (voices.length === 0) return null;

  const activeOption = voices.find((v) => v.selector === activeVoice);
  const chipLabel = activeOption?.label ?? "Voice";

  return (
    <div ref={ref} style={{ position: "relative", display: "flex", alignItems: "center" }}>
      <button
        onClick={() => setOpen((o) => !o)}
        title={`Voice: ${chipLabel}`}
        className="flex items-center gap-1 px-2 py-0.5 sm:py-1 rounded-md text-[10px] sm:text-xs font-medium transition-all cursor-pointer
          bg-(--color-surface-dim) dark:bg-(--color-dark-surface)
          text-(--color-ink) dark:text-(--color-dark-ink)
          hover:bg-(--color-border) dark:hover:bg-(--color-dark-border)"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M11 5 6 9H2v6h4l5 4V5z" />
          <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
          <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
        </svg>
        <span style={{ maxWidth: "7rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{chipLabel}</span>
        <span style={{ fontSize: "0.6em", opacity: 0.7 }}>▾</span>
      </button>

      {open && (
        <div
          ref={list}
          className="bg-(--color-paper) dark:bg-(--color-dark-paper) border border-(--color-border) dark:border-(--color-dark-border)"
          style={{
            position: "absolute",
            right: 0,
            bottom: "2.2rem",
            width: "17rem",
            maxWidth: "calc(100vw - 1.5rem)",
            maxHeight: "60vh",
            overflowY: "auto",
            padding: "0.375rem",
            borderRadius: "0.5rem",
            boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
            zIndex: 60,
            display: "flex",
            flexDirection: "column",
            gap: "0.125rem",
          }}
        >
          <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", fontWeight: 600, padding: "0.25rem 0.4rem 0.125rem" }}>
            Narration voice
          </div>

          {voices.map((v) => {
            const audio = voiceAudio(ttsFiles, level, v.selector);
            const ready = !!audio || v.selector === "browser";
            const generating = !!generatingVoices?.[v.selector];
            const isActive = v.selector === activeVoice;
            const canSelect = ready && !isActive;

            return (
              <div
                key={v.selector}
                onClick={() => {
                  if (canSelect) {
                    onSelect(v.selector);
                    setOpen(false);
                  }
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "0.5rem",
                  padding: "0.3rem 0.4rem",
                  borderRadius: "0.375rem",
                  cursor: canSelect ? "pointer" : "default",
                }}
                className={isActive
                  ? "bg-(--color-surface-dim) dark:bg-(--color-dark-surface)"
                  : canSelect ? "hover:bg-(--color-surface-dim) dark:hover:bg-(--color-dark-surface)" : ""}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", minWidth: 0 }}>
                  <span
                    style={{
                      width: "0.5rem", height: "0.5rem", borderRadius: "9999px", flexShrink: 0,
                      backgroundColor: isActive ? "#22c55e" : ready ? "rgba(34,197,94,0.35)" : "transparent",
                      border: isActive || ready ? "none" : "1px solid rgba(128,128,128,0.5)",
                    }}
                  />
                  <span
                    className="text-(--color-ink) dark:text-(--color-dark-ink)"
                    style={{ fontSize: "0.75rem", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  >
                    {v.label}
                    {v.isDefault && <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem" }}> · default</span>}
                  </span>
                </div>

                <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: "0.35rem" }}>
                  {ready && isActive && activeNeedsSync && (
                    onRetrySync ? (
                      <button
                        onClick={(e) => { e.stopPropagation(); onRetrySync(); }}
                        title="Audio is ready, but word highlighting isn't synced yet. Click to retry."
                        className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)"
                        style={{ fontSize: "0.6rem", padding: "0.1rem 0.4rem", borderRadius: "0.3rem", border: "1px solid var(--color-border)", cursor: "pointer" }}
                      >
                        sync ↻
                      </button>
                    ) : (
                      <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", opacity: 0.7 }} title="Audio ready; highlighting not synced yet.">
                        no sync
                      </span>
                    )
                  )}
                  {ready && !(isActive && activeNeedsSync) && (
                    <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", fontVariantNumeric: "tabular-nums" }}>
                      {audio ? fmtDuration(audio.durationSec) : "free"}
                    </span>
                  )}
                  {!ready && generating && (
                    <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem" }}>
                      <span className="animate-spin" style={{ display: "inline-block" }}>↻</span> generating
                    </span>
                  )}
                  {!ready && !generating && !publicView && (
                    <button
                      onClick={(e) => { e.stopPropagation(); onGenerate?.(v.selector); }}
                      title={v.cost ? `Makes the audio for this article. It costs ${v.cost}.` : "Makes the audio for this article"}
                      className="bg-(--color-accent) dark:bg-(--color-dark-accent)"
                      style={{ fontSize: "0.65rem", fontWeight: 600, color: "white", padding: "0.15rem 0.45rem", borderRadius: "0.3rem", cursor: "pointer", whiteSpace: "nowrap" }}
                    >
                      Generate{v.cost ? ` · ${v.cost}` : ""}
                    </button>
                  )}
                  {!ready && !generating && publicView && (
                    <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", opacity: 0.7 }}>
                      not available
                    </span>
                  )}
                </div>
              </div>
            );
          })}
          {problem && <div role="alert" className="text-red-500" style={{ fontSize: "0.65rem", padding: "0.25rem 0.4rem" }}>{problem}</div>}
        </div>
      )}
    </div>
  );
}
