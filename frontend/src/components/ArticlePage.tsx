import { useState, useEffect, useCallback, useRef, useMemo, type CSSProperties } from "react";
import { useParams, Link, useNavigate } from "react-router-dom";
import {
  fetchArticle,
  summarize,
  extrapolate,
  chatWithArticle,
  generateTts,
  listVoices,
  saveTtsPosition,
  resolveTtsPosition,
  generateArticleImage,
  watchArticle,
  updateLastRead,
  clearLastRead,
  subscribeTtsSync,
  triggerTtsSync,
  getSettings,
  hasOwnAi,
  labelArticle,
  NEEDS_OWN_AI,
  generateEars,
  describeEars,
  setArticleActiveVoice,
  type WordTimestamp,
  type VoiceSkin,
  type OfferedVoice,
  type UserSettingsResponse,
} from "../services/api";
import type { Article, SummaryLevel, ChatMessage } from "../types";
import { pictureInTurn } from "../services/pictures";
import { isPicked, voiceSuffix } from "../types";
import LengthControl from "./LengthControl";
import VoicePicker, { type VoiceOption } from "./VoicePicker";
import AudioPlayer from "./AudioPlayer";
import SpeechPlayer from "./SpeechPlayer";
import { canSpeak } from "../hooks/useSpeech";
import { cleanHtml } from "../services/clean";
import { auth } from "../firebase";
import { own, useAccount } from "../box";
import { Problem, QUIET } from "./ui";
import { spokenHtml, spokenText, timesOf } from "../services/spoken";
import SyncedText from "./SyncedText";
import SyncedHtml from "./SyncedHtml";
import { ChatHistory, ChatInput } from "./ChatBox";
import CacheControls from "./CacheControls";
import {
  cacheArticleText,
  cacheSyncData,
  getCachedArticle,
  getCachedAudio,
  getCachedSync,
  type CachedArticle,
} from "../services/cache";
import { useOnline } from "../hooks/useOnline";
import { useBottomBar } from "../hooks/useBottomBar";
import { useFocusMode, setFocusMode, exitFocusFullscreen } from "../hooks/useFocusMode";
import { buildEarEyeMapping, remapTimestamps, type EarEyeMap } from "../services/earEyeMapping";

const FOOTER_COLLAPSED_KEY = "bitsin.footerCollapsed";

const focusPillBtn: CSSProperties = {
  width: "2.25rem", height: "2.25rem", display: "inline-flex", alignItems: "center", justifyContent: "center",
  borderRadius: "9999px", border: "none", background: "transparent", cursor: "pointer",
};

function domainOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "");
  } catch {
    return url;
  }
}

