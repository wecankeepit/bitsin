import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import { chatCompletion, getUserSettings, type SettingsCache, type VoiceSkin } from "./openrouter";
import { synthVoiceSkinChunk } from "./voiceCloning";
import { alignToText, generateWordTimestamps } from "./ttsSync";

const geminiApiKeySecret = defineSecret("GEMINI_API_KEY");
const deepinfraApiKeySecret = defineSecret("DEEPINFRA_API_KEY");
// Tier 3 self-hosted TTS serving (Modal). Optional: only used for selfhosted skins.
// dots.tts and Chatterbox are served by separate Modal apps; route by baseModel.
const modalSynthUrlSecret = defineSecret("MODAL_SYNTH_URL");
const modalSynthUrlChatterboxSecret = defineSecret("MODAL_SYNTH_URL_CHATTERBOX");
const modalSharedSecret = defineSecret("MODAL_SHARED_SECRET");
const modalSynthUrlF5Secret = defineSecret("MODAL_SYNTH_URL_F5");

const SAMPLE_RATE = 24000;
const CHANNELS = 1;
const BITS_PER_SAMPLE = 16;
const BYTES_PER_SEC = SAMPLE_RATE * CHANNELS * (BITS_PER_SAMPLE / 8);
const MAX_CHUNK_CHARS = 4000;
const PARALLEL_BATCH_SIZE = 5;
const DEFAULT_TTS_MODEL = "gemini-3.1-flash-tts-preview";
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
  ttsModel: string,
): Promise<Buffer> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${ttsModel}:generateContent`;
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

const DEEPINFRA_MAX_RETRIES = 3;
const DEEPINFRA_DEFAULT_VOICE: Record<string, string> = {
  "hexgrad/Kokoro-82M": "af_heart",
};

async function callDeepInfraTts(
  apiKey: string,
  text: string,
  model: string,
): Promise<Buffer> {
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
      if (audioB64.includes(",")) {
        audioB64 = audioB64.split(",")[1];
      }
      if (!audioB64) {
        throw new Error("DeepInfra TTS returned no audio data");
      }
      const wavBuf = Buffer.from(audioB64, "base64");
      // Strip the 44-byte WAV header to get raw PCM
      return wavBuf.subarray(44);
    }

    const errText = await resp.text();
    if (resp.status >= 500 && attempt < DEEPINFRA_MAX_RETRIES) {
      const delay = attempt * 2000;
      console.warn(`DeepInfra TTS 5xx on attempt ${attempt}, retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    throw new Error(`DeepInfra TTS API error ${resp.status}: ${errText}`);
  }
  throw new Error("DeepInfra TTS: max retries exceeded");
}

const FAL_MAX_RETRIES = 3;

interface FalTimestamp { text: string; start: number; end: number }
interface FalTtsResult { audio: Buffer; timestamps: FalTimestamp[] }

async function callFalTts(
  apiKey: string,
  text: string,
  model: string,
  opts?: { timestamps?: boolean },
): Promise<FalTtsResult> {
  const url = `https://fal.run/${model}`;

  const body: Record<string, unknown> = { text };
  if (model.includes("qwen-3-tts")) {
    body.voice = "Ryan";
    body.language = "English";
  } else if (model.includes("elevenlabs")) {
    body.voice = "Rachel";
    if (opts?.timestamps) {
      body.timestamps = true;
    }
  }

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
      if (!audioUrl) {
        throw new Error("fal.ai TTS returned no audio URL");
      }
      const audioResp = await fetch(audioUrl);
      if (!audioResp.ok) {
        throw new Error(`Failed to download fal.ai audio: ${audioResp.status}`);
      }
      const mp3Buf = Buffer.from(await audioResp.arrayBuffer());

      const timestamps: FalTimestamp[] = [];
      if (Array.isArray(data?.timestamps)) {
        for (const ts of data.timestamps) {
          if (ts.text && typeof ts.start === "number" && typeof ts.end === "number") {
            timestamps.push({ text: ts.text, start: ts.start, end: ts.end });
          }
        }
      }

      return { audio: mp3Buf, timestamps };
    }

    const errText = await resp.text();
    if (resp.status >= 500 && attempt < FAL_MAX_RETRIES) {
      const delay = attempt * 2000;
      console.warn(`fal.ai TTS 5xx on attempt ${attempt}, retrying in ${delay}ms...`);
      await new Promise((r) => setTimeout(r, delay));
      continue;
    }
    throw new Error(`fal.ai TTS API error ${resp.status}: ${errText}`);
  }
  throw new Error("fal.ai TTS: max retries exceeded");
}

