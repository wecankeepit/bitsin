/**
 * Trip mode: make an article completely readable and listenable with the radio
 * off, in one gesture.
 *
 * A "pin" is (article, level, voice). Everything a pin needs lives on the
 * device afterwards: the text and both renderings, the audio blob for the
 * pinned voice, the word timings, and the hero image. The `pins` store is the
 * ledger — it's what lets the UI say "this article is ready" and what makes
 * unpinning give the disk back.
 */
import type { Article, SummaryLevel } from "../types";
import { voiceSuffix } from "../types";
import { fetchArticle, fetchTtsSync } from "./api";
import {
  cacheArticleText,
  cacheSyncData,
  deleteCachedArticle,
  deleteCachedAudio,
  deleteCachedSync,
  downloadAndCacheAudio,
  getCachedAudio,
  getCachedSync,
  getAllPins,
  putPin,
  deletePin,
  pinKey,
  type PinRecord,
} from "./cache";

export interface PinOptions {
  level: SummaryLevel;
  /** Voice selector ("voice:{id}" or a built-in model id), or "" for default. */
  voice: string;
  onProgress?: (step: string) => void;
}

export interface PinResult {
  articleId: string;
  bytes: number;
  items: PinRecord["items"];
  /** Non-fatal problems — a pin with no audio is still worth having. */
  warnings: string[];
}

function fullMetaFor(article: Article, level: string, suffix: string) {
  const files = article.ttsFiles || {};
  return files[`full-${level}${suffix}`] || (suffix ? undefined : files[`gemini-${level}`]);
}

function fastMetaFor(article: Article, level: string) {
  return (article.ttsFiles || {})[`fast-${level}`];
}

/**
 * Ask the browser to stop treating our storage as disposable. Chrome/Android
 * evicts "best effort" origins silently under disk pressure — which is exactly
 * the night-before-the-flight failure mode. Safe to call repeatedly.
 */
export async function ensurePersistentStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export interface StorageEstimate {
  usage: number;
  quota: number;
  persisted: boolean;
}

export async function getStorageEstimate(): Promise<StorageEstimate | null> {
  try {
    if (!navigator.storage?.estimate) return null;
    const est = await navigator.storage.estimate();
    const persisted = navigator.storage.persisted
      ? await navigator.storage.persisted()
      : false;
    return { usage: est.usage || 0, quota: est.quota || 0, persisted };
  } catch {
    return null;
  }
}

/** Rough on-disk cost of pinning these articles, from the server-side sizes. */
export function estimatePinBytes(
  articles: Article[],
  opts: { level: SummaryLevel; voice: string },
): number {
  const suffix = voiceSuffix(opts.voice);
  let total = 0;
  for (const a of articles) {
    total += fullMetaFor(a, opts.level, suffix)?.sizeBytes || 0;
    total += fastMetaFor(a, opts.level)?.sizeBytes || 0;
    // Text + timings are small next to audio but not nothing.
    total += (a.fullText?.length || 0) * 2;
  }
  return total;
}

