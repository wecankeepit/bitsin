import { httpsCallable } from "firebase/functions";
import {
  doc,
  getDoc,
  getDocFromCache,
  getDocs,
  getDocsFromCache,
  collection,
  updateDoc,
  query,
  where,
  onSnapshot,
  Timestamp,
  type QuerySnapshot,
  serverTimestamp,
  terminate,
  clearIndexedDbPersistence,
} from "firebase/firestore";
import { signOut } from "firebase/auth";
import { ref as storageRef, uploadBytes } from "firebase/storage";
import { functions, db, auth, storage } from "../firebase";
import { own, SERVER } from "../box";
import { clearAllCaches } from "./cache";
import type { Article, SummaryLevel, ChatMessage, TtsFileMeta } from "../types";

function tsToDate(val: unknown): Date | undefined {
  if (!val) return undefined;
  if (val instanceof Timestamp) return val.toDate();
  if (typeof val === "string") return new Date(val);
  return undefined;
}

function parseTtsFiles(
  raw: Record<string, unknown> | undefined,
): Record<string, TtsFileMeta> | undefined {
  if (!raw) return undefined;
  const result: Record<string, TtsFileMeta> = {};
  for (const [key, val] of Object.entries(raw)) {
    if (!val || typeof val !== "object") continue;
    const v = val as Record<string, unknown>;
    result[key] = {
      durationSec: (v.durationSec as number) || 0,
      sizeBytes: (v.sizeBytes as number) || 0,
      createdAt: v.createdAt instanceof Timestamp
        ? v.createdAt.toDate()
        : new Date((v.createdAt as string) || 0),
      audioUrl: (v.audioUrl as string) || "",
      verified: typeof v.verified === "boolean" ? v.verified : undefined,
    };
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function toArticle(id: string, data: Record<string, unknown>): Article {
  return {
    id,
    userId: (data.userId as string) || undefined,
    title: (data.title as string) || "Untitled",
    drudgeTitle: (data.drudgeTitle as string) || undefined,
    sourceUrl: (data.sourceUrl as string) || "",
    fullText: (data.fullText as string) || "",
    fullHtml: (data.fullHtml as string) || undefined,
    earText: (data.earText as string) || undefined,
    hearHtml: (data.hearHtml as string) || undefined,
    hearText: (data.hearText as string) || undefined,
    tags: (data.tags as string[]) || [],
    imageUrl: (data.imageUrl as string) || null,
    imageDark: data.imageDark === true || data.imageDark === undefined,
    createdAt: data.createdAt instanceof Timestamp
      ? data.createdAt.toDate()
      : new Date(data.createdAt as string),
    publishedAt: tsToDate(data.publishedAt),
    uploadedAt: tsToDate(data.uploadedAt),
    lastReadAt: tsToDate(data.lastReadAt),
    summaries: (data.summaries as Article["summaries"]) || {},
    extrapolations: {
      before: (data.extrapolations as Article["extrapolations"])?.before || [],
      after: (data.extrapolations as Article["extrapolations"])?.after || [],
    },
    ttsLastPosition: (data.ttsLastPosition as Article["ttsLastPosition"]) || {},
    ttsPositions: (data.ttsPositions as Article["ttsPositions"]) || undefined,
    ttsFiles: parseTtsFiles(data.ttsFiles as Record<string, unknown> | undefined),
    spineReady: data.spineReady === true || undefined,
    earsStatus: (data.earsStatus as Article["earsStatus"]) || undefined,
    earsDescribed: data.earsDescribed === true || undefined,
    cleanrMeta: (data.cleanrMeta as Article["cleanrMeta"]) || undefined,
    cleanrNonlang: (data.cleanrNonlang as Article["cleanrNonlang"]) || undefined,
    driveFileId: (data.driveFileId as string) || undefined,
    driveFileName: (data.driveFileName as string) || undefined,
    driveUrl: (data.driveUrl as string) || (data.driveFileId ? `https://drive.google.com/file/d/${data.driveFileId}/view` : undefined),
    pdfWordCount: (data.pdfWordCount as number) || undefined,
    processedAt: tsToDate(data.processedAt),
    shared: data.shared === true || undefined,
    activeFullVoice: (data.activeFullVoice as string) || undefined,
    status: (data.status as Article["status"]) || undefined,
    ingestError: (data.ingestError as string) || undefined,
    unlabelled: data.unlabelled === true || undefined,
    eyesSource: data.eyesSource === "html" ? "html" : undefined,
  };
}

/** Live view of one article, for pages waiting on a directly-ingested PDF. */
export function watchArticle(
  articleId: string,
  onChange: (article: Article) => void,
): () => void {
  return onSnapshot(doc(db, "articles", articleId), (snap) => {
    if (snap.exists()) onChange(toArticle(snap.id, snap.data()));
  });
}

/** Toggle public share access for an article (owner-only; gated by rules). */
export async function setArticleShared(
  articleId: string,
  shared: boolean,
): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), { shared });
}

