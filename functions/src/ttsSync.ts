import * as admin from "firebase-admin";
import speech from "@google-cloud/speech";
import { execFile } from "child_process";
import { promisify } from "util";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";
import ffmpegPath from "ffmpeg-static";

const speechClient = new speech.SpeechClient();
const execFileAsync = promisify(execFile);

/**
 * Cloned-voice / fal audio is produced as one independent MP3 per chunk and
 * then byte-concatenated. Browsers decode that leniently, but Google STT's
 * decoder desyncs after the first chunk (≈25 words for an 11-min file). Decode
 * the whole thing to a single clean 24kHz mono LINEAR16 WAV first so STT reads
 * the full stream. Returns the GCS path of a transient WAV (caller must delete).
 */
async function normalizeMp3ToWav(audioPath: string): Promise<string> {
  if (!ffmpegPath) throw new Error("ffmpeg binary unavailable for MP3 normalisation");
  const bucket = admin.storage().bucket();
  const tmpIn = path.join(os.tmpdir(), `${randomUUID()}.mp3`);
  const tmpOut = path.join(os.tmpdir(), `${randomUUID()}.wav`);
  try {
    await bucket.file(audioPath).download({ destination: tmpIn });
    await execFileAsync(ffmpegPath, [
      "-y", "-i", tmpIn, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", tmpOut,
    ]);
    const transientPath = `${audioPath}.sttsrc.wav`;
    await bucket.upload(tmpOut, {
      destination: transientPath,
      metadata: { contentType: "audio/wav" },
    });
    return transientPath;
  } finally {
    await fs.unlink(tmpIn).catch(() => undefined);
    await fs.unlink(tmpOut).catch(() => undefined);
  }
}

/**
 * Run Cloud Speech-to-Text (longRunningRecognize) on a Gemini WAV file in
 * Storage to extract word-level timestamps, then align the recognised words
 * back to character positions in the original article text.
 *
 * Saves the result to Firestore at articles/{articleId}/ttsSync/{level}{voiceSuffix}.
 * `voiceSuffix` ("" for the default voice, "--{voiceId}" for a clone) namespaces
 * the sync doc by voice so multiple renditions' timings coexist (matches the
 * voice-namespaced audio cache keys).
 */
export interface AudioSpan {
  charStart: number;
  charEnd: number;
  tStart: number;
  tEnd: number;
}

/**
 * Forced alignment on the Modal `bitsin-align` endpoint (torchaudio MMS_FA).
 *
 * Preferred over STT because the text is already known: the aligner is
 * constrained by it and cannot skip runs of words, where the greedy matcher
 * below drops everything between anchors. Measured on this corpus, STT +
 * alignToText retained 16-25% of words on 15min+ renditions; forced alignment
 * places every word at 0.94-0.99 median confidence.
 *
 * `spans` (per-chunk char range + time range, recorded at synthesis) makes each
 * chunk align inside its own known audio window, so a divergence in one chunk
 * cannot propagate. Without it the aligner falls back to self-anchoring windows.
 */
