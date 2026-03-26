import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { GoogleGenAI } from "@google/genai";
import pdfParse from "pdf-parse";
import { requireAllowedUser } from "./auth";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

export const ingestPdf = onCall(
  { secrets: [geminiApiKey], timeoutSeconds: 300, memory: "1GiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);

    const { filename, pdfBase64 } = request.data as {
      filename: string;
      pdfBase64: string;
    };

    if (!filename || !pdfBase64) {
      throw new HttpsError(
        "invalid-argument",
        "filename and pdfBase64 are required.",
      );
    }

    const pdfBuffer = Buffer.from(pdfBase64, "base64");
    const parsed = await pdfParse(pdfBuffer);
    const fullText = parsed.text.trim();

    if (!fullText) {
      throw new HttpsError(
        "invalid-argument",
        "Could not extract text from PDF.",
      );
    }

    const ai = new GoogleGenAI({ apiKey: geminiApiKey.value() });
    const titleResponse = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Given the following article text, suggest a concise, descriptive title. Return ONLY the title text, nothing else.\n\n${fullText.slice(0, 3000)}`,
            },
          ],
        },
      ],
      config: { temperature: 0.3, maxOutputTokens: 100 },
    });

    const title =
      (titleResponse.text || "").replace(/^["']|["']$/g, "").trim() ||
      filename.replace(/\.pdf$/i, "");

    const tagResponse = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Given the following article text, suggest 3-5 short category tags (single words or two-word phrases). Return them as a comma-separated list, nothing else.\n\n${fullText.slice(0, 3000)}`,
            },
          ],
        },
      ],
      config: { temperature: 0.3, maxOutputTokens: 100 },
    });

    const tags = (tagResponse.text || "")
      .split(",")
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, 5);

    const db = admin.firestore();
    const docRef = await db.collection("articles").add({
      title,
      sourceUrl: "",
      fullText,
      tags,
      imageUrl: null,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      summaries: {},
      extrapolations: { before: [], after: [] },
      ttsLastPosition: {},
      userId: uid,
    });

    const bucket = admin.storage().bucket();
    const pdfPath = `pdfs/${docRef.id}/${filename}`;
    await bucket.file(pdfPath).save(pdfBuffer, {
      contentType: "application/pdf",
    });

    return { articleId: docRef.id };
  },
);
