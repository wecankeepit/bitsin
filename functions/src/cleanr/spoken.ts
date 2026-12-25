/**
 * Spoken-form finishing pass for the cleanr ears text.
 *
 * Two jobs, applied to the spine's *main* text on the way to TTS:
 *   1. `dedupeParagraphs` — drop artificial duplication noise. Publishers embed
 *      pull-quotes and figure captions that repeat a body sentence verbatim;
 *      the eyes view styles them as callouts (the eye skips them) but the linear
 *      ears render reads every block, so you hear the sentence twice. We remove
 *      a paragraph when it is a near-exact (verbatim, whitespace/punctuation/
 *      case-insensitive) duplicate or contained-substring of another paragraph,
 *      keeping the in-context (longer) occurrence. Conservative by design — no
 *      fuzzy/reworded matching, so legitimately-repeated prose is never dropped.
 *   2. `spokenNormalize` — convert math/scientific symbols into spoken English
 *      (R² → "R squared", × → "times", p < 0.001 → "p less than 0.001", Greek
 *      letters → their names, …) so TTS reads them naturally. Deterministic and
 *      cheap; the rare residual symbol is handled by the LLM fallback below.
 *
 * The LLM fallback (`buildSpokenPrompt` / `verifySpokenRewrite`) follows the
 * hilink grounding principle: the model only speaks language, the harness
 * verifies deterministically. The model is told to replace ONLY symbols and
 * change nothing else; we then reject any output that drops/adds/reorders a
 * prose word (a content token must be preserved in order), keeping the
 * deterministic text on any drift. Pure module — node-testable, no deps.
 */

/** Normalize for duplicate comparison: lowercase, fold whitespace, strip
 * punctuation. Region markers (⟦…⟧) are removed so they don't anchor matches. */
