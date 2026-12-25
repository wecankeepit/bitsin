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
 * "/", ".", "-"). Keep identical to the backend (`functions/src/tts.ts`).
 */
export function ttsModelSlug(modelId: string): string {
  return modelId.replace(/[^a-z0-9]+/gi, "_").replace(/^_+|_+$/g, "").toLowerCase();
}

/**
 * The ttsFiles/ttsSync key suffix for a full-TTS voice selector:
 *  - custom voice  "voice:{id}"  → `--{id}`
 *  - built-in model "model:{id}" → `--m-{slug}` (an explicitly chosen model)
 *  - the default voice (bare model id or empty) → "" (legacy/shared slot)
 * Keep this in lockstep with the backend key scheme (`functions/src/tts.ts`).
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
  /** Direct ingest (onebrowser): absent on Drive-synced articles, which are ready. */
  status?: "processing" | "ready" | "failed";
  ingestError?: string;
  /** "html": eyes came straight from onebrowser's reader HTML, not PDF extraction. */
  eyesSource?: "html";
  // Per-article active full-TTS voice selector ("voice:{id}" or a model id).
  // Unset falls back to the user's settings.models.ttsFull default.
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
