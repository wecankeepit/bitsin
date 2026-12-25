const DB_NAME = "bitsin-cache";
const DB_VERSION = 2;
const ARTICLES_STORE = "articles";
const AUDIO_STORE = "audio";
const SYNC_STORE = "sync";
const PINS_STORE = "pins";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(ARTICLES_STORE)) {
        db.createObjectStore(ARTICLES_STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(AUDIO_STORE)) {
        db.createObjectStore(AUDIO_STORE, { keyPath: "key" });
      }
      // v2: our own copies of the word-timestamp sync data and a pin ledger, so
      // offline playback doesn't depend on Firestore's opaque cache GC.
      if (!db.objectStoreNames.contains(SYNC_STORE)) {
        db.createObjectStore(SYNC_STORE, { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains(PINS_STORE)) {
        db.createObjectStore(PINS_STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function tx(
  db: IDBDatabase,
  store: string,
  mode: IDBTransactionMode,
): IDBObjectStore {
  return db.transaction(store, mode).objectStore(store);
}

function reqPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export interface CachedArticle {
  id: string;
  title: string;
  fullText: string;
  fullHtml?: string;
  hearText?: string;
  hearHtml?: string;
  wordCount: number;
  cachedAt: number;
}

export interface CachedAudio {
  key: string;
  articleId: string;
  level: string;
  tier: "fast" | "full" | "gemini";
  /** Voice cache-key suffix ("--vs_abc") or "" for the default/built-in voice. */
  voiceSuffix?: string;
  blob: Blob;
  durationSec: number;
  sizeBytes: number;
  cachedAt: number;
}

/**
 * Audio blobs are keyed by voice as well as article/level/tier: two custom
 * voices render the *same* text into completely different audio, and without
 * the suffix a pinned clone gets served for whatever voice is selected.
 *
 * The default/built-in voice uses the empty suffix, which is byte-identical to
 * the pre-voice key scheme — so existing on-device caches keep working with no
 * migration. Custom voices deliberately do *not* fall back to the un-suffixed
 * key: that fallback is exactly the collision this key is here to prevent.
 */
function audioKey(
  articleId: string,
  level: string,
  tier: string,
  voiceSuffix = "",
): string {
  return `${articleId}:${tier}-${level}${voiceSuffix}`;
}

export async function cacheArticleText(
  id: string,
  data: {
    title: string;
    fullText: string;
    fullHtml?: string;
    hearText?: string;
    hearHtml?: string;
  },
): Promise<CachedArticle> {
  const db = await open();
  const wordCount = data.fullText.split(/\s+/).filter(Boolean).length;
  const record: CachedArticle = {
    id,
    title: data.title,
    fullText: data.fullText,
    fullHtml: data.fullHtml,
    hearText: data.hearText,
    hearHtml: data.hearHtml,
    wordCount,
    cachedAt: Date.now(),
  };
  await reqPromise(tx(db, ARTICLES_STORE, "readwrite").put(record));
  return record;
}

export async function getCachedArticle(
  id: string,
): Promise<CachedArticle | null> {
  const db = await open();
  return (await reqPromise(tx(db, ARTICLES_STORE, "readonly").get(id))) ?? null;
}

export async function deleteCachedArticle(id: string): Promise<void> {
  const db = await open();
  await reqPromise(tx(db, ARTICLES_STORE, "readwrite").delete(id));
}

export async function cacheAudioBlob(
  articleId: string,
  level: string,
  tier: "fast" | "full" | "gemini",
  blob: Blob,
  durationSec: number,
  voiceSuffix = "",
): Promise<CachedAudio> {
  const db = await open();
  const record: CachedAudio = {
    key: audioKey(articleId, level, tier, voiceSuffix),
    articleId,
    level,
    tier,
    voiceSuffix,
    blob,
    durationSec,
    sizeBytes: blob.size,
    cachedAt: Date.now(),
  };
  await reqPromise(tx(db, AUDIO_STORE, "readwrite").put(record));
  return record;
}

export async function getCachedAudio(
  articleId: string,
  level: string,
  tier: "fast" | "full" | "gemini",
  voiceSuffix = "",
): Promise<CachedAudio | null> {
  const db = await open();
  const hit = await reqPromise(
    tx(db, AUDIO_STORE, "readonly").get(audioKey(articleId, level, tier, voiceSuffix)),
  );
  return hit ?? null;
}

export async function deleteCachedAudio(
  articleId: string,
  level: string,
  tier: "fast" | "full" | "gemini",
  voiceSuffix = "",
): Promise<void> {
  const db = await open();
  await reqPromise(
    tx(db, AUDIO_STORE, "readwrite").delete(audioKey(articleId, level, tier, voiceSuffix)),
  );
}

export interface CacheStatus {
  text: CachedArticle | null;
  fastAudio: CachedAudio | null;
  fullAudio: CachedAudio | null;
  sync: CachedSync | null;
}

export async function getCacheStatus(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<CacheStatus> {
  const [text, fastAudio, fullAudio, legacyGeminiAudio, sync] = await Promise.all([
    getCachedArticle(articleId),
    // The fast tier has no voice dimension.
    getCachedAudio(articleId, level, "fast"),
    getCachedAudio(articleId, level, "full", voiceSuffix),
    // `gemini` is the pre-voice full tier; it only ever meant the default voice.
    voiceSuffix ? Promise.resolve(null) : getCachedAudio(articleId, level, "gemini"),
    getCachedSync(articleId, level, voiceSuffix),
  ]);
  return { text, fastAudio, fullAudio: fullAudio || legacyGeminiAudio, sync };
}

export async function downloadAndCacheAudio(
  audioUrl: string,
  articleId: string,
  level: string,
  tier: "fast" | "full" | "gemini",
  durationSec: number,
  voiceSuffix = "",
): Promise<CachedAudio> {
  const resp = await fetch(audioUrl);
  if (!resp.ok) throw new Error(`Failed to download audio: ${resp.status}`);
  const blob = await resp.blob();
  const record = await cacheAudioBlob(articleId, level, tier, blob, durationSec, voiceSuffix);
  // Let interested UI components (CacheControls, etc.) refresh.
  window.dispatchEvent(new CustomEvent("bitsin:audioCached", {
    detail: { articleId, level, tier, voiceSuffix },
  }));
  return record;
}

/**
 * Attempt to cache the audio at `audioUrl` into IndexedDB IF it's not
 * already cached. Runs in background and never throws. Used to opportunistically
 * populate the local durable cache when the `<audio>` element has already
 * streamed the file from the network: the second fetch() is almost free
 * because the browser serves from its HTTP cache.
 */
export function cacheAudioInBackground(
  audioUrl: string,
  articleId: string,
  level: string,
  tier: "fast" | "full" | "gemini",
  durationSec: number,
  voiceSuffix = "",
): void {
  (async () => {
    try {
      const existing = await getCachedAudio(articleId, level, tier, voiceSuffix);
      if (existing) return;
      await downloadAndCacheAudio(audioUrl, articleId, level, tier, durationSec, voiceSuffix);
    } catch (err) {
      console.warn("cacheAudioInBackground failed:", err);
    }
  })();
}

// --- Word-timestamp sync data --------------------------------------------

export interface CachedSync {
  key: string;
  articleId: string;
  level: string;
  voiceSuffix: string;
  wordTimestamps: unknown[];
  wordCount: number;
  cachedAt: number;
}

function syncKey(articleId: string, level: string, voiceSuffix = ""): string {
  return `${articleId}:${level}${voiceSuffix}`;
}

export async function cacheSyncData(
  articleId: string,
  level: string,
  data: { wordTimestamps: unknown[]; wordCount: number },
  voiceSuffix = "",
): Promise<CachedSync> {
  const db = await open();
  const record: CachedSync = {
    key: syncKey(articleId, level, voiceSuffix),
    articleId,
    level,
    voiceSuffix,
    wordTimestamps: data.wordTimestamps,
    wordCount: data.wordCount,
    cachedAt: Date.now(),
  };
  await reqPromise(tx(db, SYNC_STORE, "readwrite").put(record));
  return record;
}

export async function getCachedSync(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<CachedSync | null> {
  const db = await open();
  const hit = await reqPromise(
    tx(db, SYNC_STORE, "readonly").get(syncKey(articleId, level, voiceSuffix)),
  );
  return hit ?? null;
}

export async function deleteCachedSync(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<void> {
  const db = await open();
  await reqPromise(
    tx(db, SYNC_STORE, "readwrite").delete(syncKey(articleId, level, voiceSuffix)),
  );
}

// --- Pin ledger -----------------------------------------------------------

export interface PinRecord {
  key: string;
  articleId: string;
  title: string;
  level: string;
  voiceSuffix: string;
  pinnedAt: number;
  bytes: number;
  items: {
    text: boolean;
    fullAudio: boolean;
    fastAudio: boolean;
    sync: boolean;
    image: boolean;
  };
}

export function pinKey(articleId: string, level: string, voiceSuffix = ""): string {
  return `${articleId}:${level}${voiceSuffix}`;
}

export async function putPin(record: PinRecord): Promise<void> {
  const db = await open();
  await reqPromise(tx(db, PINS_STORE, "readwrite").put(record));
}

export async function getPin(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<PinRecord | null> {
  const db = await open();
  const hit = await reqPromise(
    tx(db, PINS_STORE, "readonly").get(pinKey(articleId, level, voiceSuffix)),
  );
  return hit ?? null;
}

export async function deletePin(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<void> {
  const db = await open();
  await reqPromise(
    tx(db, PINS_STORE, "readwrite").delete(pinKey(articleId, level, voiceSuffix)),
  );
}

export async function getAllPins(): Promise<PinRecord[]> {
  const db = await open();
  return (await reqPromise(tx(db, PINS_STORE, "readonly").getAll())) as PinRecord[];
}

export async function clearAllCaches(): Promise<void> {
  const db = await open();
  await Promise.all(
    [ARTICLES_STORE, AUDIO_STORE, SYNC_STORE, PINS_STORE].map((s) =>
      reqPromise(tx(db, s, "readwrite").clear()),
    ),
  );
  window.dispatchEvent(new CustomEvent("bitsin:pinsChanged"));
}

export function createBlobUrl(blob: Blob): string {
  return URL.createObjectURL(blob);
}

export function fmtWordCount(count: number): string {
  if (count >= 1000) return `${(count / 1000).toFixed(1)}k`;
  return String(count);
}

export function fmtDuration(seconds: number): string {
  return `${(seconds / 60).toFixed(1)} min`;
}

export function fmtBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