export async function pinArticle(
  article: Article,
  opts: PinOptions,
): Promise<PinResult> {
  const { level, voice, onProgress } = opts;
  const suffix = voiceSuffix(voice);
  const warnings: string[] = [];
  const items: PinRecord["items"] = {
    text: false, fullAudio: false, fastAudio: false, sync: false, image: false,
  };
  let bytes = 0;

  await ensurePersistentStorage();

  // The list view carries a trimmed article; the full doc has fullHtml/hearHtml.
  let full = article;
  if (!article.fullHtml && !article.hearHtml) {
    onProgress?.("text");
    try {
      const fetched = await fetchArticle(article.id);
      if (fetched) full = fetched;
    } catch (err) {
      warnings.push(`article doc: ${errMsg(err)}`);
    }
  }

  onProgress?.("text");
  try {
    const rec = await cacheArticleText(full.id, {
      title: full.title,
      fullText: full.fullText,
      fullHtml: full.fullHtml,
      hearText: full.hearText,
      hearHtml: full.hearHtml,
    });
    items.text = true;
    bytes += (rec.fullText.length + (full.fullHtml?.length || 0) + (full.hearHtml?.length || 0)) * 2;
  } catch (err) {
    warnings.push(`text: ${errMsg(err)}`);
  }

  onProgress?.("audio");
  const fullMeta = fullMetaFor(full, level, suffix);
  if (fullMeta?.audioUrl) {
    try {
      const existing = await getCachedAudio(full.id, level, "full", suffix);
      const rec = existing || await downloadAndCacheAudio(
        fullMeta.audioUrl, full.id, level, "full", fullMeta.durationSec, suffix,
      );
      items.fullAudio = true;
      bytes += rec.sizeBytes;
    } catch (err) {
      warnings.push(`HD audio: ${errMsg(err)}`);
    }
  } else {
    warnings.push("no HD audio for this voice yet");
  }

  const fastMeta = fastMetaFor(full, level);
  if (fastMeta?.audioUrl) {
    try {
      const existing = await getCachedAudio(full.id, level, "fast");
      const rec = existing || await downloadAndCacheAudio(
        fastMeta.audioUrl, full.id, level, "fast", fastMeta.durationSec,
      );
      items.fastAudio = true;
      bytes += rec.sizeBytes;
    } catch (err) {
      warnings.push(`fast audio: ${errMsg(err)}`);
    }
  }

  onProgress?.("sync");
  try {
    // getDoc both hands us the timings and warms Firestore's own persistent
    // cache, so onSnapshot resolves offline too.
    const sync = await fetchTtsSync(full.id, level, suffix);
    if (sync?.wordTimestamps?.length) {
      await cacheSyncData(full.id, level, sync, suffix);
      items.sync = true;
      bytes += sync.wordTimestamps.length * 64;
    } else if (await getCachedSync(full.id, level, suffix)) {
      items.sync = true;
    } else {
      warnings.push("no word timings — playback will work, highlighting won't");
    }
  } catch (err) {
    if (await getCachedSync(full.id, level, suffix)) items.sync = true;
    else warnings.push(`timings: ${errMsg(err)}`);
  }

  if (full.imageUrl) {
    onProgress?.("image");
    // Warms the service worker's CacheFirst image route. We never read these
    // bytes, so a CORS failure is not a reason to give up: retry opaquely,
    // which is exactly what the <img> tag itself does. (Opaque responses are
    // padded in the storage quota, so prefer a real CORS response when the
    // bucket allows one.)
    try {
      await fetch(full.imageUrl, { mode: "cors" });
      items.image = true;
    } catch {
      try {
        await fetch(full.imageUrl, { mode: "no-cors" });
        items.image = true;
      } catch (err) {
        warnings.push(`image: ${errMsg(err)}`);
      }
    }
  }

  onProgress?.("done");
  await putPin({
    key: pinKey(full.id, level, suffix),
    articleId: full.id,
    title: full.title,
    level,
    voiceSuffix: suffix,
    pinnedAt: Date.now(),
    bytes,
    items,
  });
  window.dispatchEvent(new CustomEvent("bitsin:pinsChanged"));

  return { articleId: full.id, bytes, items, warnings };
}

export async function unpinArticle(
  articleId: string,
  level: SummaryLevel,
  voice: string,
): Promise<void> {
  const suffix = voiceSuffix(voice);

  // Voice-specific data goes unconditionally; anything shared with another pin
  // of the same article (the text, the voice-agnostic fast audio) only goes
  // once nothing else depends on it.
  await Promise.all([
    deleteCachedAudio(articleId, level, "full", suffix).catch(() => {}),
    suffix
      ? Promise.resolve()
      : deleteCachedAudio(articleId, level, "gemini").catch(() => {}),
    deleteCachedSync(articleId, level, suffix).catch(() => {}),
  ]);

  const remaining = (await getAllPins()).filter(
    (p) => p.articleId === articleId && p.key !== pinKey(articleId, level, suffix),
  );
  if (!remaining.some((p) => p.level === level)) {
    await deleteCachedAudio(articleId, level, "fast").catch(() => {});
  }
  if (remaining.length === 0) {
    await deleteCachedArticle(articleId).catch(() => {});
  }

  await deletePin(articleId, level, suffix);
  window.dispatchEvent(new CustomEvent("bitsin:pinsChanged"));
}

/**
 * Remove every on-device copy of one article — all levels and all voices.
 * This is the "free up space" gesture: the bulk unpin only clears the
 * currently-selected voice, which strands pins made under other voices.
 * Returns the bytes freed (from the pin ledger's estimates).
 */
