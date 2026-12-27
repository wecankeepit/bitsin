/**
 * When each word of a narration is heard, for highlighting it in the text.
 *
 * The text is known, so nothing has to be recognized: the owner's own `bitsin-align` endpoint at Modal (torchaudio MMS_FA) finds
 * where each word of it lies in the audio. It places every word at 0.94-0.99 median confidence on this corpus.
 */
import * as admin from "firebase-admin";
import { signedReadUrl } from "./files";
import { aligner } from "./selfHosted";

/** A piece of the text and where its audio lies, so that a slip in one piece can't spread to the next. */
export interface AudioSpan {
  charStart: number;
  charEnd: number;
  tStart: number;
  tEnd: number;
}

/** `ok`: the audio demonstrably covers the text. Kept with the narration, so it is shown as narrated only when that is true. */
export interface SyncQuality {
  source: string;
  wordCount: number;
  medianScore: number;
  endGapSec: number;
  ok: boolean;
}

interface Word { word: string; start: number; end: number; charStart: number; charEnd: number; score?: number }

/**
 * Writes articles/{id}/ttsSync/{level}{voiceSuffix}, over what was there. The suffix ("" or "--{voice}") matches the audio's own.
 * Without spans, as for older audio, the endpoint finds its own windows.
 */
export async function generateWordTimestamps(
  articleId: string,
  level: string,
  audioPath: string,
  text: string,
  voiceSuffix = "",
  spans?: AudioSpan[],
): Promise<SyncQuality> {
  const at = aligner();
  if (!at) throw new Error("The word timing endpoint is not set up.");
  const res = await fetch(at.url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: at.secret,
      audio_url: await signedReadUrl(audioPath, 60),
      text,
      spans: spans?.map((s) => ({ char_start: s.charStart, char_end: s.charEnd, t_start: s.tStart, t_end: s.tEnd })),
    }),
  });
  if (!res.ok) throw new Error(`align endpoint ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const { words, stats } = (await res.json()) as { words: Word[]; stats: { audioSec?: number } };
  if (!words?.length) throw new Error("The word timing endpoint found no words.");

  const source = spans?.length ? "forced-align-spans" : "forced-align-window";
  await admin.firestore().doc(`articles/${articleId}/ttsSync/${level}${voiceSuffix}`).set({
    wordTimestamps: words,
    createdAt: admin.firestore.FieldValue.serverTimestamp(),
    wordCount: words.length,
    source,
  });
  const scores = words.flatMap((w) => (typeof w.score === "number" ? [w.score] : [])).sort((a, b) => a - b);
  const medianScore = scores.length ? scores[Math.floor(scores.length / 2)] : 0;
  const endGapSec = Math.round(Math.max(0, (stats?.audioSec ?? 0) - words[words.length - 1].end) * 10) / 10;
  console.log(`ttsSync: ${articleId}/${level}${voiceSuffix}, ${words.length} words, score ${medianScore.toFixed(2)}, end gap ${endGapSec}s`);
  // Audio that follows its text scores 0.92-0.99 on this corpus, audio that doesn't 0.2-0.5.
  return { source, wordCount: words.length, medianScore, endGapSec, ok: medianScore >= 0.7 };
}
