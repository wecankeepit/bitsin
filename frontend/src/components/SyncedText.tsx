import { useMemo, useRef, useEffect, useState, useCallback } from "react";
import type { WordTimestamp } from "../services/api";

interface Props {
  text: string;
  progress: number;
  isPlaying: boolean;
  audioLoaded: boolean;
  generating: boolean;
  onSeek: (fraction: number) => void;
  onStartPlayback: (fraction: number) => void;
  wordTimestamps?: WordTimestamp[] | null;
  audioDuration?: number;
  currentTimeSec?: number;
}

interface Sentence {
  text: string;
  charStart: number;
  charEnd: number;
}

function splitIntoSentences(text: string): Sentence[] {
  const sentences: Sentence[] = [];
  const regex = /[^.!?]*[.!?]+["'\u201D\u2019)}\]]?\s*/g;
  let match;
  let lastIndex = 0;

  while ((match = regex.exec(text)) !== null) {
    const raw = match[0];
    if (raw.trim()) {
      sentences.push({ text: raw, charStart: match.index, charEnd: regex.lastIndex });
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    const remaining = text.slice(lastIndex);
    if (remaining.trim()) {
      sentences.push({ text: remaining, charStart: lastIndex, charEnd: text.length });
    }
  }

  return sentences;
}

const SYNC_DELAY_SEC = 0.4;
const DOUBLE_CLICK_MS = 300;
const LONG_PRESS_MS = 500;

export default function SyncedText({
  text, progress, isPlaying, audioLoaded, generating,
  onSeek, onStartPlayback, wordTimestamps, audioDuration, currentTimeSec,
}: Props) {
  const activeRef = useRef<HTMLSpanElement | null>(null);
  const [playheadIdx, setPlayheadIdx] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [positioningMode, setPositioningMode] = useState(false);
  const dragStartRef = useRef({ y: 0, moved: false });
  const sentenceElMap = useRef<Map<number, HTMLSpanElement>>(new Map());
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const longPressTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const articleRef = useRef<HTMLElement>(null);

  const paragraphs = useMemo(() => {
    const lines = text.split("\n");
    let charOffset = 0;
    return lines.map((line) => {
      const start = charOffset;
      charOffset += line.length + 1;
      return { raw: line.trim(), charStart: start, charEnd: charOffset - 1 };
    }).filter((p) => p.raw.length > 0);
  }, [text]);

  const allSentences = useMemo(() => {
    const sentences: (Sentence & { paraIndex: number })[] = [];
    paragraphs.forEach((para, pi) => {
      if (para.raw === "---") return;
      const paraSentences = splitIntoSentences(para.raw);
      for (const s of paraSentences) {
        sentences.push({
          ...s,
          charStart: para.charStart + s.charStart,
          charEnd: para.charStart + s.charEnd,
          paraIndex: pi,
        });
      }
    });
    return sentences;
  }, [paragraphs]);

  const totalChars = useMemo(
    () => allSentences.length > 0 ? allSentences[allSentences.length - 1].charEnd : 1,
    [allSentences],
  );

  const hasSyncData = !!(wordTimestamps && wordTimestamps.length > 0);

  const activeSentenceIndex = useMemo(() => {
    // Only highlight with real per-word timing; approximate highlighting drifts
    // against the audio and is worse than none.
    if (allSentences.length === 0 || !hasSyncData) return -1;

    const wts = wordTimestamps!;
    // Prefer absolute playback time; mobile browsers report bogus duration for
    // cloned-voice MP3s, which breaks the progress*duration path.
    const useAbs = currentTimeSec != null && currentTimeSec > 0;
    if (!useAbs && progress <= 0) return -1;
    const dur = audioDuration && audioDuration > 0 && isFinite(audioDuration)
      ? audioDuration
      : wts[wts.length - 1].end;
    const rawTime = useAbs ? currentTimeSec! : progress * dur;
    const currentTime = Math.max(0, rawTime - SYNC_DELAY_SEC);
    let activeCharPos = 0;
    for (let i = wts.length - 1; i >= 0; i--) {
      if (currentTime >= wts[i].start) {
        activeCharPos = wts[i].charStart;
        break;
      }
    }
    for (let i = 0; i < allSentences.length; i++) {
      if (activeCharPos < allSentences[i].charEnd) return i;
    }
    return allSentences.length - 1;
  }, [progress, allSentences, hasSyncData, wordTimestamps, audioDuration, currentTimeSec]);

  useEffect(() => {
    if (isPlaying && activeSentenceIndex >= 0) {
      setPlayheadIdx(activeSentenceIndex);
    }
  }, [isPlaying, activeSentenceIndex]);

  useEffect(() => {
    if (isPlaying) setPositioningMode(false);
  }, [isPlaying]);

  useEffect(() => {
    if (isPlaying && activeRef.current) {
      activeRef.current.scrollIntoView({ behavior: "smooth", block: "center" });
    }
  }, [activeSentenceIndex, isPlaying]);

  // Exit positioning mode on Escape or click outside
  useEffect(() => {
    if (!positioningMode) return;

    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPositioningMode(false);
    };
    const handleClickOutside = (e: MouseEvent) => {
      if (articleRef.current && !articleRef.current.contains(e.target as Node)) {
        setPositioningMode(false);
      }
    };

    document.addEventListener("keydown", handleKey);
    document.addEventListener("mousedown", handleClickOutside);
    return () => {
      document.removeEventListener("keydown", handleKey);
      document.removeEventListener("mousedown", handleClickOutside);
    };
  }, [positioningMode]);

  const sentenceFraction = useCallback((idx: number): number => {
    if (allSentences.length === 0 || totalChars === 0) return 0;
    const charPos = allSentences[idx].charStart;

    if (wordTimestamps && wordTimestamps.length > 0) {
      const dur = audioDuration && audioDuration > 0
        ? audioDuration
        : wordTimestamps[wordTimestamps.length - 1].end;
      if (dur > 0) {
        for (let i = wordTimestamps.length - 1; i >= 0; i--) {
          if (charPos >= wordTimestamps[i].charStart) {
            return wordTimestamps[i].start / dur;
          }
        }
        return 0;
      }
    }

    return charPos / totalChars;
  }, [allSentences, totalChars, wordTimestamps, audioDuration]);

  const handleSentenceClick = (idx: number) => {
    if (isPlaying) {
      onSeek(sentenceFraction(idx));
    } else if (positioningMode) {
      setPlayheadIdx(idx);
      setPositioningMode(false);
    }
  };

  const findNearestSentence = useCallback((clientY: number): number => {
    let closest = 0;
    let minDist = Infinity;
    sentenceElMap.current.forEach((el, idx) => {
      const rect = el.getBoundingClientRect();
      const center = rect.top + rect.height / 2;
      const dist = Math.abs(clientY - center);
      if (dist < minDist) {
        minDist = dist;
        closest = idx;
      }
    });
    return closest;
  }, []);

  // --- Play button interaction: single-click → play, double-click → positioning mode ---

  const handlePlayButtonPointerDown = useCallback((e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    dragStartRef.current = { y: e.clientY, moved: false };
    setIsDragging(true);
  }, []);

  const handlePlayButtonPointerMove = useCallback((e: React.PointerEvent) => {
    if (!isDragging) return;
    if (Math.abs(e.clientY - dragStartRef.current.y) > 5) {
      dragStartRef.current.moved = true;
    }
    const nearest = findNearestSentence(e.clientY);
    setPlayheadIdx(nearest);
  }, [isDragging, findNearestSentence]);

  const handlePlayButtonPointerUp = useCallback((e: React.PointerEvent) => {
    if (!isDragging) return;
    (e.target as HTMLElement).releasePointerCapture(e.pointerId);
    setIsDragging(false);
    // If dragged, just reposition (don't play). Play requires a separate click.
  }, [isDragging]);

  const handlePlayButtonClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    if (dragStartRef.current.moved) {
      dragStartRef.current.moved = false;
      return;
    }
    // Double-click detection: first click sets timer, second click within window toggles positioning
    if (clickTimerRef.current) {
      clearTimeout(clickTimerRef.current);
      clickTimerRef.current = undefined;
      setPositioningMode((prev) => !prev);
    } else {
      clickTimerRef.current = setTimeout(() => {
        clickTimerRef.current = undefined;
        if (!generating) {
          onStartPlayback(sentenceFraction(playheadIdx));
        }
      }, DOUBLE_CLICK_MS);
    }
  }, [generating, onStartPlayback, sentenceFraction, playheadIdx]);

  // Long-press for touch: enter positioning mode
  const handlePlayButtonTouchStart = useCallback(() => {
    longPressTimerRef.current = setTimeout(() => {
      longPressTimerRef.current = undefined;
      setPositioningMode((prev) => !prev);
    }, LONG_PRESS_MS);
  }, []);

  const handlePlayButtonTouchEnd = useCallback(() => {
    if (longPressTimerRef.current) {
      clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
      if (longPressTimerRef.current) clearTimeout(longPressTimerRef.current);
    };
  }, []);

  const sentencesByPara = useMemo(() => {
    const map = new Map<number, { sentence: Sentence & { paraIndex: number }; globalIdx: number }[]>();
    allSentences.forEach((s, i) => {
      if (!map.has(s.paraIndex)) map.set(s.paraIndex, []);
      map.get(s.paraIndex)!.push({ sentence: s, globalIdx: i });
    });
    return map;
  }, [allSentences]);

  const setSentenceRef = useCallback((idx: number, el: HTMLSpanElement | null) => {
    if (el) sentenceElMap.current.set(idx, el);
    else sentenceElMap.current.delete(idx);
  }, []);

  const sentenceInteractive = isPlaying || positioningMode;

  return (
    <article className="article-prose" ref={articleRef}>
      {positioningMode && (
        <div className="mb-3 flex items-center gap-2 text-xs text-red-400 dark:text-red-300 animate-in fade-in">
          <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-400 animate-pulse" />
          Click a sentence to move playback position
          <button
            onClick={() => setPositioningMode(false)}
            className="ml-auto text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {paragraphs.map((para, pi) => {
        if (para.raw === "---") {
          return (
            <hr
              key={pi}
              className="my-6 border-(--color-border) dark:border-(--color-dark-border)"
            />
          );
        }

        const paraSentences = sentencesByPara.get(pi);
        if (!paraSentences || paraSentences.length === 0) {
          return <p key={pi} className="mb-4">{para.raw}</p>;
        }

        return (
          <p key={pi} className="mb-4 leading-relaxed">
            {paraSentences.map(({ sentence, globalIdx }) => {
              const isActive = isPlaying && globalIdx === activeSentenceIndex;
              const isPast = isPlaying && globalIdx < activeSentenceIndex && activeSentenceIndex >= 0;
              const isPlayhead = !isPlaying && globalIdx === playheadIdx;

              return (
                <span
                  key={globalIdx}
                  ref={(el) => {
                    setSentenceRef(globalIdx, el);
                    if (isActive || isPlayhead) activeRef.current = el;
                  }}
                  onClick={sentenceInteractive ? () => handleSentenceClick(globalIdx) : undefined}
                  className={`
                    transition-all duration-200 rounded-sm
                    ${isActive
                      ? "bg-red-500/15 dark:bg-red-400/20 text-(--color-ink) dark:text-(--color-dark-ink) ring-1 ring-red-400/40"
                      : isPast
                        ? "opacity-50"
                        : isPlayhead
                          ? "bg-red-500/8 dark:bg-red-400/10 ring-1 ring-red-400/25"
                          : sentenceInteractive
                            ? "hover:bg-red-500/8 dark:hover:bg-red-400/10 cursor-pointer"
                            : ""
                    }
                  `}
                >
                  {isActive && (
                    <span className="inline-block w-1.5 h-1.5 rounded-full bg-red-500 dark:bg-red-400 mr-0.5 mb-0.5 align-middle animate-pulse" />
                  )}
                  {isPlayhead && (
                    <button
                      onClick={handlePlayButtonClick}
                      onPointerDown={handlePlayButtonPointerDown}
                      onPointerMove={handlePlayButtonPointerMove}
                      onPointerUp={handlePlayButtonPointerUp}
                      onTouchStart={handlePlayButtonTouchStart}
                      onTouchEnd={handlePlayButtonTouchEnd}
                      onTouchCancel={handlePlayButtonTouchEnd}
                      className={`
                        inline-flex items-center justify-center
                        w-5 h-5 rounded-full mr-1 align-middle
                        text-white text-[9px] leading-none
                        shadow-md
                        transition-all
                        touch-none select-none
                        ${generating
                          ? "bg-red-400 animate-spin cursor-wait"
                          : positioningMode
                            ? "bg-red-500 ring-2 ring-red-300 ring-offset-1 ring-offset-transparent scale-110 cursor-pointer"
                            : isDragging
                              ? "bg-red-600 scale-125 shadow-lg cursor-grabbing"
                              : "bg-red-500 hover:scale-110 cursor-grab"
                        }
                      `}
                      title={
                        generating ? "Generating audio..."
                          : positioningMode ? "Click a sentence, or click here to cancel"
                            : "Click to play · Double-click to reposition · Drag to move"
                      }
                    >
                      {generating ? "⟳" : positioningMode ? "⊕" : "▶"}
                    </button>
                  )}
                  {sentence.text}
                </span>
              );
            })}
          </p>
        );
      })}
    </article>
  );
}
