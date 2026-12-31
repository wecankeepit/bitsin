/**
 * Reading an article aloud.
 *
 * Unless the reader has picked a voice, the browser reads with its own (frontend/src/components/SpeechPlayer.tsx) and nothing here runs: no
 * subscription can speak yet. A picked voice is one bloomwinnow may spend the reader's API credit on, or one trained on their
 * own GPU server (selfHosted.ts).
 */
import { HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { execFile } from "child_process";
import { createHash } from "crypto";
import ffmpegPath from "ffmpeg-static";
import { requireOwnArticle } from "./auth";
import { roomFor } from "./meter";
import { askSpeech, listVoices, NoAnswer } from "./bloomwinnow";
import { fileUrl, signedReadUrl } from "./files";
import { ensureEars } from "./generateEars";
import { chatCompletion, getUserSettings, type VoiceSkin } from "./openrouter";
import { readSelfHosted, serverOf } from "./selfHosted";
import { generateWordTimestamps, type AudioSpan } from "./ttsSync";
import { subscriptionsOf, whoAsks, type Who } from "./who";

const CHUNK_CHARS = 4000; // what bloomwinnow takes in one ask
const PARALLEL = 5;
/** Every reading is stored as MP3 at this constant rate, so a file's length in bytes is its length in time. */
const BYTES_PER_SEC = 128_000 / 8;

type Article = FirebaseFirestore.DocumentData;

export interface Narration {
  audioUrl: string;
  durationSec: number;
  /** Its place in the article's `ttsFiles`. */
  key: string;
  made: boolean;
}

interface Request {
  uid: string;
  articleId: string;
  level: string;
  /** "voice:{id}" or "model:{id}"; empty for the one picked in Settings. */
  voice?: string;
  force?: boolean;
  /** Builds the listening text first, as background narration does. */
  ears?: boolean;
  /** Names this narration: a retry under the same name takes up the pieces already read instead of paying for them again. */
  name: string;
  round?: number;
}

/** Splits at sentences, remembering where each piece sits in the text: with a constant rate that says where it sits in the audio. */
export function pieces(text: string, max = CHUNK_CHARS): { text: string; charStart: number; charEnd: number }[] {
  const out: { text: string; charStart: number; charEnd: number }[] = [];
  let start = 0;
  while (start < text.length) {
    let end = text.length;
    if (end - start > max) {
      const window = text.slice(start, start + max);
      const stops = [...window.matchAll(/[.!?]\s+/g)];
      const last = stops.at(-1);
      const space = window.lastIndexOf(" ");
      end = start + (last ? last.index + last[0].length : space > 0 ? space + 1 : max);
    }
    const piece = text.slice(start, end).trim();
    if (piece) out.push({ text: piece, charStart: start, charEnd: end });
    start = end;
  }
  return out;
}

/** Any audio file as MP3 at the constant rate, without the header frame that would play as a click between two pieces. */
export function toMp3(audio: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // The audio may come from anybody's server: a playlist in its place opens no file and no address.
    const args = ["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe", "-i", "pipe:0", "-ar", "24000", "-ac", "1",
      "-b:a", "128k", "-write_xing", "0", "-id3v2_version", "0", "-f", "mp3", "pipe:1"];
    const child = execFile(ffmpegPath || "ffmpeg", args, { encoding: "buffer", maxBuffer: 256 * 1024 * 1024 }, (err, out) => {
      if (err || !out.length) reject(new Error(`The audio could not be converted: ${err?.message.slice(-200) || "nothing came out"}`));
      else resolve(out);
    });
    child.stdin?.on("error", () => undefined); // ffmpeg stopped reading: the callback says why
    child.stdin?.end(audio);
  });
}

/** Filename- and Firestore-safe form of a voice id. Keep identical to `ttsModelSlug` in frontend/src/types.ts. */
const slug = (id: string) => id.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase();

async function styleOf(who: Who, ref: FirebaseFirestore.DocumentReference, article: Article): Promise<string> {
  if (article.ttsStyleInstruction) return article.ttsStyleInstruction;
  const said = await chatCompletion(who, [{
    role: "user",
    content: `Analyze this article and write a short TTS voice direction (one or two sentences, at most 250 characters) for how it should be read aloud. Consider the genre, tone, and subject. For example: scientific articles should be clear and measured, essays warm and reflective, news crisp and authoritative. Output ONLY the direction, nothing else.

Title: ${article.title}
Excerpt: ${article.fullText.slice(0, 2000)}`,
  }], { temperature: 0.5, max_tokens: 150, level: 1 });
  const style = said.trim() || "Read in a clear, engaging voice with natural pacing.";
  await ref.update({ ttsStyleInstruction: style });
  return style;
}

/** Reads one piece of text; `tag` is what makes the ask the same one when it is sent again. */
type Reader = (text: string, tag: string) => Promise<Buffer>;

