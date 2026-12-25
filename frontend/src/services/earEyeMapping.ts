import type { WordTimestamp } from "./api";

const NORM_RE = /[^a-z0-9']/g;
const CURLY_APOS_RE = /[\u2018\u2019\u2032\u02BC]/g;
const WORD_RE = /[^\s]+/g;

interface Token {
  norm: string;
  charStart: number;
  charEnd: number;
}

function normalizeWord(w: string): string {
  return w.toLowerCase().replace(CURLY_APOS_RE, "'").replace(NORM_RE, "");
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let m: RegExpExecArray | null;
  WORD_RE.lastIndex = 0;
  while ((m = WORD_RE.exec(text)) !== null) {
    const norm = normalizeWord(m[0]);
    if (norm) tokens.push({ norm, charStart: m.index, charEnd: m.index + m[0].length });
  }
  return tokens;
}

export interface EarEyeMap {
  earChar: number;
  eyeChar: number;
}

/**
 * Build a character-position mapping between earText and eyeText using
 * greedy forward word-level alignment. Returns an array of anchor points
 * that maps earText character positions to eyeText character positions.
 */
export function buildEarEyeMapping(earText: string, eyeText: string): EarEyeMap[] {
  const earTokens = tokenize(earText);
  const eyeTokens = tokenize(eyeText);

  if (earTokens.length === 0 || eyeTokens.length === 0) return [];

  const mapping: EarEyeMap[] = [];
  let eyeCursor = 0;
  const MAX_SKIP = 20;

  for (const earTok of earTokens) {
    let bestIdx = -1;
    const searchEnd = Math.min(eyeTokens.length, eyeCursor + MAX_SKIP);
    for (let i = eyeCursor; i < searchEnd; i++) {
      if (eyeTokens[i].norm === earTok.norm) {
        bestIdx = i;
        break;
      }
    }

    if (bestIdx >= 0) {
      mapping.push({
        earChar: earTok.charStart,
        eyeChar: eyeTokens[bestIdx].charStart,
      });
      eyeCursor = bestIdx + 1;
    }
  }

  return mapping;
}

/**
 * Given a character position in earText space, return the corresponding
 * position in eyeText space via the mapping anchors. Uses binary search
 * for O(log n) lookup.
 */
export function earToEye(mapping: EarEyeMap[], earCharPos: number): number {
  if (mapping.length === 0) return earCharPos;

  let lo = 0;
  let hi = mapping.length - 1;

  if (earCharPos <= mapping[0].earChar) return mapping[0].eyeChar;
  if (earCharPos >= mapping[hi].earChar) return mapping[hi].eyeChar;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (mapping[mid].earChar <= earCharPos) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const anchor = mapping[hi];
  const nextAnchor = mapping[hi + 1];
  if (!nextAnchor) return anchor.eyeChar;

  const earSpan = nextAnchor.earChar - anchor.earChar;
  const eyeSpan = nextAnchor.eyeChar - anchor.eyeChar;
  if (earSpan === 0) return anchor.eyeChar;

  const frac = (earCharPos - anchor.earChar) / earSpan;
  return Math.round(anchor.eyeChar + frac * eyeSpan);
}

/**
 * Given a character position in eyeText space, return the corresponding
 * position in earText space (reverse lookup). Uses binary search.
 */
export function eyeToEar(mapping: EarEyeMap[], eyeCharPos: number): number {
  if (mapping.length === 0) return eyeCharPos;

  let lo = 0;
  let hi = mapping.length - 1;

  if (eyeCharPos <= mapping[0].eyeChar) return mapping[0].earChar;
  if (eyeCharPos >= mapping[hi].eyeChar) return mapping[hi].earChar;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (mapping[mid].eyeChar <= eyeCharPos) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const anchor = mapping[hi];
  const nextAnchor = mapping[hi + 1];
  if (!nextAnchor) return anchor.earChar;

  const eyeSpan = nextAnchor.eyeChar - anchor.eyeChar;
  const earSpan = nextAnchor.earChar - anchor.earChar;
  if (eyeSpan === 0) return anchor.earChar;

  const frac = (eyeCharPos - anchor.eyeChar) / eyeSpan;
  return Math.round(anchor.earChar + frac * earSpan);
}

/**
 * Remap word timestamps from earText char-space to eyeText char-space.
 */
export function remapTimestamps(
  timestamps: WordTimestamp[],
  mapping: EarEyeMap[],
): WordTimestamp[] {
  if (mapping.length === 0) return timestamps;
  return timestamps.map((wt) => ({
    ...wt,
    charStart: earToEye(mapping, wt.charStart),
    charEnd: earToEye(mapping, wt.charEnd),
  }));
}
