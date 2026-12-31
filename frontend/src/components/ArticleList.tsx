import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { Link, useNavigate } from "react-router-dom";
import { fetchArticles, fetchArticle, syncDrive, bulkSync, updateLastRead, clearLastRead, reprocessArticle, labelArticle, removeArticle, enqueueNarration, subscribeNarrationJobs } from "../services/api";
import { NotNow, pictureInTurn } from "../services/pictures";
import type { NarrationJob, NarrationStatus } from "../services/api";

/** Survives reloads so an interrupted batch still finishes its downloads. */
const TRACKED_KEY = "bitsin:narrationBatch";
import { voiceSuffix, type Article } from "../types";
import { useOnline } from "../hooks/useOnline";
import { useSettings } from "../hooks/useSettings";
import { own, useAccount } from "../box";
import { fmtBytes } from "../services/cache";
import {
  pinArticle,
  unpinArticleAll,
  getPinnedIds,
  getPins,
  estimatePinBytes,
  prefetchRecentArticleTexts,
} from "../services/offline";
import AddBox from "./AddBox";
import ConfirmModal from "./ConfirmModal";
import { AiLine, FIELD, LINE, MUTED, Problem } from "./ui";

type SortField = "title" | "source" | "published" | "uploaded" | "lastread";
type SortDir = "asc" | "desc";
interface SortCriterion { field: SortField; dir: SortDir }

const DEFAULT_DIR: Record<SortField, SortDir> = {
  title: "asc",
  source: "asc",
  published: "desc",
  uploaded: "desc",
  lastread: "desc",
};