async function alignViaModal(
  url: string,
  secret: string,
  audioPath: string,
  articleText: string,
  spans?: AudioSpan[],
): Promise<{
  words: { word: string; start: number; end: number; charStart: number; charEnd: number; score?: number }[];
  audioSec: number;
}> {
  const bucket = admin.storage().bucket();
  const [signedUrl] = await bucket.file(audioPath).getSignedUrl({
    action: "read",
    expires: Date.now() + 60 * 60 * 1000,
  });

  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret,
      audio_url: signedUrl,
      text: articleText,
      spans: spans?.map((s) => ({
        char_start: s.charStart, char_end: s.charEnd,
        t_start: s.tStart, t_end: s.tEnd,
      })),
    }),
  });
  if (!res.ok) {
    throw new Error(`align endpoint ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  const body = await res.json() as {
    words: { word: string; start: number; end: number; charStart: number; charEnd: number; score?: number }[];
    stats: { audioSec?: number } & Record<string, unknown>;
  };
  console.log(`ttsSync: forced alignment ${JSON.stringify(body.stats)}`);
  return { words: body.words, audioSec: body.stats.audioSec ?? 0 };
}

/**
 * Post-narration verification verdict, derived from forced-alignment scores.
 * `ok` means the audio demonstrably covers the text: the aligner placed the
 * words with high confidence. Persisted onto the rendition so the UI can show
 * "narrated" only when it is true (absent = legacy rendition, treated as ok).
 */
export interface SyncQuality {
  source: string;
  wordCount: number;
  medianScore: number;
  endGapSec: number;
  audioSec: number;
  ok: boolean;
}

/**
 * Map engine-native words (Fish/Kokoro) onto article tokens with a two-pointer
 * walk that tolerates tokenization drift: the engine splits hyphenated words
 * the article tokenizer fuses ("multi-target" -> "multi","target" vs token
 * "multitarget") and occasionally fuses what the text splits ("D.C." ->
 * "D","C"). The greedy STT matcher treats every such drift as a miss and,
 * past a few in a row, jumps and discards runs (measured 43% mapping on a
 * hyphen-dense article). Here a token can consume several consecutive engine
 * words (merging their time span) and one engine word can cover several
 * tokens, so drift costs nothing.
 */
export function mapNativeWordsToText(
  nativeWords: { word: string; start: number; end: number }[],
  articleText: string,
): { word: string; start: number; end: number; charStart: number; charEnd: number }[] {
  const tokens = tokenizeArticle(articleText);
  const words = nativeWords
    .map((w) => ({ norm: normalizeWord(w.word), start: w.start, end: w.end }))
    .filter((w) => w.norm);
  const out: { word: string; start: number; end: number; charStart: number; charEnd: number }[] = [];
  let i = 0; // engine words
  let j = 0; // article tokens
  const emit = (tok: TextToken, start: number, end: number) => {
    out.push({
      word: articleText.slice(tok.charStart, tok.charEnd),
      start, end,
      charStart: tok.charStart,
      charEnd: tok.charEnd,
    });
  };
  while (i < words.length && j < tokens.length) {
    const w = words[i];
    const t = tokens[j];
    if (w.norm === t.norm) {
      emit(t, w.start, w.end);
      i++; j++;
      continue;
    }
    // Token fuses several engine words: "multitarget" <- "multi"+"target".
    if (t.norm.startsWith(w.norm)) {
      let concat = w.norm;
      let k = i + 1;
      while (k < words.length && concat.length < t.norm.length
             && t.norm.startsWith(concat + words[k].norm)) {
        concat += words[k].norm;
        k++;
      }
      if (concat === t.norm) {
        emit(t, w.start, words[k - 1].end);
        i = k; j++;
        continue;
      }
    }
    // Engine word fuses several tokens (rare): each covered token gets the span.
    if (w.norm.startsWith(t.norm)) {
      let concat = t.norm;
      let k = j + 1;
      while (k < tokens.length && concat.length < w.norm.length
             && w.norm.startsWith(concat + tokens[k].norm)) {
        concat += tokens[k].norm;
        k++;
      }
      if (concat === w.norm) {
        for (let m = j; m < k; m++) emit(tokens[m], w.start, w.end);
        i++; j = k;
        continue;
      }
    }
    // Genuine drift (normalization artifact, spoken-number expansion): look a
    // few tokens ahead for this engine word; skipped tokens just go untimed.
    let found = -1;
    for (let m = j + 1; m < Math.min(tokens.length, j + 6); m++) {
      if (tokens[m].norm === w.norm) { found = m; break; }
    }
    if (found >= 0) {
      emit(tokens[found], w.start, w.end);
      i++; j = found + 1;
    } else {
      i++;
    }
  }
  return out;
}

export async function generateWordTimestamps(
  articleId: string,
  level: string,
  audioPath: string,
  articleText: string,
  audioEncoding: "LINEAR16" | "MP3" = "LINEAR16",
  voiceSuffix = "",
  spans?: AudioSpan[],
  alignConfig?: { url: string; secret: string },
  // Overwrite an existing sync doc. Callers that just (re)generated the audio
  // must pass true: the old doc describes audio that no longer exists.
  force = false,
  // Engine-native word timings emitted at synthesis (Fish / Kokoro). Exact by
  // construction, so they beat both forced alignment and STT when present.
  native?: { words: { word: string; start: number; end: number }[]; audioSec: number },
): Promise<SyncQuality | null> {
  const db = admin.firestore();
  const docId = `${level}${voiceSuffix}`;
  const syncRef = db
    .collection("articles")
    .doc(articleId)
    .collection("ttsSync")
    .doc(docId);

  const existing = await syncRef.get();
  if (existing.exists && !force) {
    console.log(`ttsSync: already exists for ${articleId}/${docId}`);
    return null;
  }

  // Provider-native timings first: the engine already knows exactly when each
  // word is spoken, so mapping its word stream onto the text (near-lossless —
  // the words match the text, unlike STT guesses) is all that's needed.
  if (native && native.words.length > 0) {
    const aligned = mapNativeWordsToText(native.words, articleText);
    const tokenCount = Math.max(1, tokenizeArticle(articleText).length);
    const coverage = aligned.length / tokenCount;
    if (aligned.length > 0 && coverage >= 0.8) {
      await syncRef.set({
        wordTimestamps: aligned,
        createdAt: admin.firestore.FieldValue.serverTimestamp(),
        wordCount: aligned.length,
        source: "provider-native",
      });
      const endGapSec = Math.max(0, native.audioSec - aligned[aligned.length - 1].end);
      const quality: SyncQuality = {
        source: "provider-native",
        wordCount: aligned.length,
        // Native timings carry no per-word confidence; coverage of the engine's
        // own word stream is the fidelity measure here.
        medianScore: Math.round(coverage * 1000) / 1000,
        endGapSec: Math.round(endGapSec * 10) / 10,
        audioSec: native.audioSec,
        ok: coverage >= 0.9 && endGapSec <= 60,
      };
      console.log(
        `ttsSync: saved ${aligned.length} provider-native word timestamps for ` +
        `${articleId}/${docId} (coverage ${(coverage * 100).toFixed(1)}%, ` +
        `end gap ${quality.endGapSec}s, ok=${quality.ok})`,
      );
      return quality;
    }
    console.warn(
      `ttsSync: provider-native words mapped poorly (${aligned.length}/${tokenCount} tokens); ` +
      "falling back to forced alignment",
    );
  }

  // Forced alignment first; fall back to STT only if it is unavailable or errors.
  if (alignConfig?.url && alignConfig.secret) {
    try {
      const { words: aligned, audioSec } = await alignViaModal(
        alignConfig.url, alignConfig.secret, audioPath, articleText, spans,
      );
      if (aligned.length > 0) {
        const source = spans?.length ? "forced-align-spans" : "forced-align-window";
        await syncRef.set({
          wordTimestamps: aligned,
          createdAt: admin.firestore.FieldValue.serverTimestamp(),
          wordCount: aligned.length,
          source,
        });
        const scores = aligned
          .map((w) => w.score)
          .filter((s): s is number => typeof s === "number")
          .sort((a, b) => a - b);
        const medianScore = scores.length ? scores[Math.floor(scores.length / 2)] : 0;
        const endGapSec = Math.max(0, audioSec - aligned[aligned.length - 1].end);
        const quality: SyncQuality = {
          source,
          wordCount: aligned.length,
          medianScore,
          endGapSec: Math.round(endGapSec * 10) / 10,
          audioSec,
          // Verified corpus medians run 0.92-0.99; renditions whose audio
          // diverged from the text score 0.2-0.5. 0.7 splits them cleanly.
          ok: medianScore >= 0.7,
        };
        console.log(
          `ttsSync: saved ${aligned.length} word timestamps for ${articleId}/${docId} ` +
          `(median score ${medianScore.toFixed(2)}, end gap ${quality.endGapSec}s, ok=${quality.ok})`,
        );
        return quality;
      }
      console.warn("ttsSync: forced alignment returned no words, falling back to STT");
    } catch (err) {
      console.warn("ttsSync: forced alignment failed, falling back to STT:", err);
    }
  }

  const bucketName = admin.storage().bucket().name;

  // MP3 sources are byte-concatenated per-chunk files that desync STT; decode
  // to a single clean LINEAR16 WAV and recognise against that instead.
  let recognizePath = audioPath;
  let recognizeEncoding: "LINEAR16" | "MP3" = audioEncoding;
  let transientPath: string | null = null;
  if (audioEncoding === "MP3") {
    transientPath = await normalizeMp3ToWav(audioPath);
    recognizePath = transientPath;
    recognizeEncoding = "LINEAR16";
    console.log(`ttsSync: normalised MP3 -> ${transientPath} for ${articleId}/${level}`);
  }

  const gcsUri = `gs://${bucketName}/${recognizePath}`;

  const sttWords: { word: string; start: number; end: number }[] = [];
  try {
    console.log(`ttsSync: starting longRunningRecognize for ${articleId}/${level} at ${gcsUri}`);

    const sttConfig: Record<string, unknown> = {
      encoding: recognizeEncoding,
      languageCode: "en-US",
      enableWordTimeOffsets: true,
      model: "latest_long",
      useEnhanced: true,
      speechContexts: [
        { phrases: extractPhraseHints(articleText) },
      ],
    };
    if (recognizeEncoding === "LINEAR16") {
      sttConfig.sampleRateHertz = 24000;
    }

    const [operation] = await speechClient.longRunningRecognize({
      audio: { uri: gcsUri },
      config: sttConfig,
    });

    console.log(`ttsSync: waiting for operation to complete...`);
    const [response] = await operation.promise();

    for (const result of response.results || []) {
      const alt = result.alternatives?.[0];
      if (!alt?.words) continue;
      for (const wordInfo of alt.words) {
        sttWords.push({
          word: wordInfo.word || "",
          start: timeToSeconds(wordInfo.startTime),
          end: timeToSeconds(wordInfo.endTime),
        });
      }
    }
  } finally {
    if (transientPath) {
      await admin.storage().bucket().file(transientPath).delete().catch(() => undefined);
    }
  }

  console.log(`ttsSync: STT returned ${sttWords.length} words for ${articleId}/${level}`);

  if (sttWords.length === 0) {
    console.warn("ttsSync: no words recognised, skipping save");
    return null;
  }

  const aligned = alignToText(sttWords, articleText);
  console.log(`ttsSync: aligned ${aligned.length}/${sttWords.length} words to text`);

  if (aligned.length === 0) {
    console.warn("ttsSync: alignment produced zero entries, skipping save");
    return null;
  }

  await syncRef.set({
    wordTimestamps: aligned,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    wordCount: aligned.length,
    source: "stt-longrunning",
  });

  console.log(`ttsSync: saved ${aligned.length} word timestamps for ${articleId}/${docId}`);
  // The greedy STT path carries no per-word confidence, so no verdict.
  return null;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function timeToSeconds(time: any): number {
  if (!time) return 0;
  const sec =
    typeof time.seconds === "string"
      ? parseInt(time.seconds, 10)
      : typeof time.seconds === "number"
        ? time.seconds
        : Number(time.seconds || 0);
  return sec + (time.nanos || 0) / 1e9;
}

/**
 * Extract distinctive words from article text as phrase hints to improve STT.
 * Cloud STT allows up to 500 phrases of 100 chars each.
 */
function extractPhraseHints(text: string): string[] {
  const words = text.split(/\s+/).filter((w) => w.length > 6);
  const unique = [...new Set(words)];
  return unique.slice(0, 500).map((w) => w.slice(0, 100));
}

interface TextToken {
  norm: string;
  charStart: number;
  charEnd: number;
}

const CURLY_APOS_RE = /[\u2018\u2019\u2032\u02BC]/g;
const NORM_RE = /[^a-z0-9']/g;
const WORD_RE = /[^\s]+/g;

function normalizeWord(w: string): string {
  return w.toLowerCase().replace(CURLY_APOS_RE, "'").replace(NORM_RE, "");
}

function tokenizeArticle(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  let m: RegExpExecArray | null;
  while ((m = WORD_RE.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) tokens.push({ norm, charStart: m.index, charEnd: m.index + m[0].length });
  }
  return tokens;
}

/**
 * Token-based greedy forward-match of STT words to article text tokens.
 * Both sides are normalized the same way (lowercase, strip non-alphanumeric
 * except apostrophes) to handle hyphens, punctuation, etc.
 *
 * Uses a narrow window for normal matching to prevent spurious long-range
 * jumps, but progressively widens the window as misses accumulate so that
 * alignment can recover from long stretches of misrecognized speech (proper
 * nouns, quoted passages, technical terms, accented words, etc.) rather
 * than getting stuck forever when the audio drifts more than ~80 tokens
 * ahead of the cursor.
 *
 * Wider jumps require multi-word lookahead confirmation proportional to the
 * jump size, which keeps false anchors from being accepted.
 */
export function alignToText(
  sttWords: { word: string; start: number; end: number }[],
  articleText: string,
): { word: string; start: number; end: number; charStart: number; charEnd: number }[] {
  const tokens = tokenizeArticle(articleText);
  const result: { word: string; start: number; end: number; charStart: number; charEnd: number }[] = [];
  let tokenCursor = 0;
  const MAX_SKIP = 15;
  let consecutiveMisses = 0;

  // Progressive window: as misses pile up we search further ahead. Once
  // misses exceed the largest tier, the window is effectively unbounded
  // (to the end of the article) so alignment can always catch back up,
  // even in very long articles where STT loses minutes of audio.
  const windowFor = (misses: number): number => {
    if (misses < 8) return MAX_SKIP;
    if (misses < 20) return 80;
    if (misses < 50) return 400;
    if (misses < 100) return 2000;
    return tokens.length;
  };

  // Required lookahead confirmations scale with jump size to guard against
  // accepting a false distant anchor. A single token match is fine for the
  // tight window; larger jumps require 2-3 consecutive STT words to also
  // match nearby tokens after the candidate anchor.
  const confirmsFor = (jump: number): number => {
    if (jump <= MAX_SKIP) return 0;
    if (jump <= 80) return 1;
    if (jump <= 400) return 2;
    return 3;
  };

  for (let wi = 0; wi < sttWords.length; wi++) {
    const norm = normalizeWord(sttWords[wi].word);
    if (!norm) continue;

    const window = windowFor(consecutiveMisses);
    let bestIdx = -1;
    const searchEnd = Math.min(tokens.length, tokenCursor + window);
    for (let i = tokenCursor; i < searchEnd; i++) {
      if (tokens[i].norm === norm) {
        bestIdx = i;
        break;
      }
    }

    if (bestIdx < 0) {
      const lookBackStart = Math.max(0, tokenCursor - 3);
      for (let i = lookBackStart; i < tokenCursor; i++) {
        if (tokens[i].norm === norm) {
          bestIdx = i;
          break;
        }
      }
    }

    // Confirmation for wide jumps: require N subsequent STT words to match
    // within a short range of tokens after the candidate anchor.
    if (bestIdx >= 0) {
      const jump = bestIdx - tokenCursor;
      const needed = confirmsFor(jump);
      if (needed > 0) {
        let confirmed = 0;
        let confirmCursor = bestIdx + 1;
        const maxSttLookahead = Math.min(sttWords.length, wi + needed + 5);
        for (let ni = wi + 1; ni < maxSttLookahead && confirmed < needed; ni++) {
          const nextNorm = normalizeWord(sttWords[ni].word);
          if (!nextNorm) continue;
          const nextSearchEnd = Math.min(tokens.length, confirmCursor + 10);
          let matched = -1;
          for (let j = confirmCursor; j < nextSearchEnd; j++) {
            if (tokens[j].norm === nextNorm) {
              matched = j;
              break;
            }
          }
          if (matched >= 0) {
            confirmed++;
            confirmCursor = matched + 1;
          }
        }
        if (confirmed < needed) bestIdx = -1;
      }
    }

    if (bestIdx >= 0) {
      const t = tokens[bestIdx];
      result.push({
        word: articleText.slice(t.charStart, t.charEnd),
        start: sttWords[wi].start,
        end: sttWords[wi].end,
        charStart: t.charStart,
        charEnd: t.charEnd,
      });
      tokenCursor = bestIdx + 1;
      consecutiveMisses = 0;
    } else {
      consecutiveMisses++;
    }
  }

  return result;
}