/** What bloomwinnow calls a cloned voice. Its id at DeepInfra can't be read there: that service gives no price for one. */
async function clonedVoice(skin: VoiceSkin): Promise<{ models: string[]; id: string }> {
  if (skin.provider === "fish_audio" && skin.remoteVoiceId) {
    // The free tier of the same model first; it is refused when Fish's fair use runs out.
    return { models: ["fish/s3-pro-free", "fish/s3-pro"], id: skin.remoteVoiceId };
  }
  if (skin.provider === "fal_qwen3" && skin.embeddingPath) {
    return { models: ["fal/qwen-3-tts/text-to-speech/1.7b"], id: await signedReadUrl(skin.embeddingPath, 120) };
  }
  throw new HttpsError("failed-precondition", `${skin.displayName} can't be read through bloomwinnow. Pick another voice.`);
}

async function paidReader(uid: string, models: string[], id: string | undefined, style: () => Promise<string>): Promise<Reader> {
  // Always the reader's bloomwinnow, also while the page asks its questions through OpenRouter, which has no voices here.
  const who = await subscriptionsOf(uid);
  if (!who) throw new HttpsError("failed-precondition", "This voice is read through bloomwinnow. Add a key of yours in Settings, under \"Who answers\".");
  const { key } = who;
  const list = await listVoices(key);
  const offered = models.map((m) => list.find((v) => v.id === m)).filter((v) => v?.available);
  if (!offered.length) {
    const why = list.find((v) => v.id === models[0])?.why;
    throw new HttpsError("failed-precondition", `bloomwinnow can't read with this voice now${why ? `: ${why}` : ""}.`);
  }
  const direction = models[0].startsWith("google/") ? (await style()).slice(0, 300) : undefined;
  return async (text, tag) => {
    let last: unknown;
    for (const voice of offered) {
      // A few times the estimate: bloomwinnow holds the most a call could cost to this, which for Gemini is twice what it should.
      const cap = voice!.tier === "free" ? undefined : Math.max(0.02, 3 * (voice!.usdPer1kChars ?? 0) * (text.length / 1000));
      const requestId = createHash("sha256").update(`${tag}|${voice!.id}|${id || ""}|${text}`).digest("hex");
      try {
        return await askSpeech(key, text, { model: voice!.id, ...(id ? { id } : {}), ...(direction ? { style: direction } : {}) }, requestId, cap);
      } catch (err) {
        last = err;
      }
    }
    throw last;
  };
}

// Providers occasionally answer well with seconds of audio for a 3,000-character piece. Unchecked, those pieces were joined and
// shipped as narrated articles (18 stubs at 2-45% of the expected length, Aug 2026). Speech on this corpus never runs faster than
// ~14.5 chars/sec (measured 11.2-14.3 on verified renditions), so a piece far under that length is cut off, not fast.
const MAX_CHARS_PER_SEC = 14.5;
const PIECE_MIN_RATIO = 0.45;
const ARTICLE_MIN_RATIO = 0.6;
const TRIES = 3;

async function readPiece(read: Reader, text: string, name: string, round: number): Promise<Buffer> {
  const least = (text.length / MAX_CHARS_PER_SEC) * PIECE_MIN_RATIO;
  let why = "";
  // An ask that failed answers the same again under its name, so each further round starts where the last one stopped.
  for (let n = 1; n <= TRIES * round; n++) {
    try {
      const mp3 = await toMp3(await read(text, `${name}|${n}`));
      const sec = mp3.length / BYTES_PER_SEC;
      if (sec > 60 + text.length / 4) why = `it is far too long: ${sec.toFixed(1)}s for ${text.length} characters`;
      else if (sec >= least) return mp3;
      else why = `it was cut off: ${sec.toFixed(1)}s for ${text.length} characters`;
    } catch (err) {
      if (err instanceof HttpsError) throw err;
      why = (err as Error).message;
      if (!(err instanceof NoAnswer)) await new Promise((r) => setTimeout(r, 2_000));
    }
    console.warn(`narration: a piece failed on try ${n}: ${why}`);
  }
  throw new Error(`A part of the text could not be read aloud. ${why}`);
}

