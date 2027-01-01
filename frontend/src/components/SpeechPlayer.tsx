import { useCallback, useEffect, useMemo, useRef } from "react";
import { sentenceAt, type Spoken } from "../services/spoken";
import { canSpeak, useSpeech, type Block } from "../hooks/useSpeech";
import type { PlayerProgress } from "./AudioPlayer";

interface Props {
  /** Names the text, for the place kept on this device. */
  textKey: string;
  spoken: Spoken;
  onProgress: PlayerProgress;
  seekFractionRef: React.MutableRefObject<((fraction: number) => void) | null>;
  startPlaybackRef: React.MutableRefObject<((fraction?: number) => Promise<void>) | null>;
  togglePlaybackRef: React.MutableRefObject<(() => void) | null>;
}

const ROUND = `w-6 h-6 sm:w-7 sm:h-7 pointer-coarse:min-w-10 pointer-coarse:min-h-10 flex items-center justify-center rounded text-[10px] sm:text-xs font-medium
  text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
  disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default`;
const SELECT = `h-6 sm:h-7 pointer-coarse:h-10 rounded text-[10px] sm:text-xs cursor-pointer
  bg-(--color-surface-dim) dark:bg-(--color-dark-surface) text-(--color-muted) dark:text-(--color-dark-muted)`;

/** Reads the article with the browser's own voice: free, at once, and also offline. The controls are AudioPlayer's. */
export default function SpeechPlayer({ textKey, spoken, onProgress, seekFractionRef, startPlaybackRef, togglePlaybackRef }: Props) {
  const blocks = useMemo<Block[]>(() => [{ sentences: spoken.sentences }], [spoken]);
  const { at, playing, problem, rate, voices, voice, play, stop, skip, pickRate, pickVoice } = useSpeech(blocks, noop);
  const { starts, length } = spoken;
  const place = at ? starts[at.sentence] ?? 0 : 0;
  const storeKey = `bitsin.place:${textKey}`;

  useEffect(() => {
    // Half a second on: what follows the audio waits 0.4 s before it moves to the next sentence.
    onProgress(length ? place / length : 0, playing, !!at, false, length, "browser", at ? place + 0.5 : 0);
  }, [place, playing, at, length, onProgress]);

  // The place is kept while it reads, and forgotten at the end.
  const wasPlaying = useRef(false);
  useEffect(() => {
    try {
      if (at) localStorage.setItem(storeKey, String(place));
      else if (wasPlaying.current && !playing) localStorage.removeItem(storeKey);
    } catch { /* storage unavailable */ }
    wasPlaying.current = playing;
  }, [at, place, playing, storeKey]);

  const from = useCallback((letters: number) => play({ block: 0, sentence: sentenceAt(starts, letters) }), [play, starts]);
  const resume = useCallback(() => {
    if (at) { play(at); return; }
    let kept = 0;
    try { kept = Number(localStorage.getItem(storeKey)) || 0; } catch { /* storage unavailable */ }
    from(kept);
  }, [at, play, from, storeKey]);
  const toggle = () => (playing ? stop() : resume());

  useEffect(() => {
    seekFractionRef.current = (f) => from(f * length);
    startPlaybackRef.current = async (f) => (f === undefined ? resume() : from(f * length));
    togglePlaybackRef.current = toggle;
  });
  useEffect(() => () => {
    seekFractionRef.current = null;
    startPlaybackRef.current = null;
    togglePlaybackRef.current = null;
    onProgress(0, false, false, false, 0, null, 0);
  }, [seekFractionRef, startPlaybackRef, togglePlaybackRef, onProgress]);

  const quiet = !canSpeak || !spoken.sentences.length;
  return (
    <div className="flex items-center gap-1 sm:gap-1.5 flex-wrap">
      <button type="button" className={ROUND} disabled={!at} onClick={() => skip(-1)} title="Previous sentence" aria-label="Previous sentence">«</button>
      <button
        type="button"
        onClick={toggle}
        disabled={quiet}
        className="w-7 h-7 sm:w-8 sm:h-8 pointer-coarse:min-w-11 pointer-coarse:min-h-11 flex items-center justify-center rounded-full
          bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper)
          hover:opacity-80 disabled:opacity-40 transition-opacity cursor-pointer disabled:cursor-default text-xs sm:text-sm"
        title={playing ? "Pause" : "Read aloud with this browser’s voice"}
        aria-label={playing ? "Pause" : "Play"}
      >
        {playing ? "⏸" : "▶"}
      </button>
      <button type="button" className={ROUND} disabled={!at} onClick={() => skip(1)} title="Next sentence" aria-label="Next sentence">»</button>
      <select className={SELECT} value={rate} onChange={(e) => pickRate(Number(e.target.value))} aria-label="Speed" title="Speed">
        {[0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => <option key={r} value={r}>{r}x</option>)}
      </select>
      {voices.length > 1 && (
        <select className={SELECT} style={{ maxWidth: "6.5rem" }} value={voice} onChange={(e) => pickVoice(e.target.value)} aria-label="Voice of this browser" title="A voice of this browser">
          <option value="">its usual voice</option>
          {voices.map((v) => <option key={v.voiceURI} value={v.name}>{v.name} ({v.lang})</option>)}
        </select>
      )}
      {!canSpeak && <span className="text-[10px] sm:text-xs text-red-500">This browser has no voice. Pick one in Settings.</span>}
      {problem && <span className="text-[10px] sm:text-xs text-red-500">{problem}</span>}
    </div>
  );
}

const noop = () => {};
