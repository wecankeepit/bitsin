import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { inflateSync } from "zlib";
import { requireAllowedUser } from "./auth";
import { imageGeneration } from "./openrouter";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

function firebaseStorageUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  const encoded = path.split("/").map(encodeURIComponent).join("%2F");
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

function detectDarkBackground(buf: Buffer): boolean {
  try {
    let offset = 8;
    let width = 0, height = 0, bitDepth = 0, colorType = 0;
    const idatChunks: Buffer[] = [];

    while (offset < buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.toString("ascii", offset + 4, offset + 8);
      const data = buf.subarray(offset + 8, offset + 8 + len);

      if (type === "IHDR") {
        width = data.readUInt32BE(0);
        height = data.readUInt32BE(4);
        bitDepth = data[8];
        colorType = data[9];
      } else if (type === "IDAT") {
        idatChunks.push(data);
      } else if (type === "IEND") {
        break;
      }
      offset += 12 + len;
    }

    if (!width || !height) return true;

    const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
    const raw = inflateSync(Buffer.concat(idatChunks));
    const stride = 1 + width * channels * (bitDepth / 8);

    let sum = 0;
    let count = 0;
    const samplePixel = (row: number, col: number) => {
      const rowStart = row * stride + 1;
      const px = rowStart + col * channels;
      if (px + 2 < raw.length) {
        const r = raw[px], g = raw[px + 1], b = raw[px + 2];
        sum += 0.299 * r + 0.587 * g + 0.114 * b;
        count++;
      }
    };

    const insetX = Math.max(2, Math.floor(width * 0.05));
    const insetY = Math.max(2, Math.floor(height * 0.05));
    const bandX = Math.max(1, Math.floor(width * 0.1));
    const bandY = Math.max(1, Math.floor(height * 0.1));
    const stepC = Math.max(1, Math.floor(width / 40));
    const stepR = Math.max(1, Math.floor(height / 40));

    for (let r = insetY; r < insetY + bandY; r++) {
      for (let c = 0; c < width; c += stepC) samplePixel(r, c);
    }
    for (let r = height - insetY - bandY; r < height - insetY; r++) {
      for (let c = 0; c < width; c += stepC) samplePixel(r, c);
    }
    for (let r = 0; r < height; r += stepR) {
      for (let c = insetX; c < insetX + bandX; c++) samplePixel(r, c);
      for (let c = width - insetX - bandX; c < width - insetX; c++) samplePixel(r, c);
    }

    if (count === 0) return true;
    return sum / count < 128;
  } catch {
    return true;
  }
}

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
  { secrets: [geminiApiKey], timeoutSeconds: 120, memory: "1GiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);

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

    const { imageData, mimeType } = await imageGeneration(uid, prompt, "imageGen");

    const bucket = admin.storage().bucket();
    const ext = mimeType.includes("jpeg") || mimeType.includes("jpg") ? "jpg" : "png";
    const ts = Date.now();
    const imagePath = `articles/${articleId}/hero-${ts}.${ext}`;
    const file = bucket.file(imagePath);

    const buffer = Buffer.from(imageData, "base64");
    await file.save(buffer, {
      contentType: mimeType,
      metadata: { cacheControl: "public, max-age=31536000" },
    });

    const imageDark = detectDarkBackground(buffer);
    const imageUrl = firebaseStorageUrl(imagePath);
    await articleRef.update({ imageUrl, imageDark });

    console.log("generateArticleImage: done, url:", imageUrl, "dark:", imageDark);
    return { imageUrl, imageDark };
  },
);
