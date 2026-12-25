import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import textToSpeech from "@google-cloud/text-to-speech";
import { requireAllowedUser } from "./auth";
import { getUserSettings } from "./openrouter";
import { alignToText } from "./ttsSync";

const deepinfraApiKeySecret = defineSecret("DEEPINFRA_API_KEY");

const ttsClient = new textToSpeech.TextToSpeechClient();

const CLOUD_TTS_CHAR_LIMIT = 4500;

function firebaseStorageUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  const encoded = path.split("/").map(encodeURIComponent).join("%2F");
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

function estimateMp3Duration(buf: Buffer): number {
  let offset = 0;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    offset = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }
  while (offset < buf.length - 4) {
    if (buf[offset] === 0xFF && (buf[offset + 1] & 0xE0) === 0xE0) {
      const version = (buf[offset + 1] >> 3) & 3;
      const layerBits = (buf[offset + 1] >> 1) & 3;
      const brIdx = (buf[offset + 2] >> 4) & 0xF;
      const srIdx = (buf[offset + 2] >> 2) & 3;

      const isMpeg1 = version === 3;
      const brTable = isMpeg1
        ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
      const srTable = isMpeg1
        ? [44100, 48000, 32000]
        : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
      const samplesPerFrame = isMpeg1 ? 1152 : 576;

      const bitrate = brTable[brIdx];
      const sampleRate = srTable[srIdx];
      if (bitrate > 0 && sampleRate > 0 && layerBits > 0) {
        const frameSizeBase = isMpeg1
          ? Math.floor(144000 * bitrate / sampleRate)
          : Math.floor(72000 * bitrate / sampleRate);
        const dataSize = buf.length - offset;
        const frames = Math.floor(dataSize / Math.max(frameSizeBase, 1));
        return (frames * samplesPerFrame) / sampleRate;
      }
      break;
    }
    offset++;
  }
  return (buf.length * 8) / (64 * 1000);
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


const DEEPINFRA_MAX_RETRIES = 3;
const DEEPINFRA_DEFAULT_VOICE: Record<string, string> = {
  "hexgrad/Kokoro-82M": "af_heart",
};

interface DeepInfraWord { text: string; start: number; end: number }
interface DeepInfraTtsResult { pcm: Buffer; words: DeepInfraWord[] }

async function callDeepInfraTts(
  apiKey: string,
  text: string,
  model: string,
): Promise<DeepInfraTtsResult> {
  const url = `https://api.deepinfra.com/v1/inference/${model}`;
  const voice = DEEPINFRA_DEFAULT_VOICE[model] || "af_heart";

  for (let attempt = 1; attempt <= DEEPINFRA_MAX_RETRIES; attempt++) {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ text, voice, output_format: "wav" }),
    });

    if (resp.ok) {
      const data = await resp.json();
      let audioB64: string = data?.audio || "";
      if (audioB64.includes(",")) audioB64 = audioB64.split(",")[1];
      if (!audioB64) throw new Error("DeepInfra TTS returned no audio data");
      const wavBuf = Buffer.from(audioB64, "base64");

      const words: DeepInfraWord[] = [];
      if (Array.isArray(data?.words)) {
        for (const w of data.words) {
          if (w.text && typeof w.start === "number" && typeof w.end === "number") {
            words.push({ text: w.text, start: w.start, end: w.end });
          }
        }
      }

      return { pcm: wavBuf.subarray(44), words };
    }

    const errText = await resp.text();
    if (resp.status >= 500 && attempt < DEEPINFRA_MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
      continue;
    }
    throw new Error(`DeepInfra TTS API error ${resp.status}: ${errText}`);
  }
  throw new Error("DeepInfra TTS: max retries exceeded");
}

const FAL_MAX_RETRIES = 3;

