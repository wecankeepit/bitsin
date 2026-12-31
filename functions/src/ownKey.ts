/**
 * What a person brings of their own: the same things the owner has as secrets. They are kept in `keys/{uid}`, which no browser can read,
 * sealed with the site's sealing words for that person and that use. functions-python/ai.py opens the same seals.
 *
 *   bloomwinnow   their bloomwinnow key
 *   server        their voice server at Modal (selfHosted.ts)
 *   archive       their Drive archive (scripts/drive-archive.gs)
 *   savingHash    the fingerprint of the key with which onebrowser saves pages into their library (ingest_external)
 */
import * as admin from "firebase-admin";
import * as crypto from "crypto";

const SHAPE = /^bw_[\w-]{40,60}$/;
const doc = (uid: string) => admin.firestore().doc(`keys/${uid}`);
const keyOf = (words: string) => Buffer.from(crypto.hkdfSync("sha256", words, "bitsin", "own-key-seal-v1", 32));

export function sealOwnKey(uid: string, key: string, words: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", keyOf(words), iv);
  c.setAAD(Buffer.from(uid));
  const body = Buffer.concat([c.update(key, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
}

export function openOwnKey(uid: string, sealed: unknown, words: string): string | null {
  if (typeof sealed !== "string" || !words) return null;
  try {
    const raw = Buffer.from(sealed, "base64url");
    const c = crypto.createDecipheriv("aes-256-gcm", keyOf(words), raw.subarray(0, 12), { authTagLength: 16 });
    c.setAAD(Buffer.from(uid));
    c.setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([c.update(raw.subarray(28)), c.final()]).toString("utf8");
  } catch {
    return null;
  }
}

export const looksLikeKey = (key: string) => SHAPE.test(key);
export const readOwnKey = async (uid: string, words: string) => openOwnKey(uid, (await doc(uid).get()).data()?.bloomwinnow, words);
export const saveOwnKey = (uid: string, key: string, words: string) =>
  doc(uid).set({ bloomwinnow: sealOwnKey(uid, key, words), at: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
export const forgetOwnKey = (uid: string) => doc(uid).set({ bloomwinnow: admin.firestore.FieldValue.delete() }, { merge: true });

/** What else they brought. The seal of one use doesn't open as another. */
export type Brought = "server" | "archive";

export async function readBrought<T>(uid: string, what: Brought, words: string): Promise<T | null> {
  const open = openOwnKey(`${uid}|${what}`, (await doc(uid).get()).data()?.[what], words);
  return open ? JSON.parse(open) as T : null;
}
export const saveBrought = (uid: string, what: Brought, value: object | null, words: string) =>
  doc(uid).set({ [what]: value ? sealOwnKey(`${uid}|${what}`, JSON.stringify(value), words) : admin.firestore.FieldValue.delete() }, { merge: true });

/** A new key to save with. It is shown once: only its fingerprint stays here. */
export async function newSavingKey(uid: string): Promise<string> {
  const key = `bitsin_${crypto.randomBytes(32).toString("base64url")}`;
  await doc(uid).set({ savingHash: crypto.createHash("sha256").update(key).digest("hex") }, { merge: true });
  return key;
}
export const forgetSavingKey = (uid: string) => doc(uid).set({ savingHash: admin.firestore.FieldValue.delete() }, { merge: true });
export const whatIsKept = async (uid: string) => (await doc(uid).get()).data() ?? {};