function dupKey(s: string): string {
  return s
    .replace(/\u27E6[^\u27E7]*\u27E7/g, " ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// A paragraph shorter than this is never treated as a substring-duplicate of
// another (avoids nuking short headings / one-line labels that happen to recur
// inside longer prose).
const MIN_DUP_LEN = 40;

/**
 * Remove pull-quote / caption-echo duplication from a block of paragraphs
 * (separated by blank lines). Keeps the first occurrence of an exact duplicate,
 * and for containment keeps the longer (in-context) paragraph.
 */
export function dedupeParagraphs(text: string): string {
  const paras = text.split(/\n{2,}/).map((p) => p.replace(/[ \t]+\n/g, "\n").trim());
  const keys = paras.map(dupKey);
  const drop = new Array(paras.length).fill(false);

  for (let i = 0; i < paras.length; i++) {
    if (drop[i] || !keys[i]) continue;
    for (let j = i + 1; j < paras.length; j++) {
      if (drop[j] || !keys[j]) continue;
      if (keys[i] === keys[j]) {
        // exact duplicate — keep the first.
        drop[j] = true;
        continue;
      }
      // containment — drop the shorter (the standalone callout), keep the
      // longer (the body paragraph that supplies surrounding context).
      const [shortIdx, longIdx] = keys[i].length <= keys[j].length ? [i, j] : [j, i];
      if (
        keys[shortIdx].length >= MIN_DUP_LEN &&
        (" " + keys[longIdx] + " ").includes(" " + keys[shortIdx] + " ")
      ) {
        drop[shortIdx] = true;
        if (shortIdx === i) break; // i removed; move to next i
      }
    }
  }

  return paras.filter((_, i) => !drop[i]).join("\n\n");
}

/**
 * Build a predicate that reports whether a candidate string (e.g. a figure
 * caption) already appears verbatim in `bodyText`. Used to suppress caption
 * echoes so the spoken figure announcement doesn't re-read a body sentence.
 */
export function makeBodyContains(bodyText: string): (s: string) => boolean {
  const body = " " + dupKey(bodyText) + " ";
  return (s: string) => {
    const k = dupKey(s);
    return k.length >= 16 && body.includes(" " + k + " ");
  };
}

// ── spoken-form normalization ──────────────────────────────────────────────

const GREEK: Record<string, string> = {
  "α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "epsilon",
  "ζ": "zeta", "η": "eta", "θ": "theta", "ι": "iota", "κ": "kappa",
  "λ": "lambda", "μ": "mu", "ν": "nu", "ξ": "xi", "ο": "omicron",
  "π": "pi", "ρ": "rho", "σ": "sigma", "ς": "sigma", "τ": "tau",
  "υ": "upsilon", "φ": "phi", "χ": "chi", "ψ": "psi", "ω": "omega",
  "Α": "Alpha", "Β": "Beta", "Γ": "Gamma", "Δ": "Delta", "Ε": "Epsilon",
  "Θ": "Theta", "Λ": "Lambda", "Ξ": "Xi", "Π": "Pi", "Σ": "Sigma",
  "Φ": "Phi", "Ψ": "Psi", "Ω": "Omega",
};

const SUPERSCRIPT: Record<string, string> = {
  "⁰": "0", "¹": "1", "²": "2", "³": "3", "⁴": "4",
  "⁵": "5", "⁶": "6", "⁷": "7", "⁸": "8", "⁹": "9",
  "ⁿ": "n", "⁺": "plus", "⁻": "minus",
};
const SUBSCRIPT: Record<string, string> = {
  "₀": "0", "₁": "1", "₂": "2", "₃": "3", "₄": "4",
  "₅": "5", "₆": "6", "₇": "7", "₈": "8", "₉": "9",
};

function superscriptWord(seq: string): string {
  if (seq === "²") return " squared";
  if (seq === "³") return " cubed";
  const digits = [...seq].map((c) => SUPERSCRIPT[c] ?? "").join("");
  return ` to the power ${digits}`;
}

/**
 * Deterministically convert math/scientific symbols to spoken English. Operates
 * on plain text (the ears body). Conservative: spaced operators only, numeric
 * context for %/°, so ordinary prose is left untouched.
 */
export function spokenNormalize(text: string): string {
  let t = text;

  // Combining circumflex / hat after a letter: β̂ → "beta hat" (handled before
  // Greek so the hat survives as a word).
  t = t.replace(/([A-Za-z\u0370-\u03FF])\u0302/g, "$1 hat");

  // Caret exponents (ASCII): R^2 → R squared, x^{n+1} → x to the power n+1.
  t = t.replace(/\^\{([^}]+)\}/g, (_m, p) => ` to the power ${p}`);
  t = t.replace(/\^2\b/g, " squared").replace(/\^3\b/g, " cubed");
  t = t.replace(/\^([0-9]+)/g, " to the power $1");
  t = t.replace(/\^([A-Za-z])/g, " to the $1");

  // Unicode superscripts: contiguous runs → squared/cubed/to the power N.
  t = t.replace(/[\u2070\u00B9\u00B2\u00B3\u2074-\u2079\u207F\u207A\u207B]+/g, (m) => superscriptWord(m));
  // Unicode subscripts: x₁ → x sub 1.
  t = t.replace(/[\u2080-\u2089]+/g, (m) => " sub " + [...m].map((c) => SUBSCRIPT[c] ?? "").join(""));

  // Relations / operators (unicode are unambiguous).
  t = t
    .replace(/\u2264/g, " less than or equal to ")
    .replace(/\u2265/g, " greater than or equal to ")
    .replace(/\u2260/g, " not equal to ")
    .replace(/\u2248/g, " approximately ")
    .replace(/\u2261/g, " identical to ")
    .replace(/\u221D/g, " proportional to ")
    .replace(/\u00D7/g, " times ")
    .replace(/\u00F7/g, " divided by ")
    .replace(/\u00B1/g, " plus or minus ")
    .replace(/\u221E/g, " infinity ")
    .replace(/\u2211/g, " sum ")
    .replace(/\u220F/g, " product ")
    .replace(/\u222B/g, " integral ")
    .replace(/\u221A/g, " square root of ")
    .replace(/\u2202/g, " partial ")
    .replace(/\u2207/g, " del ")
    .replace(/\u2208/g, " in ")
    .replace(/\u2209/g, " not in ")
    .replace(/\u2282/g, " subset of ")
    .replace(/\u222A/g, " union ")
    .replace(/\u2229/g, " intersection ")
    .replace(/\u2200/g, " for all ")
    .replace(/\u2203/g, " there exists ");

  // ASCII inequalities (spaced or <=/>=), kept conservative.
  t = t
    .replace(/<=/g, " less than or equal to ")
    .replace(/>=/g, " greater than or equal to ")
    .replace(/([0-9A-Za-z)\]])\s*<\s*(?=[0-9A-Za-z(.\-])/g, "$1 less than ")
    .replace(/([0-9A-Za-z)\]])\s*>\s*(?=[0-9A-Za-z(.\-])/g, "$1 greater than ");

  // Minus sign (U+2212): negative before a number, else minus.
  t = t.replace(/\u2212\s*(?=[0-9.])/g, "negative ").replace(/\u2212/g, " minus ");

  // Equals in math context (token = token), leaving "==" / prose alone.
  t = t.replace(/([0-9A-Za-z)\]])\s*=\s*(?=[0-9A-Za-z(+\-])/g, "$1 equals ");

  // Percent / degree only with a leading number.
  t = t.replace(/([0-9])\s*%/g, "$1 percent").replace(/([0-9])\s*\u00B0/g, "$1 degrees");
  // Ampersand → and (e.g. S&P → S and P).
  t = t.replace(/([A-Za-z0-9])\s*&\s*([A-Za-z0-9])/g, "$1 and $2");

  // Greek letters → names (word-spaced).
  t = t.replace(/[\u0370-\u03FF]/g, (c) => (GREEK[c] ? ` ${GREEK[c]} ` : c));

  // Tidy whitespace introduced by substitutions.
  return t
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+([,.;:!?])/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Characters that, if they survive the deterministic pass, mean a passage still
// carries un-spoken notation worth escalating to the LLM fallback.
const LEFTOVER_SYMBOL_RE =
  /[\u2070-\u209F\u2190-\u21FF\u2200-\u22FF\u2A00-\u2AFF\u0370-\u03FF\u2102-\u2149]|\^[0-9A-Za-z{]/;

/** Does this passage still contain un-spoken math/scientific notation? */
export function hasLeftoverSymbols(text: string): boolean {
  return LEFTOVER_SYMBOL_RE.test(text);
}

/** Content tokens (carry a letter or digit) — the words/numbers that must be
 * preserved across a spoken rewrite. Pure symbols are intentionally excluded. */
function contentTokens(s: string): string[] {
  return (s.toLowerCase().match(/[a-z0-9][a-z0-9.,'\u2019/-]*/g) || [])
    .map((w) => w.replace(/[.,]+$/, ""))
    .filter(Boolean);
}

/**
 * Anti-drift gate: accept the model's rewrite only if every content token of
 * the input survives, in order, in the output (insertions — the spoken
 * expansions — are allowed; deletions / reorderings / rewordings are not).
 */
export function verifySpokenRewrite(input: string, output: string): boolean {
  if (!output || !output.trim()) return false;
  const a = contentTokens(input);
  const b = contentTokens(output);
  // a must be a subsequence of b.
  let i = 0;
  for (let j = 0; j < b.length && i < a.length; j++) {
    if (b[j] === a[i]) i++;
  }
  return i === a.length;
}

/** Prompt for the symbol-only spoken rewrite (pinned, low-temp, grounded). */
export function buildSpokenPrompt(passage: string): string {
  return `Rewrite the passage below so a text-to-speech engine reads it naturally, by converting ONLY mathematical, statistical, and scientific notation into spoken English words.

Rules:
- Convert symbols and notation to words: e.g. "R²" → "R squared", "σ²" → "sigma squared", "β̂ = −0.404" → "beta hat equals negative 0.404", "p < 0.001" → "p less than 0.001", "≤" → "less than or equal to", "×" → "times", "∑" → "sum", "x₁" → "x sub 1".
- Do NOT change, add, remove, reorder, rephrase, summarize, or translate any other words. Keep all prose, names, numbers, and punctuation exactly as written.
- Output ONLY the rewritten passage as plain text. No preamble, no quotes, no commentary.

PASSAGE:
${passage}`;
}

/** Optional injected LLM normalizer: passage → spoken-rewritten passage. */
export type SpokenFn = (passage: string) => Promise<string>;

/**
 * Apply the deterministic spoken normalization, then (if a model is injected)
 * escalate only the paragraphs that still carry notation, keeping the
 * deterministic text whenever the model's rewrite fails the drift check.
 */
export async function normalizeSpoken(text: string, spokenFn?: SpokenFn): Promise<string> {
  const deterministic = spokenNormalize(text);
  if (!spokenFn || !hasLeftoverSymbols(deterministic)) return deterministic;

  const paras = deterministic.split(/\n{2,}/);
  const out = await Promise.all(
    paras.map(async (p) => {
      if (!hasLeftoverSymbols(p)) return p;
      try {
        const rewritten = (await spokenFn(p)).trim();
        if (verifySpokenRewrite(p, rewritten)) return spokenNormalize(rewritten);
      } catch {
        /* fall through to deterministic */
      }
      return p;
    }),
  );
  return out.join("\n\n");
}
