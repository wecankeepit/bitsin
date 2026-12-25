import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import { chatCompletion, getUserSettings } from "./openrouter";
import { assembleEars } from "./cleanr/ears";
import { callAssemble } from "./cleanr/assembleClient";
import { buildSpokenPrompt, type SpokenFn } from "./cleanr/spoken";
import { signedReadUrl } from "./voiceCloning";

const geminiApiKeySecret = defineSecret("GEMINI_API_KEY");

/** Symbol-only spoken rewrite for residual notation (drift-verified by the
 * caller). Low temperature; the prompt forbids any non-symbol changes. */
function makeSpoken(uid: string): SpokenFn {
  return async (passage: string) => {
    return chatCompletion(
      uid,
      [{ role: "user", content: buildSpokenPrompt(passage) }],
      "text",
      { temperature: 0, max_tokens: 4000 },
    );
  };
}

async function clearTtsSync(articleId: string): Promise<void> {
  const db = admin.firestore();
  const col = db.collection("articles").doc(articleId).collection("ttsSync");
  const docs = await col.listDocuments();
  await Promise.all(docs.map((d) => d.delete()));
}

export interface EnsureEarsResult {
  built: boolean;
  reason?: string;
  earText?: string;
}

/**
 * Build the cleanr ears artifact for an article if it isn't ready yet (or if
 * `force`). Calls hilink's POST /api/cleanr/assemble with the article's stored
 * PDF (signed Storage URL) and the user's OpenRouter key (passthrough — bitsin
 * pays), then runs only the bitsin-local ears assembly + speechify pass and
 * writes `hearHtml` + `earText` + `cleanrMain`/`cleanrMeta`/`cleanrNonlang` +
 * `earsStatus` onto the article. Rebuilding changes `earText`, so prior
 * audio/sync are cleared.
 */
export async function ensureEars(
  uid: string,
  articleId: string,
  force = false,
): Promise<EnsureEarsResult> {
  const db = admin.firestore();
  const ref = db.collection("articles").doc(articleId);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Article not found.");
  const article = snap.data()!;

  if (!force && article.earsStatus === "ready" && article.hearHtml && article.earText) {
    return { built: false, reason: "already-ready", earText: article.earText };
  }
  if (article.earsStatus === "unavailable" && !force) {
    return { built: false, reason: "unavailable" };
  }

  // cleanr `assemble` runs cleanr's LLM tagger on the caller's OpenRouter key.
  // Users on the platform Gemini-only fallback have no key to pass through.
  const settings = await getUserSettings(uid);
  if (!settings.openrouterApiKey) {
    throw new HttpsError(
      "failed-precondition",
      "Building ears needs an OpenRouter API key — add one in Settings.",
    );
  }

  const driveFileName = article.driveFileName as string | undefined;
  if (!driveFileName) {
    await ref.update({ earsStatus: "unavailable" });
    return { built: false, reason: "no-pdf-name" };
  }
  const pdfPath = `pdfs/${articleId}/${driveFileName}`;
  const bucket = admin.storage().bucket();
  const [pdfExists] = await bucket.file(pdfPath).exists();
  if (!pdfExists) {
    await ref.update({ earsStatus: "unavailable" });
    return { built: false, reason: "no-pdf" };
  }

  const pdfUrl = await signedReadUrl(pdfPath, 60);
  const resp = await callAssemble({ apiKey: settings.openrouterApiKey, pdfUrl });

  const artifact = await assembleEars(
    resp.mainText,
    resp.meta,
    resp.nonlang,
    makeSpoken(uid),
    !!resp.reconciled,
  );

  const hadAudio = !!article.ttsFiles && Object.keys(article.ttsFiles).length > 0;
  const update: Record<string, unknown> = {
    hearHtml: artifact.earsHtml,
    hearText: artifact.earsText,
    earText: artifact.earsText,
    cleanrMain: artifact.mainTextRaw,
    cleanrMeta: artifact.meta,
    cleanrNonlang: artifact.nonlang,
    earsStatus: "ready",
    earsDescribed: false,
  };
  if (hadAudio) {
    update.ttsFiles = {};
  }
  await ref.update(update);
  if (hadAudio) {
    await clearTtsSync(articleId);
  }

  console.log(
    `ensureEars: ${articleId} built via assemble — ${artifact.stats.metaCount} meta, ` +
    `${artifact.stats.nonlangCount} nonlang, reconciled=${artifact.stats.reconciled}`,
  );
  return { built: true, earText: artifact.earsText };
}

/**
 * Callable: build (or rebuild with `force`) the cleanr ears artifact for an
 * article. Used by the frontend when opening an article whose ears are pending,
 * and by pre-processing.
 */
export const generateEars = onCall(
  { secrets: [geminiApiKeySecret], timeoutSeconds: 540, memory: "1GiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { articleId, force } = request.data as { articleId: string; force?: boolean };
    if (!articleId) {
      throw new HttpsError("invalid-argument", "articleId is required.");
    }
    const result = await ensureEars(uid, articleId, !!force);
    return result;
  },
);
