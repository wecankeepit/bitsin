import { useRef, useEffect, useMemo, useState, useCallback } from "react";
import type { WordTimestamp } from "../services/api";

interface Props {
  html: string;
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

interface SentenceData {
  spans: HTMLSpanElement[];
  charStart: number;
  charEnd: number;
}

const SYNC_DELAY_SEC = 0.4;
const DOUBLE_CLICK_MS = 300;
const SENTINEL_ATTR = "data-synced-built";

function buildSentences(container: HTMLElement): {
  sentences: SentenceData[];
  totalChars: number;
} {
  // Guard: if already processed (React strict mode double-invoke), reset first
  if (container.hasAttribute(SENTINEL_ATTR)) {
    // Already processed — reuse existing spans
    const existing = container.querySelectorAll<HTMLSpanElement>("[data-sentence]");
    if (existing.length > 0) {
      const map = new Map<number, HTMLSpanElement[]>();
      let maxChar = 0;
      existing.forEach((span) => {
        const idx = parseInt(span.dataset.sentence || "0");
        if (!map.has(idx)) map.set(idx, []);
        map.get(idx)!.push(span);
      });
      const sentences: SentenceData[] = [];
      let charPos = 0;
      const sortedKeys = [...map.keys()].sort((a, b) => a - b);
      for (const key of sortedKeys) {
        const spans = map.get(key)!;
        const textLen = spans.reduce(
          (acc, s) => acc + (s.textContent || "").length,
          0,
        );
        sentences.push({
          spans,
          charStart: charPos,
          charEnd: charPos + textLen,
        });
        charPos += textLen;
        maxChar = charPos;
      }
      return { sentences, totalChars: maxChar || 1 };
    }
  }

  const textNodes: { node: Text; globalStart: number }[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let totalChars = 0;

  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const len = (node.textContent || "").length;
    if (len > 0) {
      textNodes.push({ node, globalStart: totalChars });
      totalChars += len;
    }
  }

  if (totalChars === 0) return { sentences: [], totalChars: 1 };

  const fullText = textNodes
    .map((tn) => tn.node.textContent || "")
    .join("");

  const bounds: number[] = [0];
  const regex = /[^.!?]*[.!?]+["'\u2019\u201D)}\]]?\s*/g;
  let match;
  while ((match = regex.exec(fullText)) !== null) {
    if (match[0].trim()) bounds.push(regex.lastIndex);
  }
  if (bounds[bounds.length - 1] < totalChars) bounds.push(totalChars);

  const sentenceSpanMap = new Map<number, HTMLSpanElement[]>();
  let si = 0;

  for (const { node, globalStart } of textNodes) {
    const text = node.textContent || "";
    const nodeEnd = globalStart + text.length;
    const parent = node.parentNode;
    if (!parent) continue;

    const splits: number[] = [];
    for (let b = 1; b < bounds.length; b++) {
      if (bounds[b] > globalStart && bounds[b] < nodeEnd) {
        splits.push(bounds[b] - globalStart);
      }
    }
    splits.push(text.length);

    const frag = document.createDocumentFragment();
    let offset = 0;

    for (const split of splits) {
      const chunk = text.slice(offset, split);
      if (chunk.length === 0) {
        offset = split;
        continue;
      }

      const chunkGlobal = globalStart + offset;
      while (si < bounds.length - 2 && chunkGlobal >= bounds[si + 1]) si++;

      const span = document.createElement("span");
      span.textContent = chunk;
      span.dataset.sentence = String(si);
      span.className = "synced-sentence";
      frag.appendChild(span);

      if (!sentenceSpanMap.has(si)) sentenceSpanMap.set(si, []);
      sentenceSpanMap.get(si)!.push(span);

      offset = split;
    }

    parent.replaceChild(frag, node);
  }

  container.setAttribute(SENTINEL_ATTR, "1");

  const sentences: SentenceData[] = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    sentences.push({
      spans: sentenceSpanMap.get(i) || [],
      charStart: bounds[i],
      charEnd: bounds[i + 1],
    });
  }

  return { sentences, totalChars };
}

export default function SyncedHtml({
  html,
  progress,
  isPlaying,
  generating,
  onSeek,
  onStartPlayback,
  wordTimestamps,
  audioDuration,
  currentTimeSec,
}: Props) {
  const containerRef = useRef<HTMLElement>(null);
  const sentencesRef = useRef<SentenceData[]>([]);
  const totalCharsRef = useRef(1);
  const playBtnRef = useRef<HTMLButtonElement | null>(null);
  const dotRef = useRef<HTMLSpanElement | null>(null);
  const clickTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  const [playheadIdx, setPlayheadIdx] = useState(0);
  const [positioningMode, setPositioningMode] = useState(false);
  const [ready, setReady] = useState(0);

  // Set innerHTML ourselves so React never reconciles / wipes our injected spans
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    el.innerHTML = html;

    const { sentences, totalChars } = buildSentences(el);
    sentencesRef.current = sentences;
    totalCharsRef.current = totalChars;
    setReady((r) => r + 1);

    if (!playBtnRef.current) {
      const btn = document.createElement("button");
      btn.className = "synced-play-btn";
      btn.textContent = "\u25B6";
      btn.dataset.action = "play";
      playBtnRef.current = btn;
    }

    if (!dotRef.current) {
      const dot = document.createElement("span");
      dot.className = "synced-active-dot";
      dotRef.current = dot;
    }

    return () => {
      playBtnRef.current?.remove();
      dotRef.current?.remove();
    };
  }, [html]);

  const hasSyncData = !!(wordTimestamps && wordTimestamps.length > 0);

  const activeSentenceIdx = useMemo(() => {
    if (!ready) return -1;
    const s = sentencesRef.current;
    // Only highlight when we have real per-word timing. Approximate
    // (char-proportional) highlighting drifts against the audio and is worse
    // than none, so we show nothing rather than imply a precision we lack.
    if (s.length === 0 || !hasSyncData) return -1;

    const wts = wordTimestamps!;
    // Prefer the absolute playback time when available: mobile browsers often
    // report a bogus (Infinity/NaN) duration for cloned-voice MP3s, which makes
    // the progress*duration path collapse to 0 and kills highlighting.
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
    for (let i = 0; i < s.length; i++) {
      if (activeCharPos < s[i].charEnd) return i;
    }
    return s.length - 1;
  }, [progress, ready, hasSyncData, wordTimestamps, audioDuration, currentTimeSec]);

  // Track playhead to active sentence during playback
  useEffect(() => {
    if (isPlaying && activeSentenceIdx >= 0) setPlayheadIdx(activeSentenceIdx);
  }, [isPlaying, activeSentenceIdx]);

  useEffect(() => {
    if (isPlaying) setPositioningMode(false);
  }, [isPlaying]);

  // Update DOM: sentence highlighting, play button, active dot
  useEffect(() => {
    const sentences = sentencesRef.current;
    if (sentences.length === 0) return;

    const btn = playBtnRef.current;
    const dot = dotRef.current;
    btn?.remove();
    dot?.remove();

    for (let i = 0; i < sentences.length; i++) {
      const isActive = isPlaying && i === activeSentenceIdx;
      const isPast =
        isPlaying && i < activeSentenceIdx && activeSentenceIdx >= 0;
      const isPlayhead = !isPlaying && i === playheadIdx;
      const interactive = isPlaying || positioningMode;

      for (const span of sentences[i].spans) {
        span.classList.toggle("synced-active", isActive);
        span.classList.toggle("synced-past", isPast);
        span.classList.toggle("synced-playhead", isPlayhead);
        span.classList.toggle("synced-interactive", interactive);
      }
    }

    if (isPlaying && activeSentenceIdx >= 0) {
      // Pulsing dot on the active sentence
      const activeSpans = sentences[activeSentenceIdx]?.spans;
      if (dot && activeSpans?.[0]) {
        activeSpans[0].prepend(dot);
      }
    } else if (btn && sentences[playheadIdx]?.spans[0]) {
      // Play button at playhead
      btn.textContent = generating
        ? "\u27F3"
        : positioningMode
          ? "\u2295"
          : "\u25B6";
      btn.className =
        "synced-play-btn" +
        (generating ? " synced-play-btn--generating" : "") +
        (positioningMode ? " synced-play-btn--positioning" : "");
      sentences[playheadIdx].spans[0].prepend(btn);
    }
  }, [
    isPlaying,
    activeSentenceIdx,
    playheadIdx,
    positioningMode,
    generating,
    ready,
  ]);

  // Auto-scroll active sentence into view
  useEffect(() => {
    if (isPlaying && activeSentenceIdx >= 0) {
      sentencesRef.current[activeSentenceIdx]?.spans[0]?.scrollIntoView({
        behavior: "smooth",
        block: "center",
      });
    }
  }, [isPlaying, activeSentenceIdx]);

  // Exit positioning mode on Escape or click outside
  useEffect(() => {
    if (!positioningMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setPositioningMode(false);
    };
    const onOutside = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      )
        setPositioningMode(false);
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousedown", onOutside);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousedown", onOutside);
    };
  }, [positioningMode]);

  const sentenceFraction = useCallback(
    (idx: number) => {
      const charPos = sentencesRef.current[idx]?.charStart ?? 0;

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

      return charPos / totalCharsRef.current || 0;
    },
    [wordTimestamps, audioDuration],
  );

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      const target = e.target as HTMLElement;

      // Don't intercept link clicks
      if (target.closest("a") && !target.closest("[data-action]")) return;

      // Play button
      if (target.dataset.action === "play") {
        e.stopPropagation();
        if (clickTimerRef.current) {
          clearTimeout(clickTimerRef.current);
          clickTimerRef.current = undefined;
          setPositioningMode((prev) => !prev);
        } else {
          clickTimerRef.current = setTimeout(() => {
            clickTimerRef.current = undefined;
            if (!generating) onStartPlayback(sentenceFraction(playheadIdx));
          }, DOUBLE_CLICK_MS);
        }
        return;
      }

      // Sentence click
      const el = target.closest("[data-sentence]") as HTMLElement | null;
      if (!el) return;
      const idx = parseInt(el.dataset.sentence || "0");

      if (isPlaying) {
        onSeek(sentenceFraction(idx));
      } else if (positioningMode) {
        setPlayheadIdx(idx);
        setPositioningMode(false);
      }
    },
    [
      isPlaying,
      positioningMode,
      generating,
      playheadIdx,
      onSeek,
      onStartPlayback,
      sentenceFraction,
    ],
  );

  useEffect(
    () => () => {
      if (clickTimerRef.current) clearTimeout(clickTimerRef.current);
    },
    [],
  );

  return (
    <>
      {positioningMode && (
        <div
          key="banner"
          className="mb-3 flex items-center gap-2 text-xs text-red-400 dark:text-red-300"
        >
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
      <article
        key="content"
        ref={containerRef}
        className="article-prose"
        onClick={handleClick}
      />
    </>
  );
}
