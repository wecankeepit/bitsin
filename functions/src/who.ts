/**
 * Whose AI answers a request. bitsin holds nobody's provider key:
 *
 *  - the owner's questions go to his own subscriptions, through bloomwinnow (bloomwinnow.ts), under bitsin's own key there;
 *  - anybody else's go the same way, under a bloomwinnow key of their own that they saved in Settings (ownKey.ts);
 *  - anybody who has signed in to OpenRouter in the box at the foot of the page asks on that account. The page sends a pass with
 *    the request, good for five minutes, made by the `wikiware` function (../../functions-visitor/wikiware/accounts.js).
 *
 * Without any of these the page asks free AI, through the `reader` function (../../functions-visitor).
 */
import { HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as crypto from "crypto";
import { readOwnKey } from "./ownKey";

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

export const words = () => sealWords.value().trim();
export const isOwner = (uid: string) => uid === ownerUid.value().trim();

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

/** The bloomwinnow a person's work goes to when no pass comes along, as with background work. Null: they have none. */
export async function subscriptionsOf(uid: string): Promise<Who | null> {
  const key = isOwner(uid) ? bloomwinnowKey.value().trim() : await readOwnKey(uid, words());
  return key ? { uid, on: "bloomwinnow", key } : null;
}

/** `data` is what the page sent. */
export async function whoAsks(uid: string, data?: { pass?: unknown }): Promise<Who> {
  if (data?.pass) {
    const key = openPass(data.pass, words());
    if (!key) throw new HttpsError("failed-precondition", "Your OpenRouter sign-in has run out. Sign in again in the box at the foot of the page.");
    return { uid, on: "openrouter", key };
  }
  const who = await subscriptionsOf(uid);
  if (!who) throw new HttpsError("failed-precondition", "This needs an AI account of yours. Add one in Settings, under \"Who answers\".");
  return who;
}