/**
 * Set the active full-TTS voice for an article (owner-only; gated by rules).
 * The selector is a "voice:{id}" custom voice or a built-in model id; the value
 * also drives the voice anonymous viewers hear on a shared link.
 */
export async function setArticleActiveVoice(
  articleId: string,
  voice: string,
): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), { activeFullVoice: voice });
}

export async function fetchArticle(articleId: string): Promise<Article | null> {
  const ref = doc(db, "articles", articleId);
  // Same offline discipline as fetchArticles: opening an article with the
  // radio off must never hang on a server round-trip. Cache answers when the
  // browser says offline; online gets a bounded window before the cache
  // steps in (a half-dead radio can stall getDoc for minutes otherwise).
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    try {
      const snap = await getDocFromCache(ref);
      if (snap.exists()) return toArticle(snap.id, snap.data());
    } catch { /* not cached — fall through */ }
  }
  const settled = getDoc(ref).then(
    (snap) => ({ ok: true as const, snap }),
    (err) => ({ ok: false as const, err }),
  );
  const raced = await Promise.race([
    settled,
    new Promise<null>((res) => setTimeout(() => res(null), 6000)),
  ]);
  // Somebody else's, and not shared (any more).
  if (raced && !raced.ok && raced.err?.code === "permission-denied") throw raced.err;
  if (raced?.ok) {
    return raced.snap.exists() ? toArticle(raced.snap.id, raced.snap.data()) : null;
  }
  try {
    const snap = await getDocFromCache(ref);
    if (snap.exists()) return toArticle(snap.id, snap.data());
  } catch { /* fall through */ }
  const final = await settled;
  if (final.ok) return final.snap.exists() ? toArticle(final.snap.id, final.snap.data()) : null;
  throw new Error("Article unavailable: no connection and not cached");
}

export async function fetchArticles(): Promise<Article[]> {
  const user = auth.currentUser;
  if (!user) return [];
  const q = query(collection(db, "articles"), where("userId", "==", user.uid));
  const fromSnap = (snap: QuerySnapshot) =>
    snap.docs.map((d) => toArticle(d.id, d.data()));

  // Returning to the list with the radio off must never hang on a server
  // round-trip: when the browser says offline, the persistent cache answers
  // immediately. (An empty cache falls through to the normal path.)
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    try {
      const snap = await getDocsFromCache(q);
      if (!snap.empty) return fromSnap(snap);
    } catch { /* nothing cached yet */ }
  }

  // Online — or claiming to be. A half-dead radio (sleep/wake, elevator,
  // airplane mode races) can stall getDocs for minutes before the SDK
  // notices. Give the server a fair window, then serve the cache; only when
  // the cache is empty too (first run) is waiting the better option.
  const settled = getDocs(q).then(
    (snap) => ({ ok: true as const, snap }),
    () => ({ ok: false as const }),
  );
  const raced = await Promise.race([
    settled,
    new Promise<null>((res) => setTimeout(() => res(null), 6000)),
  ]);
  if (raced?.ok) return fromSnap(raced.snap);
  try {
    const snap = await getDocsFromCache(q);
    if (!snap.empty) return fromSnap(snap);
  } catch { /* fall through */ }
  const final = await settled;
  if (final.ok) return fromSnap(final.snap);
  throw new Error("Articles unavailable: no connection and nothing cached yet");
}

export async function updateLastRead(articleId: string): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), {
    lastReadAt: serverTimestamp(),
  });
}