export async function unpinArticleAll(articleId: string): Promise<number> {
  const mine = (await getAllPins()).filter((p) => p.articleId === articleId);
  let freed = 0;
  for (const p of mine) {
    freed += p.bytes || 0;
    await Promise.all([
      deleteCachedAudio(articleId, p.level, "full", p.voiceSuffix).catch(() => {}),
      p.voiceSuffix
        ? Promise.resolve()
        : deleteCachedAudio(articleId, p.level, "gemini").catch(() => {}),
      deleteCachedAudio(articleId, p.level, "fast").catch(() => {}),
      deleteCachedSync(articleId, p.level, p.voiceSuffix).catch(() => {}),
    ]);
    await deletePin(articleId, p.level, p.voiceSuffix);
  }
  await deleteCachedArticle(articleId).catch(() => {});
  window.dispatchEvent(new CustomEvent("bitsin:pinsChanged"));
  return freed;
}

export async function getPins(): Promise<PinRecord[]> {
  try {
    return await getAllPins();
  } catch {
    return [];
  }
}

export async function getPinnedIds(): Promise<Set<string>> {
  return new Set((await getPins()).map((p) => p.articleId));
}

export async function getPinnedBytes(): Promise<number> {
  return (await getPins()).reduce((sum, p) => sum + (p.bytes || 0), 0);
}

// --- Bulk text prefetch ----------------------------------------------------

/** localStorage ledger of article ids whose text we've warmed: {id: timestampMs}. */
const TEXT_PREFETCH_KEY = "bitsin:textPrefetched";
const TEXT_PREFETCH_LIMIT = 100;
const TEXT_PREFETCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const TEXT_PREFETCH_CONCURRENCY = 2;
const TEXT_PREFETCH_DELAY_MS = 250;

/** One pass per session, no retries — a reload gets a fresh chance. */
let textPrefetchRan = false;

function readPrefetchLedger(): Record<string, number> {
  try {
    const raw = localStorage.getItem(TEXT_PREFETCH_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function writePrefetchLedger(ledger: Record<string, number>): void {
  try {
    localStorage.setItem(TEXT_PREFETCH_KEY, JSON.stringify(ledger));
  } catch { /* private mode / quota — worst case we re-warm next session */ }
}

/**
 * Warm the Firestore persistent cache with the text of recent articles so any
 * of them is *readable* (not necessarily listenable) with the radio off — pins
 * remain the only path to offline audio.
 *
 * The Firestore cache IS the store: `fetchArticle` does a getDoc, which lands
 * the full doc (earText/hearHtml/fullHtml) in the persistent cache, and
 * ArticlePage's normal read path then works offline. No separate IndexedDB
 * store, and no eviction concern — the cache is CACHE_SIZE_UNLIMITED
 * (see frontend/src/firebase.ts).
 *
 * Politeness guardrails: only when online and not on Save-Data, two fetches at
 * a time with a pause between batches, abort if the radio drops mid-run, and
 * at most one pass per session. Failures are silent — this is opportunistic.
 */
export async function prefetchRecentArticleTexts(articles: Article[]): Promise<void> {
  try {
    if (textPrefetchRan) return;
    textPrefetchRan = true;

    if (typeof navigator !== "undefined") {
      if (!navigator.onLine) return;
      const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
      if (conn?.saveData) return;
    }

    const pinnedIds = await getPinnedIds();
    const ledger = readPrefetchLedger();
    const now = Date.now();

    const targets = [...articles]
      .sort((a, b) => (b.uploadedAt?.getTime() || 0) - (a.uploadedAt?.getTime() || 0))
      .slice(0, TEXT_PREFETCH_LIMIT)
      .filter((a) => !pinnedIds.has(a.id))
      .filter((a) => a.status !== "processing" && a.status !== "failed")
      .filter((a) => !(ledger[a.id] && now - ledger[a.id] < TEXT_PREFETCH_TTL_MS));

    for (let i = 0; i < targets.length; i += TEXT_PREFETCH_CONCURRENCY) {
      if (typeof navigator !== "undefined" && !navigator.onLine) break;
      const batch = targets.slice(i, i + TEXT_PREFETCH_CONCURRENCY);
      const results = await Promise.allSettled(batch.map((a) => fetchArticle(a.id)));
      results.forEach((res, j) => {
        if (res.status === "fulfilled" && res.value) ledger[batch[j].id] = now;
      });
      // Persist per batch so an aborted run keeps its progress.
      writePrefetchLedger(ledger);
      if (i + TEXT_PREFETCH_CONCURRENCY < targets.length) {
        await new Promise((r) => setTimeout(r, TEXT_PREFETCH_DELAY_MS));
      }
    }
  } catch (err) {
    console.debug("text prefetch skipped:", err);
  }
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
