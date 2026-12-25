import { useState, useRef, useEffect, useCallback } from "react";
import type { SummaryLevel } from "../types";
import { getCachedAudio, createBlobUrl, cacheAudioInBackground } from "../services/cache";
import { correctTtsDuration, fetchStreamTts } from "../services/api";
import { useOnline } from "../hooks/useOnline";

type TtsQuality = "preview" | "fast" | "full" | null;

interface Props {
  articleId: string;
  currentText: string;
  currentLevel: SummaryLevel;
  savedPosition: number;
  onGenerateTts: (level: string) => Promise<{ audioUrl: string }>;
  onGenerateFastTts?: (level: string) => Promise<{ audioUrl: string }>;
  ttsFastModel?: string;
  onSavePosition: (level: SummaryLevel, position: number) => void;
  onProgress?: (fraction: number, playing: boolean, audioLoaded: boolean, generating: boolean, audioDuration: number, quality: string | null, currentTimeSec: number) => void;
  fallbackDurationSec?: number;
  seekFractionRef?: React.MutableRefObject<((fraction: number) => void) | null>;
  startPlaybackRef?: React.MutableRefObject<((fraction?: number) => Promise<void>) | null>;
  /** Play/pause from outside the player (focus mode's floating control). */
  togglePlaybackRef?: React.MutableRefObject<(() => void) | null>;
  forceTier?: "fast" | "full" | null;
  knownAudioUrls?: { fast?: string; full?: string };
  // Public/shared view: play only pre-generated audio, never invoke
  // generation callables (the viewer is unauthenticated).
  playOnly?: boolean;
  /** Cache-key suffix for the selected full-tier voice ("--vs_abc"), or "". */
  fullKeySuffix?: string;
  /** Lock-screen / notification metadata. */
  articleTitle?: string;
  artworkUrl?: string | null;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2];