export async function clearLastRead(articleId: string): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), {
    lastReadAt: null,
  });
}

/** The functions give an answer nine minutes at most. */
const ANSWER = 570_000;

/** Whether OpenRouter was signed in to in the box at the foot of the page. */
const hasPass = () => own().on && !own().plans;

/**
 * Calls a function that asks an AI. The answer comes from the reader's own subscriptions, through a bloomwinnow of theirs, unless
 * OpenRouter was signed in to: then a pass for that account, good for five minutes, goes with the call.
 */
async function asking<T>(name: string, data: Record<string, unknown>, timeout = ANSWER): Promise<T> {
  const pass = hasPass() ? await own().pass() : undefined;
  return (await httpsCallable<Record<string, unknown>, T>(functions, name, { timeout })(pass ? { ...data, pass } : data)).data;
}

/**
 * Whether the functions can answer: with OpenRouter or a bloomwinnow of the reader's own. Everybody else asks `reader` below, on free
 * AI or in onebrowser's window, and gets the same things written, kept in the same place.
 */
export async function hasOwnAi(): Promise<boolean> {
  return hasPass() || (!own().on && !!(await getSettings().catch(() => null))?.subscriptions);
}

/** Said where a thing needs an AI account of the reader's own: free AI can't draw, or takes too little text. */
export const NEEDS_OWN_AI = "This needs an AI account of your own. Connect one in Settings, under “Who answers”.";

export class ReaderError extends Error {}

async function post<T>(body: Record<string, unknown>): Promise<T> {
  const token = await auth.currentUser!.getIdToken();
  let res: Response;
  try {
    res = await fetch(`${SERVER}/reader`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  } catch { throw new ReaderError(navigator.onLine ? "bitsin could not be reached. Try again." : "You are offline, and this needs a connection."); }
  const got = await res.json().catch(() => ({}));
  if (got.account === "signin") own().lost();
  if (!res.ok) throw new ReaderError(got.error || "That did not work. Try again.");
  return got as T;
}

/** A question to free AI, or to what the box holds. */
async function ask<T extends object>(body: Record<string, unknown>): Promise<T> {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    const got = await own().through((more) => post<T & { cost?: number | null }>({ ...body, zone, ...more }));
    if (own().on) own().spent(got.cost);
    return got;
  } catch (e) {
    if (e instanceof ReaderError) throw e;
    const { say, message } = e as { say?: unknown; message?: string };
    throw new ReaderError(typeof say === "string" ? say : message || "That did not work. Try again.");
  }
}

export async function summarize(id: string, level: SummaryLevel): Promise<string> {
  return (await hasOwnAi() ? await asking<{ text: string }>("summarize", { articleId: id, level }) : await ask<{ text: string }>({ do: "shorten", id, level })).text;
}

export async function extrapolate(id: string, direction: "before" | "after"): Promise<string> {
  return (await hasOwnAi() ? await asking<{ text: string }>("extrapolate", { articleId: id, direction }) : await ask<{ text: string }>({ do: "extend", id, direction })).text;
}

export async function chatWithArticle(id: string, messages: ChatMessage[], currentText: string, level: SummaryLevel): Promise<string> {
  if (await hasOwnAi()) return (await asking<{ response: string }>("chatWithArticle", { articleId: id, messages, currentText })).response;
  return (await ask<{ text: string }>({ do: "chat", id, level, messages })).text;
}

/** A title, a headline and tags, for an article that was added without any AI. */
export async function labelArticle(id: string): Promise<Pick<Article, "title" | "drudgeTitle" | "tags">> {
  if (await hasOwnAi()) return asking("labelArticle", { articleId: id });
  const { title, headline, tags } = await ask<{ title: string; headline: string; tags: string[] }>({ do: "label", id });
  return { title, drudgeTitle: headline, tags };
}

/** Which pieces of a page that is being saved make up its article, as runs of their numbers. */
export async function tidy(page: string): Promise<[number, number][]> {
  return (await hasOwnAi() ? await asking<{ keep: [number, number][] }>("tidyPage", { page }) : await ask<{ keep: [number, number][] }>({ do: "tidy", page })).keep;
}

// --- Adding by hand, and taking out ---

const MOST_PDF = 20 * 1024 * 1024;

