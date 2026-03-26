import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { GoogleGenAI } from "@google/genai";
import { requireAllowedUser } from "./auth";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

const LEVEL_PROMPTS: Record<string, string> = {
  half: "Summarize the following text to approximately half its original length. Preserve the key arguments, evidence, and narrative structure. Maintain the original tone and style.",
  quarter: "Summarize the following text to approximately one quarter its original length. Focus on the main thesis, key supporting points, and conclusions.",
  eighth: "Summarize the following text to approximately one eighth its original length. Capture only the essential thesis and most critical supporting evidence.",
  abstract: "Write a single paragraph abstract of the following text. Capture the core argument, methodology (if applicable), and conclusions in 3-5 sentences.",
  tldr: "Write a single TL;DR sentence or short phrase that captures the absolute essence of the following text. Be direct and concise.",
};

export const summarize = onCall(
  { secrets: [geminiApiKey], timeoutSeconds: 120, memory: "512MiB" },
  async (request) => {
    await requireAllowedUser(request.auth);

    const { articleId, level } = request.data as {
      articleId: string;
      level: string;
    };

    if (!articleId || !level || !LEVEL_PROMPTS[level]) {
      throw new HttpsError("invalid-argument", "Valid articleId and level required.");
    }

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const snap = await articleRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Article not found.");
    }

    const article = snap.data()!;

    const existing = article.summaries?.[level];
    if (existing) {
      return { text: existing };
    }

    const ai = new GoogleGenAI({ apiKey: geminiApiKey.value() });
    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `${LEVEL_PROMPTS[level]}\n\n---\n\n${article.fullText}`,
            },
          ],
        },
      ],
      config: {
        temperature: 0.3,
        maxOutputTokens: 8192,
      },
    });

    const text = response.text || "";

    await articleRef.update({
      [`summaries.${level}`]: text,
    });

    return { text };
  },
);

const EXTRAPOLATE_PROMPTS = {
  before: `You are given an excerpt from a longer work. Based on the content, style, topic, and structure of this excerpt, write what you believe would be the immediately preceding section. Match the tone, style, and level of detail. If it's an article, write the preceding section. If it's a chapter, write the preceding chapter summary. If it's a poem, write the preceding stanza. Output ONLY the extrapolated content, no meta-commentary.`,
  after: `You are given an excerpt from a longer work. Based on the content, style, topic, and structure of this excerpt, write what you believe would be the immediately following section. Match the tone, style, and level of detail. If it's an article, write the next section. If it's a chapter, write the next chapter summary. If it's a poem, write the next stanza. Output ONLY the extrapolated content, no meta-commentary.`,
};

export const extrapolate = onCall(
  { secrets: [geminiApiKey], timeoutSeconds: 120, memory: "512MiB" },
  async (request) => {
    await requireAllowedUser(request.auth);

    const { articleId, direction } = request.data as {
      articleId: string;
      direction: "before" | "after";
    };

    if (!articleId || !["before", "after"].includes(direction)) {
      throw new HttpsError(
        "invalid-argument",
        "Valid articleId and direction required.",
      );
    }

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const snap = await articleRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Article not found.");
    }

    const article = snap.data()!;
    const ai = new GoogleGenAI({ apiKey: geminiApiKey.value() });

    const response = await ai.models.generateContent({
      model: "gemini-3-flash-preview",
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `${EXTRAPOLATE_PROMPTS[direction]}\n\n---\n\n${article.fullText}`,
            },
          ],
        },
      ],
      config: {
        temperature: 0.7,
        maxOutputTokens: 4096,
      },
    });

    const text = response.text || "";

    await articleRef.update({
      [`extrapolations.${direction}`]:
        admin.firestore.FieldValue.arrayUnion(text),
    });

    return { text };
  },
);
