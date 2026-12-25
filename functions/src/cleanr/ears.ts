/* eslint-disable @typescript-eslint/no-explicit-any */
// Ears assembly — bitsin-local formatting of the cleanr `assemble` API response
// into the spoken ears artifact (main text + rendered HTML + meta + nonlang).
// The cleanr engine itself is no longer vendored: mainText/meta/nonlang come
// from hilink's POST /api/cleanr/assemble (see assembleClient.ts). What stays
// here is bitsin-specific: nonlang marker substitution, References HTML, and the
// speechify normalization pass.

import { type AssembleMeta, type AssembleNonlang } from "./assembleClient";
import {
  dedupeParagraphs,
  makeBodyContains,
  normalizeSpoken,
  type SpokenFn,
} from "./spoken";

export interface MetaRow {
  index: string;
  reference: string;
  kind: string;
  sents: string[];
}

export interface NonlangOut {
  id: string;
  kind: string;
  label: string | null;
  caption: string | null;
  page: number;
  anchorPos: number | null;
  // bbox + citedBy are retained (not rendered by bitsin) so the Python
  // describe pass can crop the figure by the same id used in the markers.
  bbox?: number[];
  citedBy?: unknown[];
  description?: string;
}

export interface EarsArtifact {
  earsText: string;
  earsHtml: string;
  // main text with raw ⟦nl…⟧ markers intact (input for the described variant).
  mainTextRaw: string;
  meta: MetaRow[];
  nonlang: NonlangOut[];
  described: boolean;
  stats: { taggedSpans: number; nonlangCount: number; metaCount: number; reconciled: boolean };
}

/** Light typographic cleanup of the reading body (pre-speechify). Mirrors the
 * cleanup bitsin applied to its own engine output, so ears text stays stable
 * across the API migration. */
function cleanMainText(t: string): string {
  return (t || "")
    .replace(/([^.!?:;"'”’)\]\s])[ \t]*\n[ \t\f]*\n+[ \t]*([a-z])/g, "$1 $2")
    .replace(/^[\s_–—-]{4,}$/gm, "")
    .replace(/_{4,}/g, "")
    .replace(/[ \t]*[—–]{3,}[ \t]*/g, " ")
    .replace(/([^\s.])\.{2}(?=\s|$)/g, "$1.")
    .replace(/\s+([,;:)])/g, "$1")
    .replace(/\(\s*\)/g, "").replace(/,\s*\)/g, ")").replace(/,(\s*,)+/g, ",")
    .replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+\n/g, "\n")
    .trim();
}

function metaRows(meta: AssembleMeta[]): MetaRow[] {
  const rows = (meta || []).map((r) => ({
    index: String(r.index || (r.reference || "").replace(/\s+/g, " ").trim().split(" ").slice(0, 4).join(" ")),
    reference: (r.reference || "").replace(/\s+/g, " ").trim(),
    kind: r.kind || "analog",
    sents: (r.citingSentences || []).map((s) => (s || "").replace(/\s+/g, " ").trim()).filter(Boolean),
  }));
  rows.sort((a, b) => a.index.localeCompare(b.index, undefined, { numeric: true }));
  return rows;
}

function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// ⟦id · kind · pN⟧ marker matcher for a specific region id.
function markerRe(id: string): RegExp {
  return new RegExp("\\u27E6" + id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\u00B7 [^\\u27E7]+\\u27E7");
}

function spokenNonlang(region: any, described: boolean, bodyContains?: (s: string) => boolean): string {
  if (described && region.description) return region.description.trim();
  const label = region.label || (region.kind === "table" ? "Table" : "Figure");
  const capText = region.caption ? region.caption.replace(/\s+/g, " ").trim() : "";
  // Suppress caption echoes: many figure captions repeat a body sentence
  // verbatim, which the linear ears render would otherwise read twice.
  const cap = capText && !(bodyContains && bodyContains(capText)) ? (". " + capText) : "";
  return (label + cap).trim();
}

/** Replace every ⟦nl…⟧ marker in main text with spoken non-language text
 * (caption/label by default, multimodal description when `described`). Leftover
 * markers (no matching region) are stripped. */
function substituteNonlang(
  mainText: string,
  regions: any[],
  described: boolean,
  bodyContains?: (s: string) => boolean,
): string {
  let out = mainText;
  for (const r of regions || []) {
    const spoken = spokenNonlang(r, described, bodyContains);
    out = out.replace(markerRe(r.id), spoken ? ("\n\n" + spoken + "\n\n") : "\n\n");
  }
  // strip any orphan markers
  out = out.replace(/⟦[^⟧]*⟧/g, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

/** Render the spoken ears text (paragraphs) into HTML; append a References
 * appendix from meta (not part of the spoken/highlighted body). */
function renderEarsHtml(spokenText: string, meta: MetaRow[]): string {
  const paras = spokenText.split(/\n{2,}/).map((p) => p.replace(/\n/g, " ").trim()).filter(Boolean);
  let html = paras.map((p) => `<p>${escHtml(p)}</p>`).join("\n");
  if (meta.length) {
    const items = meta.map((r) => {
      const sents = r.sents.length ? `<div class="ears-meta-cites">${r.sents.map((s) => escHtml(s)).join(" ")}</div>` : "";
      return `<li><span class="ears-meta-ref">${escHtml(r.reference)}</span>${sents}</li>`;
    }).join("\n");
    html += `\n<section class="ears-meta"><h2>References</h2><ol>${items}</ol></section>`;
  }
  return html;
}

/**
 * Assemble the ears artifact from a cleanr `assemble` API response. `mainText`
 * arrives with `⟦id · kind · pN⟧` markers intact; bitsin substitutes them with
 * spoken caption/label text (the described variant is produced separately by the
 * Python describe pass), then runs the speechify normalization. `spokenFn` is an
 * optional LLM normalizer for residual notation (drift-verified before accepted).
 */
export async function assembleEars(
  mainTextIn: string,
  meta: AssembleMeta[],
  nonlang: AssembleNonlang[],
  spokenFn?: SpokenFn,
  reconciled = false,
): Promise<EarsArtifact> {
  const mainText = dedupeParagraphs(cleanMainText(mainTextIn));
  const bodyContains = makeBodyContains(mainText);
  const spokenText = await normalizeSpoken(
    substituteNonlang(mainText, nonlang, false, bodyContains),
    spokenFn,
  );
  const rows = metaRows(meta);
  const earsHtml = renderEarsHtml(spokenText, rows);

  const nonlangOut: NonlangOut[] = (nonlang || []).map((r) => ({
    id: r.id,
    kind: r.kind,
    label: r.label ?? null,
    caption: r.caption ?? null,
    page: r.page,
    anchorPos: r.anchorPos ?? null,
    bbox: r.bbox,
    citedBy: r.citedBy,
  }));

  return {
    earsText: spokenText,
    earsHtml,
    mainTextRaw: mainText,
    meta: rows,
    nonlang: nonlangOut,
    described: false,
    stats: {
      taggedSpans: 0,
      nonlangCount: nonlangOut.length,
      metaCount: rows.length,
      reconciled,
    },
  };
}
