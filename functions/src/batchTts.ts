import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import { chatCompletion, getUserSettings, type SettingsCache, type VoiceSkin } from "./openrouter";
import { synthVoiceSkinChunkTimed, type NativeWord } from "./voiceCloning";
import { generateWordTimestamps } from "./ttsSync";
import { ensureEars } from "./generateEars";

const geminiApiKeySecret = defineSecret("GEMINI_API_KEY");
const deepinfraApiKeySecret = defineSecret("DEEPINFRA_API_KEY");
// Tier 3 self-hosted serving (Modal). dots.tts + Chatterbox are separate apps.
const modalSynthUrlSecret = defineSecret("MODAL_SYNTH_URL");
const modalSynthUrlChatterboxSecret = defineSecret("MODAL_SYNTH_URL_CHATTERBOX");
const modalSharedSecret = defineSecret("MODAL_SHARED_SECRET");
// Forced alignment for word-level highlighting (bitsin-align on Modal).
const modalAlignUrlSecret = defineSecret("MODAL_ALIGN_URL");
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
  return chunkTextWithSpans(text).map((c) => c.text);
}

/**
 * Same chunking as before, but carrying each chunk's character range in the
 * original text.
 *
 * Each chunk is synthesized independently and the buffers are concatenated at a
 * constant bitrate, so a chunk's byte offset converts directly to a time offset.
 * Pairing that with the chunk's char range gives an exact text-to-audio map for
 * free at synthesis time — which is what the forced aligner needs, and what the
 * old STT-then-fuzzy-match path was paying to reconstruct badly.
 *
 * `text` per chunk is byte-identical to what plain sentence splitting produced,
 * so audio is unchanged.
 */
function chunkTextWithSpans(
  text: string,
): { text: string; charStart: number; charEnd: number }[] {
  // Sentence boundaries with offsets (split() alone discards them).
  const sentences: { s: string; start: number; end: number }[] = [];
  const re = /(?<=[.!?])\s+/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    sentences.push({ s: text.slice(last, m.index), start: last, end: m.index });
    last = m.index + m[0].length;
  }
  sentences.push({ s: text.slice(last), start: last, end: text.length });

  const chunks: { text: string; charStart: number; charEnd: number }[] = [];
  let current = "";
  let curStart = -1;
  let curEnd = -1;
  const flush = () => {
    const t = current.trim();
    if (t) chunks.push({ text: t, charStart: curStart, charEnd: curEnd });
  };
  for (const sen of sentences) {
    if ((current + " " + sen.s).length > MAX_CHUNK_CHARS) {
      if (current) flush();
      current = sen.s;
      curStart = sen.start;
      curEnd = sen.end;
    } else {
      current += (current ? " " : "") + sen.s;
      if (curStart < 0) curStart = sen.start;
      curEnd = sen.end;
    }
  }
  flush();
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

