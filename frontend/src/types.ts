export type SummaryLevel = "full" | "half" | "quarter" | "eighth" | "abstract" | "tldr";

export const SUMMARY_LEVELS: SummaryLevel[] = [
  "tldr",
  "abstract",
  "eighth",
  "quarter",
  "half",
  "full",
];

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
  hearHtml?: string;
  hearText?: string;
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
  driveFileId?: string;
  driveFileName?: string;
  driveUrl?: string;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
}
