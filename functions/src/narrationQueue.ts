/**
 * Durable narration queue.
 *
 * Generating full TTS for one article takes 5-11 minutes, most of it waiting on
 * Google STT for word timings. Driving that from the browser — a loop that
 * awaits each article before requesting the next — binds hours of *server* work
 * to the lifetime of a tab: reload the page or let the phone sleep and the
 * remaining articles are simply never requested.
 *
 * So the client no longer orchestrates. `enqueueNarration` writes one job doc
 * per article and hands each to Cloud Tasks, returning in well under a second.
 * `narrateArticle` does the actual work, one article per dispatch, with Cloud
 * Tasks providing retries and the concurrency limit. The client watches the job
 * docs with onSnapshot, so progress survives reloads and shows up on whatever
 * device happens to be open — not just the one that pressed the button.
 *
 * Job docs are keyed by article id, which makes re-enqueueing the same article
 * idempotent: you get one live job per article rather than a pile of duplicates
 * when someone taps the button twice.
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { getFunctions } from "firebase-admin/functions";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import { generateFullTtsForArticle } from "./batchTts";

const geminiApiKeySecret = defineSecret("GEMINI_API_KEY");
const deepinfraApiKeySecret = defineSecret("DEEPINFRA_API_KEY");
const modalSynthUrlSecret = defineSecret("MODAL_SYNTH_URL");
const modalSynthUrlChatterboxSecret = defineSecret("MODAL_SYNTH_URL_CHATTERBOX");
const modalSharedSecret = defineSecret("MODAL_SHARED_SECRET");
const modalAlignUrlSecret = defineSecret("MODAL_ALIGN_URL");
const modalSynthUrlF5Secret = defineSecret("MODAL_SYNTH_URL_F5");

const JOBS = "ttsJobs";
const MAX_BATCH = 200;
/** Counted in the job doc rather than read from the dispatch, so the retry
 *  budget is visible to the client and survives a queue-side redelivery. */
const MAX_ATTEMPTS = 3;

export type NarrationStatus = "queued" | "running" | "done" | "skipped" | "failed";

function jobRef(articleId: string) {
  return admin.firestore().collection(JOBS).doc(articleId);
}

/**
 * Queue full-TTS generation for a set of articles. Returns as soon as the jobs
 * are written — the caller is free to navigate away, close the tab, or sleep
 * the device.
 */
export const enqueueNarration = onCall(
  { timeoutSeconds: 120, memory: "256MiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { articleIds, voice } = request.data as {
      articleIds?: string[];
      voice?: string;
    };

    if (!Array.isArray(articleIds) || articleIds.length === 0) {
      throw new HttpsError("invalid-argument", "articleIds array is required");
    }
    if (articleIds.length > MAX_BATCH) {
      throw new HttpsError("invalid-argument", `At most ${MAX_BATCH} articles per batch.`);
    }

    const db = admin.firestore();
    const queue = getFunctions().taskQueue("narrateArticle");
    const enqueued: string[] = [];
    const errors: string[] = [];

    for (const articleId of articleIds) {
      if (typeof articleId !== "string" || !articleId) continue;
      try {
        // Titles are denormalised onto the job so the progress UI can name what
        // it's working on without the client holding the article list.
        const snap = await db.collection("articles").doc(articleId).get();
        if (!snap.exists) {
          errors.push(`${articleId}: not found`);
          continue;
        }
        await jobRef(articleId).set({
          articleId,
          uid,
          title: snap.data()?.title || articleId,
          voice: voice || "",
          status: "queued" as NarrationStatus,
          attempts: 0,
          error: null,
          enqueuedAt: admin.firestore.FieldValue.serverTimestamp(),
          startedAt: null,
          finishedAt: null,
        }, { merge: true });
        await queue.enqueue({ uid, articleId, voice: voice || "" });
        enqueued.push(articleId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`enqueueNarration: ${articleId}:`, msg);
        errors.push(`${articleId}: ${msg}`);
        await jobRef(articleId).set(
          { status: "failed" as NarrationStatus, error: msg }, { merge: true },
        ).catch(() => undefined);
      }
    }

    return { enqueued: enqueued.length, articleIds: enqueued, errors };
  },
);

/**
 * One article per dispatch. Throwing hands the retry decision to Cloud Tasks;
 * once the attempt budget is spent we record the failure and return normally so
 * the queue stops redelivering a job that will not succeed.
 */
export const narrateArticle = onTaskDispatched(
  {
    secrets: [geminiApiKeySecret, deepinfraApiKeySecret, modalSynthUrlSecret,
      modalSynthUrlChatterboxSecret, modalSharedSecret, modalAlignUrlSecret,
      modalSynthUrlF5Secret],
    timeoutSeconds: 1800,
    memory: "2GiB",
    retryConfig: { maxAttempts: MAX_ATTEMPTS, minBackoffSeconds: 30 },
    // TTS and STT are per-project quotas shared with the rest of the app, and
    // each dispatch pins a 2GiB instance for minutes. Widen this only alongside
    // the provider limits it is protecting.
    rateLimits: { maxConcurrentDispatches: 3 },
  },
  async (request) => {
    const { uid, articleId, voice } = request.data as {
      uid: string; articleId: string; voice?: string;
    };
    if (!uid || !articleId) {
      console.error("narrateArticle: malformed payload", request.data);
      return;
    }

    const ref = jobRef(articleId);
    const attempts = ((await ref.get()).data()?.attempts || 0) + 1;
    await ref.set({
      status: "running" as NarrationStatus,
      attempts,
      startedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, { merge: true });

    try {
      const result = await generateFullTtsForArticle(uid, articleId, voice || undefined);
      await ref.set({
        status: (result.skipped ? "skipped" : "done") as NarrationStatus,
        durationSec: result.durationSec ?? null,
        error: null,
        finishedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
      console.log(`narrateArticle: ${articleId} ${result.skipped ? "skipped" : "done"}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const giveUp = attempts >= MAX_ATTEMPTS;
      console.error(`narrateArticle: ${articleId} attempt ${attempts} failed:`, msg);
      await ref.set({
        status: (giveUp ? "failed" : "queued") as NarrationStatus,
        error: msg,
        finishedAt: giveUp ? admin.firestore.FieldValue.serverTimestamp() : null,
      }, { merge: true });
      if (!giveUp) throw err; // let Cloud Tasks redeliver with backoff
    }
  },
);
