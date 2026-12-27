import * as admin from "firebase-admin";

/** The address the page plays or shows a stored file from. */
export function fileUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encodeURIComponent(path)}?alt=media`;
}

/** Time-limited read URL so an outside service can fetch a private object. */
export async function signedReadUrl(storagePath: string, minutes = 30): Promise<string> {
  const [url] = await admin.storage().bucket().file(storagePath).getSignedUrl({
    action: "read",
    expires: Date.now() + minutes * 60 * 1000,
  });
  return url;
}
