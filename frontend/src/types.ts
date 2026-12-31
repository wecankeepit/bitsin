export type SummaryLevel = "full" | "half" | "quarter" | "eighth" | "abstract" | "tldr";

export const SUMMARY_LEVELS: SummaryLevel[] = [
  "tldr",
  "abstract",
  "eighth",
  "quarter",
  "half",
  "full",
];

/**
 * Filename/Firestore-key-safe slug for a built-in TTS model id (which contains
 * "/", ".", "-"). Keep identical to the backend (`functions/src/narration.ts`).
 */
export function ttsModelSlug(modelId: string): string {
  return modelId.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

/** Whether a selector names a voice somebody picked, rather than the browser's own or the audio saved before voices had names. */
export const isPicked = (selector: string | undefined | null): boolean => /^(voice|model):./.test(selector || "");

/**
 * The ttsFiles/ttsSync key suffix for a voice selector:
 *  - own voice "voice:{id}"  → `--{id}`
 *  - "model:{id}"            → `--m-{slug}`
 *  - anything else: "browser" (the browser's own voice, which makes no file), "saved" and older names → "", where audio lies
 *    that was made before each voice had files of its own.
 * Keep this in lockstep with the backend key scheme (`functions/src/narration.ts`).
 */
export function voiceSuffix(selector: string | undefined | null): string {
  if (!selector) return "";
  if (selector.startsWith("voice:")) return `--${selector.slice("voice:".length)}`;
  if (selector.startsWith("model:")) return `--m-${ttsModelSlug(selector.slice("model:".length))}`;
  return "";
}

export const SUMMARY_LABELS: Record<SummaryLevel, string> = {
  tldr: "TL;DR",
  abstract: "Abstract",
  eighth: "⅛",
  quarter: "¼",
  half: "½",
  full: "Full",
};

export interface Article {
  id: string;
  /** Whose library it is in. */
  userId?: string;
  title: string;
  drudgeTitle?: string;
  sourceUrl: string;
  fullText: string;
  fullHtml?: string;
  earText?: string;
  hearHtml?: string;
  hearText?: string;
  // cleanr ears artifact
  spineReady?: boolean;
  earsStatus?: "pending" | "ready" | "unavailable";
  earsDescribed?: boolean;
  cleanrMeta?: CleanrMetaRow[];
  cleanrNonlang?: CleanrNonlang[];
  tags: string[];
  imageUrl: string | null;
  imageDark?: boolean;
  createdAt: Date;
  publishedAt?: Date;
  uploadedAt?: Date;
  lastReadAt?: Date;
  summaries: Partial<Record<SummaryLevel, string>>;
  extrapolations: {
    before: string[];
    after: string[];
  };
  ttsLastPosition: Partial<Record<SummaryLevel, number>>;
  ttsFiles?: Record<string, TtsFileMeta>;
  // Per-device playback positions: level -> deviceId -> {pos, at}. Freshest
  // `at` wins across devices; ttsLastPosition remains the legacy LWW field.
  ttsPositions?: Record<string, Record<string, { pos: number; at: number }>>;
  driveFileId?: string;
  driveFileName?: string;
  driveUrl?: string;
  pdfWordCount?: number;
  processedAt?: Date;
  shared?: boolean;
  /** Added without any AI: title and tags are still to be made. */
  unlabelled?: boolean;
  /** Direct ingest (onebrowser): absent on Drive-synced articles, which are ready. */
  status?: "processing" | "ready" | "failed";
  ingestError?: string;
  /** "html": eyes came straight from onebrowser's reader HTML, not PDF extraction. */
  eyesSource?: "html";
  // The voice picked for this article: "voice:{id}", "model:{id}", "saved" or
  // "browser". Unset falls back to the one picked in Settings.
  activeFullVoice?: string;
}

export interface CleanrMetaRow {
  index: string;
  reference: string;
  kind: string;
  sents: string[];
}

export interface CleanrNonlang {
  id: string;
  kind: string;
  label: string | null;
  caption: string | null;
  page: number;
  anchorPos: number | null;
  description?: string;
}

export interface TtsFileMeta {
  durationSec: number;
  sizeBytes: number;
  createdAt: Date;
  // Post-narration verification verdict from forced alignment. false means the
  // audio failed to verifiably cover the text; absent = legacy (treated as ok).
  verified?: boolean;
  audioUrl: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}