async function callFalTts(
  apiKey: string,
  text: string,
  model: string,
): Promise<Buffer> {
  const url = `https://fal.run/${model}`;
  const body: Record<string, unknown> = { text };
  if (model.includes("elevenlabs")) body.voice = "Rachel";

  for (let attempt = 1; attempt <= FAL_MAX_RETRIES; attempt++) {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Key ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (resp.ok) {
      const data = await resp.json();
      const audioUrl = data?.audio?.url;
      if (!audioUrl) throw new Error("fal.ai TTS returned no audio URL");
      const audioResp = await fetch(audioUrl);
      if (!audioResp.ok) throw new Error(`Failed to download fal.ai audio: ${audioResp.status}`);
      return Buffer.from(await audioResp.arrayBuffer());
    }

    const errText = await resp.text();
    if (resp.status >= 500 && attempt < FAL_MAX_RETRIES) {
      await new Promise((r) => setTimeout(r, attempt * 2000));
      continue;
    }
    throw new Error(`fal.ai TTS API error ${resp.status}: ${errText}`);
  }
  throw new Error("fal.ai TTS: max retries exceeded");
}

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SEC = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8);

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

export const generateFastTts = onCall(
  { secrets: [deepinfraApiKeySecret], timeoutSeconds: 300, memory: "1GiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);

    const { articleId, level, force } = request.data as {
      articleId: string;
      text?: string;
      level: string;
      force?: boolean;
    };

    if (!articleId || !level) {
      throw new HttpsError(
        "invalid-argument",
        "articleId and level are required.",
      );
    }

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const bucket = admin.storage().bucket();
    const audioPath = `articles/${articleId}/tts-fast-${level}.mp3`;
    const wavPathAlt = `articles/${articleId}/tts-fast-${level}.wav`;
    const file = bucket.file(audioPath);

    if (force) {
      console.log("generateFastTts: force=true, clearing existing artifacts");
      await Promise.all([
        file.delete({ ignoreNotFound: true }),
        bucket.file(wavPathAlt).delete({ ignoreNotFound: true }),
        articleRef.update({
          [`ttsFiles.fast-${level}`]: admin.firestore.FieldValue.delete(),
        }).catch(() => undefined),
        articleRef.collection("ttsSync").doc(`fast-${level}`).delete().catch(() => undefined),
      ]);
    }

    const [exists] = force ? [false] : await file.exists();
    if (exists) {
      const url = firebaseStorageUrl(audioPath);
      // Backfill ttsFiles metadata if missing — see matching comment in tts.ts
      try {
        const snap = await articleRef.get();
        const existingMeta = snap.data()?.ttsFiles?.[`fast-${level}`];
        if (!existingMeta) {
          const [meta] = await file.getMetadata();
          const sizeBytes = Number(meta.size || 0);
          const durationSec = (sizeBytes * 8) / (128 * 1000);
          await articleRef.update({
            [`ttsFiles.fast-${level}`]: {
              durationSec,
              sizeBytes,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              audioUrl: url,
            },
          });
          console.log(`generateFastTts: backfilled ttsFiles.fast-${level}`);
        }
      } catch (err) {
        console.warn("generateFastTts: backfill failed (non-fatal):", err);
      }
      return { audioUrl: url };
    }

    const snap = await articleRef.get();
    if (!snap.exists) {
      throw new HttpsError("not-found", "Article not found.");
    }
    const article = snap.data()!;

    let text: string;
    if (level === "full") {
      text = article.earText || article.hearText || article.fullText || "";
    } else {
      text = article.summaries?.[level] || "";
    }
    if (!text) {
      throw new HttpsError("failed-precondition", "No text available for TTS.");
    }

    const settings = await getUserSettings(uid);
    const fastModel = settings.models.ttsFast || "google/cloud-tts";
    console.log(`generateFastTts: model=${fastModel}, ${text.length} chars`);

    if (fastModel.startsWith("deepinfra/")) {
      const apiKey = settings.deepinfraApiKey || deepinfraApiKeySecret.value();
      if (!apiKey) throw new HttpsError("failed-precondition", "No DeepInfra API key configured.");
      const modelId = fastModel.replace(/^deepinfra\//, "");
      const chunks = chunkForCloudTts(text);
      const pcmBuffers: Buffer[] = [];
      const allWords: DeepInfraWord[] = [];
      let cumulativeSec = 0;
      for (const chunk of chunks) {
        const result = await callDeepInfraTts(apiKey, chunk, modelId);
        const chunkDur = result.pcm.length / BYTES_PER_SEC;
        for (const w of result.words) {
          allWords.push({
            text: w.text,
            start: w.start + cumulativeSec,
            end: w.end + cumulativeSec,
          });
        }
        cumulativeSec += chunkDur;
        pcmBuffers.push(result.pcm);
      }
      const pcmData = Buffer.concat(pcmBuffers);
      const wavHeader = createWavHeader(pcmData.length);
      const wavFile = Buffer.concat([wavHeader, pcmData]);
      const wavPath = `articles/${articleId}/tts-fast-${level}.wav`;
      await bucket.file(wavPath).save(wavFile, {
        contentType: "audio/wav",
        metadata: { cacheControl: "public, max-age=31536000" },
      });
      const durationSec = pcmData.length / BYTES_PER_SEC;
      await articleRef.update({
        [`ttsFiles.fast-${level}`]: {
          durationSec,
          sizeBytes: wavFile.length,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          audioUrl: firebaseStorageUrl(wavPath),
        },
      });

      if (allWords.length > 0) {
        const sttFormatWords = allWords.map((w) => ({
          word: w.text, start: w.start, end: w.end,
        }));
        const aligned = alignToText(sttFormatWords, text);
        if (aligned.length > 0) {
          const syncRef = db.collection("articles").doc(articleId)
            .collection("ttsSync").doc(`fast-${level}`);
          await syncRef.set({
            wordTimestamps: aligned,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            wordCount: aligned.length,
            source: "kokoro-native",
          });
          console.log(`generateFastTts: saved ${aligned.length} Kokoro timestamps to ttsSync/fast-${level}`);
        }
      }

      return { audioUrl: firebaseStorageUrl(wavPath), durationSec };
    }

    if (fastModel.startsWith("fal/")) {
      const apiKey = settings.falApiKey;
      if (!apiKey) throw new HttpsError("failed-precondition", "No fal.ai API key configured.");
      const falId = fastModel.replace(/^fal\//, "fal-ai/");
      const chunks = chunkForCloudTts(text);
      const mp3Buffers: Buffer[] = [];
      for (const chunk of chunks) {
        mp3Buffers.push(await callFalTts(apiKey, chunk, falId));
      }
      const fullAudio = Buffer.concat(mp3Buffers);
      await file.save(fullAudio, {
        contentType: "audio/mpeg",
        metadata: { cacheControl: "public, max-age=31536000" },
      });
      const durationSec = estimateMp3Duration(fullAudio);
      await articleRef.update({
        [`ttsFiles.fast-${level}`]: {
          durationSec,
          sizeBytes: fullAudio.length,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          audioUrl: firebaseStorageUrl(audioPath),
        },
      });
      return { audioUrl: firebaseStorageUrl(audioPath), durationSec };
    }

    // Default: Google Cloud TTS (Neural2-D)
    const chunks = chunkForCloudTts(text);
    console.log(`generateFastTts: ${chunks.length} chunks (Cloud TTS)`);

    const audioBuffers: Buffer[] = [];
    for (const chunk of chunks) {
      const [response] = await ttsClient.synthesizeSpeech({
        input: { text: chunk },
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

    const durationSec = estimateMp3Duration(fullAudio);
    await articleRef.update({
      [`ttsFiles.fast-${level}`]: {
        durationSec,
        sizeBytes: fullAudio.length,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        audioUrl: firebaseStorageUrl(audioPath),
      },
    });

    return { audioUrl: firebaseStorageUrl(audioPath), durationSec };
  },
);