function isFalModel(model: string): boolean {
  return model.startsWith("fal/");
}

function falModelId(model: string): string {
  return model.replace(/^fal\//, "fal-ai/");
}

function isDeepInfraModel(model: string): boolean {
  return model.startsWith("deepinfra/");
}

function deepInfraModelId(model: string): string {
  return model.replace(/^deepinfra\//, "");
}

/** Filename/Firestore-key-safe slug for a built-in TTS model id. Keep identical
 * to the frontend (`frontend/src/types.ts` ttsModelSlug). */
function ttsModelSlug(modelId: string): string {
  return modelId.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

interface TtsChunkResult {
  pcm: Buffer;
  isMp3: boolean;
  timestamps?: FalTimestamp[];
}

async function callTts(
  settings: SettingsCache,
  text: string,
  ttsModel: string,
  geminiSecretFallback: string,
  deepinfraSecretFallback: string,
  opts?: { timestamps?: boolean },
): Promise<TtsChunkResult> {
  if (isFalModel(ttsModel)) {
    const key = settings.falApiKey;
    if (!key) throw new Error("No fal.ai API key configured");
    const result = await callFalTts(key, text, falModelId(ttsModel), opts);
    return { pcm: result.audio, isMp3: true, timestamps: result.timestamps };
  }
  if (isDeepInfraModel(ttsModel)) {
    const key = settings.deepinfraApiKey || deepinfraSecretFallback;
    if (!key) throw new Error("No DeepInfra API key configured");
    const pcm = await callDeepInfraTts(key, text, deepInfraModelId(ttsModel));
    return { pcm, isMp3: false };
  }
  const key = settings.geminiApiKey || geminiSecretFallback;
  if (!key) throw new Error("No Gemini API key configured");
  const pcm = await callGeminiTts(key, text, ttsModel);
  return { pcm, isMp3: false };
}

async function getOrGenerateStyleInstruction(
  uid: string,
  articleRef: FirebaseFirestore.DocumentReference,
  article: FirebaseFirestore.DocumentData,
): Promise<string> {
  if (article.ttsStyleInstruction) {
    return article.ttsStyleInstruction;
  }

  const excerpt = article.fullText.slice(0, 2000);
  const instruction = await chatCompletion(
    uid,
    [{
      role: "user",
      content: `Analyze this article and write a short TTS voice direction (2-3 sentences) for how it should be read aloud. Consider the genre, tone, and subject. For example: scientific articles should be clear and measured, essays warm and reflective, news crisp and authoritative. Output ONLY the direction, nothing else.

Title: ${article.title}
Excerpt: ${excerpt}`,
    }],
    "text",
    { temperature: 0.5, max_tokens: 150 },
  );

  const result = instruction.trim() || "Read in a clear, engaging voice with natural pacing.";
  await articleRef.update({ ttsStyleInstruction: result });
  return result;
}

export const generateTts = onCall(
  {
    secrets: [geminiApiKeySecret, deepinfraApiKeySecret, modalSynthUrlSecret,
      modalSynthUrlChatterboxSecret, modalSharedSecret, modalSynthUrlF5Secret],
    // Headroom for audio gen + inline STT word-timing (the atomic TTS+sync pair).
    timeoutSeconds: 1800,
    memory: "2GiB",
  },
  async (request) => {
    console.log("generateTts: handler entered");
    try {
      const uid = await requireAllowedUser(request.auth);
      console.log("generateTts: auth OK, uid:", uid);

      const { articleId, level, force, voice } = request.data as {
        articleId: string;
        text?: string;
        level: string;
        force?: boolean;
        voice?: string;
      };
      console.log("generateTts: args:", { articleId, level, force, voice });

      if (!articleId || !level) {
        throw new HttpsError("invalid-argument", "articleId and level are required.");
      }

      const bucket = admin.storage().bucket();
      const db = admin.firestore();
      const articleRef = db.collection("articles").doc(articleId);

      // Resolve which voice to render. An explicit `voice` selector (from the
      // voice picker) renders a specific rendition without mutating the user's
      // global default; when omitted we fall back to settings.models.ttsFull
      // (backwards compatible). Each selector namespaces its cache so it never
      // clobbers another:
      //   "voice:{id}"  custom skin   → suffix `--{id}`
      //   "model:{id}"  built-in model → suffix `--m-{slug}`
      //   bare model id / empty (default) → suffix "" (shared/legacy slot)
      const settings = await getUserSettings(uid);
      const voiceSelector = (voice && voice.trim()) || settings.models.ttsFull || DEFAULT_TTS_MODEL;
      let voiceSkin: VoiceSkin | undefined;
      let voiceSuffix = "";
      let explicitModel: string | undefined;
      if (voiceSelector.startsWith("voice:")) {
        const vid = voiceSelector.slice("voice:".length);
        voiceSkin = settings.voiceSkins?.[vid];
        if (!voiceSkin || voiceSkin.status !== "ready") {
          throw new HttpsError("failed-precondition", "The selected custom voice is not ready.");
        }
        voiceSuffix = `--${vid}`;
      } else if (voiceSelector.startsWith("model:")) {
        explicitModel = voiceSelector.slice("model:".length);
        voiceSuffix = `--m-${ttsModelSlug(explicitModel)}`;
      }
      const ttsModel = voiceSkin ? "voice" : (explicitModel || voiceSelector);
      const ttsKey = `full-${level}${voiceSuffix}`;
      const syncDocId = `${level}${voiceSuffix}`;

      const wavPath = `articles/${articleId}/tts-${level}${voiceSuffix}.wav`;
      const mp3Path = `articles/${articleId}/tts-${level}${voiceSuffix}.mp3`;
      console.log("generateTts: model:", ttsModel, "checking cache at", wavPath, "and", mp3Path);

      // Force regeneration: delete existing Storage files, ttsFiles entries,
      // and the ttsSync doc (since it was aligned against old audio). The
      // downstream code then generates fresh.
      if (force) {
        console.log("generateTts: force=true, clearing existing artifacts");
        await Promise.all([
          bucket.file(wavPath).delete({ ignoreNotFound: true }),
          bucket.file(mp3Path).delete({ ignoreNotFound: true }),
          articleRef.update({
            [`ttsFiles.${ttsKey}`]: admin.firestore.FieldValue.delete(),
            ...(voiceSkin ? {} : { [`ttsFiles.gemini-${level}`]: admin.firestore.FieldValue.delete() }),
          }).catch(() => undefined),
          articleRef.collection("ttsSync").doc(syncDocId).delete().catch(() => undefined),
        ]);
      }

      const [[wavExists], [mp3Exists]] = force
        ? [[false] as [boolean], [false] as [boolean]]
        : await Promise.all([
          bucket.file(wavPath).exists(),
          bucket.file(mp3Path).exists(),
        ]);
      if (wavExists || mp3Exists) {
        const isWav = wavExists;
        const storagePath = isWav ? wavPath : mp3Path;
        const url = firebaseStorageUrl(storagePath);
        console.log(`generateTts: cache hit (${isWav ? "wav" : "mp3"})`);
        let durationSec = 0;
        let cachedText = "";
        // Backfill ttsFiles metadata if Firestore is missing it. Protects
        // against orphaned Storage files whose ttsFiles entry was lost
        // (e.g. schema migration, manual edits), which causes the UI to
        // hide the full/slow and sync toggles even though audio plays.
        try {
          const snap = await articleRef.get();
          const data = snap.data();
          const existing = data?.ttsFiles?.[ttsKey]
            || (voiceSkin ? undefined : data?.ttsFiles?.[`gemini-${level}`]);
          const [meta] = await bucket.file(storagePath).getMetadata();
          const sizeBytes = Number(meta.size || 0);
          durationSec = isWav
            ? Math.max(0, (sizeBytes - 44)) / BYTES_PER_SEC
            : (sizeBytes * 8) / (128 * 1000);
          if (!existing) {
            await articleRef.update({
              [`ttsFiles.${ttsKey}`]: {
                durationSec,
                sizeBytes,
                createdAt: admin.firestore.FieldValue.serverTimestamp(),
                audioUrl: url,
              },
            });
            console.log(`generateTts: backfilled ttsFiles.${ttsKey}`);
          } else if (typeof existing.durationSec === "number") {
            durationSec = existing.durationSec;
          }
          cachedText = level === "full"
            ? (data?.earText || data?.hearText || data?.fullText || "")
            : (data?.summaries?.[level] || "");
        } catch (err) {
          console.warn("generateTts: backfill failed (non-fatal):", err);
        }
        // Atomic pair (§3.2): a voice isn't "ready" until its sync doc exists too.
        // generateWordTimestamps no-ops if the namespaced doc is already present.
        if (cachedText) {
          try {
            await generateWordTimestamps(
              articleId, level, storagePath, cachedText, isWav ? "LINEAR16" : "MP3", voiceSuffix,
            );
          } catch (err) {
            console.warn("generateTts: cache-hit sync ensure failed (non-fatal):", err);
          }
        }
        return { audioUrl: url, durationSec, key: ttsKey };
      }
      console.log("generateTts: cache miss, generating...");

      const useGeminiStyle = !voiceSkin && !isDeepInfraModel(ttsModel) && !isFalModel(ttsModel);

      const snap = await articleRef.get();
      if (!snap.exists) {
        throw new HttpsError("not-found", "Article not found.");
      }
      const article = snap.data()!;
      console.log("generateTts: fetched article, title:", article.title);

      let text: string;
      if (level === "full") {
        text = article.earText || article.hearText || article.fullText || "";
      } else {
        text = article.summaries?.[level] || "";
      }
      if (!text) {
        throw new HttpsError("failed-precondition", "No text available for TTS.");
      }
      console.log("generateTts: text length:", text.length);

      let styleInstruction = "";
      if (useGeminiStyle) {
        styleInstruction = await getOrGenerateStyleInstruction(uid, articleRef, article);
        console.log("generateTts: style instruction:", styleInstruction.slice(0, 80));
      }

      const chunks = chunkText(text);
      console.log(`Generating TTS: ${chunks.length} chunks`);

      const gSecretFallback = geminiApiKeySecret.value();
      const diSecretFallback = deepinfraApiKeySecret.value();
      const modalConfig = modalSynthUrlSecret.value() && modalSharedSecret.value()
        ? {
          url: modalSynthUrlSecret.value(),
          chatterboxUrl: modalSynthUrlChatterboxSecret.value() || undefined,
          f5Url: modalSynthUrlF5Secret.value() || undefined,
          secret: modalSharedSecret.value(),
        }
        : undefined;
      // Cloned voice skins always emit mp3 (fal/Fish/DeepInfra-voice all do).
      const outputIsMp3 = !!voiceSkin || isFalModel(ttsModel);
      const isElevenV3 = !voiceSkin && ttsModel.includes("eleven-v3");
      const requestTimestamps = isElevenV3;

      const audioBuffers: Buffer[] = new Array(chunks.length);
      const chunkResults: TtsChunkResult[] = new Array(chunks.length);
      for (let batchStart = 0; batchStart < chunks.length; batchStart += PARALLEL_BATCH_SIZE) {
        const batchEnd = Math.min(batchStart + PARALLEL_BATCH_SIZE, chunks.length);
        console.log(`  Batch ${batchStart + 1}–${batchEnd} of ${chunks.length}`);
        const batchPromises = [];
        for (let i = batchStart; i < batchEnd; i++) {
          const prompt = useGeminiStyle
            ? `${styleInstruction}\n\nRead the following aloud:\n\n${chunks[i]}`
            : chunks[i];
          const work: Promise<TtsChunkResult> = voiceSkin
            ? synthVoiceSkinChunk(settings, chunks[i], voiceSkin, diSecretFallback, modalConfig)
              .then((mp3) => ({ pcm: mp3, isMp3: true }))
            : callTts(settings, prompt, ttsModel, gSecretFallback, diSecretFallback,
              requestTimestamps ? { timestamps: true } : undefined);
          batchPromises.push(
            work.then((result) => {
              audioBuffers[i] = result.pcm;
              chunkResults[i] = result;
            }),
          );
        }
        await Promise.all(batchPromises);
      }

      if (audioBuffers.length === 0) {
        throw new HttpsError("internal", "No audio data generated.");
      }

      let finalFile: Buffer;
      let contentType: string;
      let durationSec: number;
      const storagePath = outputIsMp3 ? mp3Path : wavPath;

      if (outputIsMp3) {
        finalFile = Buffer.concat(audioBuffers);
        contentType = "audio/mpeg";
        durationSec = finalFile.length * 8 / (128 * 1000);
      } else {
        const pcmData = Buffer.concat(audioBuffers);
        const wavHeader = createWavHeader(pcmData.length);
        finalFile = Buffer.concat([wavHeader, pcmData]);
        contentType = "audio/wav";
        durationSec = pcmData.length / BYTES_PER_SEC;
      }

      console.log(`Saving audio: ${(finalFile.length / 1024).toFixed(0)} KB`);

      await bucket.file(storagePath).save(finalFile, {
        contentType,
        metadata: { cacheControl: "public, max-age=31536000" },
      });

      const audioUrl = firebaseStorageUrl(storagePath);
      console.log("generateTts: done, url:", audioUrl, "duration:", durationSec.toFixed(1), "s");

      await articleRef.update({
        [`ttsFiles.${ttsKey}`]: {
          durationSec,
          sizeBytes: finalFile.length,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          audioUrl,
        },
      });

      if (requestTimestamps) {
        const allTs: FalTimestamp[] = [];
        let cumulativeSec = 0;
        for (let i = 0; i < chunks.length; i++) {
          const ts = chunkResults[i]?.timestamps || [];
          const chunkDur = outputIsMp3
            ? (audioBuffers[i].length * 8) / (128 * 1000)
            : audioBuffers[i].length / BYTES_PER_SEC;
          for (const t of ts) {
            allTs.push({
              text: t.text,
              start: t.start + cumulativeSec,
              end: t.end + cumulativeSec,
            });
          }
          cumulativeSec += chunkDur;
        }
        if (allTs.length > 0) {
          const sttFormatWords = allTs.map((t) => ({
            word: t.text, start: t.start, end: t.end,
          }));
          const aligned = alignToText(sttFormatWords, text);
          if (aligned.length > 0) {
            const syncRef = db.collection("articles").doc(articleId)
              .collection("ttsSync").doc(syncDocId);
            await syncRef.set({
              wordTimestamps: aligned,
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
              wordCount: aligned.length,
              source: "elevenlabs-native",
            });
            console.log(`generateTts: saved ${aligned.length} ElevenLabs timestamps to ttsSync/${syncDocId}`);
          }
        }
      } else {
        // Atomic pair (§3.2): for every non-ElevenLabs voice (Gemini / DeepInfra /
        // fal / self-hosted clone), derive STT word timings now so the rendition
        // lands audio + sync together, namespaced by voice. Non-fatal: audio is
        // still usable if sync fails (the picker can retry).
        try {
          await generateWordTimestamps(
            articleId, level, storagePath, text, outputIsMp3 ? "MP3" : "LINEAR16", voiceSuffix,
          );
          console.log(`generateTts: STT sync complete for ttsSync/${syncDocId}`);
        } catch (err) {
          console.warn("generateTts: STT sync failed (non-fatal):", err);
        }
      }

      return { audioUrl, durationSec, key: ttsKey };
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
