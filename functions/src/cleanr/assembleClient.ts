// Client for hilink's fat cleanr endpoint: POST /api/cleanr/assemble.
// Turns a PDF (by signed URL) into the clean reading artifact so bitsin no
// longer vendors the cleanr engine. Contract: hilink/cleanr-assemble-spec.md §5
// and bitsin/docs/cleanr-assemble-consumer-answers.md.

import type { Who } from "../who";

// The function's own address: hilink.app and hilink-web.web.app stand behind Firebase Hosting, which ends a request after 60 seconds.
const ASSEMBLE_URL = process.env.CLEANR_BASE_URL
  ? `${process.env.CLEANR_BASE_URL.replace(/\/$/, "")}/api/cleanr/assemble`
  : "https://us-central1-hilink-web.cloudfunctions.net/cleanrAssemble";

export interface AssembleMeta {
  index: string;
  reference: string;
  kind: string; // analog | digital | idref
  citingSentences?: string[];
}

export interface AssembleNonlang {
  id: string;
  kind: string;
  label?: string | null;
  caption?: string | null;
  page: number;
  anchorPos?: number | null;
  bbox?: number[]; // [x0,y0,x1,y1] — kept so the (Python) describe pass can crop
  citedBy?: unknown[];
  description?: string;
}

export interface AssembleResponse {
  cleanrVersion?: string;
  reconciled?: boolean;
  mainText: string; // retains ⟦id · kind · pN⟧ nonlang markers
  meta: AssembleMeta[];
  nonlang: AssembleNonlang[];
  stats?: Record<string, unknown>;
}

export interface AssembleArgs {
  who: Who; // whose AI hilink asks: an OpenRouter account, or bloomwinnow under bitsin's key
  pdfUrl?: string;
  pdfBase64?: string;
  model?: string;
  options?: Record<string, unknown>;
}

/**
 * Call the assemble endpoint. Sync + heartbeat: the 200 body may be preceded by
 * whitespace and, on a late failure, carry a body-level `{ error, detail }` even
 * with HTTP 200 — both are handled here.
 */
export async function callAssemble(args: AssembleArgs): Promise<AssembleResponse> {
  if (!args.pdfUrl && !args.pdfBase64) throw new Error("assemble: pdfUrl or pdfBase64 is required");

  const body: Record<string, unknown> = args.who.on === "openrouter"
    ? { apiKey: args.who.key }
    : { bloomwinnowKey: args.who.key };
  if (args.pdfUrl) body.pdfUrl = args.pdfUrl;
  else if (args.pdfBase64) body.pdfBase64 = args.pdfBase64;
  if (args.model) body.model = args.model;
  if (args.options) body.options = args.options;

  const res = await fetch(ASSEMBLE_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Client": "bitsin" },
    body: JSON.stringify(body),
  });

  const raw = await res.text();
  if (!res.ok) {
    throw new Error(`assemble HTTP ${res.status}: ${raw.slice(0, 500)}`);
  }

  let parsed: AssembleResponse & { error?: string; detail?: string };
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    throw new Error(`assemble: response was not JSON (${raw.slice(0, 200)})`);
  }
  if (parsed.error) {
    throw new Error(`assemble error: ${parsed.error}${parsed.detail ? ` — ${parsed.detail}` : ""}`);
  }
  if (typeof parsed.mainText !== "string") {
    throw new Error("assemble: response missing mainText");
  }
  parsed.meta = Array.isArray(parsed.meta) ? parsed.meta : [];
  parsed.nonlang = Array.isArray(parsed.nonlang) ? parsed.nonlang : [];
  return parsed;
}