function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export default function AudioPlayer({
  articleId,
  currentText,
  currentLevel,
  savedPosition,
  onGenerateTts,
  onGenerateFastTts,
  ttsFastModel,
  onSavePosition,
  onProgress,
  seekFractionRef,
  startPlaybackRef,
  togglePlaybackRef,
  forceTier,
  knownAudioUrls,
  playOnly,
  fallbackDurationSec,
  fullKeySuffix = "",
  articleTitle,
  artworkUrl,
}: Props) {
  const online = useOnline();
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
  const activeQualityRef = useRef<TtsQuality>(null);
  const blobUrlsRef = useRef<string[]>([]);

  /**
   * Tears down the current element and revokes every blob URL we own.
   *
   * Ordering contract: `createAndSetupAudio` calls this *first*, so a blob URL
   * must only be registered in `blobUrlsRef` **after** the element that uses it
   * has been created. Registering first revokes the URL out from under the very
   * element about to play it — which surfaces as "Audio playback error".
   */
  const destroyAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute("src");
      audioRef.current.load();
      audioRef.current = null;
    }
    for (const url of blobUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    blobUrlsRef.current = [];
  }, []);

  useEffect(() => {
    destroyAudio();
    setAudioUrl(null);
    setPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setError(null);
    setQuality(null);
    activeQualityRef.current = null;
  }, [currentLevel, destroyAudio]);

  useEffect(() => {
    return () => {
      destroyAudio();
      if (saveIntervalRef.current) clearInterval(saveIntervalRef.current);
    };
  }, [destroyAudio]);

  const savePosition = useCallback(() => {
    if (audioRef.current) {
      onSavePosition(currentLevel, audioRef.current.currentTime);
    }
  }, [currentLevel, onSavePosition]);

  // Mobile browsers (esp. iOS Safari) sometimes report Infinity/NaN duration
  // for the byte-concatenated MP3s produced by voice cloning. Fall back to the
  // server-stored duration so the seek bar and progress fraction stay sane.
  const effectiveDuration =
    isFinite(duration) && duration > 0
      ? duration
      : fallbackDurationSec && fallbackDurationSec > 0
        ? fallbackDurationSec
        : 0;

  useEffect(() => {
    if (onProgress) {
      const frac = effectiveDuration > 0 ? currentTime / effectiveDuration : 0;
      onProgress(frac, playing, !!audioUrl, generating, effectiveDuration, activeQualityRef.current, currentTime);
    }
  }, [currentTime, effectiveDuration, playing, audioUrl, generating, onProgress, currentText, quality]);

  const seekToFraction = useCallback((fraction: number) => {
    const effDur = isFinite(duration) && duration > 0 ? duration : (fallbackDurationSec || 0);
    if (audioRef.current && effDur > 0) {
      audioRef.current.currentTime = fraction * effDur;
      setCurrentTime(fraction * effDur);
    }
  }, [duration, fallbackDurationSec]);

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

  const createAndSetupAudio = useCallback((url: string, startFrac?: number | null): HTMLAudioElement => {
    destroyAudio();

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
      // Correct stored duration if browser reports a significantly different value
      if (audio.duration > 0 && isFinite(audio.duration) && activeQualityRef.current) {
        const key = activeQualityRef.current === "fast"
          ? `fast-${currentLevel}` : activeQualityRef.current === "full"
          ? `full-${currentLevel}${fullKeySuffix}` : null;
        if (key && knownAudioUrls) {
          const stored = activeQualityRef.current === "fast"
            ? knownAudioUrls.fast : knownAudioUrls.full;
          if (stored) {
            correctTtsDuration(articleId, key, audio.duration).catch(() => {});
          }
        }
      }

      // Opportunistically save the streamed audio into IndexedDB so the
      // local-cache UI indicator matches user perception ("plays fast =
      // locally available"). Skip blob: URLs (already local) and only run
      // for the two cacheable tiers.
      const tier = activeQualityRef.current;
      if (
        (tier === "fast" || tier === "full") &&
        audio.duration > 0 &&
        isFinite(audio.duration) &&
        !url.startsWith("blob:")
      ) {
        cacheAudioInBackground(
          url, articleId, currentLevel, tier, audio.duration,
          tier === "full" ? fullKeySuffix : "",
        );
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
      const code = audio.error?.code;
      const isLocal = url.startsWith("blob:");
      console.error("Audio element error", {
        code, message: audio.error?.message, source: isLocal ? "blob" : url,
      });
      // MEDIA_ERR_SRC_NOT_SUPPORTED on a blob almost always means the object URL
      // died before the element got to it, not that the bytes are bad.
      setError(
        isLocal
          ? `Cached audio failed (code ${code ?? "?"})`
          : navigator.onLine ? "Audio playback error" : "Not available offline",
      );
      setPlaying(false);
    });

    return audio;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [speed, savedPosition, savePosition, destroyAudio, fullKeySuffix]);

  const switchToUrl = useCallback((url: string, newQuality: TtsQuality, preservePosition: boolean) => {
    const oldAudio = audioRef.current;
    const wasPlaying = oldAudio ? !oldAudio.paused : false;
    const positionFrac = oldAudio && oldAudio.duration > 0
      ? oldAudio.currentTime / oldAudio.duration
      : 0;

    const audio = createAndSetupAudio(url, preservePosition ? positionFrac : null);
    setQuality(newQuality);
    activeQualityRef.current = newQuality;

    if (wasPlaying && preservePosition) {
      const onMeta = () => {
        audio.removeEventListener("loadedmetadata", onMeta);
        audio.play().then(() => setPlaying(true)).catch(console.warn);
      };
      audio.addEventListener("loadedmetadata", onMeta);
    }
  }, [createAndSetupAudio]);

  useEffect(() => {
    if (!forceTier || !audioUrl) return;
    if (forceTier === activeQualityRef.current) return;

    const trySwitch = async () => {
      const cached = await getCachedAudio(
        articleId, currentLevel, forceTier,
        forceTier === "full" ? fullKeySuffix : "",
      );
      if (cached) {
        const blobUrl = createBlobUrl(cached.blob);
        switchToUrl(blobUrl, forceTier, true);
        blobUrlsRef.current.push(blobUrl);
        return;
      }

      if (!online) return;
      const known = forceTier === "fast" ? knownAudioUrls?.fast : knownAudioUrls?.full;
      if (known) {
        switchToUrl(known, forceTier, true);
      }
    };

    trySwitch();
  }, [forceTier, articleId, currentLevel, audioUrl, knownAudioUrls, switchToUrl, fullKeySuffix, online]);

  // React to a voice switch: when the stored full URL changes for the *same*
  // level (the user picked a different already-generated voice) while full audio
  // is loaded, swap the source preserving position/play state. Level changes are
  // handled elsewhere, so we ignore those here.
  const prevFullRef = useRef<{ level: string; full?: string } | null>(null);
  useEffect(() => {
    const full = knownAudioUrls?.full;
    const prev = prevFullRef.current;
    prevFullRef.current = { level: currentLevel, full };
    if (!prev || prev.level !== currentLevel) return;
    if (!full || full === prev.full) return;
    if (!audioUrl || activeQualityRef.current !== "full") return;
    switchToUrl(full, "full", true);
  }, [knownAudioUrls?.full, currentLevel, audioUrl, switchToUrl]);

  // Public/shared playback: only ever play pre-generated audio (no callables).
  const playKnownOnly = useCallback(async (fraction?: number) => {
    const url = knownAudioUrls?.full || knownAudioUrls?.fast;
    if (!url) {
      setError("Audio isn't available for this article yet.");
      return;
    }
    if (!online) {
      setError("Not available offline");
      return;
    }
    const tier: TtsQuality = knownAudioUrls?.full ? "full" : "fast";
    if (audioRef.current && audioUrl === url) {
      if (fraction !== undefined && audioRef.current.duration > 0) {
        audioRef.current.currentTime = fraction * audioRef.current.duration;
      }
      await audioRef.current.play().then(() => setPlaying(true)).catch(console.warn);
      return;
    }
    setError(null);
    const audio = createAndSetupAudio(url, fraction ?? null);
    setQuality(tier);
    activeQualityRef.current = tier;
    const onMeta = () => {
      audio.removeEventListener("loadedmetadata", onMeta);
      audio.play().then(() => setPlaying(true)).catch(console.warn);
    };
    audio.addEventListener("loadedmetadata", onMeta);
  }, [knownAudioUrls, audioUrl, createAndSetupAudio, online]);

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
    if (playOnly) {
      await playKnownOnly();
      return;
    }
    await generateAndPlay();
  };

  const isStreamingModel = ttsFastModel?.startsWith("fal/elevenlabs") && ttsFastModel.includes("turbo");

  const startStreamingPlayback = useCallback(async (startFraction?: number) => {
    destroyAudio();
    setGenerating(true);
    setError(null);
    setQuality("fast");
    activeQualityRef.current = "fast";

    const audio = new Audio();
    audio.playbackRate = speed;
    audioRef.current = audio;

    const chunks: ArrayBuffer[] = [];
    let streamDone = false;
    let blobUrl: string | null = null;

    const fullPromise = onGenerateTts(currentLevel);

    try {
      await fetchStreamTts(articleId, currentLevel, (chunk) => {
        chunks.push(new Uint8Array(chunk).buffer as ArrayBuffer);
        if (!blobUrl) {
          const blob = new Blob(chunks, { type: "audio/mpeg" });
          blobUrl = URL.createObjectURL(blob);
          blobUrlsRef.current.push(blobUrl);
          audio.src = blobUrl;
          setAudioUrl(blobUrl);
          setGenerating(false);
          audio.play().then(() => setPlaying(true)).catch(console.warn);
          saveIntervalRef.current = setInterval(savePosition, 10000);
        } else {
          URL.revokeObjectURL(blobUrl);
          const idx = blobUrlsRef.current.indexOf(blobUrl);
          if (idx >= 0) blobUrlsRef.current.splice(idx, 1);
          const blob = new Blob(chunks, { type: "audio/mpeg" });
          const pos = audio.currentTime;
          const wasPlaying = !audio.paused;
          blobUrl = URL.createObjectURL(blob);
          blobUrlsRef.current.push(blobUrl);
          audio.src = blobUrl;
          audio.currentTime = pos;
          if (wasPlaying) audio.play().catch(console.warn);
        }
      });
      streamDone = true;

      if (chunks.length > 0) {
        const finalBlob = new Blob(chunks, { type: "audio/mpeg" });
        if (blobUrl) {
          URL.revokeObjectURL(blobUrl);
          const idx = blobUrlsRef.current.indexOf(blobUrl);
          if (idx >= 0) blobUrlsRef.current.splice(idx, 1);
        }
        const finalUrl = URL.createObjectURL(finalBlob);
        blobUrlsRef.current.push(finalUrl);
        const pos = audio.currentTime;
        const wasPlaying = !audio.paused;
        audio.src = finalUrl;
        audio.currentTime = pos;
        setAudioUrl(finalUrl);
        if (wasPlaying) audio.play().catch(console.warn);
      }
    } catch (err) {
      if (!streamDone && chunks.length === 0) {
        setError("Failed to stream audio");
        console.error("Stream TTS error:", err);
        setGenerating(false);
      }
    }

    audio.addEventListener("timeupdate", () => setCurrentTime(audio.currentTime));
    audio.addEventListener("loadedmetadata", () => setDuration(audio.duration));
    audio.addEventListener("ended", () => { setPlaying(false); savePosition(); });
    audio.addEventListener("error", () => { if (!streamDone) { setError("Audio playback error"); setPlaying(false); } });

    fullPromise
      .then((result) => {
        if (activeQualityRef.current !== "full") {
          switchToUrl(result.audioUrl, "full", true);
        }
      })
      .catch((err) => console.warn("Full TTS failed:", err));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [articleId, currentLevel, speed, onGenerateTts, savePosition, destroyAudio, switchToUrl]);

  const generateAndPlay = async (startFraction?: number) => {
    pendingStartFraction.current = startFraction ?? null;
    setGenerating(true);
    setError(null);
    activeQualityRef.current = null;

    const cachedFull = await getCachedAudio(articleId, currentLevel, "full", fullKeySuffix)
      // `gemini` is the pre-voice full tier — default voice only.
      || (fullKeySuffix ? null : await getCachedAudio(articleId, currentLevel, "gemini"));
    if (cachedFull) {
      const blobUrl = createBlobUrl(cachedFull.blob);
      const sf = pendingStartFraction.current;
      pendingStartFraction.current = null;
      const audio = createAndSetupAudio(blobUrl, sf);
      blobUrlsRef.current.push(blobUrl);
      setQuality("full");
      activeQualityRef.current = "full";
      setGenerating(false);
      try {
        await audio.play();
        setPlaying(true);
      } catch (e) {
        console.warn("Playback blocked:", e);
      }
      saveIntervalRef.current = setInterval(savePosition, 10000);
      return;
    }

    const cachedFast = await getCachedAudio(articleId, currentLevel, "fast");
    if (cachedFast) {
      const blobUrl = createBlobUrl(cachedFast.blob);
      const sf = pendingStartFraction.current;
      pendingStartFraction.current = null;
      const audio = createAndSetupAudio(blobUrl, sf);
      blobUrlsRef.current.push(blobUrl);
      setQuality("fast");
      activeQualityRef.current = "fast";
      setGenerating(false);
      try {
        await audio.play();
        setPlaying(true);
      } catch (e) {
        console.warn("Playback blocked:", e);
      }
      saveIntervalRef.current = setInterval(savePosition, 10000);

      if (online) {
        onGenerateTts(currentLevel)
          .then((result) => switchToUrl(result.audioUrl, "full", true))
          .catch((err) => console.warn("Full TTS failed:", err));
      }
      return;
    }

    // Everything from here needs the network: a stored Storage URL, a
    // generation callable, or a stream. Offline, they all hang — say so.
    if (!online) {
      setError("Not available offline");
      setGenerating(false);
      return;
    }

    // A full rendition already exists in storage (the default voice, or one the
    // user selected in the voice picker). Play it directly instead of
    // regenerating — this is what makes switching to an already-generated voice
    // work without a round-trip.
    if (knownAudioUrls?.full) {
      const sf = pendingStartFraction.current;
      pendingStartFraction.current = null;
      const audio = createAndSetupAudio(knownAudioUrls.full, sf);
      setQuality("full");
      activeQualityRef.current = "full";
      setGenerating(false);
      try {
        await audio.play();
        setPlaying(true);
      } catch (e) {
        console.warn("Playback blocked:", e);
      }
      saveIntervalRef.current = setInterval(savePosition, 10000);
      return;
    }

    if (isStreamingModel) {
      await startStreamingPlayback(startFraction);
      return;
    }

    type TtsResult = { audioUrl: string; source: "fast" | "full" };

    const fastPromise = onGenerateFastTts
      ? onGenerateFastTts(currentLevel)
          .then((r): TtsResult => ({ ...r, source: "fast" }))
      : null;

    const fullPromise = onGenerateTts(currentLevel)
      .then((r): TtsResult => ({ ...r, source: "full" }));

    const racers: Promise<TtsResult>[] = [
      fastPromise,
      fullPromise,
    ].filter((p): p is Promise<TtsResult> => p !== null);

    try {
      const first = await Promise.any(racers);

      const sf = pendingStartFraction.current;
      const audio = createAndSetupAudio(first.audioUrl, sf);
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

      if (first.source !== "full") {
        fullPromise
          .then((result) => {
            if (activeQualityRef.current !== "full") {
              switchToUrl(result.audioUrl, "full", true);
            }
          })
          .catch((err) => console.warn("Full TTS failed, continuing:", err));
      }
    } catch (err) {
      setError("Failed to generate audio");
      console.error("TTS error:", err);
      setGenerating(false);
    }
  };

  const startPlayback = useCallback(async (fraction?: number) => {
    if (audioUrl && audioRef.current) {
      const effDur = isFinite(duration) && duration > 0 ? duration : (fallbackDurationSec || 0);
      if (fraction !== undefined && effDur > 0) {
        audioRef.current.currentTime = fraction * effDur;
        setCurrentTime(fraction * effDur);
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
    if (playOnly) {
      await playKnownOnly(fraction);
      return;
    }
    await generateAndPlay(fraction);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [audioUrl, playing, duration, speed, currentText, currentLevel, onGenerateTts, onGenerateFastTts, savedPosition, savePosition, articleId, playOnly, playKnownOnly, online, fullKeySuffix]);

  useEffect(() => {
    if (startPlaybackRef) {
      startPlaybackRef.current = startPlayback;
    }
  }, [startPlaybackRef, startPlayback]);

  useEffect(() => {
    if (togglePlaybackRef) togglePlaybackRef.current = () => { void togglePlayPause(); };
  });

  const skip = (seconds: number) => {
    if (!audioRef.current) return;
    audioRef.current.currentTime = Math.max(
      0,
      Math.min(audioRef.current.duration, audioRef.current.currentTime + seconds),
    );
  };

  // --- Lock-screen / notification controls (MediaSession) ----------------
  // Matters most exactly when offline: phone in a pocket, screen locked.

  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms || typeof MediaMetadata === "undefined") return;
    if (!audioUrl) { ms.metadata = null; return; }
    ms.metadata = new MediaMetadata({
      title: articleTitle || "bitsin",
      artist: "bitsin",
      album: quality === "fast" ? "fast audio" : "HD audio",
      artwork: artworkUrl
        ? [{ src: artworkUrl, sizes: "512x512", type: "image/png" }]
        : [{ src: "/icons/icon-512.png", sizes: "512x512", type: "image/png" }],
    });
  }, [audioUrl, articleTitle, artworkUrl, quality]);

  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    ms.playbackState = playing ? "playing" : audioUrl ? "paused" : "none";
  }, [playing, audioUrl]);

  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms?.setPositionState || !audioUrl || effectiveDuration <= 0) return;
    try {
      ms.setPositionState({
        duration: effectiveDuration,
        playbackRate: speed,
        position: Math.max(0, Math.min(currentTime, effectiveDuration)),
      });
    } catch {
      // Some browsers reject position updates mid-seek; not worth surfacing.
    }
  }, [currentTime, effectiveDuration, speed, audioUrl]);

  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms) return;
    const ACTIONS: MediaSessionAction[] = [
      "play", "pause", "seekbackward", "seekforward", "seekto",
    ];
    const set = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { ms.setActionHandler(action, handler); } catch { /* unsupported action */ }
    };
    set("play", () => {
      audioRef.current?.play().then(() => setPlaying(true)).catch(console.warn);
    });
    set("pause", () => {
      audioRef.current?.pause();
      setPlaying(false);
      savePosition();
    });
    set("seekbackward", (d) => skip(-(d.seekOffset || 10)));
    set("seekforward", (d) => skip(d.seekOffset || 30));
    set("seekto", (d) => {
      if (audioRef.current && d.seekTime != null) {
        audioRef.current.currentTime = d.seekTime;
        setCurrentTime(d.seekTime);
      }
    });
    return () => { for (const a of ACTIONS) set(a, null); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savePosition]);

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

      {quality === "fast" && (
        <span
          className="text-[9px] sm:text-[10px] px-1 sm:px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-400 tabular-nums"
          title="Playing fast audio — HD audio loading..."
        >
          fast
        </span>
      )}
      {quality === "full" && (
        <span
          className="text-[9px] sm:text-[10px] px-1 sm:px-1.5 py-0.5 rounded bg-green-500/20 text-green-400 tabular-nums"
          title="Playing HD audio"
        >
          HD
        </span>
      )}

      {audioUrl && (
        <span className="text-[10px] sm:text-xs text-(--color-muted) dark:text-(--color-dark-muted) tabular-nums">
          {formatTime(currentTime)}/{formatTime(effectiveDuration)}
        </span>
      )}

      {error && (
        <span className="text-[10px] sm:text-xs text-red-500">{error}</span>
      )}
    </div>
  );
}
