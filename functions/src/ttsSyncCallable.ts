import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { requirePerson, requireOwnArticle } from "./auth";
import { metered } from "./meter";
import { MODAL_SECRETS, serverOf } from "./selfHosted";
import { generateWordTimestamps } from "./ttsSync";

/** Word timings for a narration that has none yet. */
export const generateTtsSync = onCall(
  {
    timeoutSeconds: 600,
    memory: "1GiB",
    secrets: MODAL_SECRETS,
  },
  async (request) => {
    const uid = await requirePerson(request.auth);

    // Without a server for it the audio still plays, only without the highlighted words.
    const server = await serverOf(uid);
    if (!server?.urls.align) return { success: false };

    const { articleId, level, voiceSuffix } = request.data as {
      articleId: string;
      level: string;
      voiceSuffix?: string;
    };

    if (!articleId || !level) {
      throw new HttpsError("invalid-argument", "articleId and level are required.");
    }

    // Custom voices store audio under a voice-suffixed path
    // (tts-full--{voiceId}.mp3). Only allow the "--{id}" shape we generate.
    const suffix = typeof voiceSuffix === "string" && /^--[A-Za-z0-9_-]+$/.test(voiceSuffix)
      ? voiceSuffix
      : "";

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const snap = await articleRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Article not found.");
    }

    const article = snap.data()!;
    requireOwnArticle(uid, article);

    const text = article.earText || article.hearText || article.fullText || "";
    if (!text) {
      throw new HttpsError("failed-precondition", "Article has no text.");
    }

    // Sync docs are namespaced by voice, mirroring the audio cache keys, so a
    // second voice's timings don't clobber the first's: ttsSync/{level}{suffix}.
    const syncRef = db.collection("articles").doc(articleId)
      .collection("ttsSync").doc(`${level}${suffix}`);
    const existingSync = await syncRef.get();
    if (existingSync.exists) {
      console.log(`generateTtsSync: sync data already exists for ${articleId}/${level}${suffix}`);
      return { success: true };
    }

    const bucket = admin.storage().bucket();
    const wavPath = `articles/${articleId}/tts-${level}${suffix}.wav`;
    const mp3Path = `articles/${articleId}/tts-${level}${suffix}.mp3`;
    const [[wavExists], [mp3Exists]] = await Promise.all([
      bucket.file(wavPath).exists(),
      bucket.file(mp3Path).exists(),
    ]);

    let audioPath: string;
    if (wavExists) {
      audioPath = wavPath;
    } else if (mp3Exists) {
      audioPath = mp3Path;
    } else {
      throw new HttpsError(
        "failed-precondition",
        "Full TTS audio not found. Generate TTS first.",
      );
    }

    // No stored chunk spans for pre-existing audio, so the aligner uses its
    // self-anchoring window mode.
    await metered(uid, () => generateWordTimestamps(server, articleId, level, audioPath, text, suffix));

    return { success: true };
  },
);

/**
 * Callable to delete the ttsSync/{level} doc for an article. Firestore
 * security rules block client writes to ttsSync, so deletion must go
 * through this callable. Also clears any fast-{level} sync doc so the
 * client UI fully resets to "no sync" state.
 */
export const deleteTtsSync = onCall(
  { timeoutSeconds: 60 },
  async (request) => {
    const uid = await requirePerson(request.auth);

    const { articleId, level, voiceSuffix } = request.data as {
      articleId: string;
      level: string;
      voiceSuffix?: string;
    };

    if (!articleId || !level) {
      throw new HttpsError("invalid-argument", "articleId and level are required.");
    }

    const suffix = typeof voiceSuffix === "string" && /^--[A-Za-z0-9_-]+$/.test(voiceSuffix)
      ? voiceSuffix
      : "";

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    requireOwnArticle(uid, (await articleRef.get()).data());
    const syncCol = articleRef.collection("ttsSync");
    await Promise.all([
      syncCol.doc(`${level}${suffix}`).delete(),
      // No suffix passed ⇒ legacy behavior: also clear the fast-tier sync doc.
      ...(suffix ? [] : [syncCol.doc(`fast-${level}`).delete()]),
    ]);

    return { success: true };
  },
);