function fmtDate(d: Date | undefined | null): string {
  if (!d) return "\u2014";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}${m}${day}`;
}

function domainOf(url: string | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "");
  } catch {
    return url;
  }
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

function fmtWordCount(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

interface BatchProgress {
  kind: "reprocess" | "tts" | "pin" | "ttspin";
  total: number;
  done: number;
  current: string | null;
  startedAt: number;
  processed: number;
  skipped: number;
  failed: number;
  finished: boolean;
  summary: string | null;
}

function getDateField(a: Article, field: SortField): Date | undefined {
  switch (field) {
    case "published": return a.publishedAt;
    case "uploaded": return a.uploadedAt;
    case "lastread": return a.lastReadAt;
    default: return undefined;
  }
}

function sortArticles(articles: Article[], criteria: SortCriterion[]): Article[] {
  return [...articles].sort((a, b) => {
    for (const { field, dir } of criteria) {
      let cmp = 0;
      switch (field) {
        case "title":
          cmp = a.title.localeCompare(b.title);
          break;
        case "source":
          cmp = (a.sourceUrl || "").localeCompare(b.sourceUrl || "");
          break;
        case "published":
        case "uploaded":
        case "lastread": {
          const av = getDateField(a, field);
          const bv = getDateField(b, field);
          if (!av && !bv) { cmp = 0; break; }
          if (!av) return 1;   // missing → end
          if (!bv) return -1;  // missing → end
          cmp = av.getTime() - bv.getTime();
          break;
        }
      }
      if (cmp !== 0) return dir === "asc" ? cmp : -cmp;
    }
    return 0;
  });
}

export default function ArticleList() {
  const navigate = useNavigate();
  const [articles, setArticles] = useState<Article[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<string | null>(null);
  const [generatingImages, setGeneratingImages] = useState<Set<string>>(new Set());
  const triggeredRef = useRef<Set<string>>(new Set());

  const online = useOnline();

  // The voice picked in Settings; without one the browser reads with its own and there is no audio to make. The green dot shows
  // articles whose audio in that voice is ready, or, with none picked, those with audio from before.
  const settings = useSettings();
  const narrator = settings?.narrator || "";
  const narrationOf = useCallback(
    (a: Article) => (narrator ? a.ttsFiles?.[`full-full${voiceSuffix(narrator)}`] : a.ttsFiles?.["full-full"] || a.ttsFiles?.["gemini-full"]),
    [narrator],
  );
  // The one who runs the site has a folder that was set up with it.
  const hasFolder = !!settings && (!!settings.driveFolderId || settings.subscriptions === "site");
  const account = useAccount();
  // Pictures nobody asked for are drawn on a subscription only; anywhere else each one costs its reader something.
  const drawsByItself = !!settings?.subscriptions && !account.on;

  const [find, setFind] = useState("");
  const [going, setGoing] = useState<Article[]>([]);
  const [problem, setProblem] = useState("");

  // --- Trip mode (offline pinning) --------------------------------------
  const [pinnedIds, setPinnedIds] = useState<Set<string>>(new Set());
  // Per-article "remove download" confirmation (tap the card's ▣ badge).
  const [confirmUnpin, setConfirmUnpin] = useState<{ article: Article; bytes: number } | null>(null);
  const [pinStep, setPinStep] = useState<{ id: string; step: string } | null>(null);
  const [offlineOnly, setOfflineOnly] = useState(false);

  const refreshPins = useCallback(() => {
    getPinnedIds().then(setPinnedIds).catch(() => {});
  }, []);

  useEffect(() => {
    refreshPins();
    const onChange = () => refreshPins();
    window.addEventListener("bitsin:pinsChanged", onChange);
    return () => window.removeEventListener("bitsin:pinsChanged", onChange);
  }, [refreshPins]);

  type ReadFilter = "all" | "read" | "unread";
  const FILTER_CYCLE: ReadFilter[] = ["all", "read", "unread"];
  const FILTER_LABEL: Record<ReadFilter, string> = { all: "All", read: "Read", unread: "Unread" };

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [batchProcessing, setBatchProcessing] = useState(false);
  const [progress, setProgress] = useState<BatchProgress | null>(null);

  // --- Narration queue ----------------------------------------------------
  // Server-side job state, live. The `tracked` list is the batch this device
  // is currently interested in; it outlives the page so a reload (or a flight
  // home) still shows where the queue got to and still finishes the downloads.
  const [narrationJobs, setNarrationJobs] = useState<Record<string, NarrationJob>>({});
  const [queueError, setQueueError] = useState<string | null>(null);
  const [tracked, setTracked] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem(TRACKED_KEY);
      return raw ? (JSON.parse(raw) as string[]) : [];
    } catch {
      return [];
    }
  });

  useEffect(() => subscribeNarrationJobs(setNarrationJobs), []);

  useEffect(() => {
    try {
      localStorage.setItem(TRACKED_KEY, JSON.stringify(tracked));
    } catch { /* private mode / quota — the queue itself is unaffected */ }
  }, [tracked]);

  const queueStats = useMemo(() => {
    const jobs = tracked.map((id) => narrationJobs[id]).filter(Boolean);
    const by = (s: NarrationStatus) => jobs.filter((j) => j.status === s).length;
    const done = by("done") + by("skipped");
    const failed = by("failed");
    const running = jobs.find((j) => j.status === "running") || null;
    return {
      total: tracked.length,
      done,
      failed,
      running,
      pending: by("queued") + by("running"),
      settled: jobs.length > 0 && done + failed === tracked.length,
      pinned: tracked.filter((id) => pinnedIds.has(id)).length,
    };
  }, [tracked, narrationJobs, pinnedIds]);

  /**
   * A batch is a long *foreground* job. One article can take 5-11 minutes —
   * mostly waiting on server-side word-timing alignment — and the loop only
   * issues the next request once the current one resolves. So if the tab is
   * discarded or the device sleeps mid-wait, the in-flight call dies and the
   * remaining articles are never requested. The server still finishes the
   * article it had already started, which is exactly why an interrupted run
   * leaves the first one done and the rest untouched.
   *
   * Hold a screen wake lock for the duration and warn before unload. Neither is
   * a guarantee — a wake lock can be refused, and the OS can still evict the
   * tab — but together they cover the common cases (tablet dimming, an
   * accidental reload).
   */
  useEffect(() => {
    if (!batchProcessing) return;
    type Sentinel = { release: () => Promise<void> };
    const wakeLock = (navigator as Navigator & {
      wakeLock?: { request: (kind: string) => Promise<Sentinel> };
    }).wakeLock;
    let lock: Sentinel | null = null;
    let cancelled = false;
    const acquire = async () => {
      if (!wakeLock || lock) return;
      try {
        const got = await wakeLock.request("screen");
        if (cancelled) await got.release().catch(() => {});
        else lock = got;
      } catch {
        // Refused (unsupported, or the tab isn't visible). Not fatal.
      }
    };
    void acquire();
    // The lock is released automatically whenever the tab is hidden, so take it
    // again each time we come back to the foreground.
    const onVisibility = () => {
      if (document.visibilityState === "visible") { lock = null; void acquire(); }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("beforeunload", onBeforeUnload);
      void lock?.release().catch(() => {});
    };
  }, [batchProcessing]);
  // Ticks every second while a batch is running so the elapsed clock advances
  // even when the server is mid-article — proving liveness vs. a stuck job.
  const [, setNow] = useState(0);
  useEffect(() => {
    if (!progress || progress.finished) return;
    const t = setInterval(() => setNow((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [progress]);

  const toggleSelect = useCallback((id: string, e: React.MouseEvent | React.ChangeEvent) => {
    e.stopPropagation();
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);

  const handleBatchReprocess = useCallback(async () => {
    if (selected.size === 0 || batchProcessing) return;
    setBatchProcessing(true);
    const ids = Array.from(selected);
    const titleOf = new Map(articles.map((a) => [a.id, a.title]));
    let processed = 0;
    let failed = 0;
    const errors: string[] = [];
    setProgress({
      kind: "reprocess", total: ids.length, done: 0, current: titleOf.get(ids[0]) || ids[0],
      startedAt: Date.now(), processed: 0, skipped: 0, failed: 0, finished: false, summary: null,
    });
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      setProgress((p) => p && { ...p, current: titleOf.get(id) || id, done: i });
      try {
        await reprocessArticle(id);
        processed++;
      } catch (err) {
        failed++;
        errors.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
      setProgress((p) => p && { ...p, done: i + 1, processed, failed });
    }
    if (errors.length > 0) console.error("Reprocess errors:", errors);
    setProgress((p) => p && {
      ...p, finished: true, current: null,
      summary: failed > 0
        ? `Reprocessed ${processed}/${ids.length} · ${failed} failed (see console)`
        : `Reprocessed ${ids.length} article${ids.length !== 1 ? "s" : ""}`,
    });
    setSelected(new Set());
    const refreshed = await fetchArticles();
    setArticles(refreshed);
    setBatchProcessing(false);
    setTimeout(() => setProgress(null), 10000);
  }, [selected, batchProcessing, articles]);

  const selectedArticles = useMemo(
    () => articles.filter((a) => selected.has(a.id)),
    [articles, selected],
  );

  const pinEstimate = useMemo(
    () => estimatePinBytes(selectedArticles, { level: "full", voice: narrator }),
    [selectedArticles, narrator],
  );

  /**
   * Green without blue: the server has narration in the current voice, but this
   * device doesn't have a copy. Downloading is the only thing left to do, so
   * this is the one case where a bare "Pin" is the right control — everywhere
   * else the combined TTS+Pin is what the reader actually wants.
   */
  const pinReadyArticles = useMemo(
    () => selectedArticles.filter((a) => {
      if (pinnedIds.has(a.id)) return false;
      const audio = narrationOf(a);
      // The browser's own voice needs no more than the text.
      return audio ? audio.verified !== false : !narrator;
    }),
    [selectedArticles, narrationOf, narrator, pinnedIds],
  );

  const pinReadyEstimate = useMemo(
    () => estimatePinBytes(pinReadyArticles, { level: "full", voice: narrator }),
    [pinReadyArticles, narrator],
  );

  const handlePinSelected = useCallback(async () => {
    if (pinReadyArticles.length === 0 || batchProcessing) return;
    setBatchProcessing(true);
    const list = pinReadyArticles;
    let processed = 0;
    let failed = 0;
    let bytes = 0;
    const warnings: string[] = [];
    setProgress({
      kind: "pin", total: list.length, done: 0, current: list[0].title,
      startedAt: Date.now(), processed: 0, skipped: 0, failed: 0, finished: false, summary: null,
    });
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      setProgress((p) => p && { ...p, current: a.title, done: i });
      try {
        const res = await pinArticle(a, {
          level: "full",
          voice: narrator,
          onProgress: (step) => setPinStep({ id: a.id, step }),
        });
        bytes += res.bytes;
        // A pin with text and timings but no audio is still a partial win, so
        // count it as done and surface the shortfall rather than failing it.
        if (res.warnings.length) warnings.push(`${a.title}: ${res.warnings.join("; ")}`);
        processed++;
      } catch (err) {
        failed++;
        warnings.push(`${a.title}: ${err instanceof Error ? err.message : String(err)}`);
      }
      setProgress((p) => p && { ...p, done: i + 1, processed, failed });
    }
    setPinStep(null);
    if (warnings.length) console.warn("Pin warnings:", warnings);
    setProgress((p) => p && {
      ...p, finished: true, current: null,
      summary: `Pinned ${processed}/${list.length} · ${fmtBytes(bytes)} on device`
        + (failed > 0 ? ` · ${failed} failed (see console)` : ""),
    });
    setSelected(new Set());
    refreshPins();
    setBatchProcessing(false);
    setTimeout(() => setProgress(null), 10000);
  }, [pinReadyArticles, batchProcessing, narrator, refreshPins]);

  const handleUnpinSelected = useCallback(async () => {
    if (selectedArticles.length === 0 || batchProcessing) return;
    setBatchProcessing(true);
    for (const a of selectedArticles) {
      try {
        // All voices and levels: "free the space" must not leave behind a copy
        // pinned under a previously-selected voice.
        await unpinArticleAll(a.id);
      } catch (err) {
        console.error(`Unpin failed for ${a.id}:`, err);
      }
    }
    setSelected(new Set());
    refreshPins();
    setBatchProcessing(false);
  }, [selectedArticles, batchProcessing, refreshPins]);

  const openUnpinConfirm = useCallback(async (article: Article) => {
    const pins = (await getPins()).filter((p) => p.articleId === article.id);
    const bytes = pins.reduce((sum, p) => sum + (p.bytes || 0), 0);
    setConfirmUnpin({ article, bytes });
  }, []);

  /**
   * The headline batch action: make each selected article *listenable offline*.
   *
   * Wanting one half without the other is the unusual case — a pin with no
   * audio can't be played on a plane, and server-side TTS you haven't
   * downloaded disappears the moment you lose signal. So TTS and pin run as one
   * step per article, in that order, and an article only shows both dots when
   * both halves landed.
   *
   * The two halves live in different places, though, so they're driven
   * differently. Narration is *server* work: it goes to a durable queue, so
   * this returns in well under a second and the articles get generated whether
   * or not this page is still open. Pinning is *device* work — the bytes have
   * to land here — so it runs opportunistically as each job reports ready, and
   * resumes on the next app open if this one is interrupted.
   */
  const handleTtsAndPin = useCallback(async () => {
    if (selectedArticles.length === 0 || batchProcessing) return;
    setBatchProcessing(true);
    setQueueError(null);
    const ids = selectedArticles.map((a) => a.id);
    try {
      const res = await enqueueNarration(ids, narrator);
      if (res.errors.length) console.warn("enqueueNarration:", res.errors);
      setTracked(res.articleIds.length > 0 ? res.articleIds : ids);
      setSelected(new Set());
    } catch (err) {
      console.error("enqueueNarration failed:", err);
      setQueueError(err instanceof Error ? err.message : String(err));
    }
    setBatchProcessing(false);
  }, [selectedArticles, batchProcessing, narrator]);

  /**
   * Download whatever the queue has finished. Deliberately driven by job state
   * rather than by the batch that started it: reopening the app re-runs this
   * against the tracked list, so articles narrated while the tab was closed
   * still land on the device without anyone pressing anything.
   */
  const autoPinningRef = useRef(false);
  useEffect(() => {
    if (!online || tracked.length === 0 || autoPinningRef.current) return;
    const ready = tracked.filter((id) => {
      const s = narrationJobs[id]?.status;
      return (s === "done" || s === "skipped") && !pinnedIds.has(id);
    });
    if (ready.length === 0) return;
    autoPinningRef.current = true;
    (async () => {
      for (const id of ready) {
        try {
          // Re-read: the copy in `articles` predates the narration we queued,
          // so its ttsFiles wouldn't have the audio URL we need.
          const fresh = await fetchArticle(id);
          if (!fresh) continue;
          await pinArticle(fresh, {
            level: "full",
            voice: narrator,
            onProgress: (step) => setPinStep({ id, step }),
          });
        } catch (err) {
          console.warn(`auto-pin failed for ${id}:`, err);
        }
      }
      setPinStep(null);
      refreshPins();
      const refreshed = await fetchArticles().catch(() => null);
      if (refreshed) setArticles(refreshed);
      autoPinningRef.current = false;
    })();
  }, [narrationJobs, tracked, pinnedIds, online, narrator, refreshPins]);

  const [sortMode, setSortMode] = useState(false);
  const [sortCriteria, setSortCriteria] = useState<SortCriterion[]>([
    { field: "uploaded", dir: "desc" },
  ]);
  const [readFilter, setReadFilter] = useState<ReadFilter>("unread");

  const filtered = useMemo(() => {
    let list = articles;
    if (readFilter !== "all") {
      list = list.filter((a) => (readFilter === "read" ? !!a.lastReadAt : !a.lastReadAt));
    }
    if (offlineOnly) list = list.filter((a) => pinnedIds.has(a.id));
    const wanted = find.trim().toLowerCase();
    if (wanted) list = list.filter((a) => `${a.title} ${a.tags.join(" ")} ${domainOf(a.sourceUrl)} ${a.fullText.slice(0, 300)}`.toLowerCase().includes(wanted));
    return list;
  }, [articles, readFilter, offlineOnly, pinnedIds, find]);

  const sorted = useMemo(
    () => sortArticles(filtered, sortCriteria),
    [filtered, sortCriteria],
  );

  // --- Windowed rendering ------------------------------------------------
  // The list is sorted and filtered client-side, so we keep every article in
  // memory and page the *rendering* only. A server-side cursor would break
  // sort-by-title / sort-by-lastread, and offline needs the whole set anyway.
  const PAGE_SIZE = 25;
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  // Any change to what's in the list, or its order, starts the window over.
  useEffect(() => {
    setVisibleCount(PAGE_SIZE);
  }, [readFilter, offlineOnly, sortCriteria, find]);

  const visible = useMemo(
    () => sorted.slice(0, visibleCount),
    [sorted, visibleCount],
  );

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || visibleCount >= sorted.length) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0].isIntersecting) {
          setVisibleCount((c) => Math.min(c + PAGE_SIZE, sorted.length));
        }
      },
      // Extend a screen ahead so the next page is ready before it's reached.
      { rootMargin: "800px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [visibleCount, sorted.length]);


  const addSortField = useCallback((field: SortField) => {
    setSortCriteria((prev) => {
      if (prev.some((c) => c.field === field)) return prev;
      return [...prev, { field, dir: DEFAULT_DIR[field] }];
    });
  }, []);

  const removeSortField = useCallback((field: SortField) => {
    setSortCriteria((prev) => prev.filter((c) => c.field !== field));
  }, []);

  const toggleDir = useCallback((field: SortField) => {
    setSortCriteria((prev) =>
      prev.map((c) =>
        c.field === field
          ? { ...c, dir: c.dir === "asc" ? "desc" : "asc" }
          : c,
      ),
    );
  }, []);

  const triggerImageGeneration = useCallback((article: Article) => {
    if (article.imageUrl || triggeredRef.current.has(article.id)) return;
    // Offline this callable just hangs; don't burn the one-shot ref on it.
    if (!navigator.onLine) return;
    triggeredRef.current.add(article.id);

    setGeneratingImages((prev) => new Set(prev).add(article.id));

    pictureInTurn(article.id)
      .then(({ imageUrl, imageDark }) => {
        setArticles((prev) =>
          prev.map((a) => (a.id === article.id ? { ...a, imageUrl, imageDark: imageDark ?? true } : a)),
        );
      })
      .catch((err) => {
        if (!(err instanceof NotNow)) console.error(`Image generation failed for ${article.id}:`, err);
      })
      .finally(() => {
        setGeneratingImages((prev) => {
          const next = new Set(prev);
          next.delete(article.id);
          return next;
        });
      });
  }, []);

  // Only generate images for cards actually rendered. This used to fire one
  // callable per article on every list load — 500+ of them.
  useEffect(() => {
    if (drawsByItself) for (const article of visible) if (!article.status || article.status === "ready") triggerImageGeneration(article);
  }, [visible, triggerImageGeneration, drawsByItself]);

  useEffect(() => {
    fetchArticles()
      .then(setArticles)
      .catch(console.error)
      .finally(() => setLoading(false));
  }, []);

  /** Shows one article as it is now. */
  const show = useCallback(async (id: string) => {
    const fresh = await fetchArticle(id);
    if (fresh) setArticles((prev) => (prev.some((a) => a.id === id) ? prev.map((a) => (a.id === id ? fresh : a)) : [fresh, ...prev]));
    return fresh;
  }, []);

  // PDFs are read one after the other. The title and tags come last and quietly: without them an article keeps the name it came with.
  const reading = useRef<Promise<unknown>>(Promise.resolve());
  const handleAdded = useCallback((id: string, unread: boolean) => {
    setProblem("");
    setReadFilter((f) => (f === "read" ? "all" : f));
    const shown = show(id);
    const work = async () => {
      let article = await shown;
      if (unread) {
        try { await reprocessArticle(id); } catch (err) { setProblem(`The PDF couldn’t be read: ${err instanceof Error ? err.message : "try again later."}`); }
        article = await show(id);
      }
      if (!article?.unlabelled || (own().plans && !own().ready)) return;
      await labelArticle(id).then(() => show(id), (err) => console.info("No title from the AI:", err.message));
    };
    if (unread) reading.current = reading.current.then(work).catch(console.error);
    else void work().catch(console.error);
  }, [show]);

  const handleDelete = async () => {
    const list = going;
    setGoing([]);
    setProblem("");
    for (const { id } of list) {
      try {
        await removeArticle(id);
        setArticles((prev) => prev.filter((a) => a.id !== id));
        setSelected((prev) => { const next = new Set(prev); next.delete(id); return next; });
        await unpinArticleAll(id).catch(() => {});
      } catch (err) {
        setProblem(err instanceof Error ? err.message : "That did not work. Try again.");
        break;
      }
    }
    refreshPins();
  };

  // Warm the Firestore cache with recent article text so unpinned articles
  // stay readable offline. Idle-deferred so it never competes with first
  // render; the function itself enforces one pass per session plus the
  // online/Save-Data/concurrency guardrails.
  useEffect(() => {
    if (articles.length === 0 || !navigator.onLine) return;
    const run = () => { void prefetchRecentArticleTexts(articles); };
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    if (w.requestIdleCallback) {
      const handle = w.requestIdleCallback(run, { timeout: 8000 });
      return () => w.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(run, 8000);
    return () => window.clearTimeout(timer);
  }, [articles]);

  const handleSync = async () => {
    setSyncing(true);
    setSyncStatus("Scanning GDrive…");
    try {
      const result = await syncDrive();
      const found = result.found ?? (result.added.length + (result.remaining ?? 0));
      if (found === 0) {
        setSyncStatus("No new files found");
      } else {
        setSyncStatus(
          `Found ${found} new file${found !== 1 ? "s" : ""}` +
          (result.added.length > 0 ? ` · ${result.added.length} processed` : "") +
          (result.errors.length > 0 ? ` · ${result.errors.length} failed` : "") +
          ((result.remaining ?? 0) > 0 ? ` · ${result.remaining} queued` : "")
        );
      }
      if (result.added.length > 0) {
        setArticles(await fetchArticles());
      }
      if (result.errors.length > 0) {
        console.error("Sync errors:", result.errors);
      }
      setTimeout(() => setSyncStatus(null), 8000);
    } catch (err) {
      console.error("Sync failed:", err);
      setSyncStatus(`The folder could not be read: ${err instanceof Error ? err.message : "try again later."}`);
    } finally {
      setSyncing(false);
    }
  };

  const handleBulkSync = async () => {
    setSyncing(true);
    let totalAdded = 0;
    let totalErrors = 0;
    let batch = 0;
    const TARGET = 100;
    const BATCH_SIZE = 10;

    try {
      while (totalAdded + totalErrors < TARGET) {
        batch++;
        setBulkStatus(`Batch ${batch}: processing up to ${BATCH_SIZE} PDFs...`);
        try {
          const result = await bulkSync(500, BATCH_SIZE);
          totalAdded += result.added.length;
          totalErrors += result.errors.length;
          setBulkStatus(
            `Batch ${batch} done: +${result.added.length} added, ${result.errors.length} errors. ` +
            `Total: ${totalAdded} added. ${result.remaining ?? "?"} remaining on Drive.`
          );

          if (result.added.length === 0 && result.errors.length === 0) break;
          if ((result.remaining ?? 0) === 0) break;
        } catch (batchErr) {
          console.error(`Batch ${batch} failed:`, batchErr);
          setBulkStatus(
            `Batch ${batch} failed (may have partially succeeded). Total so far: ${totalAdded}. Continuing...`
          );
        }
      }

      setArticles(await fetchArticles());
      setBulkStatus(`Done! Imported ${totalAdded} articles across ${batch} batch(es).`);
    } catch (err) {
      console.error("Bulk sync failed:", err);
      setBulkStatus(`Failed at batch ${batch}. Imported ${totalAdded} so far. Check console.`);
    } finally {
      setSyncing(false);
    }
  };

  const sortableClick = (e: React.MouseEvent, field: SortField) => {
    if (!sortMode) return;
    e.preventDefault();
    e.stopPropagation();
    addSortField(field);
  };

  const sortableClass = sortMode
    ? "cursor-pointer underline decoration-dashed decoration-(--color-accent) dark:decoration-(--color-dark-accent) underline-offset-2"
    : "";

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-12">
        <div className="animate-pulse text-(--color-muted) dark:text-(--color-dark-muted)">
          Loading articles...
        </div>
      </div>
    );
  }

  return (
    <div className="page-container" style={{ paddingTop: "1.5rem", paddingBottom: "2rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", marginBottom: "1rem", flexWrap: "wrap" }}>
        <h2 data-story="library" className="font-sans font-bold" style={{ fontSize: "1.25rem" }}>Reading List</h2>
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          <button
            onClick={() => setReadFilter((p) => FILTER_CYCLE[(FILTER_CYCLE.indexOf(p) + 1) % FILTER_CYCLE.length])}
            className={`inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-all ${
              readFilter !== "all"
                ? "bg-(--color-accent) dark:bg-(--color-dark-accent) text-white"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) hover:opacity-80"
            }`}
            style={{ padding: "0.375rem 0.625rem", fontSize: "0.75rem" }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" style={{ width: "0.875rem", height: "0.875rem" }}>
              <path d="M1.5 1.5A.5.5 0 0 1 2 1h12a.5.5 0 0 1 .5.5v2a.5.5 0 0 1-.128.334L10 8.692V13.5a.5.5 0 0 1-.342.474l-3 1A.5.5 0 0 1 6 14.5V8.692L1.628 3.834A.5.5 0 0 1 1.5 3.5v-2z"/>
            </svg>
            {FILTER_LABEL[readFilter]}
          </button>
          <button
            onClick={() => setSortMode((p) => !p)}
            className={`inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-all ${
              sortMode
                ? "bg-(--color-accent) dark:bg-(--color-dark-accent) text-white"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) hover:opacity-80"
            }`}
            style={{ padding: "0.375rem 0.625rem", fontSize: "0.75rem" }}
          >
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="currentColor" style={{ width: "0.875rem", height: "0.875rem" }}>
              <path d="M4 2a.5.5 0 0 1 .5.5v9.793l1.146-1.147a.5.5 0 0 1 .708.708l-2 2a.5.5 0 0 1-.708 0l-2-2a.5.5 0 0 1 .708-.708L3.5 12.293V2.5A.5.5 0 0 1 4 2zm4 1a.5.5 0 0 0 0 1h5a.5.5 0 0 0 0-1H8zm0 3a.5.5 0 0 0 0 1h3a.5.5 0 0 0 0-1H8zm0 3a.5.5 0 0 0 0 1h1a.5.5 0 0 0 0-1H8z"/>
            </svg>
            Sort
          </button>
          <button
            data-story="offline"
            onClick={() => setOfflineOnly((p) => {
              // "Show me what's on this device" should mean exactly that. Left
              // composed with the default Unread filter, a pinned article you
              // already started listening to vanishes — which reads as data loss.
              if (!p) setReadFilter("all");
              return !p;
            })}
            title="Show only articles pinned to this device"
            className={`inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-all ${
              offlineOnly
                ? "bg-(--color-accent) dark:bg-(--color-dark-accent) text-white"
                : "bg-(--color-surface-dim) dark:bg-(--color-dark-surface) hover:opacity-80"
            }`}
            style={{ padding: "0.375rem 0.625rem", fontSize: "0.75rem" }}
          >
            ▣ {pinnedIds.size > 0 ? `On device (${pinnedIds.size})` : "On device"}
          </button>
          {hasFolder && <>
          <button
            onClick={handleSync}
            disabled={syncing || !online}
            className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
          >
            {syncing ? "Syncing..." : "Update"}
          </button>
          <button
            onClick={handleBulkSync}
            disabled={syncing || !online}
            className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
            style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
          >
            Backfill 100
          </button>
          </>}
          {selected.size > 0 && (
            <>
              <button
                onClick={handleTtsAndPin}
                disabled={batchProcessing || !online || !narrator}
                title={!narrator
                  ? "Your browser reads with its own voice. Pick another in Settings to make audio in bulk"
                  : online
                  ? "Narrate in the current voice, then download it to this device"
                  : "This needs a connection"}
                className="inline-flex items-center bg-(--color-accent) dark:bg-(--color-dark-accent) text-white rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
              >
                ▣ TTS + Pin ({selected.size}){pinEstimate > 0 ? ` · ≈${fmtBytes(pinEstimate)}` : ""}
              </button>
              {pinReadyArticles.length > 0 && (
                <button
                  onClick={handlePinSelected}
                  disabled={batchProcessing || !online}
                  title={online
                    ? "Nothing to narrate — just download to this device"
                    : "Pinning needs a connection"}
                  className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
                >
                  ▣ Pin only ({pinReadyArticles.length})
                  {pinReadyEstimate > 0 ? ` · ≈${fmtBytes(pinReadyEstimate)}` : ""}
                </button>
              )}
              {selectedArticles.some((a) => pinnedIds.has(a.id)) && (
                <button
                  onClick={handleUnpinSelected}
                  disabled={batchProcessing}
                  title="Delete the on-device copies and free the space"
                  className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
                >
                  Unpin
                </button>
              )}
              <button
                onClick={handleBatchReprocess}
                disabled={batchProcessing || !online}
                className="inline-flex items-center bg-(--color-accent) dark:bg-(--color-dark-accent) text-white rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
              >
                Reprocess ({selected.size})
              </button>
              <button
                onClick={() => setGoing(selectedArticles)}
                disabled={batchProcessing || !online}
                className="inline-flex items-center bg-(--color-surface-dim) dark:bg-(--color-dark-surface) text-red-700 dark:text-red-300 rounded-lg font-medium cursor-pointer hover:opacity-80 transition-opacity disabled:opacity-50 disabled:cursor-not-allowed"
                style={{ padding: "0.375rem 0.75rem", fontSize: "0.75rem" }}
              >
                Delete ({selected.size})
              </button>
            </>
          )}
        </div>
      </div>

      <AddBox onAdded={handleAdded} />
      {articles.length > 5 && (
        <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="Find in your library" aria-label="Find in your library" className={`${FIELD} mb-4`} />
      )}
      {problem && <div className="mb-3"><Problem>{problem}</Problem></div>}
      {settings?.driveProblem && (
        <div className="mb-3"><Problem>{`Your Drive folder: ${settings.driveProblem}`}</Problem> <Link to="/settings" className={`text-xs underline ${MUTED}`}>Settings</Link></div>
      )}

      {/* Sync status */}
      {syncStatus && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
        >
          {syncStatus}
        </div>
      )}

      {/* Bulk sync status */}
      {bulkStatus && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
        >
          {bulkStatus}
        </div>
      )}

      {/* Narration queue status. Driven by server job docs, so this survives a
          reload and shows up on any device that's watching. */}
      {queueError && (
        <div
          className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.625rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem", color: "#f87171" }}
          role="alert"
        >
          Couldn’t queue narration: {queueError}
        </div>
      )}
      {tracked.length > 0 && (
        <div
          className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.625rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
          role="status"
          aria-live="polite"
        >
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
            {queueStats.settled ? (
              <span style={{ color: queueStats.failed > 0 ? "#f87171" : "#22c55e", flexShrink: 0 }}>
                {queueStats.failed > 0 ? "!" : "✓"}
              </span>
            ) : (
              <svg
                className="animate-spin"
                xmlns="http://www.w3.org/2000/svg"
                viewBox="0 0 24 24"
                style={{ width: "0.85rem", height: "0.85rem", flexShrink: 0 }}
                aria-hidden="true"
              >
                <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="3" opacity="0.25" />
                <path d="M12 2a10 10 0 0 1 10 10" fill="none" stroke="currentColor" strokeWidth="3" />
              </svg>
            )}
            <span style={{ flex: "1 1 0%", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {queueStats.settled
                ? `Narration done · ${queueStats.done}/${queueStats.total} · ${queueStats.pinned} on this device`
                : `Narrating ${queueStats.done}/${queueStats.total}`}
              {!queueStats.settled && queueStats.running ? ` → ${queueStats.running.title}` : ""}
              {queueStats.failed > 0 ? ` · ${queueStats.failed} failed` : ""}
            </span>
            <button
              onClick={() => { setTracked([]); setQueueError(null); }}
              className="hover:opacity-80 transition-opacity"
              style={{ flexShrink: 0, cursor: "pointer", opacity: 0.6, background: "none", border: "none", color: "inherit", fontSize: "0.7rem" }}
              title="Stop tracking this batch here (the queue keeps running)"
            >
              ×
            </button>
          </div>
          {!queueStats.settled && (
            <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ marginTop: "0.3rem", opacity: 0.7 }}>
              running on the server — you can close this page; downloads finish when you come back
            </div>
          )}
        </div>
      )}

      {/* Batch processing status */}
      {progress && (() => {
        const verb = progress.kind === "reprocess" ? "Reprocessing"
          : progress.kind === "pin" ? "Pinning"
          : progress.kind === "ttspin" ? "Narrating + downloading"
          : "Generating TTS";
        const pct = progress.total > 0 ? Math.round((progress.done / progress.total) * 100) : 0;
        const elapsed = fmtElapsed(Date.now() - progress.startedAt);
        const slow = !progress.finished && Date.now() - progress.startedAt > 25000;
        return (
          <div
            className="bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
            style={{ padding: "0.625rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "0.75rem" }}
            role="status"
            aria-live="polite"
          >
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", marginBottom: "0.4rem" }}>
              {progress.finished ? (
                <span style={{ color: "#22c55e", flexShrink: 0 }}>✓</span>
              ) : (
                <svg
                  className="animate-spin"
                  xmlns="http://www.w3.org/2000/svg"
                  viewBox="0 0 24 24"
                  style={{ width: "0.85rem", height: "0.85rem", flexShrink: 0 }}
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="10" fill="none" stroke="currentColor" strokeWidth="3" opacity="0.25" />
                  <path d="M22 12a10 10 0 0 0-10-10" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
                </svg>
              )}
              <span className="text-(--color-ink) dark:text-(--color-dark-ink)" style={{ fontWeight: 600 }}>
                {progress.finished
                  ? progress.summary
                  : `${verb} ${Math.min(progress.done + 1, progress.total)}/${progress.total}`}
              </span>
              <span style={{ marginLeft: "auto", flexShrink: 0 }} className="text-(--color-muted) dark:text-(--color-dark-muted)">
                {elapsed}
              </span>
            </div>

            {/* Progress bar */}
            <div
              style={{ height: "0.3rem", borderRadius: "9999px", overflow: "hidden", background: "rgba(128,128,128,0.2)" }}
              role="progressbar"
              aria-valuenow={progress.done}
              aria-valuemin={0}
              aria-valuemax={progress.total}
            >
              <div
                className="bg-(--color-accent) dark:bg-(--color-dark-accent)"
                style={{ height: "100%", width: `${pct}%`, transition: "width 0.3s ease" }}
              />
            </div>

            {/* Current item + running tally */}
            <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ marginTop: "0.4rem", display: "flex", justifyContent: "space-between", gap: "0.75rem" }}>
              <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                {progress.finished
                  ? ""
                  : progress.current
                    ? `→ ${progress.current}`
                    : ""}
              </span>
              <span style={{ flexShrink: 0 }}>
                {progress.kind === "tts" || progress.kind === "ttspin"
                  ? `${progress.processed} done · ${progress.skipped} skip · ${progress.failed} fail`
                  : `${progress.processed} done · ${progress.failed} fail`}
              </span>
            </div>

            {slow && (
              <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ marginTop: "0.3rem", opacity: 0.7 }}>
                still working — large PDFs can take ~a minute each; this is normal.
              </div>
            )}
          </div>
        );
      })()}

      {/* Sort breadcrumbs */}
      {sortCriteria.length > 0 && (
        <div className="flex items-center gap-1.5 mb-4 flex-wrap text-xs">
          <span className="text-(--color-muted) dark:text-(--color-dark-muted) mr-0.5">sort:</span>
          {sortCriteria.map((c) => (
            <span
              key={c.field}
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) text-(--color-ink) dark:text-(--color-dark-ink)"
            >
              <button
                onClick={() => toggleDir(c.field)}
                className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors cursor-pointer"
              >
                {c.field} {c.dir === "asc" ? "\u2191" : "\u2193"}
              </button>
              <button
                onClick={() => removeSortField(c.field)}
                className="ml-0.5 text-(--color-muted) dark:text-(--color-dark-muted) hover:text-red-500 transition-colors cursor-pointer leading-none"
              >
                &times;
              </button>
            </span>
          ))}
        </div>
      )}

      {articles.length === 0 ? (
        <p className="text-(--color-muted) dark:text-(--color-dark-muted) text-center py-16">
          {online
            ? hasFolder
              ? "No articles yet. Put PDFs into your Drive folder and tap Update, or add something above."
              : <>Add the first thing you want to read above. bitsin can also watch a Google Drive folder of yours and bring in every PDF you put there: <Link to="/settings" className="underline underline-offset-2">set it up in Settings</Link>.</>
            : "Offline, and no reading list is cached on this device yet."}
        </p>
      ) : sorted.length === 0 ? (
        <p className="text-(--color-muted) dark:text-(--color-dark-muted) text-center py-16">
          {offlineOnly
            ? "Nothing is pinned to this device yet. Select articles and tap Pin."
            : "No articles match this filter."}
        </p>
      ) : (
        <div style={{ display: "grid", gap: "0.75rem" }}>
          {visible.map((article) => (
            <div
              key={article.id}
              role={sortMode ? undefined : "link"}
              tabIndex={0}
              onClick={() => { if (!sortMode) navigate(`/article/${article.id}`); }}
              onKeyDown={(e) => { if (!sortMode && e.key === "Enter" && e.target === e.currentTarget) navigate(`/article/${article.id}`); }}
              className={`group rounded-xl bg-(--color-surface) dark:bg-(--color-dark-surface) border border-(--color-border) dark:border-(--color-dark-border) hover:border-(--color-accent) dark:hover:border-(--color-dark-accent) transition-colors ${sortMode ? "" : "cursor-pointer"}`}
              style={{
                padding: "0.75rem",
                overflow: "hidden",
                // Offline, an unpinned card will render its cached text at best
                // and won't play at all. Say so before the tap, not after.
                opacity: !online && !pinnedIds.has(article.id) ? 0.45 : 1,
              }}
              title={!online && !pinnedIds.has(article.id) ? "Not pinned to this device" : undefined}
            >
                <div style={{ display: "flex", gap: "0.75rem", overflow: "hidden", alignItems: "stretch" }}>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0, justifyContent: "center", gap: "0.5rem" }}>
                    {article.imageUrl ? (
                      <img
                        src={article.imageUrl}
                        alt=""
                        className={`card-thumb ${article.imageDark ? "ai-img-invert" : "ai-img-invert-light"}`}
                      />
                    ) : generatingImages.has(article.id) ? (
                      <div className="card-thumb bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) animate-pulse" />
                    ) : null}
                    <div style={{ display: "flex", alignItems: "center", gap: "0.35rem" }}>
                      <input
                        type="checkbox"
                        checked={selected.has(article.id)}
                        onChange={(e) => toggleSelect(article.id, e)}
                        onClick={(e) => e.stopPropagation()}
                        style={{ width: "0.85rem", height: "0.85rem", cursor: "pointer", accentColor: "var(--color-accent)" }}
                      />
                      {(() => {
                        const entry = narrationOf(article);
                        // verified === false: audio exists but failed the
                        // post-narration check — show as not processed so it
                        // stays re-requestable instead of green-but-broken.
                        const ttsReady = !!entry && entry.verified !== false;
                        return (
                          <span
                            title={ttsReady ? "Pre-processed: full TTS + highlighting ready" : "Not pre-processed yet"}
                            style={{
                              width: "0.5rem",
                              height: "0.5rem",
                              borderRadius: "9999px",
                              flexShrink: 0,
                              backgroundColor: ttsReady ? "#22c55e" : "transparent",
                              border: ttsReady ? "none" : "1px solid rgba(128,128,128,0.4)",
                              boxShadow: ttsReady ? "0 0 4px rgba(34,197,94,0.7)" : "none",
                            }}
                          />
                        );
                      })()}
                      {pinnedIds.has(article.id) && (
                        <button
                          onClick={(e) => { e.stopPropagation(); openUnpinConfirm(article); }}
                          title="On this device — tap to remove the download and free the space"
                          aria-label="Remove this article's download from this device"
                          className="text-(--color-accent) dark:text-(--color-dark-accent) hover:opacity-70 transition-opacity"
                          style={{ fontSize: "0.7rem", lineHeight: 1, cursor: "pointer", background: "none", border: "none", padding: "0.1rem" }}
                        >
                          ▣
                        </button>
                      )}
                    </div>
                    {pinStep?.id === article.id && (
                      <span
                        className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
                        style={{ fontSize: "0.55rem" }}
                      >
                        {pinStep.step}…
                      </span>
                    )}
                  </div>
                  <div style={{ minWidth: 0, flex: "1 1 0%", overflow: "hidden" }}>
                    <h3
                      className={`font-sans font-semibold card-title group-hover:text-(--color-accent) dark:group-hover:text-(--color-dark-accent) transition-colors ${sortableClass}`}
                      style={{ fontSize: "0.95rem", marginBottom: "0.25rem" }}
                      onClick={(e) => sortableClick(e, "title")}
                    >
                      {article.title}
                      {(article.status === "processing" || article.status === "failed") && (
                        <span
                          className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
                          style={{ fontSize: "0.6rem", fontWeight: 400, marginLeft: "0.5rem" }}
                        >
                          {article.status === "processing" ? "processing…" : "processing failed"}
                        </span>
                      )}
                    </h3>
                    {(article.sourceUrl || article.driveUrl) && (
                      <p
                        className={`text-(--color-muted) dark:text-(--color-dark-muted) card-url ${sortableClass}`}
                        style={{ fontSize: "0.7rem", marginBottom: "0.375rem", display: "flex", gap: "0.375rem", flexWrap: "wrap" }}
                        onClick={(e) => sortableClick(e, "source")}
                      >
                        {article.sourceUrl && (
                          <a href={article.sourceUrl} target="_blank" rel="noopener noreferrer" className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors" style={{ textDecoration: "underline", textUnderlineOffset: "2px" }} onClick={(e) => e.stopPropagation()}>
                            {domainOf(article.sourceUrl)}
                          </a>
                        )}
                        {article.driveUrl && (
                          <a href={article.driveUrl} target="_blank" rel="noopener noreferrer" className="hover:text-(--color-accent) dark:hover:text-(--color-dark-accent) transition-colors" style={{ textDecoration: "underline", textUnderlineOffset: "2px", opacity: 0.6 }} onClick={(e) => e.stopPropagation()}>
                            {domainOf(article.driveUrl)}
                          </a>
                        )}
                      </p>
                    )}
                    <p
                      className="text-(--color-muted) dark:text-(--color-dark-muted) card-preview"
                    >
                      {article.status === "failed" ? article.ingestError : article.fullText && `${article.fullText.slice(0, 200)}...`}
                    </p>
                    {article.tags.length > 0 && (
                      <div style={{ display: "flex", gap: "0.25rem", marginTop: "0.375rem", flexWrap: "wrap" }}>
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
                    {/* Timestamps */}
                    <div
                      className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
                      style={{ marginTop: "0.375rem", paddingTop: "0.375rem", borderTop: "1px solid rgba(128,128,128,0.15)", fontSize: "0.6rem", letterSpacing: "0.025em" }}
                    >
                      <div className="ts-desktop">
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "published")}
                        >
                          published {fmtDate(article.publishedAt)}
                        </span>
                        <span style={{ opacity: 0.4 }}>|</span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "uploaded")}
                        >
                          uploaded {fmtDateTime(article.uploadedAt)}
                        </span>
                        <span style={{ opacity: 0.4 }}>|</span>
                        {(() => {
                          const earWc = (article.earText || article.hearText || article.fullText || "").split(/\s+/).filter(Boolean).length;
                          const num = fmtWordCount(earWc);
                          const den = article.pdfWordCount ? fmtWordCount(article.pdfWordCount) : null;
                          const ts = fmtDateTime(article.processedAt);
                          return <span>processed {num}{den ? `/${den}` : ""} {article.eyesSource === "html" ? "html" : "text"} {ts}</span>;
                        })()}
                        <span style={{ opacity: 0.4 }}>|</span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "lastread")}
                          style={{ display: "inline-flex", alignItems: "center", gap: "0.25rem" }}
                        >
                          <input
                            type="checkbox"
                            checked={!!article.lastReadAt}
                            onChange={(e) => {
                              e.stopPropagation();
                              const checked = e.target.checked;
                              const aid = article.id;
                              if (checked) {
                                updateLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: new Date() } : a))
                                ).catch(console.error);
                              } else {
                                clearLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: undefined } : a))
                                ).catch(console.error);
                              }
                            }}
                            onClick={(e) => e.stopPropagation()}
                            style={{ width: "0.65rem", height: "0.65rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
                          />
                          lastread {fmtDateTime(article.lastReadAt)}
                        </span>
                        <button
                          type="button"
                          disabled={!online}
                          onClick={(e) => { e.stopPropagation(); setGoing([article]); }}
                          className="hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) cursor-pointer disabled:opacity-40"
                          style={{ textDecoration: "underline", textUnderlineOffset: "2px", alignSelf: "flex-start" }}
                        >
                          delete
                        </button>
                      </div>
                      <div className="ts-mobile">
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "published")}
                        >
                          pub {fmtDate(article.publishedAt)}
                        </span>
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "uploaded")}
                        >
                          up {fmtDateTime(article.uploadedAt)}
                        </span>
                        {(() => {
                          const earWc = (article.earText || article.hearText || article.fullText || "").split(/\s+/).filter(Boolean).length;
                          const num = fmtWordCount(earWc);
                          const den = article.pdfWordCount ? fmtWordCount(article.pdfWordCount) : null;
                          const ts = fmtDateTime(article.processedAt);
                          return <span>proc {num}{den ? `/${den}` : ""} {ts}</span>;
                        })()}
                        <span
                          className={sortableClass}
                          onClick={(e) => sortableClick(e, "lastread")}
                          style={{ display: "inline-flex", alignItems: "center", gap: "0.2rem" }}
                        >
                          <input
                            type="checkbox"
                            checked={!!article.lastReadAt}
                            onChange={(e) => {
                              e.stopPropagation();
                              const checked = e.target.checked;
                              const aid = article.id;
                              if (checked) {
                                updateLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: new Date() } : a))
                                ).catch(console.error);
                              } else {
                                clearLastRead(aid).then(() =>
                                  setArticles((prev) => prev.map((a) => a.id === aid ? { ...a, lastReadAt: undefined } : a))
                                ).catch(console.error);
                              }
                            }}
                            onClick={(e) => e.stopPropagation()}
                            style={{ width: "0.6rem", height: "0.6rem", cursor: "pointer", filter: "grayscale(1)", opacity: 0.7 }}
                          />
                          read {fmtDateTime(article.lastReadAt)}
                        </span>
                        <button
                          type="button"
                          disabled={!online}
                          onClick={(e) => { e.stopPropagation(); setGoing([article]); }}
                          className="hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) cursor-pointer disabled:opacity-40"
                          style={{ textDecoration: "underline", textUnderlineOffset: "2px", alignSelf: "flex-start" }}
                        >
                          delete
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
            </div>
          ))}

          {/* Scroll sentinel: loads the next page only if you actually reach it. */}
          {visibleCount < sorted.length && (
            <div
              ref={sentinelRef}
              className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono"
              style={{ textAlign: "center", padding: "1rem 0", fontSize: "0.65rem" }}
            >
              {visible.length} of {sorted.length}
              <button
                onClick={() => setVisibleCount((c) => Math.min(c + PAGE_SIZE, sorted.length))}
                className="hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)"
                style={{ marginLeft: "0.5rem", cursor: "pointer", textDecoration: "underline", textUnderlineOffset: "2px" }}
              >
                load more
              </button>
            </div>
          )}
        </div>
      )}
      <footer data-public className={`mt-8 pt-4 border-t ${LINE} space-y-1.5`}>
        <AiLine />
        <p data-story="privacy" className={`text-xs ${MUTED}`}>
          Only you can see your library, except an article you share.{" "}
          {settings && !settings.subscriptions && !account.on && "Some free AI services keep what they are sent, so don’t add anything confidential."}
        </p>
      </footer>
      {going.length > 0 && (
        <ConfirmModal
          title={going.length > 1 ? `Delete ${going.length} articles?` : "Delete this article?"}
          body={`${going.length > 1 ? "They leave" : `“${going[0].title}” leaves`} your library for good. A PDF in your Drive folder stays there and isn’t brought in again.`}
          confirmLabel="Delete" destructive onCancel={() => setGoing([])} onConfirm={() => void handleDelete()}
        />
      )}
      {confirmUnpin && (
        <ConfirmModal
          title="Remove download?"
          body={`“${confirmUnpin.article.title}”${
            confirmUnpin.bytes > 0 ? `

Frees ≈${fmtBytes(confirmUnpin.bytes)} on this device.` : ""
          }
The article stays in your library and can be downloaded again anytime.`}
          confirmLabel="Remove"
          destructive
          onConfirm={async () => {
            const id = confirmUnpin.article.id;
            setConfirmUnpin(null);
            try {
              await unpinArticleAll(id);
            } catch (err) {
              console.error(`Unpin failed for ${id}:`, err);
            }
            refreshPins();
          }}
          onCancel={() => setConfirmUnpin(null)}
        />
      )}
    </div>
  );
}
