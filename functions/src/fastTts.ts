import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import textToSpeech from "@google-cloud/text-to-speech";
import { requireAllowedUser } from "./auth";

const ttsClient = new textToSpeech.TextToSpeechClient();

const CLOUD_TTS_CHAR_LIMIT = 4500;

function firebaseStorageUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  const encoded = path.split("/").map(encodeURIComponent).join("%2F");
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

function chunkForCloudTts(text: string): string[] {
  const chunks: string[] = [];
  const sentences = text.split(/(?<=[.!?])\s+/);
  let current = "";
  for (const sentence of sentences) {
    if ((current + " " + sentence).length > CLOUD_TTS_CHAR_LIMIT) {
      if (current) chunks.push(current.trim());
      current = sentence;
    } else {
      current += (current ? " " : "") + sentence;
    }
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

export const generatePreviewTts = onCall(
  { timeoutSeconds: 30, memory: "256MiB" },
  async (request) => {
    await requireAllowedUser(request.auth);

    const { articleId, text, level } = request.data as {
      articleId: string;
      text: string;
      level: string;
    };

    if (!articleId || !text || !level) {
      throw new HttpsError(
        "invalid-argument",
        "articleId, text, and level are required.",
      );
    }

    const bucket = admin.storage().bucket();

    const fullPath = `articles/${articleId}/tts-fast-${level}.mp3`;
    const [fullExists] = await bucket.file(fullPath).exists();
    if (fullExists) {
      return { audioUrl: firebaseStorageUrl(fullPath) };
    }

    const previewPath = `articles/${articleId}/tts-preview-${level}.mp3`;
    const previewFile = bucket.file(previewPath);
    const [previewExists] = await previewFile.exists();
    if (previewExists) {
      return { audioUrl: firebaseStorageUrl(previewPath) };
    }

    const firstChunk = chunkForCloudTts(text)[0];
    if (!firstChunk) {
      throw new HttpsError("internal", "No text to synthesize.");
    }

    const [response] = await ttsClient.synthesizeSpeech({
      input: { text: firstChunk },
      voice: { languageCode: "en-US", name: "en-US-Neural2-D" },
      audioConfig: {
        audioEncoding: "MP3" as const,
        speakingRate: 1.0,
        pitch: 0,
      },
    });

    if (!response.audioContent) {
      throw new HttpsError("internal", "No audio generated.");
    }

    const buf = Buffer.isBuffer(response.audioContent)
      ? response.audioContent
      : Buffer.from(response.audioContent);

    await previewFile.save(buf, {
      contentType: "audio/mpeg",
      metadata: { cacheControl: "public, max-age=300" },
    });

    return { audioUrl: firebaseStorageUrl(previewPath) };
  },
);

export const generateFastTts = onCall(
  { timeoutSeconds: 300, memory: "1GiB" },
  async (request) => {
    await requireAllowedUser(request.auth);

    const { articleId, text, level } = request.data as {
      articleId: string;
      text: string;
      level: string;
    };

    if (!articleId || !text || !level) {
      throw new HttpsError(
        "invalid-argument",
        "articleId, text, and level are required.",
      );
    }

    const bucket = admin.storage().bucket();
    const audioPath = `articles/${articleId}/tts-fast-${level}.mp3`;
    const file = bucket.file(audioPath);

    const [exists] = await file.exists();
    if (exists) {
      return { audioUrl: firebaseStorageUrl(audioPath) };
    }

    const chunks = chunkForCloudTts(text);
    console.log(`generateFastTts: ${chunks.length} chunks for ${text.length} chars`);

    const audioBuffers: Buffer[] = [];
    for (let i = 0; i < chunks.length; i++) {
      const [response] = await ttsClient.synthesizeSpeech({
        input: { text: chunks[i] },
        voice: { languageCode: "en-US", name: "en-US-Neural2-D" },
        audioConfig: {
          audioEncoding: "MP3" as const,
          speakingRate: 1.0,
          pitch: 0,
        },
      });
      if (response.audioContent) {
        audioBuffers.push(
          Buffer.isBuffer(response.audioContent)
            ? response.audioContent
            : Buffer.from(response.audioContent),
        );
      }
    }

    if (audioBuffers.length === 0) {
      throw new HttpsError("internal", "No audio generated.");
    }

    const fullAudio = Buffer.concat(audioBuffers);
    console.log(`generateFastTts: saving ${(fullAudio.length / 1024).toFixed(0)} KB`);

    await file.save(fullAudio, {
      contentType: "audio/mpeg",
      metadata: { cacheControl: "public, max-age=31536000" },
    });

    return { audioUrl: firebaseStorageUrl(audioPath) };
  },
);