async function callFalTts(
  apiKey: string,
  text: string,
  model: string,
): Promise<Buffer> {
  const url = `https://fal.run/${model}`;

  const body: Record<string, unknown> = { text };
  if (model.includes("qwen-3-tts")) {
    body.voice = "Ryan";
    body.language = "English";
  } else if (model.includes("elevenlabs")) {
    body.voice = "Rachel";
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
      return Buffer.from(await audioResp.arrayBuffer());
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

async function callTts(
  settings: SettingsCache,
  text: string,
  ttsModel: string,
  geminiSecretFallback: string,
  deepinfraSecretFallback: string,
): Promise<{ pcm: Buffer; isMp3: boolean }> {
  if (isFalModel(ttsModel)) {
    const key = settings.falApiKey;
    if (!key) throw new Error("No fal.ai API key configured");
    const mp3 = await callFalTts(key, text, falModelId(ttsModel));
    return { pcm: mp3, isMp3: true };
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

export async function generateFullTtsForArticle(
  uid: string,
  articleId: string,
  // Explicit voice selector ("voice:{id}" or a model id); overrides the
  // user's settings.models.ttsFull default. The queue passes this through so
  // a batch can target a specific voice.
  voiceOverride?: string,
): Promise<{ skipped: boolean; durationSec?: number }> {
  const db = admin.firestore();
  const articleRef = db.collection("articles").doc(articleId);
  const snap = await articleRef.get();
  if (!snap.exists) {
    throw new Error(`Article ${articleId} not found`);
  }
  const article = snap.data()!;

  const settings = await getUserSettings(uid);
  // Pre-generate the user's actually-selected Full voice. A custom voice skin
  // (ttsFull = "voice:{id}") is cached under the same voice-namespaced key
  // generateTts uses, so on-demand playback is an instant cache hit.
  const selectedFull = voiceOverride || settings.models.ttsFull || DEFAULT_TTS_MODEL;
  let voiceSkin: VoiceSkin | undefined;
  let voiceSuffix = "";
  if (selectedFull.startsWith("voice:")) {
    const vid = selectedFull.slice("voice:".length);
    voiceSkin = settings.voiceSkins?.[vid];
    if (!voiceSkin || voiceSkin.status !== "ready") {
      throw new Error("Selected custom voice is not ready");
    }
    voiceSuffix = `--${vid}`;
  }
  const ttsModel = voiceSkin ? "voice" : selectedFull;
  // Default voice keeps the legacy "gemini-full" cache key for back-compat.
  const cacheKey = voiceSkin ? `full-full${voiceSuffix}` : "gemini-full";

  // A rendition that failed post-synthesis verification is a candidate for
  // regeneration, not a cache hit.
  const cached = article.ttsFiles?.[cacheKey];
  if (cached && cached.verified !== false) {
    console.log(`batchTts: ${articleId} already has ${cacheKey} TTS, skipping`);
    return { skipped: true };
  }

  // Build the cleanr ears artifact first (sets earText) so audio + sync are
  // generated against the ears text and highlighting aligns natively.
  let article2 = article;
  try {
    const ears = await ensureEars(uid, articleId);
    if (ears.built) {
      const fresh = await articleRef.get();
      article2 = fresh.data()!;
    }
  } catch (err) {
    console.warn(`batchTts: ${articleId} — ensureEars failed, using existing text:`, err);
  }

  const text = article2.earText || article2.hearText || article2.fullText || "";
  if (!text) {
    throw new Error(`Article ${articleId} has no text for TTS`);
  }

  const useGeminiStyle = !voiceSkin && !isDeepInfraModel(ttsModel) && !isFalModel(ttsModel);

  let styleInstruction = "";
  if (useGeminiStyle) {
    styleInstruction = await getOrGenerateStyleInstruction(uid, articleRef, article);
  }
  const chunkSpans = chunkTextWithSpans(text);
  const chunks = chunkSpans.map((c) => c.text);
  console.log(`batchTts: ${articleId} — ${chunks.length} chunks, model: ${ttsModel}`);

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
  const outputIsMp3 = !!voiceSkin || isFalModel(ttsModel);
  // Constant for both output shapes (128 kbps CBR MP3 or fixed-rate PCM), so a
  // buffer's byte length is its duration.
  const bytesPerSec = outputIsMp3 ? (128 * 1000) / 8 : BYTES_PER_SEC;

  // Providers occasionally return HTTP 200 carrying seconds of audio for a
  // 3,000-char chunk. Unvalidated, those chunks were concatenated and shipped
  // as "narrated" articles (18 stub renditions at 2-45% of expected length,
  // Aug 2026, across Gemini and Modal voices alike). Speech on this corpus
  // never runs faster than ~14.5 chars/sec (measured 11.2-14.3 on verified
  // renditions), so a chunk far under the duration that rate implies is
  // truncated, not fast: retry it, and fail the job rather than write a stub.
  const MAX_CHARS_PER_SEC = 14.5;
  const CHUNK_MIN_RATIO = 0.45;
  const ARTICLE_MIN_RATIO = 0.6;
  const CHUNK_SYNTH_ATTEMPTS = 3;

  const synthChunkValidated = async (i: number): Promise<{ pcm: Buffer; words?: NativeWord[] }> => {
    const prompt = useGeminiStyle
      ? `${styleInstruction}\n\nRead the following aloud:\n\n${chunks[i]}`
      : chunks[i];
    const minSec = (chunks[i].length / MAX_CHARS_PER_SEC) * CHUNK_MIN_RATIO;
    let lastSec = 0;
    for (let attempt = 1; attempt <= CHUNK_SYNTH_ATTEMPTS; attempt++) {
      const result = voiceSkin
        ? await synthVoiceSkinChunkTimed(settings, chunks[i], voiceSkin, diSecretFallback, modalConfig)
        : await callTts(settings, prompt, ttsModel, gSecretFallback, diSecretFallback);
      const sec = result.pcm.length / bytesPerSec;
      if (sec >= minSec) return result;
      lastSec = sec;
      console.warn(
        `batchTts: ${articleId} chunk ${i} truncated on attempt ${attempt}: ` +
        `${sec.toFixed(1)}s for ${chunks[i].length} chars (floor ${minSec.toFixed(1)}s)`,
      );
    }
    throw new Error(
      `chunk ${i} audio truncated after ${CHUNK_SYNTH_ATTEMPTS} attempts ` +
      `(${lastSec.toFixed(1)}s for ${chunks[i].length} chars)`,
    );
  };

  const audioBuffers: Buffer[] = new Array(chunks.length);
  const chunkWords: (NativeWord[] | undefined)[] = new Array(chunks.length);
  for (let batchStart = 0; batchStart < chunks.length; batchStart += PARALLEL_BATCH_SIZE) {
    const batchEnd = Math.min(batchStart + PARALLEL_BATCH_SIZE, chunks.length);
    const batchPromises = [];
    for (let i = batchStart; i < batchEnd; i++) {
      batchPromises.push(synthChunkValidated(i).then((r) => {
        audioBuffers[i] = r.pcm;
        chunkWords[i] = "words" in r ? r.words : undefined;
      }));
    }
    await Promise.all(batchPromises);
  }

  let finalFile: Buffer;
  let contentType: string;
  let durationSec: number;
  const audioPath = outputIsMp3
    ? `articles/${articleId}/tts-full${voiceSuffix}.mp3`
    : `articles/${articleId}/tts-full${voiceSuffix}.wav`;

  // Each chunk's cumulative byte offset is its time offset (constant bitrate).
  const audioSpans: { charStart: number; charEnd: number; tStart: number; tEnd: number }[] = [];
  let cumBytes = 0;
  for (let i = 0; i < chunkSpans.length; i++) {
    const len = audioBuffers[i]?.length ?? 0;
    audioSpans.push({
      charStart: chunkSpans[i].charStart,
      charEnd: chunkSpans[i].charEnd,
      tStart: cumBytes / bytesPerSec,
      tEnd: (cumBytes + len) / bytesPerSec,
    });
    cumBytes += len;
  }

  // Engine-native word timings (Fish): chunk-local times shifted onto the
  // global timeline via the recorded chunk offsets. When every chunk carried
  // them, the sync step can skip forced alignment entirely.
  let nativeWords: NativeWord[] | undefined;
  if (chunkWords.every((w) => w && w.length > 0)) {
    nativeWords = [];
    for (let i = 0; i < chunkWords.length; i++) {
      for (const w of chunkWords[i]!) {
        nativeWords.push({
          word: w.word,
          start: w.start + audioSpans[i].tStart,
          end: w.end + audioSpans[i].tStart,
        });
      }
    }
  }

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

  // Whole-article floor: even if every chunk individually passed, refuse to
  // ship audio implausibly short for the full text.
  const minArticleSec = (text.length / MAX_CHARS_PER_SEC) * ARTICLE_MIN_RATIO;
  if (durationSec < minArticleSec) {
    throw new Error(
      `article audio truncated: ${durationSec.toFixed(0)}s for ${text.length} chars ` +
      `(floor ${minArticleSec.toFixed(0)}s)`,
    );
  }

  const bucket = admin.storage().bucket();
  await bucket.file(audioPath).save(finalFile, {
    contentType,
    metadata: { cacheControl: "public, max-age=31536000" },
  });

  const audioUrl = firebaseStorageUrl(audioPath);

  await articleRef.update({
    [`ttsFiles.${cacheKey}`]: {
      durationSec,
      sizeBytes: finalFile.length,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      audioUrl,
    },
  });

  // Word timestamps via forced alignment (STT fallback inside). force: the
  // audio was just (re)generated, so any existing sync doc is stale. Sync
  // outages shouldn't fail an otherwise good narration, hence the catch.
  let quality = null;
  try {
    quality = await generateWordTimestamps(
      articleId, "full", audioPath, text, outputIsMp3 ? "MP3" : "LINEAR16", voiceSuffix,
      audioSpans,
      modalAlignUrlSecret.value() && modalSharedSecret.value()
        ? { url: modalAlignUrlSecret.value(), secret: modalSharedSecret.value() }
        : undefined,
      true,
      nativeWords ? { words: nativeWords, audioSec: durationSec } : undefined,
    );
    console.log(`batchTts: ${articleId} — sync complete`);
  } catch (err) {
    console.warn(`batchTts: ${articleId} — sync failed:`, err);
  }

  // When the aligner delivered a verdict, persist it: the UI shows "narrated"
  // only for renditions that verifiably cover their text. A failed verdict
  // fails the job (outside the catch above) so the queue retries and the
  // rendition stays regenerable rather than green-but-broken.
  if (quality) {
    await articleRef.update({
      [`ttsFiles.${cacheKey}.verified`]: quality.ok,
      [`ttsFiles.${cacheKey}.sync`]: {
        source: quality.source,
        wordCount: quality.wordCount,
        medianScore: quality.medianScore,
        endGapSec: quality.endGapSec,
      },
    });
    if (!quality.ok) {
      throw new Error(
        `narration verification failed: median alignment score ` +
        `${quality.medianScore.toFixed(2)} (need >=0.7)`,
      );
    }
  }

  return { skipped: false, durationSec };
}

export const batchTts = onCall(
  {
    secrets: [geminiApiKeySecret, deepinfraApiKeySecret, modalSynthUrlSecret,
      modalSynthUrlChatterboxSecret, modalSharedSecret, modalAlignUrlSecret,
      modalSynthUrlF5Secret],
    timeoutSeconds: 1800,
    memory: "2GiB",
  },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { articleIds } = request.data as { articleIds: string[] };

    if (!articleIds?.length) {
      throw new HttpsError("invalid-argument", "articleIds array is required");
    }

    let processed = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const id of articleIds) {
      try {
        const result = await generateFullTtsForArticle(uid, id);
        if (result.skipped) {
          skipped++;
        } else {
          processed++;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`batchTts: error on ${id}:`, msg);
        errors.push(`${id}: ${msg}`);
      }
    }

    return { processed, skipped, errors };
  },
);
