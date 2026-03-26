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
