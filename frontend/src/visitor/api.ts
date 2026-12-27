/**
 * A visitor's own library: read straight from Firestore (their part alone, see firestore.rules), changed through the `reader` function
 * (functions-visitor/). Questions run on free AI or on an AI account of the visitor's own, never on a key of this site's.
 */
import { collection, doc, getDoc, getDocs, onSnapshot, orderBy, query, serverTimestamp, Timestamp, updateDoc, terminate, clearIndexedDbPersistence } from "firebase/firestore";
import { signOut } from "firebase/auth";
import { auth, db } from "../firebase";
import { own, SERVER } from "../box";
import type { Article, ChatMessage, SummaryLevel } from "../types";

export interface Kept {
  id: string;
  title: string;
  headline: string;
  tags: string[];
  kind: "link" | "pdf" | "text";
  sourceUrl: string;
  preview: string;
  words: number;
  createdAt: Date;
  publishedAt?: Date;
  lastReadAt?: Date;
  /** The paragraph where reading aloud stopped. */
  place: number;
}
export interface Text {
  parts: string[];
  tidied: number[];
  summaries: Partial<Record<SummaryLevel, string>>;
  before: string[];
  after: string[];
}

const uid = () => auth.currentUser!.uid;
const listed = (id: string) => doc(db, "visitors", uid(), "articles", id);
const date = (v: unknown) => (v instanceof Timestamp ? v.toDate() : undefined);
const toKept = (id: string, d: Record<string, any>): Kept => ({
  id, title: d.title || "Untitled", headline: d.headline || "", tags: d.tags || [], kind: d.kind, sourceUrl: d.sourceUrl || "", preview: d.preview || "",
  words: d.words || 0, createdAt: date(d.createdAt) || new Date(), publishedAt: date(d.publishedAt), lastReadAt: date(d.lastReadAt), place: d.place || 0,
});

export const watchLibrary = (take: (all: Kept[]) => void, failed: (e: Error) => void) =>
  onSnapshot(query(collection(db, "visitors", uid(), "articles"), orderBy("createdAt", "desc")), (snap) => take(snap.docs.map((d) => toKept(d.id, d.data({ serverTimestamps: "estimate" })))), failed);

export const watchKept = (id: string, take: (one: Kept | null) => void, failed: (e: Error) => void) =>
  onSnapshot(listed(id), (snap) => take(snap.exists() ? toKept(snap.id, snap.data({ serverTimestamps: "estimate" })) : null), failed);

export async function fetchText(id: string): Promise<Text | null> {
  const snap = await getDoc(doc(db, "visitors", uid(), "texts", id));
  return snap.exists() ? (snap.data() as Text) : null;
}

/** Whether an article of somebody else's is open to everybody. */
export const isShared = (id: string) => getDoc(doc(db, "articles", id)).then((snap) => snap.exists(), () => false);

export const markRead = (id: string, read: boolean) => updateDoc(listed(id), { lastReadAt: read ? serverTimestamp() : null });
export const keepPlace = (id: string, place: number) => updateDoc(listed(id), { place });

/** For the page of headlines, which it shares with the owner's library. */
export const asArticles = async (): Promise<Article[]> => (await getDocs(query(collection(db, "visitors", uid(), "articles"), orderBy("createdAt", "desc")))).docs.map((d) => asArticle(toKept(d.id, d.data())));
const asArticle = (k: Kept): Article => ({
  id: k.id, title: k.title, drudgeTitle: k.headline || undefined, tags: k.tags, sourceUrl: k.sourceUrl, fullText: "", imageUrl: null,
  createdAt: k.createdAt, uploadedAt: k.createdAt, lastReadAt: k.lastReadAt, summaries: {}, extrapolations: { before: [], after: [] }, ttsLastPosition: {},
});

/* ── The server ── */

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

/** A question: on free AI, or on what the visitor signed in to. */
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

export const addLink = (url: string) => post<{ id: string }>({ do: "add", kind: "link", url });
export const addText = (text: string) => post<{ id: string }>({ do: "add", kind: "text", text });
export async function addPdf(file: File) {
  if (file.size > 12 * 1024 * 1024) throw new ReaderError("That PDF is over 12 MB, which is the most.");
  const pdf = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^[^,]*,/, ""));
    reader.onerror = () => reject(new ReaderError("That file could not be opened."));
    reader.readAsDataURL(file);
  });
  return post<{ id: string }>({ do: "add", kind: "pdf", pdf, name: file.name });
}
export const label = (id: string) => ask<{ title: string }>({ do: "label", id });
export const shorten = (id: string, level: SummaryLevel) => ask<{ text: string }>({ do: "shorten", id, level });
export const extend = (id: string, direction: "before" | "after") => ask<{ text: string }>({ do: "extend", id, direction });
export const chat = (id: string, level: SummaryLevel, messages: ChatMessage[]) => ask<{ text: string }>({ do: "chat", id, level, messages });
export const tidy = (id: string, part: number) => ask<{ part: number; text: string }>({ do: "tidy", id, part });
export const remove = (id: string) => post<object>({ do: "remove", id });

/** Signs out and takes what this browser kept of the library with it: the next person here may be somebody else. */
export async function signOutHere(): Promise<void> {
  await signOut(auth);
  try { await terminate(db); await clearIndexedDbPersistence(db); } catch { /* another tab still has it open */ }
  window.location.assign("/");
}
export async function leave(): Promise<void> {
  await post<object>({ do: "leave" });
  await signOutHere();
}