/** What was added, and whether it is a PDF that still has to be read: `reprocessArticle` does that. */
interface Added { id: string; unread: boolean }
export const addLink = (url: string) => post<Added>({ do: "add", kind: "link", url });
export const addText = (text: string) => post<Added>({ do: "add", kind: "text", text });
export async function addPdf(file: File): Promise<Added> {
  if (file.size > MOST_PDF) throw new ReaderError("That PDF is over 20 MB, which is the most.");
  const pdf = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ""));
    reader.onerror = () => reject(new ReaderError("That file could not be opened."));
    reader.readAsDataURL(file);
  });
  return post<Added>({ do: "add", kind: "pdf", pdf, name: file.name });
}
/** A picture on a page that is being saved, whose site doesn't hand it to other sites' pages. */
export async function fetchPicture(url: string): Promise<Blob> {
  const { type, data } = await post<{ type: string; data: string }>({ do: "picture", url });
  return new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type });
}
export const removeArticle = (id: string) => post<object>({ do: "remove", id });

/** Signs out and takes what this browser kept of the library with it: the next person here may be somebody else. */
export async function signOutHere(): Promise<void> {
  await signOut(auth);
  try { localStorage.removeItem(SETTINGS_MIRROR_KEY); sessionStorage.clear(); } catch { /* storage unavailable */ }
  await clearAllCaches().catch(() => {});
  try { await terminate(db); await clearIndexedDbPersistence(db); } catch { /* another tab still has it open */ }
  window.location.assign("/");
}

/** Deletes the library and the account. */
export async function leaveBitsin(): Promise<void> {
  await post<object>({ do: "leave" });
  await signOutHere();
}

export async function generateTts(
  articleId: string,
  level: string,
  opts?: { force?: boolean; voice?: string },
): Promise<{ audioUrl: string; durationSec?: number; key?: string }> {
  const fn = httpsCallable<
    { articleId: string; level: string; force?: boolean; voice?: string },
    { audioUrl: string; durationSec?: number; key?: string }
  >(functions, "generateTts", { timeout: 1_800_000 });
  // "voice:{id}" or "model:{id}"; without one, the voice picked in Settings.
  const voice = opts?.voice || undefined;
  const result = await fn({ articleId, level, force: opts?.force, voice });
  return result.data;
}

export async function generateArticleImage(articleId: string): Promise<{ imageUrl: string; imageDark?: boolean }> {
  return asking("generateArticleImage", { articleId }, 900_000);
}

/**
 * Stable per-browser id so each device writes its own playback-position slot.
 * That makes offline write replay safe: a stale device reconnecting can only
 * overwrite its own slot, never a fresher position from another device.
 */
function deviceId(): string {
  try {
    let id = localStorage.getItem("bitsin:deviceId");
    if (!id) {
      id = Math.random().toString(36).slice(2, 10);
      localStorage.setItem("bitsin:deviceId", id);
    }
    return id;
  } catch {
    return "nolocal";
  }
}

export async function saveTtsPosition(
  articleId: string,
  level: SummaryLevel,
  position: number,
): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), {
    // Legacy last-writer-wins field, kept for older clients/rollback.
    [`ttsLastPosition.${level}`]: position,
    // Per-device slot with capture time; readers take the freshest slot.
    [`ttsPositions.${level}.${deviceId()}`]: { pos: position, at: Date.now() },
  });
}

/** Freshest saved playback position across devices (falls back to legacy). */
export function resolveTtsPosition(
  article: Pick<Article, "ttsLastPosition" | "ttsPositions">,
  level: SummaryLevel,
): number {
  const slots = article.ttsPositions?.[level];
  if (slots) {
    let best: { pos: number; at: number } | null = null;
    for (const slot of Object.values(slots)) {
      if (slot && typeof slot.at === "number" && (!best || slot.at > best.at)) best = slot;
    }
    if (best) return best.pos || 0;
  }
  return article.ttsLastPosition?.[level] || 0;
}

export interface SyncResult {
  added: { articleId: string; title: string }[];
  errors: { fileName: string; error: string }[];
  remaining?: number;
  found?: number;
  message: string;
}

export async function syncDrive(): Promise<SyncResult> {
  return asking("sync_drive", {}, 1_800_000);
}