export async function narrate(req: Request): Promise<Narration> {
  const { uid, articleId, level, force = false, round = 1 } = req;
  const ref = admin.firestore().collection("articles").doc(articleId);
  const bucket = admin.storage().bucket();
  let article = (await ref.get()).data() as Article;
  requireOwnArticle(uid, article);

  const settings = await getUserSettings(uid);
  const voice = req.voice?.trim() || settings.narrator;
  if (!voice) throw new HttpsError("failed-precondition", "Pick a voice in Settings first. Until then your browser reads aloud with its own.");
  const skin = voice.startsWith("voice:") ? settings.voiceSkins?.[voice.slice("voice:".length)] : undefined;
  const model = voice.startsWith("model:") ? voice.slice("model:".length) : "";
  if (!model && skin?.status !== "ready") {
    throw new HttpsError("failed-precondition", "The selected voice is not ready.");
  }
  // Each voice keeps its own files, so one never overwrites another. What the bare names (tts-{level}) hold is older audio.
  const suffix = skin ? `--${skin.id}` : model ? `--m-${slug(model)}` : "";
  const key = `full-${level}${suffix}`;
  const base = `articles/${articleId}/tts-${level}${suffix}`;
  const path = `${base}.mp3`;

  const had = article.ttsFiles?.[key];
  if (force) {
    await Promise.all([
      bucket.file(path).delete({ ignoreNotFound: true }),
      bucket.file(`${base}.wav`).delete({ ignoreNotFound: true }),
      ref.update({ [`ttsFiles.${key}`]: admin.firestore.FieldValue.delete() }),
      ref.collection("ttsSync").doc(`${level}${suffix}`).delete(),
    ]);
  } else if (had?.audioUrl && had.verified !== false) {
    return { audioUrl: had.audioUrl, durationSec: had.durationSec, key, made: false };
  }

  if (req.ears && level === "full") {
    // Audio and highlighting are made against the listening text, so it comes first. Without it the plain text is read.
    try {
      if ((await ensureEars(uid, () => whoAsks(uid), articleId)).built) article = (await ref.get()).data()!;
    } catch (err) {
      console.warn(`narration: ${articleId} has no listening text:`, (err as Error).message);
    }
  }
  const text: string = level === "full"
    ? article.earText || article.hearText || article.fullText || ""
    : article.summaries?.[level] || "";
  if (!text) throw new HttpsError("failed-precondition", "No text available to read aloud.");

  let read: Reader;
  const server = await serverOf(uid);
  if (skin?.provider === "selfhosted") {
    if (!server) throw new HttpsError("failed-precondition", "This voice is read on a server of your own. Add its address in Settings, under \"My Voices\".");
    read = (piece) => readSelfHosted(server, piece, skin);
  }
  else {
    const cloned = skin ? await clonedVoice(skin) : undefined;
    read = await paidReader(uid, cloned?.models ?? [model], cloned?.id, async () => styleOf(await whoAsks(uid), ref, article));
  }

  const parts = pieces(text);
  console.log(`narration: ${articleId}/${key}, ${text.length} characters in ${parts.length} pieces`);
  const audio: Buffer[] = new Array(parts.length);
  for (let i = 0; i < parts.length; i += PARALLEL) {
    await Promise.all(parts.slice(i, i + PARALLEL).map(async (p, j) => {
      audio[i + j] = await readPiece(read, p.text, `${req.name}|${articleId}|${key}|${i + j}`, round);
    }));
  }

  const spans: AudioSpan[] = [];
  let at = 0;
  parts.forEach((p, i) => {
    const tStart = at / BYTES_PER_SEC;
    at += audio[i].length;
    spans.push({ charStart: p.charStart, charEnd: p.charEnd, tStart, tEnd: at / BYTES_PER_SEC });
  });
  const durationSec = at / BYTES_PER_SEC;
  if (durationSec < (text.length / MAX_CHARS_PER_SEC) * ARTICLE_MIN_RATIO) {
    throw new Error(`The narration came out too short: ${durationSec.toFixed(0)}s for ${text.length} characters.`);
  }

  const more = at - (had?.sizeBytes ?? 0);
  if (article.guest) await roomFor(uid, more);
  await bucket.file(path).save(Buffer.concat(audio), {
    contentType: "audio/mpeg",
    metadata: { cacheControl: "public, max-age=31536000" },
  });
  // The address changes with each reading, so a browser that kept the old one doesn't play it.
  const audioUrl = `${fileUrl(path)}&v=${Date.now()}`;
  await ref.update({
    [`ttsFiles.${key}`]: { durationSec, sizeBytes: at, createdAt: admin.firestore.FieldValue.serverTimestamp(), audioUrl },
    ...(article.guest ? { bytes: admin.firestore.FieldValue.increment(more) } : {}),
  });

  // Word timings, against the audio's own positions; without them the reading still plays.
  let quality = null;
  try {
    if (server?.urls.align) quality = await generateWordTimestamps(server, articleId, level, path, text, suffix, spans);
  } catch (err) {
    console.warn(`narration: ${articleId}/${key} has no word timings:`, err);
  }
  if (quality) {
    const { source, wordCount, medianScore, endGapSec, ok } = quality;
    await ref.update({
      [`ttsFiles.${key}.verified`]: ok,
      [`ttsFiles.${key}.sync`]: { source, wordCount, medianScore, endGapSec },
    });
    // Not shown as narrated, and made again on the next try.
    if (!ok) throw new Error(`The narration doesn't match its text (score ${medianScore.toFixed(2)}, 0.7 is needed).`);
  }
  return { audioUrl, durationSec, key, made: true };
}
