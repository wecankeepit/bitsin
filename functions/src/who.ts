/**
 * Whose AI answers a request. bitsin holds nobody's provider key:
 *
 *  - the owner's questions go to his own subscriptions, through bloomwinnow (bloomwinnow.ts), under bitsin's own key there;
 *  - anybody who has signed in to OpenRouter in the box at the foot of the page asks on that account. The page sends a pass with
 *    the request, good for five minutes, made by the `wikiware` function (../../functions-visitor/wikiware/accounts.js).
 */
import { HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as crypto from "crypto";

const ownerUid = defineSecret("OWNER_UID");
const sealWords = defineSecret("OPENROUTER_SEAL");
const bloomwinnowKey = defineSecret("BLOOMWINNOW_KEY");

/** What every function that asks a model needs. */
export const AI_SECRETS = [ownerUid, sealWords, bloomwinnowKey];

export type Who =
  | { uid: string; on: "bloomwinnow"; key: string }
  | { uid: string; on: "openrouter"; key: string };

const PASS_MS = 5 * 60_000;
const SEAL_MARK = "bitsin"; // `marks.seal` in functions-visitor/wikiware.settings.js

/** The OpenRouter key inside a pass, or null. The other half is `seal` in accounts.js; functions/test/pass.test.js holds the two together. */
export function openPass(pass: unknown, words: string, now = Date.now()): string | null {
  if (typeof pass !== "string" || pass.length < 40 || pass.length > 3000 || !words) return null;
  try {
    const raw = Buffer.from(pass, "base64url");
    const key = Buffer.from(crypto.hkdfSync("sha256", words, SEAL_MARK, "openrouter-key-seal-v1", 32));
    const open = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12), { authTagLength: 16 });
    open.setAAD(Buffer.from("pass"));
    open.setAuthTag(raw.subarray(12, 28));
    const { k, t, p = "openrouter" } = JSON.parse(Buffer.concat([open.update(raw.subarray(28)), open.final()]).toString("utf8"));
    return p === "openrouter" && typeof k === "string" && typeof t === "number" && now - t <= PASS_MS ? k : null;
  } catch {
    return null;
  }
}

/** `data` is what the page sent. Background work sends none, and so runs on the owner's subscriptions. */
export function whoAsks(uid: string, data?: { pass?: unknown }): Who {
  if (data?.pass) {
    const key = openPass(data.pass, sealWords.value().trim());
    if (!key) throw new HttpsError("failed-precondition", "Your OpenRouter sign-in has run out. Sign in again in the box at the foot of the page.");
    return { uid, on: "openrouter", key };
  }
  if (uid !== ownerUid.value().trim()) {
    throw new HttpsError("failed-precondition", "This needs an AI account of yours. Sign in to OpenRouter in the box at the foot of the page.");
  }
  return { uid, on: "bloomwinnow", key: bloomwinnowKey.value().trim() };
}