export async function bulkSync(scanLimit = 500, batchSize = 25): Promise<SyncResult> {
  return asking("bulk_sync", { scanLimit, batchSize }, 1_800_000);
}

// --- Batch Processing ---

export async function reprocessArticle(
  articleId: string,
): Promise<{ articleId: string; title: string; pipeline: string }> {
  return asking("reprocess_article", { articleId }, 1_800_000);
}

export interface GenerateEarsResult {
  built: boolean;
  reason?: string;
  earText?: string;
}

export async function generateEars(articleId: string, opts?: { force?: boolean }): Promise<GenerateEarsResult> {
  return asking("generateEars", { articleId, force: opts?.force }, 1_800_000);
}

export interface DescribeEarsResult {
  described: boolean;
  count: number;
  reason?: string;
}

export async function describeEars(articleId: string): Promise<DescribeEarsResult> {
  return asking("describe_ears", { articleId }, 1_800_000);
}

// --- Narration queue ------------------------------------------------------

export type NarrationStatus = "queued" | "running" | "done" | "skipped" | "failed";

export interface NarrationJob {
  articleId: string;
  title: string;
  status: NarrationStatus;
  attempts: number;
  error: string | null;
  voice: string;
}

/**
 * Hand a batch of articles to the server-side queue. Resolves as soon as the
 * jobs are written, so the caller can navigate away — the work continues
 * without the page. Watch progress with `subscribeNarrationJobs`.
 */
export async function enqueueNarration(
  articleIds: string[],
  voice: string,
): Promise<{ enqueued: number; articleIds: string[]; errors: string[] }> {
  const fn = httpsCallable<
    { articleIds: string[]; voice: string },
    { enqueued: number; articleIds: string[]; errors: string[] }
  >(functions, "enqueueNarration", { timeout: 120_000 });
  return (await fn({ articleIds, voice })).data;
}

/**
 * Live view of the queue. Jobs are keyed by article id, so this is the same
 * stream whichever device is watching — start a batch on a laptop and the
 * tablet sees it too.
 */
export function subscribeNarrationJobs(
  onJobs: (jobs: Record<string, NarrationJob>) => void,
): () => void {
  const uid = auth.currentUser?.uid;
  if (!uid) return () => {};
  return onSnapshot(query(collection(db, "ttsJobs"), where("uid", "==", uid)), (snap) => {
    const out: Record<string, NarrationJob> = {};
    snap.forEach((d) => {
      const v = d.data() as Partial<NarrationJob>;
      out[d.id] = {
        articleId: d.id,
        title: v.title || d.id,
        status: (v.status as NarrationStatus) || "queued",
        attempts: v.attempts || 0,
        error: v.error ?? null,
        voice: v.voice || "",
      };
    });
    onJobs(out);
  }, (err) => console.warn("narration jobs subscription:", err));
}

// --- Settings ---

export interface VoiceSkin {
  id: string;
  displayName: string;
  provider: "fal_qwen3" | "fish_audio" | "deepinfra" | "selfhosted";
  tier: 1 | 2 | 3;
  mode: "embedding" | "voice_id" | "finetune";
  baseModel?: "dots_tts" | "chatterbox";
  trainKind?: "lora" | "full";
  evalGroupId?: string;
  status: "pending" | "training" | "ready" | "failed";
  error?: string;
  createdAt: number;
}

export type FinetuneBaseModel = "dots_tts" | "chatterbox";

export interface UserSettingsResponse {
  /** The voice picked to read aloud, "voice:{id}" or "model:{id}"; empty for the browser's own. */
  narrator: string;
  /** The Drive folder that is watched for new PDFs, as its reader named it; empty for none. */
  driveFolderId: string;
  driveFolderName: string;
  /** The folder that is watched, also when it is the one set up with the site; empty for none. */
  watched: string;
  /** Why the folder couldn't be read the last time. */
  driveProblem: string;
  voiceSkins: Record<string, VoiceSkin>;
  /** Whether this account runs the site. */
  house: boolean;
  /** The voice server, the key pages are saved with and the Drive archive: the site's, the reader's own, or none. */
  server: "site" | "own" | "";
  saving: "site" | "own" | "";
  archive: "site" | "own" | "";
  /** Whether the voice server matches words to audio, and whether it trains voices. */
  timings: boolean;
  trains: boolean;
  /** Whose bloomwinnow answers: the site's own (its owner's alone), one of the reader's, or none. */
  subscriptions: "site" | "own" | "";
}

