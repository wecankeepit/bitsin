import { HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";

/**
 * Who may use bitsin: anybody whose email address is confirmed, as every Google account's is. Everybody gets the same bitsin, each
 * with a library of their own; what needs an AI or another service runs on their own accounts (who.ts).
 *
 * `allowedUsers/{uid}` marks the people of the house, whose computing isn't counted (meter.ts) and who use the site's Modal server
 * unless they bring one of their own (selfHosted.ts).
 */
export type Caller = { uid: string; token?: { email_verified?: boolean } } | undefined;

export const ofTheHouse = async (uid: string): Promise<boolean> =>
  (await admin.firestore().collection("allowedUsers").doc(uid).get()).exists;

const CLOSED = "bitsin isn't taking new articles or questions right now. Your library is still here.";

export async function requirePerson(auth: Caller): Promise<string> {
  if (!auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (await ofTheHouse(auth.uid)) return auth.uid;
  if (!auth.token?.email_verified) {
    throw new HttpsError("permission-denied", "This account's email address isn't confirmed. Sign in with Google instead.");
  }
  if ((await admin.firestore().doc("config/visitors").get()).data()?.closed === true) throw new HttpsError("unavailable", CLOSED);
  return auth.uid;
}

/** Every article belongs to one person, so each callable that names one checks this too (firestore.rules says the same). */
export function requireOwnArticle(
  uid: string,
  article: { userId?: unknown } | undefined,
): void {
  if (!article || article.userId !== uid) {
    throw new HttpsError("not-found", "Article not found.");
  }
}