function fmtDate(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function fmtDateTime(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${y}${m}${day}-${h}${min}`;
}

function fmtPubDate(d: Date | undefined | null): string {
  if (!d) return "";
  return d.toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" });
}

/**
 * Rebuild a renderable Article from nothing but the on-device text cache.
 * The cloud-only fields (ttsFiles, summaries, extrapolations) come back empty,
 * which is exactly right: offline there is no cloud audio URL to offer, and
 * AudioPlayer will find the pinned blob by cache key instead.
 */
function articleFromCache(c: CachedArticle): Article {
  return {
    id: c.id,
    title: c.title,
    sourceUrl: "",
    fullText: c.fullText,
    fullHtml: c.fullHtml,
    hearText: c.hearText,
    hearHtml: c.hearHtml,
    tags: [],
    imageUrl: null,
    createdAt: new Date(c.cachedAt),
    summaries: {},
    extrapolations: { before: [], after: [] },
    ttsLastPosition: {},
  };
}

export default function ArticlePage({ publicView: signedOut = false }: { publicView?: boolean } = {}) {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const online = useOnline();
  const [article, setArticle] = useState<Article | null>(null);
  // An article that somebody else shared is read and heard, and nothing about it changed.
  const publicView = signedOut || (!!article?.userId && article.userId !== auth.currentUser?.uid);
  const account = useAccount();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // True when the page is rendering the on-device copy because the cloud doc
  // was unreachable — the cloud-only affordances are meaningless in that state.
  const [fromLocalCopy, setFromLocalCopy] = useState(false);

  const [currentLevel, setCurrentLevel] = useState<SummaryLevel>("full");
  const [loadingLevel, setLoadingLevel] = useState<SummaryLevel | null>(null);
  const [loadingExtrapolation, setLoadingExtrapolation] = useState<
    "before" | "after" | null
  >(null);
  const [prependedText, setPrependedText] = useState("");
  const [appendedText, setAppendedText] = useState("");

  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatLoading, setChatLoading] = useState(false);

  const [generatingImage, setGeneratingImage] = useState(false);
  const [imageError, setImageError] = useState(false);

  const [audioProgress, setAudioProgress] = useState(0);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [audioLoaded, setAudioLoaded] = useState(false);
  const [audioGenerating, setAudioGenerating] = useState(false);
  const [audioDuration, setAudioDuration] = useState(0);
  const [audioCurrentTime, setAudioCurrentTime] = useState(0);
  const [audioQuality, setAudioQuality] = useState<string | null>(null);
  const [selectedTier, setSelectedTier] = useState<"fast" | "full" | null>(null);
  // The voice picked in Settings; "" for the browser's own.
  const [narrator, setNarrator] = useState("");
  const [settings, setSettings] = useState<UserSettingsResponse | null>(null);
  // What went wrong the last time something was asked for, in words.
  const [problem, setProblem] = useState("");
  const failed = useCallback((err: unknown) => setProblem(err instanceof Error && err.message ? err.message : "That did not work. Try again."), []);
  const [voiceSkins, setVoiceSkins] = useState<Record<string, VoiceSkin>>({});
  const [offered, setOffered] = useState<OfferedVoice[]>([]);
  const [voiceProblem, setVoiceProblem] = useState("");
  const [localAudio, setLocalAudio] = useState(false);
  const [generatingVoices, setGeneratingVoices] = useState<Record<string, boolean>>({});
  // Ephemeral voice selection. Anonymous viewers switch locally (they can't
  // persist), owners also persist via setArticleActiveVoice (below).
  const [voiceOverride, setVoiceOverride] = useState<string | null>(null);
  // "eyes" = visual fullHtml; "ears" = cleanr-rendered hearHtml (TTS-aligned).
  const [viewMode, setViewMode] = useState<"eyes" | "ears">("eyes");
  const [earsBuilding, setEarsBuilding] = useState(false);
  const [describing, setDescribing] = useState(false);
  const bottomBar = useBottomBar();
  const [footerCollapsed, setFooterCollapsed] = useState(() => {
    try { return localStorage.getItem(FOOTER_COLLAPSED_KEY) === "1"; } catch { return false; }
  });
  const toggleFooter = useCallback(() => {
    setFooterCollapsed((prev) => {
      try { localStorage.setItem(FOOTER_COLLAPSED_KEY, prev ? "0" : "1"); } catch { /* storage unavailable */ }
      return !prev;
    });
  }, []);
  // Escape hatch to an external reader app (e.g. ElevenLabs): hand the spoken
  // text over via the OS share sheet on mobile, the clipboard on desktop.
  const [shareState, setShareState] = useState<"copied" | "failed" | null>(null);
  const earsTriggeredRef = useRef<string | null>(null);
  const prevPlayingRef = useRef(false);
  const seekRef = useRef<((fraction: number) => void) | null>(null);
  const startPlaybackRef = useRef<((fraction?: number) => Promise<void>) | null>(null);
  const togglePlaybackRef = useRef<(() => void) | null>(null);
  const focus = useFocusMode();
  // Browser fullscreen belongs to the reading view; the preference persists.
  useEffect(() => exitFocusFullscreen, []);

  const handleAudioProgress = useCallback((fraction: number, playing: boolean, loaded: boolean, gen: boolean, dur: number, qual: string | null, cur: number) => {
    setAudioProgress(fraction);
    setAudioPlaying(playing);
    setAudioLoaded(loaded);
    setAudioGenerating(gen);
    setAudioDuration(dur);
    setAudioCurrentTime(cur);
    setAudioQuality(qual);
  }, []);

  const handleTextSeek = useCallback((fraction: number) => {
    seekRef.current?.(fraction);
  }, []);

  const handleStartPlayback = useCallback((fraction: number) => {
    startPlaybackRef.current?.(fraction);
  }, []);

  const readMarkedRef = useRef(false);

  useEffect(() => {
    if (publicView) return;
    getSettings().then((s) => {
      setSettings(s);
      setNarrator(s.narrator);
      setVoiceSkins(s.voiceSkins || {});
    }).catch(() => {});
    listVoices().then(setOffered).catch(() => {});
  }, [publicView]);

  useEffect(() => {
    if (!id) return;
    readMarkedRef.current = false;
    setVoiceOverride(null);
    setProblem("");
    setLoading(true);
    // Firestore's persistent cache answers this offline for anything read
    // before — but a pinned article has to survive even that being cleared,
    // so fall back to our own text store rather than showing "not found".
    const fallbackToLocal = async (fallbackError: string) => {
      const local = await getCachedArticle(id).catch(() => null);
      if (local) {
        setArticle(articleFromCache(local));
        setFromLocalCopy(true);
      } else {
        setError(fallbackError);
      }
    };

    fetchArticle(id)
      .then(async (a) => {
        if (a) {
          setArticle(a);
          setFromLocalCopy(false);
        } else {
          await fallbackToLocal("Article not found");
        }
      })
      .catch((err) => fallbackToLocal(err.code === "permission-denied" ? "This article isn’t shared, or the link has been turned off." : err.message))
      .finally(() => setLoading(false));
  }, [id]);

  const ingestPending = article?.status === "processing" || article?.status === "failed";

  // A directly-ingested article arrives as a stub; follow it until the
  // pipeline has written the text.
  useEffect(() => {
    if (!id || article?.status !== "processing") return;
    return watchArticle(id, (next) => {
      if (next.status !== "processing") setArticle(next);
    });
  }, [id, article?.status]);

  useEffect(() => {
    if (!article || fromLocalCopy || ingestPending) return;
    cacheArticleText(article.id, {
      title: article.title,
      fullText: article.fullText,
      fullHtml: article.fullHtml,
      hearText: article.hearText,
      hearHtml: article.hearHtml,
    }).catch(() => {});
  }, [article, fromLocalCopy, ingestPending]);

  useEffect(() => {
    if (publicView || !id || !article || readMarkedRef.current || ingestPending) return;
    const WPM = 200;
    const wordCount = article.fullText.split(/\s+/).length;
    const estimatedSeconds = (wordCount / WPM) * 60;
    const threshold = Math.max(15, estimatedSeconds * 0.15) * 1000;

    const timer = setTimeout(() => {
      if (!readMarkedRef.current) {
        readMarkedRef.current = true;
        updateLastRead(id).catch(console.error);
      }
    }, threshold);

    return () => clearTimeout(timer);
  }, [id, article, ingestPending]);

  useEffect(() => {
    if (publicView || !article || !id || article.imageUrl || generatingImage || imageError || ingestPending) return;
    if (fromLocalCopy) return;
    // Offline this callable hangs until it times out, then latches imageError
    // for the rest of the session. Just don't start it.
    if (!online) return;
    // Pictures nobody asked for are drawn on a subscription only; anywhere else each one costs its reader something.
    if (!settings?.subscriptions || account.on) return;
    setGeneratingImage(true);
    pictureInTurn(id)
      .then(({ imageUrl, imageDark }) => {
        setArticle((prev) => (prev ? { ...prev, imageUrl, imageDark: imageDark ?? true } : prev));
      })
      .catch((err) => {
        console.error("Auto image generation failed:", err);
        setImageError(true);
      })
      .finally(() => setGeneratingImage(false));
  }, [article, id, generatingImage, imageError, publicView, online, fromLocalCopy, ingestPending, settings, account.on]);

  // An article that was added without any AI still wants its title and tags. They come quietly, or not at all.
  const labelledRef = useRef<string | null>(null);
  useEffect(() => {
    if (publicView || !id || !article?.unlabelled || !online || fromLocalCopy || ingestPending || labelledRef.current === id) return;
    if (own().plans && !own().ready) return;   // that would open a window nobody asked for
    labelledRef.current = id;
    labelArticle(id)
      .then((label) => setArticle((prev) => (prev?.id === id ? { ...prev, ...label, unlabelled: undefined } : prev)))
      .catch((err) => console.info("No title from the AI:", err.message));
  }, [article?.unlabelled, id, publicView, online, fromLocalCopy, ingestPending]);

  // The voice for this article: one just picked here, else the one kept with
  // the article, else the one from Settings. With none picked it is the audio
  // saved from before voices had names, and without that the browser's own.
  const askedVoice = voiceOverride ?? (article?.activeFullVoice || narrator);
  const fullKeySuffix = voiceSuffix(askedVoice);
  const savedAudio = !!(article?.ttsFiles?.[`full-${currentLevel}`] || article?.ttsFiles?.[`gemini-${currentLevel}`]
    || article?.ttsFiles?.[`fast-${currentLevel}`]);
  const activeVoice = isPicked(askedVoice) || askedVoice === "browser" ? askedVoice : savedAudio || localAudio ? "saved" : "browser";
  const fullVoiceId = activeVoice.startsWith("voice:") ? activeVoice.slice("voice:".length) : null;
  // Offline, the browser's voice stands in for audio this device doesn't hold,
  // but never in the middle of a playback that is under way.
  const [standIn, setStandIn] = useState(false);
  useEffect(() => { if (!audioPlaying) setStandIn(canSpeak && !online && !localAudio); }, [audioPlaying, online, localAudio]);
  const speaksHere = activeVoice === "browser" || standIn;

  useEffect(() => {
    let gone = false;
    setLocalAudio(false);
    if (!id) return;
    void (async () => {
      const has = !!(await getCachedAudio(id, currentLevel, "full", fullKeySuffix)
        || (fullKeySuffix ? null : await getCachedAudio(id, currentLevel, "gemini"))
        || await getCachedAudio(id, currentLevel, "fast"));
      if (!gone) setLocalAudio(has);
    })().catch(() => {});
    return () => { gone = true; };
  }, [id, currentLevel, fullKeySuffix]);

  const knownAudioUrls = useMemo(() => {
    const files = article?.ttsFiles;
    if (publicView) {
      // The viewer has no settings. Honor the article's chosen voice when set,
      // otherwise surface whatever full-level audio was pre-generated.
      let full: string | undefined;
      if (article?.activeFullVoice) {
        full = (fullKeySuffix
          ? files?.[`full-full${fullKeySuffix}`]
          : (files?.["full-full"] || files?.["gemini-full"]))?.audioUrl;
      }
      if (!full) {
        const voiceKey = files && Object.keys(files).find((k) => k.startsWith("full-full"));
        full = (voiceKey ? files?.[voiceKey] : undefined)?.audioUrl
          || files?.["gemini-full"]?.audioUrl;
      }
      return { fast: files?.["fast-full"]?.audioUrl, full };
    }
    return {
      fast: files?.[`fast-${currentLevel}`]?.audioUrl,
      full: (files?.[`full-${currentLevel}${fullKeySuffix}`]
        || (fullVoiceId ? undefined : files?.[`gemini-${currentLevel}`]))?.audioUrl,
    };
  }, [article?.ttsFiles, article?.activeFullVoice, currentLevel, fullKeySuffix, fullVoiceId, publicView]);

  // Server-stored duration for the audio currently in play, used as a fallback
  // when the browser reports a bogus (Infinity/NaN) duration for cloned-voice MP3s.
  const fallbackDurationSec = useMemo(() => {
    const files = article?.ttsFiles;
    if (!files) return 0;
    if (audioQuality === "fast") {
      const key = publicView ? "fast-full" : `fast-${currentLevel}`;
      return files[key]?.durationSec || 0;
    }
    if (publicView) {
      const voiceKey = Object.keys(files).find((k) => k.startsWith("full-full"));
      return (voiceKey ? files[voiceKey]?.durationSec : undefined)
        || files["gemini-full"]?.durationSec || 0;
    }
    return files[`full-${currentLevel}${fullKeySuffix}`]?.durationSec
      || files[`gemini-${currentLevel}`]?.durationSec || 0;
  }, [article?.ttsFiles, currentLevel, fullKeySuffix, audioQuality, publicView]);

  // Voices in the picker: the browser's own, whatever audio exists, and for the
  // owner his own voices and those Bloomwinnow offers, with what each costs here.
  const voiceOptions = useMemo<VoiceOption[]>(() => {
    const files = article?.ttsFiles || {};
    const level = publicView ? "full" : currentLevel;
    const opts: VoiceOption[] = [{ selector: "browser", label: "This browser’s voice", isDefault: publicView || !narrator }];
    const add = (o: VoiceOption) => {
      if (!opts.some((x) => x.selector !== "browser" && voiceSuffix(x.selector) === voiceSuffix(o.selector))) opts.push(o);
    };
    if (files[`full-${level}`] || files[`gemini-${level}`]) add({ selector: "saved", label: "Audio from before" });
    if (!publicView) {
      const letters = (currentLevel === "full" ? article?.earText || article?.hearText || article?.fullText : article?.summaries[currentLevel])?.length || 0;
      const about = (v?: OfferedVoice) => (v?.usdPer1kChars ? `≈$${Math.max(0.01, v.usdPer1kChars * letters / 1000).toFixed(2)}` : undefined);
      const priceOf = (id: string) => about(offered.find((v) => v.id === id));
      Object.values(voiceSkins).filter((v) => v.status === "ready" && v.provider !== "deepinfra").forEach((v) => add({
        selector: `voice:${v.id}`,
        label: `My voice: ${v.displayName}`,
        cost: v.provider === "fal_qwen3" ? priceOf("fal/qwen-3-tts/text-to-speech/1.7b")
          // Fish's free tier is tried first.
          : v.provider === "fish_audio" ? priceOf("fish/s3-pro")?.replace("≈", "free or ≈") : undefined,
        isDefault: narrator === `voice:${v.id}`,
      }));
      offered.filter((v) => v.available && !v.id.startsWith("fish/")).forEach((v) => add({
        selector: `model:${v.id}`, label: v.title, cost: about(v), isDefault: narrator === `model:${v.id}`,
      }));
    }
    // Audio made with a voice that isn't offered any more, or, for a viewer, with any.
    Object.keys(files).filter((k) => k.startsWith(`full-${level}--`)).forEach((k) => {
      const key = k.slice(`full-${level}--`.length);
      if (key.startsWith("m-")) add({ selector: `model:${key.slice(2)}`, label: key.slice(2).replace(/_/g, " ") });
      else add({ selector: `voice:${key}`, label: publicView ? "A voice of the owner’s" : voiceSkins[key]?.displayName || "An earlier voice" });
    });
    return opts;
  }, [publicView, article, currentLevel, voiceSkins, narrator, offered]);

  const handleSelectVoice = useCallback((selector: string) => {
    setVoiceOverride(selector);
    setVoiceProblem("");
    setSelectedTier("full");
    if (!publicView && id) {
      setArticleActiveVoice(id, selector).catch((err) =>
        console.warn("Set active voice failed:", err));
      setArticle((a) => (a ? { ...a, activeFullVoice: selector } : a));
    }
  }, [publicView, id]);

  // Generate a specific voice's full audio (+ its sync, produced inline by the
  // backend) without changing the user's global default. Owner-only.
  const handleGenerateVoice = useCallback((selector: string) => {
    if (publicView || !id) return;
    setVoiceProblem("");
    setGeneratingVoices((g) => ({ ...g, [selector]: true }));
    generateTts(id, currentLevel, { voice: selector })
      .then((res) => {
        if (res.key) {
          setArticle((a) => (a
            ? {
                ...a,
                ttsFiles: {
                  ...(a.ttsFiles || {}),
                  [res.key!]: {
                    audioUrl: res.audioUrl,
                    durationSec: res.durationSec ?? 0,
                    sizeBytes: a.ttsFiles?.[res.key!]?.sizeBytes ?? 0,
                    createdAt: new Date(),
                  },
                },
              }
            : a));
        }
        // Auto-select what we just generated so the user can play it immediately.
        handleSelectVoice(selector);
      })
      .catch((err) => {
        console.warn("Voice generation failed:", err);
        setVoiceProblem(err instanceof Error ? err.message : "The audio could not be made.");
      })
      .finally(() => setGeneratingVoices((g) => {
        const next = { ...g };
        delete next[selector];
        return next;
      }));
  }, [publicView, id, currentLevel, handleSelectVoice]);

  const syncTriggeredRef = useRef<string | null>(null);
  const fullSyncDocHasDataRef = useRef(false);
  // Whether the *cloud* sync doc exists, as opposed to whether timings happen
  // to be loaded for the tier that's playing. CacheControls' ☁ needs the former.
  const [cloudSyncPresent, setCloudSyncPresent] = useState(false);
  const [fullWordTimestamps, setFullWordTimestamps] = useState<WordTimestamp[] | null>(null);
  const [fastWordTimestamps, setFastWordTimestamps] = useState<WordTimestamp[] | null>(null);

  // "Ready to play at the highest quality, instantly": full-tier audio is
  // cached AND the word-timestamp sync doc exists, so highlighting tracks
  // exactly from the first press without any on-demand generation.
  const playReady = speaksHere || !!knownAudioUrls.full
    && !!(fullWordTimestamps && fullWordTimestamps.length > 0);

  useEffect(() => {
    if (!id) return;
    setFullWordTimestamps(null);
    fullSyncDocHasDataRef.current = false;
    setCloudSyncPresent(false);
    let cancelled = false;

    // Our own IndexedDB mirror is the offline source of truth for timings:
    // Firestore's cache GC is opaque and a cache clear wipes it, but without
    // timings there's no word-level highlighting at all.
    const useLocal = () => {
      getCachedSync(id, currentLevel, fullKeySuffix)
        .then((local) => {
          if (cancelled || fullSyncDocHasDataRef.current) return;
          const ts = local?.wordTimestamps as WordTimestamp[] | undefined;
          setFullWordTimestamps(ts && ts.length > 0 ? ts : null);
        })
        .catch(() => {});
    };
    useLocal();

    // Subscribe to the active voice's sync doc (suffix "" = default voice).
    const unsub = subscribeTtsSync(id, currentLevel, (data) => {
      if (data?.wordTimestamps) {
        fullSyncDocHasDataRef.current = true;
        setCloudSyncPresent(true);
        setFullWordTimestamps(data.wordTimestamps);
        cacheSyncData(id, currentLevel, data, fullKeySuffix).catch(() => {});
      } else {
        fullSyncDocHasDataRef.current = false;
        setCloudSyncPresent(false);
        useLocal();
      }
    }, fullKeySuffix);
    return () => { cancelled = true; unsub(); };
  }, [id, currentLevel, fullKeySuffix]);

  useEffect(() => {
    if (!id) return;
    setFastWordTimestamps(null);
    let cancelled = false;
    const fastLevel = `fast-${currentLevel}`;

    const unsub = subscribeTtsSync(id, fastLevel, (data) => {
      if (data?.wordTimestamps) {
        setFastWordTimestamps(data.wordTimestamps);
        cacheSyncData(id, fastLevel, data).catch(() => {});
      } else {
        getCachedSync(id, fastLevel)
          .then((local) => {
            if (cancelled) return;
            const ts = local?.wordTimestamps as WordTimestamp[] | undefined;
            setFastWordTimestamps(ts && ts.length > 0 ? ts : null);
          })
          .catch(() => {});
      }
    });
    return () => { cancelled = true; unsub(); };
  }, [id, currentLevel]);

  useEffect(() => {
    if (publicView || !settings?.timings || !online || !id || audioQuality !== "full" || fullSyncDocHasDataRef.current) return;
    // Key the one-shot retry by voice too, so switching to a voice whose sync is
    // missing (e.g. the STT step failed — it's non-fatal) re-attempts once.
    const triggerKey = `${id}/${currentLevel}/${fullKeySuffix}`;
    if (syncTriggeredRef.current === triggerKey) return;
    syncTriggeredRef.current = triggerKey;
    triggerTtsSync(id, currentLevel, fullKeySuffix).catch((err) =>
      console.warn("Sync trigger failed:", err),
    );
  }, [id, currentLevel, audioQuality, fullKeySuffix, publicView, online, settings?.timings]);

  const seeHtml = useMemo(() => {
    if (!article?.fullHtml) return "";
    return cleanHtml(article.fullHtml, !publicView).replace(/^\s*<h[12][^>]*>[\s\S]*?<\/h[12]>\s*/i, "");
  }, [article?.fullHtml, publicView]);

  const hearHtml = useMemo(() => {
    if (!article?.hearHtml) return "";
    return cleanHtml(article.hearHtml, !publicView).replace(/^\s*<h[12][^>]*>[\s\S]*?<\/h[12]>\s*/i, "");
  }, [article?.hearHtml, publicView]);

  // Ears view is available at full length whenever we have a hear rendering.
  const earsAvailable = currentLevel === "full" && !!hearHtml;
  // The cleanr ears artifact can be (re)built when a spine exists but isn't ready.
  const earsBuildable = !!article?.spineReady && article?.earsStatus !== "ready"
    && article?.earsStatus !== "unavailable";

  // `asked`: somebody pressed the button, so they are told when it didn't work.
  const triggerEarsBuild = useCallback((asked = false) => {
    if (!id || (earsTriggeredRef.current === id && !asked)) return;
    earsTriggeredRef.current = id;
    setEarsBuilding(true);
    if (asked) setProblem("");
    generateEars(id)
      .then((res) => {
        if (res.built) return fetchArticle(id).then((a) => { if (a) setArticle(a); });
      })
      .catch((err) => { console.warn("generateEars failed:", err); if (asked) failed(err); })
      .finally(() => setEarsBuilding(false));
  }, [id, failed]);

  const handleDescribe = useCallback(() => {
    if (!id || describing) return;
    setDescribing(true);
    setProblem("");
    hasOwnAi()
      .then((can) => { if (!can) throw new Error(NEEDS_OWN_AI); return describeEars(id); })
      .then(() => fetchArticle(id).then((a) => { if (a) { setArticle(a); setViewMode("ears"); } }))
      .catch(failed)
      .finally(() => setDescribing(false));
  }, [id, describing, failed]);

  const handleShareText = useCallback(async () => {
    if (!article) return;
    // Same precedence as narration, so what the external reader speaks is what
    // bitsin would have spoken.
    const text = article.earText || article.hearText || article.fullText || "";
    if (!text) return;
    const payload = `${article.title}\n\n${text}`;
    // Mobile: the share sheet lands the text directly in the reader app.
    // Desktop has no useful share targets, so go straight to the clipboard.
    const coarse = typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches;
    if (coarse && navigator.share) {
      try {
        await navigator.share({ title: article.title, text: payload });
        return;
      } catch (err) {
        if ((err as DOMException)?.name === "AbortError") return; // user closed the sheet
        // fall through to clipboard
      }
    }
    try {
      await navigator.clipboard.writeText(payload);
      setShareState("copied");
    } catch {
      setShareState("failed");
    }
    setTimeout(() => setShareState(null), 2500);
  }, [article]);

  // Reset the view when navigating to a new article.
  useEffect(() => {
    setViewMode("eyes");
    earsTriggeredRef.current = null;
    prevPlayingRef.current = false;
  }, [id]);

  // Play swaps eyes -> ears; if the cleanr artifact isn't built yet, kick it off.
  useEffect(() => {
    const started = audioPlaying && !prevPlayingRef.current;
    prevPlayingRef.current = audioPlaying;
    if (!started || currentLevel !== "full") return;
    if (earsAvailable) {
      setViewMode("ears");
    } else if (earsBuildable && !publicView && !speaksHere) {
      // Not under the browser's voice: new text would stop it in mid-sentence.
      triggerEarsBuild();
    }
  }, [audioPlaying, currentLevel, earsAvailable, earsBuildable, triggerEarsBuild, publicView, speaksHere]);

  const currentText = useCallback((): string => {
    if (!article) return "";
    const baseText =
      currentLevel === "full"
        ? (article.hearText || article.fullText)
        : article.summaries[currentLevel] || article.fullText;
    const parts = [prependedText, baseText, appendedText].filter(Boolean);
    return parts.join("\n\n---\n\n");
  }, [article, currentLevel, prependedText, appendedText]);

  // Text that matches what's actually displayed — used by AudioPlayer
  // for display purposes (e.g. character count).
  const ttsText = useMemo(() => {
    if (currentLevel === "full" && seeHtml) {
      const div = document.createElement("div");
      div.innerHTML = seeHtml;
      return div.textContent || currentText();
    }
    return currentText();
  }, [currentLevel, seeHtml, currentText]);

  // What the browser's own voice reads: the text made for listening, else the
  // article as it is drawn.
  const spoken = useMemo(() => {
    if (!speaksHere) return null;
    if (currentLevel !== "full") return spokenText(currentText());
    if (article?.earText) return spokenText(article.earText);
    const html = hearHtml || seeHtml;
    return html ? spokenHtml(html) : spokenText(currentText());
  }, [speaksHere, currentLevel, currentText, article?.earText, hearHtml, seeHtml]);

  const wordTimestamps = useMemo(
    () => (spoken ? timesOf(spoken) : audioQuality === "full" ? fullWordTimestamps : audioQuality === "fast" ? fastWordTimestamps : null),
    [spoken, audioQuality, fullWordTimestamps, fastWordTimestamps],
  );

  // Build ear→eye mapping when we have earText and compute the
  // eye-space version of word timestamps for visual highlighting.
  const eyeText = useMemo(() => {
    if (currentLevel === "full" && seeHtml) {
      const div = document.createElement("div");
      div.innerHTML = seeHtml;
      return div.textContent || "";
    }
    return currentText();
  }, [currentLevel, seeHtml, currentText]);

  const earsDomText = useMemo(() => {
    if (!hearHtml) return "";
    const div = document.createElement("div");
    div.innerHTML = hearHtml;
    return div.textContent || "";
  }, [hearHtml]);

  const earEyeMap = useMemo<EarEyeMap[]>(() => {
    if (currentLevel !== "full") return [];
    // Without earText the browser's voice reads what the ears view draws.
    const ear = article?.earText || (speaksHere ? earsDomText : "");
    if (!ear || !eyeText) return [];
    return buildEarEyeMapping(ear, eyeText);
  }, [article?.earText, eyeText, currentLevel, speaksHere, earsDomText]);

  const remappedTimestamps = useMemo(() => {
    if (!wordTimestamps || wordTimestamps.length === 0) return wordTimestamps;
    if (earEyeMap.length === 0) return wordTimestamps;
    return remapTimestamps(wordTimestamps, earEyeMap);
  }, [wordTimestamps, earEyeMap]);

  // Ears path: timestamps already live in earText space, and hearHtml renders
  // that same text — so this is a near-identity map that only absorbs
  // whitespace drift (e.g. paragraph joins) between earText and the rendered
  // DOM text. No fuzzy ear->eye remap here.
  const earsTimestamps = useMemo(() => {
    if (!wordTimestamps || wordTimestamps.length === 0) return wordTimestamps;
    const ear = article?.earText;
    if (!ear || !earsDomText) return wordTimestamps;
    const map = buildEarEyeMapping(ear, earsDomText);
    if (map.length === 0) return wordTimestamps;
    return remapTimestamps(wordTimestamps, map);
  }, [wordTimestamps, article?.earText, earsDomText]);

  const handleLevelChange = async (level: SummaryLevel) => {
    if (!article || !id) return;
    setCurrentLevel(level);
    setPrependedText("");
    setAppendedText("");

    if (level === "full" || article.summaries[level]) return;

    setLoadingLevel(level);
    setProblem("");
    try {
      const text = await summarize(id, level);
      setArticle((prev) =>
        prev
          ? { ...prev, summaries: { ...prev.summaries, [level]: text } }
          : prev,
      );
    } catch (err) {
      failed(err);
      setCurrentLevel("full");
    } finally {
      setLoadingLevel(null);
    }
  };

  const handleExtrapolate = async (direction: "before" | "after") => {
    if (!article || !id) return;
    setLoadingExtrapolation(direction);
    setProblem("");
    try {
      const text = await extrapolate(id, direction);
      if (direction === "before") {
        setPrependedText((prev) =>
          prev ? text + "\n\n---\n\n" + prev : text,
        );
        setArticle((prev) =>
          prev
            ? {
                ...prev,
                extrapolations: {
                  ...prev.extrapolations,
                  before: [...prev.extrapolations.before, text],
                },
              }
            : prev,
        );
      } else {
        setAppendedText((prev) =>
          prev ? prev + "\n\n---\n\n" + text : text,
        );
        setArticle((prev) =>
          prev
            ? {
                ...prev,
                extrapolations: {
                  ...prev.extrapolations,
                  after: [...prev.extrapolations.after, text],
                },
              }
            : prev,
        );
      }
    } catch (err) {
      failed(err);
    } finally {
      setLoadingExtrapolation(null);
    }
  };

  const handleChat = async (message: string) => {
    if (!article || !id) return;
    const newMessages: ChatMessage[] = [
      ...chatMessages,
      { role: "user", content: message },
    ];
    setChatMessages(newMessages);
    setChatLoading(true);
    try {
      const response = await chatWithArticle(id, newMessages, currentText(), currentLevel);
      setChatMessages([
        ...newMessages,
        { role: "assistant", content: response },
      ]);
    } catch (err) {
      setChatMessages([
        ...newMessages,
        {
          role: "assistant",
          content: err instanceof Error && err.message ? err.message : "That did not work. Try again.",
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const handleGenerateTts = async (level: string) => {
    if (!id) throw new Error("No article ID");
    return generateTts(id, level, { voice: activeVoice });
  };


  const handleSaveTtsPosition = useCallback(
    (level: SummaryLevel, position: number) => {
      if (!id) return;
      saveTtsPosition(id, level, position).catch(console.error);
    },
    [id],
  );

  const handleGenerateImage = async () => {
    if (!id || !article) return;
    setProblem("");
    if (!await hasOwnAi()) { setProblem(NEEDS_OWN_AI); return; }
    setGeneratingImage(true);
    setImageError(false);
    try {
      const { imageUrl, imageDark } = await generateArticleImage(id);
      setArticle((prev) => (prev ? { ...prev, imageUrl, imageDark: imageDark ?? true } : prev));
    } catch (err) {
      failed(err);
      setImageError(true);
    } finally {
      setGeneratingImage(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-3xl mx-auto px-4 py-12">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
          Loading article...
        </div>
      </div>
    );
  }

  if (error || !article) {
    if (publicView) {
      return (
        <div className="max-w-3xl mx-auto px-4 py-16 text-center">
          <h1 className="font-sans font-bold text-2xl mb-2 text-(--color-ink) dark:text-(--color-dark-ink)">bitsin</h1>
          <p className="text-(--color-muted) dark:text-(--color-dark-muted) text-sm">
            This article isn’t shared, or the link has been turned off.
          </p>
        </div>
      );
    }
    return (
      <div className="max-w-3xl mx-auto px-4 py-12">
        <p className="text-red-500 mb-4">{error || "Article not found"}</p>
        <Link
          to="/"
          className="text-(--color-accent) dark:text-(--color-dark-accent) text-sm"
        >
          &larr; Back to articles
        </Link>
      </div>
    );
  }

  if (ingestPending) {
    const failed = article.status === "failed";
    return (
      <div className="max-w-3xl mx-auto px-4 py-12">
        <h1 className="font-sans font-bold text-2xl mb-2 text-(--color-ink) dark:text-(--color-dark-ink)">
          {article.title}
        </h1>
        {article.sourceUrl && (
          <p className="text-(--color-muted) dark:text-(--color-dark-muted) text-sm mb-6">
            source:{" "}
            <a href={article.sourceUrl} target="_blank" rel="noopener noreferrer" className="underline">
              {domainOf(article.sourceUrl)}
            </a>
          </p>
        )}
        {failed ? (
          <p className="text-red-500 mb-4">
            Processing failed{article.ingestError ? `: ${article.ingestError}` : "."}
          </p>
        ) : (
          <p className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted) mb-4">
            Processing… usually a minute or two. This page fills in by itself.
          </p>
        )}
        <Link to="/" className="text-(--color-accent) dark:text-(--color-dark-accent) text-sm">
          &larr; Back to articles
        </Link>
      </div>
    );
  }

  const displayText = currentText();

  return (
    <>
      <main data-private style={{ maxWidth: "48rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", paddingBottom: "1rem", overflowX: "hidden" }}>
        {/* Hero Image */}
        {article.imageUrl ? (
          <div
            className="hero-img"
            style={{ marginTop: "1rem", borderRadius: "0.5rem", overflow: "hidden", aspectRatio: "2 / 1" }}
          >
            <img
              src={article.imageUrl}
              alt={article.title}
              className={article.imageDark ? "ai-img-invert" : "ai-img-invert-light"}
              style={{ width: "100%", height: "100%", objectFit: "contain" }}
            />
          </div>
        ) : generatingImage ? (
          <div
            className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface) animate-pulse"
            style={{ marginTop: "1rem", borderRadius: "0.5rem", overflow: "hidden", aspectRatio: "2 / 1", display: "flex", alignItems: "center", justifyContent: "center" }}
          >
            <span className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.75rem" }}>
              Generating image...
            </span>
          </div>
        ) : !publicView && !fromLocalCopy && settings ? (
          <div style={{ marginTop: "1rem", textAlign: "right" }}>
            <button type="button" onClick={handleGenerateImage} disabled={!online} className={QUIET}>Draw a picture</button>
          </div>
        ) : null}

        {/* Title */}
        <h1
          data-story="reader"
          className="font-sans font-bold article-title"
          style={{ marginTop: "1rem", marginBottom: "0.5rem", lineHeight: 1.3 }}
        >
          {article.title}
          <span
            title={playReady
              ? "Ready: hit play for full-quality TTS with synced highlighting, instantly"
              : "Not fully pre-processed yet — full audio and/or highlight sync still generating"}
            style={{
              display: "inline-block",
              width: "0.5rem",
              height: "0.5rem",
              borderRadius: "9999px",
              marginLeft: "0.5rem",
              verticalAlign: "middle",
              backgroundColor: playReady ? "#22c55e" : "transparent",
              border: playReady ? "none" : "1px solid rgba(128,128,128,0.4)",
              boxShadow: playReady ? "0 0 4px rgba(34,197,94,0.7)" : "none",
            }}
          />
        </h1>

        {/* Source URLs (hidden from public shared view) */}
        {!publicView && (article.sourceUrl || article.driveUrl) && (
          <div
            className="text-(--color-muted) dark:text-(--color-dark-muted)"
            style={{ marginTop: "0.375rem", marginBottom: "0.25rem", fontSize: "0.7rem", display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "baseline" }}
          >
            {article.sourceUrl && (
              <span>
                source:{" "}
                <a
                  href={article.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors"
                  style={{ textDecoration: "underline", textUnderlineOffset: "2px" }}
                >
                  {domainOf(article.sourceUrl)}
                </a>
              </span>
            )}
            {article.driveUrl && (
              <span style={{ opacity: 0.6 }}>
                pdf:{" "}
                <a
                  href={article.driveUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors"
                  style={{ textDecoration: "underline", textUnderlineOffset: "2px" }}
                >
                  {domainOf(article.driveUrl)}
                </a>
              </span>
            )}
          </div>
        )}

        {/* Timestamps + owner tooling (hidden from public shared view) */}
        {!publicView && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
          style={{ marginTop: "0.25rem", marginBottom: "0.75rem", fontSize: "0.65rem", letterSpacing: "0.025em", display: "flex", alignItems: "center", gap: "0.375rem", flexWrap: "wrap" }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem" }}>
            <input
              type="checkbox"
              checked={!!article.lastReadAt}
              onChange={(e) => {
                const checked = e.target.checked;
                if (checked) {
                  updateLastRead(article.id).then(() =>
                    setArticle((prev) => prev ? { ...prev, lastReadAt: new Date() } : prev)
                  ).catch(console.error);
                } else {
                  readMarkedRef.current = false;
                  clearLastRead(article.id).then(() =>
                    setArticle((prev) => prev ? { ...prev, lastReadAt: undefined } : prev)
                  ).catch(console.error);
                }
              }}
              style={{ width: "0.65rem", height: "0.65rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
            />
            lastread {fmtDateTime(article.lastReadAt)}
          </span>
          {article.publishedAt && (
            <>
              <span style={{ opacity: 0.4 }}>|</span>
              <span>published {fmtDate(article.publishedAt)}</span>
            </>
          )}
          <span style={{ opacity: 0.4 }}>|</span>
          <span>uploaded {fmtDateTime(article.uploadedAt)}</span>
          {fromLocalCopy && (
            <>
              <span style={{ opacity: 0.4 }}>|</span>
              <span title="Rendering the copy stored on this device — the cloud document wasn't reachable">
                ▣ on-device copy
              </span>
            </>
          )}
          <span style={{ opacity: 0.4 }}>|</span>
          <CacheControls
            articleId={article.id}
            level={currentLevel}
            articleTitle={article.title}
            fullText={article.fullText}
            fullHtml={article.fullHtml}
            hearText={article.hearText}
            hearHtml={article.hearHtml}
            pdfWordCount={article.pdfWordCount}
            eyesSource={article.eyesSource}
            processedAt={article.processedAt}
            ttsFiles={article.ttsFiles}
            selectedTier={selectedTier}
            onSelectTier={setSelectedTier}
            hasSyncData={cloudSyncPresent}
            fullKeySuffix={fullKeySuffix}
            voice={isPicked(activeVoice) ? activeVoice : ""}
            onHtmlPdfRegenerateStart={() => navigate("/")}
          />
          {fullVoiceId && (
            <>
              <span style={{ opacity: 0.4 }}>|</span>
              <span title="Full audio uses your custom AI-cloned voice" style={{ fontStyle: "italic" }}>
                AI-generated voice
              </span>
            </>
          )}
        </div>
        )}

        {/* Article Content */}
        {loadingLevel ? (
          <article className="article-prose" style={{ marginTop: "1rem" }}>
            <div className="py-12 text-center">
              <div className="inline-block animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
                Generating summary...
              </div>
            </div>
          </article>
        ) : currentLevel === "full" && viewMode === "ears" && hearHtml ? (
          <div style={{ marginTop: "1rem" }}>
            <SyncedHtml
              html={hearHtml}
              progress={audioProgress}
              isPlaying={audioPlaying}
              audioLoaded={audioLoaded}
              generating={audioGenerating}
              onSeek={handleTextSeek}
              onStartPlayback={handleStartPlayback}
              wordTimestamps={earsTimestamps}
              audioDuration={audioDuration}
              currentTimeSec={audioCurrentTime}
            />
          </div>
        ) : currentLevel === "full" && seeHtml ? (
          <div style={{ marginTop: "1rem" }}>
            <SyncedHtml
              html={seeHtml}
              progress={audioProgress}
              isPlaying={audioPlaying}
              audioLoaded={audioLoaded}
              generating={audioGenerating}
              onSeek={handleTextSeek}
              onStartPlayback={handleStartPlayback}
              wordTimestamps={remappedTimestamps}
              audioDuration={audioDuration}
              currentTimeSec={audioCurrentTime}
            />
          </div>
        ) : (
          <div style={{ marginTop: "1rem" }}>
            <SyncedText
              text={displayText}
              progress={audioProgress}
              isPlaying={audioPlaying}
              audioLoaded={audioLoaded}
              generating={audioGenerating}
              onSeek={handleTextSeek}
              onStartPlayback={handleStartPlayback}
              wordTimestamps={remappedTimestamps}
              audioDuration={audioDuration}
              currentTimeSec={audioCurrentTime}
            />
          </div>
        )}

        {/* Tags */}
        {article.tags.length > 0 && (
          <div
            className="border-t border-(--color-border) dark:border-(--color-dark-border)"
            style={{ display: "flex", gap: "0.375rem", flexWrap: "wrap", marginTop: "1.5rem", paddingTop: "0.75rem" }}
          >
            {article.tags.map((tag) => (
              <span
                key={tag}
                className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) text-(--color-muted) dark:text-(--color-dark-muted)"
                style={{ fontSize: "0.625rem", padding: "0.125rem 0.5rem", borderRadius: "9999px" }}
              >
                {tag}
              </span>
            ))}
          </div>
        )}

        {/* Chat History (inline in reading flow) */}
        {(chatMessages.length > 0 || chatLoading) && (
          <div
            className="border-t border-(--color-border) dark:border-(--color-dark-border)"
            style={{ marginTop: "1.5rem", paddingTop: "0.75rem" }}
          >
            <ChatHistory messages={chatMessages} loading={chatLoading} />
          </div>
        )}

        {/* Back link (owner only) */}
        {!publicView && (
          <div
            className="border-t border-(--color-border) dark:border-(--color-dark-border)"
            style={{ marginTop: "1.5rem", paddingTop: "0.75rem" }}
          >
            <Link
              to="/"
              className="text-(--color-accent) dark:text-(--color-dark-accent) hover:underline"
              style={{ fontSize: "0.8rem" }}
            >
              &larr; Back to reading list
            </Link>
          </div>
        )}
      </main>

      {/* Fixed Footer */}
      <footer
        ref={bottomBar}
        data-public
        className="bg-(--color-paper)/95 dark:bg-(--color-dark-paper)/95 border-t border-(--color-border) dark:border-(--color-dark-border)"
        style={{
          position: "fixed",
          bottom: "var(--wikiware-room, 0px)",
          left: 0,
          right: 0,
          zIndex: 50,
          display: focus ? "none" : undefined,
          backdropFilter: "blur(12px)",
          WebkitBackdropFilter: "blur(12px)",
        }}
      >
        <div style={{ maxWidth: "48rem", marginLeft: "auto", marginRight: "auto", paddingLeft: "0.75rem", paddingRight: "0.75rem", paddingTop: "0.5rem", paddingBottom: "0.5rem", display: "flex", flexDirection: "column", gap: "0.375rem" }}>
          {problem && (
            <div data-private style={{ display: "flex", gap: "0.75rem", alignItems: "baseline" }}>
              <Problem>{problem}</Problem>
              {problem === NEEDS_OWN_AI && <Link to="/settings" className="text-sm underline underline-offset-2">Settings</Link>}
              <button type="button" onClick={() => setProblem("")} aria-label="Close" className="ml-auto cursor-pointer">×</button>
            </div>
          )}
          {/* Row 1: Length + Audio controls — one line on desktop, wraps on mobile */}
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "0.5rem" }}>
            <button
              type="button"
              onClick={toggleFooter}
              aria-expanded={!footerCollapsed}
              aria-label={footerCollapsed ? "Show controls" : "Hide controls"}
              title={footerCollapsed ? "Show controls" : "Hide controls"}
              style={{
                width: "1.75rem", height: "1.75rem", display: "inline-flex", alignItems: "center", justifyContent: "center",
                borderRadius: "9999px", border: "1px solid var(--color-border)", background: "transparent",
                color: "var(--color-muted)", cursor: "pointer", flexShrink: 0,
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
                style={{ transform: footerCollapsed ? "rotate(180deg)" : undefined }}>
                <polyline points="6 9 12 15 18 9" />
              </svg>
            </button>
            {!footerCollapsed && !publicView && (
              <LengthControl
                currentLevel={currentLevel}
                onLevelChange={handleLevelChange}
                onExtrapolate={handleExtrapolate}
                loadingLevel={loadingLevel}
                loadingExtrapolation={loadingExtrapolation}
              />
            )}
            {!footerCollapsed && currentLevel === "full" && (earsAvailable || ((earsBuildable || earsBuilding) && !publicView)) && (
              <div
                title="Eyes: visual reading view. Ears: TTS-aligned spoken view (cleanr)."
                style={{ display: "inline-flex", alignItems: "center", gap: "0.125rem", border: "1px solid var(--color-border)", borderRadius: "9999px", padding: "0.0625rem", fontSize: "0.7rem" }}
              >
                <button
                  type="button"
                  onClick={() => setViewMode("eyes")}
                  style={{
                    padding: "0.125rem 0.5rem", borderRadius: "9999px", cursor: "pointer", border: "none",
                    background: viewMode === "eyes" ? "var(--color-accent)" : "transparent",
                    color: viewMode === "eyes" ? "white" : "var(--color-muted)",
                  }}
                >
                  eyes
                </button>
                <button
                  type="button"
                  disabled={earsBuilding || (!earsAvailable && !earsBuildable)}
                  onClick={() => {
                    if (earsAvailable) setViewMode("ears");
                    else if (earsBuildable) triggerEarsBuild(true);
                  }}
                  style={{
                    padding: "0.125rem 0.5rem", borderRadius: "9999px",
                    cursor: earsBuilding ? "wait" : "pointer", border: "none",
                    background: viewMode === "ears" ? "var(--color-accent)" : "transparent",
                    color: viewMode === "ears" ? "white" : "var(--color-muted)",
                    opacity: earsBuilding ? 0.6 : 1,
                  }}
                >
                  {earsBuilding ? "ears…" : "ears"}
                </button>
              </div>
            )}
            {!footerCollapsed && !publicView && currentLevel === "full" && earsAvailable && !!article.cleanrNonlang?.length && (
              <button
                type="button"
                disabled={describing}
                onClick={handleDescribe}
                title={article.earsDescribed
                  ? "Figures/tables are described in the ears view. Click to regenerate."
                  : "Convert figures & tables into spoken descriptions in the ears view (non-default)."}
                style={{
                  fontSize: "0.7rem", padding: "0.125rem 0.5rem", borderRadius: "9999px",
                  cursor: describing ? "wait" : "pointer",
                  border: "1px solid var(--color-border)",
                  background: article.earsDescribed ? "var(--color-accent)" : "transparent",
                  color: article.earsDescribed ? "white" : "var(--color-muted)",
                  opacity: describing ? 0.6 : 1,
                }}
              >
                {describing ? "describing…" : article.earsDescribed ? "described" : "describe figures"}
              </button>
            )}
            {!footerCollapsed && currentLevel === "full" && !!(article.earText || article.hearText || article.fullText) && (
              <button
                type="button"
                onClick={handleShareText}
                title="Share or copy the spoken text for an external reader app (e.g. ElevenLabs)"
                style={{
                  fontSize: "0.7rem", padding: "0.125rem 0.5rem", borderRadius: "9999px",
                  cursor: "pointer", border: "1px solid var(--color-border)",
                  background: shareState === "copied" ? "var(--color-accent)" : "transparent",
                  color: shareState === "copied" ? "white" : "var(--color-muted)",
                }}
              >
                {shareState === "copied" ? "copied ✓" : shareState === "failed" ? "copy failed" : "share text"}
              </button>
            )}
            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "0.375rem" }}>
              {!footerCollapsed && (
                <VoicePicker
                  level={currentLevel}
                  ttsFiles={article.ttsFiles}
                  voices={voiceOptions}
                  activeVoice={activeVoice}
                  publicView={publicView}
                  generatingVoices={generatingVoices}
                  onSelect={handleSelectVoice}
                  onGenerate={publicView ? undefined : handleGenerateVoice}
                  activeNeedsSync={!publicView && !!settings?.timings && !speaksHere && !!knownAudioUrls.full && !(fullWordTimestamps && fullWordTimestamps.length > 0)}
                  problem={voiceProblem}
                  onRetrySync={publicView || !id ? undefined : () => {
                    syncTriggeredRef.current = null;
                    triggerTtsSync(id, currentLevel, fullKeySuffix).catch((err) =>
                      console.warn("Sync retry failed:", err));
                  }}
                />
              )}
              {spoken ? (
                <SpeechPlayer
                  textKey={`${article.id}:${currentLevel}`}
                  spoken={spoken}
                  onProgress={handleAudioProgress}
                  seekFractionRef={seekRef}
                  startPlaybackRef={startPlaybackRef}
                  togglePlaybackRef={togglePlaybackRef}
                />
              ) : (
                <AudioPlayer
                  articleId={article.id}
                  currentText={ttsText}
                  currentLevel={currentLevel}
                  savedPosition={publicView ? 0 : resolveTtsPosition(article, currentLevel)}
                  onGenerateTts={isPicked(activeVoice) ? handleGenerateTts : undefined}
                  onSavePosition={publicView ? () => {} : handleSaveTtsPosition}
                  onProgress={handleAudioProgress}
                  seekFractionRef={seekRef}
                  startPlaybackRef={startPlaybackRef}
                  togglePlaybackRef={togglePlaybackRef}
                  forceTier={publicView ? "full" : selectedTier}
                  knownAudioUrls={knownAudioUrls}
                  playOnly={publicView}
                  fallbackDurationSec={fallbackDurationSec}
                  fullKeySuffix={fullKeySuffix}
                  articleTitle={article.title}
                  artworkUrl={article.imageUrl}
                />
              )}
            </div>
          </div>

          {/* Row 2: Chat input (owner only — needs authenticated callables) */}
          {!publicView && (
            <div hidden={footerCollapsed}>
              <ChatInput
                onSend={handleChat}
                loading={chatLoading}
                placeholder="Ask about this article..."
              />
            </div>
          )}
        </div>
      </footer>

      {focus && (
        <div
          className="bg-(--color-paper)/80 dark:bg-(--color-dark-paper)/80 border border-(--color-border) dark:border-(--color-dark-border) text-(--color-ink) dark:text-(--color-dark-ink) shadow-lg"
          style={{
            position: "fixed", right: "0.75rem", bottom: "calc(0.75rem + env(safe-area-inset-bottom))", zIndex: 60,
            display: "flex", gap: "0.375rem", padding: "0.25rem", borderRadius: "9999px",
            backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)", opacity: 0.85,
          }}
        >
          <button
            type="button"
            onClick={() => togglePlaybackRef.current?.()}
            aria-label={audioPlaying ? "Pause" : "Play"}
            title={audioPlaying ? "Pause" : "Play"}
            style={focusPillBtn}
          >
            {audioPlaying ? (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" /><rect x="14" y="5" width="4" height="14" /></svg>
            ) : (
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="7 4 20 12 7 20" /></svg>
            )}
          </button>
          <button
            type="button"
            onClick={() => setFocusMode(false)}
            aria-label="Exit focus mode"
            title="Exit focus mode"
            style={focusPillBtn}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" />
              <line x1="14" y1="10" x2="21" y2="3" /><line x1="3" y1="21" x2="10" y2="14" />
            </svg>
          </button>
        </div>
      )}
    </>
  );
}