/** A voice Bloomwinnow offers. */
export interface OfferedVoice {
  id: string;
  title: string;
  tier: "paid" | "free";
  usdPer1kChars?: number;
  available: boolean;
  why?: string;
}

export async function listVoices(): Promise<OfferedVoice[]> {
  return (await httpsCallable<Record<string, never>, { voices: OfferedVoice[] }>(functions, "listVoices")({})).data.voices;
}

const SETTINGS_MIRROR_KEY = "bitsin:settings";

/**
 * Settings come from a callable, so they are unreachable offline — and they
 * carry `narrator`, which is what tells the app *which voice it reads with*. Audio, sync docs and cache keys are all namespaced by that voice, so
 * an app that has forgotten it looks in the wrong slot and reports pinned
 * articles as unavailable. Mirror the last good response and serve it when the
 * callable can't be reached.
 */
export async function getSettings(): Promise<UserSettingsResponse> {
  const uid = auth.currentUser?.uid;
  if (settled?.uid !== uid) settled = { uid, settings: askSettings(uid) };
  const mine = settled!;
  mine.settings.catch(() => { if (settled === mine) settled = null; });
  return mine.settings;
}

/** Asked once a visit, and again after a change. */
let settled: { uid?: string; settings: Promise<UserSettingsResponse> } | null = null;

async function askSettings(uid?: string): Promise<UserSettingsResponse> {
  try {
    const { data } = await httpsCallable<Record<string, never>, UserSettingsResponse>(functions, "getSettings")({});
    try {
      localStorage.setItem(SETTINGS_MIRROR_KEY, JSON.stringify({ ...data, uid }));
    } catch {
      // Private mode / quota — the app still works, it just won't survive offline.
    }
    return data;
  } catch (err) {
    try {
      const cached = JSON.parse(localStorage.getItem(SETTINGS_MIRROR_KEY) || "null");
      // One from before settings were kept by person has no uid.
      if (cached && (cached.uid === uid || !cached.uid)) return { ...cached, narrator: cached.narrator || "" };
    } catch {
      // Fall through to the original error — a corrupt mirror is not a reason
      // to report something other than what actually failed.
    }
    throw err;
  }
}

export async function updateUserSettings(
  data: {
    narrator?: string; bloomwinnowKey?: string; voiceName?: { id: string; name: string };
    server?: { addresses: string; secret: string } | null; archive?: { address: string; secret: string } | null;
    /** "new" makes a key, which comes back this once; "" deletes it. */
    saving?: "new" | "";
  },
): Promise<{ ok: boolean; key?: string }> {
  const { data: got } = await httpsCallable<typeof data, { ok: boolean; key?: string }>(functions, "updateSettings")(data);
  settled = null;
  return got;
}

/** A Drive folder is shared with this address, bitsin's own (DRIVE_ACCOUNT in functions-python/main.py). */
export const DRIVE_ACCOUNT = `${import.meta.env.VITE_FIREBASE_PROJECT_ID}@appspot.gserviceaccount.com`;

/** Has a Drive folder watched, given by the address of its page; empty for none. Throws, in words, when it can't be. */
export async function setDriveFolder(folder: string): Promise<{ folderId: string; name: string; found: number }> {
  const { data } = await httpsCallable<{ folder: string }, { folderId: string; name: string; found: number }>(functions, "set_drive_folder", { timeout: 60_000 })({ folder });
  settled = null;
  return data;
}

export interface WordTimestamp {
  word: string;
  start: number;
  end: number;
  charStart: number;
  charEnd: number;
}

export interface TtsSyncData {
  wordTimestamps: WordTimestamp[];
  wordCount: number;
}

