import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { requireAllowedUser } from "./auth";
import {
  listOpenRouterModels as fetchModels,
  clearSettingsCache,
  DEFAULT_MODELS,
} from "./openrouter";

/**
 * Reads model preferences from Firestore data, handling both the correct
 * nested `models` map and legacy flat keys like `"models.ttsFast"` that
 * were created by a prior bug (set+merge instead of update).
 */
function resolveModels(data: Record<string, unknown>): Record<string, string> {
  const nested = (data.models as Record<string, string>) || {};
  const result: Record<string, string> = { ...nested };
  for (const key of ["text", "vision", "imageGen", "ttsFast", "ttsFull", "tts"]) {
    const flatKey = `models.${key}`;
    if (!result[key] && typeof data[flatKey] === "string") {
      result[key] = data[flatKey] as string;
    }
  }
  return result;
}

export const saveOpenRouterKey = onCall(
  { timeoutSeconds: 30 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { key } = request.data as { key: string };

    if (!key || typeof key !== "string" || key.length < 10) {
      throw new HttpsError("invalid-argument", "Invalid API key.");
    }

    try {
      await fetchModels(key);
    } catch {
      throw new HttpsError(
        "invalid-argument",
        "Could not validate key with OpenRouter. Check that the key is correct.",
      );
    }

    await admin.firestore().collection("settings").doc(uid).set(
      { openrouterApiKey: key },
      { merge: true },
    );
    clearSettingsCache(uid);

    return { ok: true };
  },
);

export const removeOpenRouterKey = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    await admin.firestore().collection("settings").doc(uid).set(
      { openrouterApiKey: admin.firestore.FieldValue.delete() },
      { merge: true },
    );
    clearSettingsCache(uid);
    return { ok: true };
  },
);

export const listOpenRouterModels = onCall(
  { timeoutSeconds: 30 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const snap = await admin.firestore().collection("settings").doc(uid).get();
    const apiKey = snap.data()?.openrouterApiKey as string | undefined;

    if (!apiKey) {
      throw new HttpsError(
        "failed-precondition",
        "No OpenRouter API key configured.",
      );
    }

    return fetchModels(apiKey);
  },
);

export const getSettings = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const snap = await admin.firestore().collection("settings").doc(uid).get();
    const data = snap.data() || {};
    const rawModels = resolveModels(data);

    const ttsFull = rawModels.ttsFull || rawModels.tts || DEFAULT_MODELS.ttsFull;

    return {
      hasOpenRouterKey: !!data.openrouterApiKey,
      hasGeminiKey: !!data.geminiApiKey,
      hasDeepInfraKey: !!data.deepinfraApiKey,
      hasFalKey: !!data.falApiKey,
      hasFishKey: !!data.fishApiKey,
      driveFolderId: data.driveFolderId || "",
      models: {
        text: rawModels.text || DEFAULT_MODELS.text,
        vision: rawModels.vision || DEFAULT_MODELS.vision,
        imageGen: rawModels.imageGen || DEFAULT_MODELS.imageGen,
        ttsFast: rawModels.ttsFast || DEFAULT_MODELS.ttsFast,
        ttsFull,
      },
      voiceSkins: (data.voiceSkins as Record<string, unknown>) || {},
    };
  },
);

export const updateSettings = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { driveFolderId, models } = request.data as {
      driveFolderId?: string;
      models?: Partial<Record<string, string>>;
    };

    const updates: Record<string, unknown> = {};

    if (typeof driveFolderId === "string") {
      updates.driveFolderId = driveFolderId || admin.firestore.FieldValue.delete();
    }

    if (models) {
      for (const key of ["text", "vision", "imageGen", "ttsFast", "ttsFull"] as const) {
        if (typeof models[key] === "string" && models[key]) {
          updates[`models.${key}`] = models[key];
        }
      }
    }

    if (Object.keys(updates).length === 0) {
      throw new HttpsError("invalid-argument", "No valid fields to update.");
    }

    await admin.firestore().collection("settings").doc(uid).update(updates);
    clearSettingsCache(uid);

    return { ok: true };
  },
);

const PROVIDER_KEY_FIELDS: Record<string, string> = {
  gemini: "geminiApiKey",
  deepinfra: "deepinfraApiKey",
  fal: "falApiKey",
  fish: "fishApiKey",
};

export const saveProviderKey = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { provider, key } = request.data as { provider: string; key: string };

    const field = PROVIDER_KEY_FIELDS[provider];
    if (!field) {
      throw new HttpsError("invalid-argument", `Unknown provider: ${provider}`);
    }
    if (!key || typeof key !== "string" || key.length < 5) {
      throw new HttpsError("invalid-argument", "Invalid API key.");
    }

    await admin.firestore().collection("settings").doc(uid).set(
      { [field]: key },
      { merge: true },
    );
    clearSettingsCache(uid);

    return { ok: true };
  },
);

export const removeProviderKey = onCall(
  { timeoutSeconds: 10 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { provider } = request.data as { provider: string };

    const field = PROVIDER_KEY_FIELDS[provider];
    if (!field) {
      throw new HttpsError("invalid-argument", `Unknown provider: ${provider}`);
    }

    await admin.firestore().collection("settings").doc(uid).set(
      { [field]: admin.firestore.FieldValue.delete() },
      { merge: true },
    );
    clearSettingsCache(uid);

    return { ok: true };
  },
);
