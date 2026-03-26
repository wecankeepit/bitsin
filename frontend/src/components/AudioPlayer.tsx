import { useState, useRef, useEffect, useCallback } from "react";
import type { SummaryLevel } from "../types";

type TtsQuality = "preview" | "fast" | "gemini" | null;

interface Props {
  articleId: string;
  currentText: string;
  currentLevel: SummaryLevel;
  savedPosition: number;
  onGenerateTts: (text: string, level: string) => Promise<{ audioUrl: string }>;
  onGenerateFastTts?: (text: string, level: string) => Promise<{ audioUrl: string }>;
  onGeneratePreviewTts?: (text: string, level: string) => Promise<{ audioUrl: string }>;
  onSavePosition: (level: SummaryLevel, position: number) => void;
  onProgress?: (fraction: number, playing: boolean, audioLoaded: boolean, generating: boolean) => void;
  seekFractionRef?: React.MutableRefObject<((fraction: number) => void) | null>;
  startPlaybackRef?: React.MutableRefObject<((fraction?: number) => Promise<void>) | null>;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function AudioPlayer({
  currentText,
  currentLevel,
  savedPosition,
  onGenerateTts,
  onGenerateFastTts,
  onGeneratePreviewTts,
  onSavePosition,
  onProgress,
  seekFractionRef,
  startPlaybackRef,
}: Props) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1);
  const [quality, setQuality] = useState<TtsQuality>(null);
  const saveIntervalRef = useRef<ReturnType<typeof setInterval>>(undefined);
  const pendingStartFraction = useRef<number | null>(null);
  const geminiUrlRef = useRef<string | null>(null);
  const upgradeReadyRef = useRef(false);

  useEffect(() => {
    setAudioUrl(null);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setError(null);
    setQuality(null);
    activeQualityRef.current = null;
    geminiUrlRef.current = null;
    upgradeReadyRef.current = false;
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current = null;
    }
  }, [currentLevel]);

  const savePosition = useCallback(() => {
    if (audioRef.current) {
      onSavePosition(currentLevel, audioRef.current.currentTime);
    }
  }, [currentLevel, onSavePosition]);

  useEffect(() => {
    return () => {
      if (saveIntervalRef.current) clearInterval(saveIntervalRef.current);
    };
  }, []);

  useEffect(() => {
    if (onProgress) {
      let frac = duration > 0 ? currentTime / duration : 0;
      if (activeQualityRef.current === "preview" && currentText.length > 0) {
        const PREVIEW_CHARS = 4500;
        const scale = Math.min(PREVIEW_CHARS, currentText.length) / currentText.length;
        frac *= scale;
      }
      onProgress(frac, playing, !!audioUrl, generating);
    }
  }, [currentTime, duration, playing, audioUrl, generating, onProgress, currentText]);

  const seekToFraction = useCallback((fraction: number) => {
    if (audioRef.current && duration > 0) {
      audioRef.current.currentTime = fraction * duration;
      setCurrentTime(fraction * duration);
    }
  }, [duration]);

  useEffect(() => {
    if (seekFractionRef) {
      seekFractionRef.current = seekToFraction;
    }
  }, [seekFractionRef, seekToFraction]);

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(speed);
    const next = SPEEDS[(idx + 1) % SPEEDS.length];
    setSpeed(next);
    if (audioRef.current) {
      audioRef.current.playbackRate = next;
    }
  };

  const setupAudio = useCallback((url: string, startFrac?: number | null) => {
    const audio = new Audio(url);
    audio.playbackRate = speed;
    audioRef.current = audio;
    setAudioUrl(url);

    audio.addEventListener("loadedmetadata", () => {
      setDuration(audio.duration);
      const sf = startFrac;
      if (sf !== null && sf !== undefined && audio.duration > 0) {
        audio.currentTime = sf * audio.duration;
        setCurrentTime(sf * audio.duration);
      } else if (savedPosition > 0 && savedPosition < audio.duration) {
        audio.currentTime = savedPosition;
        setCurrentTime(savedPosition);
      }
    });

    audio.addEventListener("timeupdate", () => {
      setCurrentTime(audio.currentTime);
    });

    audio.addEventListener("ended", () => {
      setPlaying(false);
      savePosition();
    });

    audio.addEventListener("error", () => {
      setError("Audio playback error");
      setPlaying(false);
    });

    return audio;
  }, [speed, savedPosition, savePosition]);

  const activeQualityRef = useRef<TtsQuality>(null);

  const upgradeAudio = useCallback((url: string, newQuality: TtsQuality) => {
    const oldAudio = audioRef.current;
    if (!oldAudio) return;

    const qualityRank = { preview: 0, fast: 1, gemini: 2 };
    const cur = activeQualityRef.current;
    if (cur && newQuality && qualityRank[newQuality] <= qualityRank[cur]) return;

    const wasPlaying = !oldAudio.paused;
    const positionFrac = oldAudio.duration > 0
      ? oldAudio.currentTime / oldAudio.duration
      : 0;

    oldAudio.pause();

    const newAudio = new Audio(url);
    newAudio.playbackRate = speed;
    audioRef.current = newAudio;
    setAudioUrl(url);
    setQuality(newQuality);
    activeQualityRef.current = newQuality;

    newAudio.addEventListener("loadedmetadata", () => {
      setDuration(newAudio.duration);
      if (positionFrac > 0 && newAudio.duration > 0) {
        newAudio.currentTime = positionFrac * newAudio.duration;
        setCurrentTime(positionFrac * newAudio.duration);
      }
      if (wasPlaying) {
        newAudio.play().then(() => setPlaying(true)).catch(console.warn);
      }
    });

    newAudio.addEventListener("timeupdate", () => {
      setCurrentTime(newAudio.currentTime);
    });

    newAudio.addEventListener("ended", () => {
      setPlaying(false);
      savePosition();
    });

    newAudio.addEventListener("error", () => {
      setError("Audio playback error");
      setPlaying(false);
    });
  }, [speed, savePosition]);

  const togglePlayPause = async () => {
    if (audioUrl && audioRef.current) {
      if (playing) {
        audioRef.current.pause();
        setPlaying(false);
        savePosition();
      } else {
        try {
          await audioRef.current.play();
          setPlaying(true);
        } catch (e) {
          console.warn("Playback blocked:", e);
        }
      }
      return;
    }
    await generateAndPlay();
  };

  const generateAndPlay = async (startFraction?: number) => {
    pendingStartFraction.current = startFraction ?? null;
    setGenerating(true);
    setError(null);
    geminiUrlRef.current = null;
    upgradeReadyRef.current = false;
    activeQualityRef.current = null;

    type TtsResult = { audioUrl: string; source: "preview" | "fast" | "gemini" };

    const previewPromise = onGeneratePreviewTts
      ? onGeneratePreviewTts(currentText, currentLevel)
          .then((r): TtsResult => ({ ...r, source: "preview" }))
      : null;

    const fastPromise = onGenerateFastTts
      ? onGenerateFastTts(currentText, currentLevel)
          .then((r): TtsResult => ({ ...r, source: "fast" }))
      : null;

    const geminiPromise = onGenerateTts(currentText, currentLevel)
      .then((r): TtsResult => ({ ...r, source: "gemini" }));

    const racers: Promise<TtsResult>[] = [
      previewPromise,
      fastPromise,
      geminiPromise,
    ].filter((p): p is Promise<TtsResult> => p !== null);

    try {
      const first = await Promise.any(racers);

      const sf = pendingStartFraction.current;
      const audio = setupAudio(first.audioUrl, sf);
      pendingStartFraction.current = null;
      setQuality(first.source);
      activeQualityRef.current = first.source;
      setGenerating(false);

      try {
        await audio.play();
        setPlaying(true);
      } catch (playErr) {
        console.warn("Autoplay blocked:", playErr);
      }

      saveIntervalRef.current = setInterval(savePosition, 10000);

      if (first.source !== "fast" && first.source !== "gemini" && fastPromise) {
        fastPromise
          .then((result) => upgradeAudio(result.audioUrl, "fast"))
          .catch((err) => console.warn("Fast TTS failed:", err));
      }

      if (first.source !== "gemini") {
        geminiPromise
          .then((result) => {
            geminiUrlRef.current = result.audioUrl;
            upgradeReadyRef.current = true;
            upgradeAudio(result.audioUrl, "gemini");
          })
          .catch((err) => console.warn("Gemini TTS failed, continuing:", err));
      }
    } catch (err) {
      setError("Failed to generate audio");
      console.error("TTS error:", err);
      setGenerating(false);
    }
  };

  const startPlayback = useCallback(async (fraction?: number) => {
    if (audioUrl && audioRef.current) {
      if (fraction !== undefined && duration > 0) {
        audioRef.current.currentTime = fraction * duration;
        setCurrentTime(fraction * duration);
      }
      if (!playing) {
        try {
          await audioRef.current.play();
          setPlaying(true);
        } catch (e) {
          console.warn("Playback blocked:", e);
        }
      }
      return;
    }
    await generateAndPlay(fraction);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioUrl, playing, duration, speed, currentText, currentLevel, onGenerateTts, onGenerateFastTts, onGeneratePreviewTts, savedPosition, savePosition]);

  useEffect(() => {
    if (startPlaybackRef) {
      startPlaybackRef.current = startPlayback;
    }
  }, [startPlaybackRef, startPlayback]);

  const skip = (seconds: number) => {
    if (!audioRef.current) return;
    audioRef.current.currentTime = Math.max(
      0,
      Math.min(audioRef.current.duration, audioRef.current.currentTime + seconds),
    );
  };

  return (
    <div className="flex items-center gap-1 sm:gap-1.5 flex-wrap">
      <button
        onClick={() => skip(-10)}
        disabled={!audioUrl}
        className="w-6 h-6 sm:w-7 sm:h-7 flex items-center justify-center rounded text-[10px] sm:text-xs font-medium
          text-(--color-muted) dark:text-(--color-dark-muted)
          hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
          disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default"
        title="Back 10s"
      >
        -10
      </button>

      <button
        onClick={togglePlayPause}
        disabled={generating}
        className="w-7 h-7 sm:w-8 sm:h-8 flex items-center justify-center rounded-full
          bg-(--color-ink) dark:bg-(--color-dark-ink)
          text-(--color-paper) dark:text-(--color-dark-paper)
          hover:opacity-80 disabled:opacity-40 transition-opacity cursor-pointer disabled:cursor-wait text-xs sm:text-sm"
        title={generating ? "Generating audio..." : playing ? "Pause" : "Play"}
      >
        {generating ? "⟳" : playing ? "⏸" : "▶"}
      </button>

      <button
        onClick={() => skip(30)}
        disabled={!audioUrl}
        className="w-6 h-6 sm:w-7 sm:h-7 flex items-center justify-center rounded text-[10px] sm:text-xs font-medium
          text-(--color-muted) dark:text-(--color-dark-muted)
          hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
          disabled:opacity-30 transition-colors cursor-pointer disabled:cursor-default"
        title="Forward 30s"
      >
        +30
      </button>

      <button
        onClick={cycleSpeed}
        className="min-w-[2rem] sm:min-w-[2.5rem] h-6 sm:h-7 flex items-center justify-center rounded text-[10px] sm:text-xs font-medium
          bg-(--color-surface-dim) dark:bg-(--color-dark-surface)
          text-(--color-muted) dark:text-(--color-dark-muted)
          hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)
          transition-colors cursor-pointer"
        title="Playback speed"
      >
        {speed}x
      </button>

      {quality === "preview" && (
        <span
          className="text-[9px] sm:text-[10px] px-1 sm:px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-400 tabular-nums"
          title="Playing quick preview — full audio loading..."
        >
          ⏩
        </span>
      )}
      {quality === "fast" && (
        <span
          className="text-[9px] sm:text-[10px] px-1 sm:px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400 tabular-nums"
          title="Playing fast audio — HD audio loading..."
        >
          ⚡
        </span>
      )}

      {audioUrl && (
        <span className="text-[10px] sm:text-xs text-(--color-muted) dark:text-(--color-dark-muted) tabular-nums">
          {formatTime(currentTime)}/{formatTime(duration)}
        </span>
      )}

      {error && (
        <span className="text-[10px] sm:text-xs text-red-500">{error}</span>
      )}
    </div>
  );
}