export async function fetchTtsSync(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<TtsSyncData | null> {
  const ref = doc(db, "articles", articleId, "ttsSync", `${level}${voiceSuffix}`);
  const snap = await getDoc(ref);
  if (!snap.exists()) return null;
  return snap.data() as TtsSyncData;
}

export function subscribeTtsSync(
  articleId: string,
  level: string,
  callback: (data: TtsSyncData | null) => void,
  voiceSuffix = "",
): () => void {
  // Sync docs are namespaced by voice: `ttsSync/${level}${voiceSuffix}`. The
  // default voice uses an empty suffix (the bare `${level}` doc id).
  const ref = doc(db, "articles", articleId, "ttsSync", `${level}${voiceSuffix}`);
  return onSnapshot(ref, (snap) => {
    if (!snap.exists()) {
      callback(null);
      return;
    }
    callback(snap.data() as TtsSyncData);
  });
}

export async function triggerTtsSync(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<void> {
  const fn = httpsCallable<
    { articleId: string; level: string; voiceSuffix?: string },
    { success: boolean }
  >(functions, "generateTtsSync", { timeout: 300_000 });
  await fn({ articleId, level, voiceSuffix });
}

export async function deleteTtsSync(
  articleId: string,
  level: string,
  voiceSuffix = "",
): Promise<void> {
  const fn = httpsCallable<
    { articleId: string; level: string; voiceSuffix?: string },
    { success: boolean }
  >(functions, "deleteTtsSync", { timeout: 30_000 });
  await fn({ articleId, level, voiceSuffix });
}

// --- Custom voice skins ---------------------------------------------------

/** Adds a voice made at Fish Audio, by its id or the address of its page there. */
export async function addVoice(
  displayName: string,
  remoteVoiceId: string,
  consent: { speakerConsent: boolean; ownsRights: boolean },
): Promise<{ voiceId: string; voiceSkin: VoiceSkin }> {
  return (await httpsCallable<Record<string, unknown>, { voiceId: string; voiceSkin: VoiceSkin }>(functions, "addVoice")(
    { displayName, remoteVoiceId, consent },
  )).data;
}

/**
 * Tier 3: upload reference audio and kick off a self-hosted fine-tune (dots.tts
 * and/or Chatterbox). Returns immediately with the skin(s) in `status:"training"`;
 * a Modal job trains on GPU for ~1-3h, then a webhook flips them to "ready".
 */
export async function createFinetuneVoice(
  displayName: string,
  files: File[],
  baseModels: FinetuneBaseModel[],
  consent: { speakerConsent: boolean; ownsRights: boolean },
): Promise<{ voiceSkins: Record<string, VoiceSkin> }> {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new Error("Not signed in.");

  const { voiceId } = (await httpsCallable<{ sizes: number[] }, { voiceId: string }>(functions, "grantRecordings")({ sizes: files.map((f) => f.size) })).data;
  const sourcePaths: string[] = [];
  for (const [i, f] of files.entries()) {
    const p = `training/${uid}/${voiceId}/${i}`;
    await uploadBytes(storageRef(storage, p), f, { contentType: f.type || (f.name.toLowerCase().endsWith(".wav") ? "audio/wav" : "audio/mpeg") });
    sourcePaths.push(p);
  }

  const fn = httpsCallable<
    { voiceId: string; displayName: string; sourcePaths: string[]; baseModels: FinetuneBaseModel[]; consent: typeof consent },
    { voiceSkins: Record<string, VoiceSkin> }
  >(functions, "createFinetuneVoice", { timeout: 120_000 });
  return (await fn({ voiceId, displayName, sourcePaths, baseModels, consent })).data;
}

export async function listVoiceSkins(): Promise<Record<string, VoiceSkin>> {
  const fn = httpsCallable<Record<string, never>, { voiceSkins: Record<string, VoiceSkin> }>(
    functions, "listVoiceSkins",
  );
  return (await fn({})).data.voiceSkins;
}

export async function deleteVoiceSkin(voiceId: string): Promise<void> {
  const fn = httpsCallable<{ voiceId: string }, { ok: boolean }>(functions, "deleteVoiceSkin");
  await fn({ voiceId });
}

/** The new name shows in the article's voice picker too, which gets its names from getSettings. */
export async function renameVoiceSkin(voiceId: string, displayName: string): Promise<void> {
  const name = displayName.trim();
  if (!name) throw new Error("Name cannot be empty.");
  await updateUserSettings({ voiceName: { id: voiceId, name } });
}
