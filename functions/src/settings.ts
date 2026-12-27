import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import { getUserSettings } from "./openrouter";

export const getSettings = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const { narrator, driveFolderId = "", voiceSkins = {} } = await getUserSettings(await requireAllowedUser(request.auth));
    return { narrator, driveFolderId, voiceSkins };
  },
);

export const updateSettings = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { driveFolderId, narrator } = request.data as { driveFolderId?: string; narrator?: string };
    const updates: Record<string, unknown> = {};
    if (typeof driveFolderId === "string") {
      updates.driveFolderId = driveFolderId || admin.firestore.FieldValue.delete();
    }
    if (typeof narrator === "string") {
      if (narrator && !/^(voice|model):[\w./-]{1,120}$/.test(narrator)) {
        throw new HttpsError("invalid-argument", "Unknown voice.");
      }
      updates.narrator = narrator;
    }
    if (Object.keys(updates).length === 0) {
      throw new HttpsError("invalid-argument", "No valid fields to update.");
    }
    await admin.firestore().collection("settings").doc(uid).set(updates, { merge: true });
    return { ok: true };
  },
);
