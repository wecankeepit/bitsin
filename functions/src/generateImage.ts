import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { requirePerson, requireOwnArticle } from "./auth";
import { fileUrl } from "./files";
import { imageGeneration } from "./openrouter";
import { darkEdges, forThePage } from "./picture";
import { metered } from "./meter";
import { AI_SECRETS, whoAsks } from "./who";

const IMAGE_PROMPT = `Create a black and white illustration. Strict requirements:
- ONLY black and white — pure black background with white line work, no color, no grayscale shading
- Hand-drawn aesthetic — loose, sketchy pen-and-ink style as if drawn by a human illustrator
- Simple and iconic — depict one or two concrete, recognizable objects related to the subject matter
- NO text, letters, words, numbers, or written symbols of any kind in the image
- NO abstract symbolism — only literal, tangible objects (e.g. a book, scissors, a microscope, a violin)
- Minimal detail — clean line work with occasional cross-hatching, not photorealistic
- The illustration should feel like a quick editorial sketch in a newspaper or zine

Based on this article, draw a simple object or scene that relates to its topic:

`;

export const generateArticleImage = onCall(
  { secrets: AI_SECRETS, timeoutSeconds: 900, memory: "1GiB" },
  async (request) => {
    const uid = await requirePerson(request.auth);

    const { articleId } = request.data as { articleId: string };
    if (!articleId) {
      throw new HttpsError("invalid-argument", "articleId is required.");
    }

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const snap = await articleRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Article not found.");
    }

    const article = snap.data()!;
    requireOwnArticle(uid, article);

    if (article.imageUrl) {
      return { imageUrl: article.imageUrl, imageDark: article.imageDark ?? true };
    }
    // A directly-ingested stub has no text yet; an older cached client that
    // predates the processing state would otherwise illustrate the bare title.
    if (article.status === "processing" || !article.fullText) {
      throw new HttpsError("failed-precondition", "Article text is not ready yet.");
    }

    const articleExcerpt = article.fullText.slice(0, 2000);
    const prompt = `${IMAGE_PROMPT}Title: ${article.title}\n\nExcerpt: ${articleExcerpt}`;

    console.log("generateArticleImage: generating for", article.title);

    const who = await whoAsks(uid, request.data);
    const { data } = await metered(uid, () => imageGeneration(who, prompt));

    const [buffer, imageDark] = await Promise.all([forThePage(data), darkEdges(data)]);

    const bucket = admin.storage().bucket();
    const imagePath = `articles/${articleId}/hero-${Date.now()}.jpg`;
    const file = bucket.file(imagePath);

    await file.save(buffer, {
      contentType: "image/jpeg",
      metadata: { cacheControl: "public, max-age=31536000" },
    });

    const imageUrl = fileUrl(imagePath);
    await articleRef.update({ imageUrl, imageDark });

    console.log("generateArticleImage: done, url:", imageUrl, "dark:", imageDark);
    return { imageUrl, imageDark };
  },
);
