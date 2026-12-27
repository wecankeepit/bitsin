import { HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";

/**
 * Verifies the caller is authenticated AND present in the Firestore
 * `allowedUsers` collection. Returns the caller's UID on success.
 *
 * Setup: create a document at `allowedUsers/{your-uid}` in the Firebase
 * Console (the document can be empty — only its existence is checked).
 */
export async function requireAllowedUser(
  auth: { uid: string } | undefined,
): Promise<string> {
  if (!auth) {
    throw new HttpsError("unauthenticated", "Authentication required.");
  }
  const snap = await admin
    .firestore()
    .collection("allowedUsers")
    .doc(auth.uid)
    .get();
  if (!snap.exists) {
    throw new HttpsError("permission-denied", "Unauthorized user.");
  }
  return auth.uid;
}

/**
 * Every article belongs to one person. Being on the allowlist opens bitsin, not
 * anybody else's library, so each callable that names an article checks this too
 * (firestore.rules says the same for direct reads and writes).
 */
export function requireOwnArticle(
  uid: string,
  article: { userId?: unknown } | undefined,
): void {
  if (!article || article.userId !== uid) {
    throw new HttpsError("not-found", "Article not found.");
  }
}
