import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { GoogleGenAI } from "@google/genai";
import { requireAllowedUser } from "./auth";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const MAX_CHUNK_CHARS = 4000;
const PARALLEL_BATCH_SIZE = 5;
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const TTS_VOICE = "Kore";

function firebaseStorageUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  const encoded = path.split("/").map(encodeURIComponent).join("%2F");
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

function createWavHeader(pcmLength: number): Buffer {
  const header = Buffer.alloc(44);
  const byteRate = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8);
  const blockAlign = CHANNELS * (BITS_PER_SAMPLE / 8);

  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmLength, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(CHANNELS, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(BITS_PER_SAMPLE, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmLength, 40);

  return header;
}

function chunkText(text: string): string[] {
  const chunks: string[] = [];
  const sentences = text.split(/(?<=[.!?])\s+/);
  let current = "";

  for (const sentence of sentences) {
    if ((current + " " + sentence).length > MAX_CHUNK_CHARS) {
      if (current) chunks.push(current.trim());
      current = sentence;
    } else {
      current += (current ? " " : "") + sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

const MAX_RETRIES = 3;

async function callGeminiTts(
  apiKey: string,
  text: string,
): Promise<Buffer> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${TTS_MODEL}:generateContent`;
  const body = {
    contents: [{ parts: [{ text }] }],
    generationConfig: {
      responseModalities: ["AUDIO"],
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: { voiceName: TTS_VOICE },
        },
      },
    },
  };

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify(body),
    });

    if (resp.ok) {
      const data = await resp.json();
      const audioData =
        data?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
      if (!audioData) {
        throw new Error("Gemini TTS returned no audio data");
      }
      return Buffer.from(audioData, "base64");
    }

    const errText = await resp.text();
    if (resp.status >= 500 && attempt < MAX_RETRIES) {
      const delay = attempt * 2000;
      console.warn(`Gemini TTS 5xx on attempt ${attempt}, retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    throw new Error(`Gemini TTS API error ${resp.status}: ${errText}`);
  }
  throw new Error("Gemini TTS: max retries exceeded");
}

async function getOrGenerateStyleInstruction(
  apiKey: string,
  articleRef: FirebaseFirestore.DocumentReference,
  article: FirebaseFirestore.DocumentData,
): Promise<string> {
  if (article.ttsStyleInstruction) {
    return article.ttsStyleInstruction;
  }

  const ai = new GoogleGenAI({ apiKey });
  const excerpt = article.fullText.slice(0, 2000);
  const response = await ai.models.generateContent({
    model: "gemini-3-flash-preview",
    contents: [
      {
        role: "user",
        parts: [
          {
            text: `Analyze this article and write a short TTS voice direction (2-3 sentences) for how it should be read aloud. Consider the genre, tone, and subject. For example: scientific articles should be clear and measured, essays warm and reflective, news crisp and authoritative. Output ONLY the direction, nothing else.

Title: ${article.title}
Excerpt: ${excerpt}`,
          },
        ],
      },
    ],
    config: { temperature: 0.5, maxOutputTokens: 150 },
  });

  const instruction =
    response.text?.trim() ||
    "Read in a clear, engaging voice with natural pacing.";

  await articleRef.update({ ttsStyleInstruction: instruction });
  return instruction;
}

export const generateTts = onCall(
  { secrets: [geminiApiKey], timeoutSeconds: 600, memory: "2GiB" },
  async (request) => {
    console.log("generateTts: handler entered");
    try {
      const uid = await requireAllowedUser(request.auth);
      console.log("generateTts: auth OK, uid:", uid);

      const { articleId, text, level } = request.data as {
        articleId: string;
        text: string;
        level: string;
      };
      console.log("generateTts: args:", { articleId, level, textLen: text?.length });

      if (!articleId || !text || !level) {
        throw new HttpsError(
          "invalid-argument",
          "articleId, text, and level are required.",
        );
      }

      const bucket = admin.storage().bucket();
      const audioPath = `articles/${articleId}/tts-${level}.wav`;
      const file = bucket.file(audioPath);
      console.log("generateTts: checking cache at", audioPath);

      const [exists] = await file.exists();
      if (exists) {
        console.log("generateTts: cache hit");
        return { audioUrl: firebaseStorageUrl(audioPath) };
      }
      console.log("generateTts: cache miss, generating...");

      const apiKey = geminiApiKey.value();
      console.log("generateTts: got API key, length:", apiKey?.length);

      const db = admin.firestore();
      const articleRef = db.collection("articles").doc(articleId);
      const snap = await articleRef.get();
      if (!snap.exists) {
        throw new HttpsError("not-found", "Article not found.");
      }
      const article = snap.data()!;
      console.log("generateTts: fetched article, title:", article.title);

      const styleInstruction = await getOrGenerateStyleInstruction(
        apiKey,
        articleRef,
        article,
      );
      console.log("generateTts: style instruction:", styleInstruction.slice(0, 80));

      const chunks = chunkText(text);
      console.log(
        `Generating TTS: ${chunks.length} chunks`,
      );

    const pcmBuffers: Buffer[] = new Array(chunks.length);
    for (let batchStart = 0; batchStart < chunks.length; batchStart += PARALLEL_BATCH_SIZE) {
      const batchEnd = Math.min(batchStart + PARALLEL_BATCH_SIZE, chunks.length);
      console.log(`  Batch ${batchStart + 1}–${batchEnd} of ${chunks.length}`);
      const batchPromises = [];
      for (let i = batchStart; i < batchEnd; i++) {
        const prompt = `${styleInstruction}\n\nRead the following aloud:\n\n${chunks[i]}`;
        batchPromises.push(
          callGeminiTts(apiKey, prompt).then((pcm) => { pcmBuffers[i] = pcm; }),
        );
      }
      await Promise.all(batchPromises);
    }

    if (pcmBuffers.length === 0) {
      throw new HttpsError("internal", "No audio data generated.");
    }

    const pcmData = Buffer.concat(pcmBuffers);
    const wavHeader = createWavHeader(pcmData.length);
    const wavFile = Buffer.concat([wavHeader, pcmData]);

    console.log(`Saving WAV: ${(wavFile.length / 1024).toFixed(0)} KB`);

    await file.save(wavFile, {
      contentType: "audio/wav",
      metadata: { cacheControl: "public, max-age=31536000" },
    });

    console.log("generateTts: done, url:", firebaseStorageUrl(audioPath));

    return { audioUrl: firebaseStorageUrl(audioPath) };
    } catch (err: unknown) {
      console.error("generateTts CAUGHT ERROR:", err);
      if (err instanceof HttpsError) throw err;
      throw new HttpsError(
        "internal",
        err instanceof Error ? err.message : "Unknown TTS error",
      );
    }
  },
);
