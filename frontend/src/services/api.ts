import { httpsCallable } from "firebase/functions";
import {
  doc,
  getDoc,
  getDocs,
  collection,
  updateDoc,
  query,
  where,
  Timestamp,
  serverTimestamp,
} from "firebase/firestore";
import { functions, db, auth } from "../firebase";
import type { Article, SummaryLevel, ChatMessage } from "../types";

function tsToDate(val: unknown): Date | undefined {
  if (!val) return undefined;
  if (val instanceof Timestamp) return val.toDate();
  if (typeof val === "string") return new Date(val);
  return undefined;
}

function toArticle(id: string, data: Record<string, unknown>): Article {
  return {
    id,
    title: (data.title as string) || "Untitled",
    drudgeTitle: (data.drudgeTitle as string) || undefined,
    sourceUrl: (data.sourceUrl as string) || "",
    fullText: (data.fullText as string) || "",
    fullHtml: (data.fullHtml as string) || undefined,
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
    driveFileId: (data.driveFileId as string) || undefined,
    driveFileName: (data.driveFileName as string) || undefined,
    driveUrl: (data.driveUrl as string) || (data.driveFileId ? `https://drive.google.com/file/d/${data.driveFileId}/view` : undefined),
  };
}

export async function fetchArticle(articleId: string): Promise<Article | null> {
  const snap = await getDoc(doc(db, "articles", articleId));
  if (!snap.exists()) return null;
  return toArticle(snap.id, snap.data());
}

export async function fetchArticles(): Promise<Article[]> {
  const user = auth.currentUser;
  if (!user) return [];
  const snap = await getDocs(
    query(collection(db, "articles"), where("userId", "==", user.uid)),
  );
  return snap.docs.map((d) => toArticle(d.id, d.data()));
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

export async function summarize(
  articleId: string,
  level: SummaryLevel,
): Promise<string> {
  const fn = httpsCallable<
    { articleId: string; level: string },
    { text: string }
  >(functions, "summarize");
  const result = await fn({ articleId, level });
  return result.data.text;
}

export async function extrapolate(
  articleId: string,
  direction: "before" | "after",
): Promise<string> {
  const fn = httpsCallable<
    { articleId: string; direction: string },
    { text: string }
  >(functions, "extrapolate");
  const result = await fn({ articleId, direction });
  return result.data.text;
}

export async function chatWithArticle(
  articleId: string,
  messages: ChatMessage[],
  currentText: string,
): Promise<string> {
  const fn = httpsCallable<
    { articleId: string; messages: ChatMessage[]; currentText: string },
    { response: string }
  >(functions, "chatWithArticle");
  const result = await fn({ articleId, messages, currentText });
  return result.data.response;
}

export async function generateTts(
  articleId: string,
  text: string,
  level: string,
): Promise<{ audioUrl: string }> {
  const fn = httpsCallable<
    { articleId: string; text: string; level: string },
    { audioUrl: string }
  >(functions, "generateTts", { timeout: 600_000 });
  const result = await fn({ articleId, text, level });
  return result.data;
}

export async function generateFastTts(
  articleId: string,
  text: string,
  level: string,
): Promise<{ audioUrl: string }> {
  const fn = httpsCallable<
    { articleId: string; text: string; level: string },
    { audioUrl: string }
  >(functions, "generateFastTts", { timeout: 300_000 });
  const result = await fn({ articleId, text, level });
  return result.data;
}

export async function generatePreviewTts(
  articleId: string,
  text: string,
  level: string,
): Promise<{ audioUrl: string }> {
  const fn = httpsCallable<
    { articleId: string; text: string; level: string },
    { audioUrl: string }
  >(functions, "generatePreviewTts", { timeout: 30_000 });
  const result = await fn({ articleId, text, level });
  return result.data;
}

export async function generateArticleImage(
  articleId: string,
): Promise<{ imageUrl: string; imageDark?: boolean }> {
  const fn = httpsCallable<
    { articleId: string },
    { imageUrl: string; imageDark?: boolean }
  >(functions, "generateArticleImage", { timeout: 120_000 });
  const result = await fn({ articleId });
  return result.data;
}

export async function saveTtsPosition(
  articleId: string,
  level: SummaryLevel,
  position: number,
): Promise<void> {
  await updateDoc(doc(db, "articles", articleId), {
    [`ttsLastPosition.${level}`]: position,
  });
}

export interface SyncResult {
  added: { articleId: string; title: string }[];
  errors: { fileName: string; error: string }[];
  remaining?: number;
  found?: number;
  message: string;
}

export async function syncDrive(): Promise<SyncResult> {
  const fn = httpsCallable<Record<string, never>, SyncResult>(
    functions,
    "sync_drive",
    { timeout: 600_000 },
  );
  const result = await fn({});
  return result.data;
}

export async function bulkSync(
  scanLimit = 500,
  batchSize = 25,
): Promise<SyncResult> {
  const fn = httpsCallable<{ scanLimit: number; batchSize: number }, SyncResult>(
    functions,
    "bulk_sync",
    { timeout: 1_800_000 },
  );
  const result = await fn({ scanLimit, batchSize });
  return result.data;
}

