import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { randomUUID } from "crypto";
import { requireAllowedUser } from "./auth";
import { signedReadUrl } from "./files";
import { getUserSettings, type VoiceSkin } from "./openrouter";

// Fine-tuning wants hours of audio across many clips.
const MAX_FINETUNE_SOURCES = 120;

// Tier 3 training plane (Modal). createFinetuneVoice kicks off the GPU job and
// returns immediately; the Modal orchestrator calls voiceTrainingCallback back.
const modalTrainUrlSecret = defineSecret("MODAL_TRAIN_URL");
const modalSharedSecret = defineSecret("MODAL_SHARED_SECRET");
const voiceCallbackSecret = defineSecret("VOICE_CALLBACK_SECRET");

type BaseModel = "dots_tts" | "chatterbox";

function settingsDoc(uid: string) {
  return admin.firestore().collection("settings").doc(uid);
}

/** Public URL of the voiceTrainingCallback HTTPS function (gen2 alias is stable). */
function callbackUrl(): string {
  const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || "bitsin";
  return `https://us-central1-${project}.cloudfunctions.net/voiceTrainingCallback`;
}

/**
 * Adds a voice made at Fish Audio, by its id there. bitsin holds no key to make one itself; bloomwinnow reads with it.
 */
export const addVoice = onCall(
  { timeoutSeconds: 30 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { displayName, remoteVoiceId, consent } = request.data as {
      displayName?: string;
      remoteVoiceId?: string;
      consent?: { speakerConsent?: boolean; ownsRights?: boolean };
    };
    const name = (displayName || "").trim();
    // The voice's page address will do as well: its last part is the id.
    const remote = (remoteVoiceId || "").trim().replace(/[/?#]*$/, "").split(/[/?#]/).filter((p) => /^[a-f0-9]{32}$/i.test(p)).at(-1);
    if (!name) throw new HttpsError("invalid-argument", "A voice name is required.");
    if (!remote) throw new HttpsError("invalid-argument", "That is not the id of a voice at Fish Audio. It has 32 letters and digits.");
    if (!consent?.speakerConsent || !consent?.ownsRights) {
      throw new HttpsError(
        "failed-precondition",
        "You must confirm you have the speaker's consent and rights to this recording.",
      );
    }
    const voiceId = `vs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const voiceSkin: VoiceSkin = {
      id: voiceId,
      displayName: name,
      provider: "fish_audio",
      tier: 2,
      mode: "voice_id",
      remoteVoiceId: remote,
      sourcePaths: [],
      status: "ready",
      consent: { speakerConsent: true, ownsRights: true, at: new Date().toISOString() },
      createdAt: Date.now(),
    };
    await settingsDoc(uid).set({ voiceSkins: { [voiceId]: voiceSkin } }, { merge: true });
    return { voiceId, voiceSkin };
  },
);

/**
 * Tier 3 self-serve fine-tuning. This kicks off a multi-GPU-hour job on Modal and returns immediately
 * with the skin(s) in `status:"training"`. The Modal orchestrator preps the
 * audio, fine-tunes the chosen open model(s), writes the checkpoint to our
 * Modal volume, and POSTs voiceTrainingCallback to flip the skin to "ready".
 *
 * `baseModels` may list one or both of "dots_tts" / "chatterbox": each becomes
 * its own skin sharing an `evalGroupId` so the two can be A/B'd on one corpus.
 */
export const createFinetuneVoice = onCall(
  {
    secrets: [modalTrainUrlSecret, modalSharedSecret, voiceCallbackSecret],
    timeoutSeconds: 120,
    memory: "512MiB",
  },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { voiceId: rawVoiceId, displayName, sourcePaths, baseModels, consent } =
      request.data as {
        voiceId?: string;
        displayName?: string;
        sourcePaths?: string[];
        baseModels?: BaseModel[];
        consent?: { speakerConsent?: boolean; ownsRights?: boolean };
      };

    const name = (displayName || "").trim();
    if (!name) throw new HttpsError("invalid-argument", "A voice name is required.");
    if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
      throw new HttpsError("invalid-argument", "At least one audio file is required.");
    }
    if (sourcePaths.length > MAX_FINETUNE_SOURCES) {
      throw new HttpsError("invalid-argument", `At most ${MAX_FINETUNE_SOURCES} files are allowed.`);
    }
    const models = (Array.isArray(baseModels) ? baseModels : []).filter(
      (m): m is BaseModel => m === "dots_tts" || m === "chatterbox",
    );
    if (models.length === 0) {
      throw new HttpsError("invalid-argument", "Select at least one base model (dots_tts / chatterbox).");
    }
    if (!consent?.speakerConsent || !consent?.ownsRights) {
      throw new HttpsError(
        "failed-precondition",
        "You must confirm you have the speaker's consent and rights to this recording.",
      );
    }

    // Sources were uploaded to users/{uid}/voices/{voiceId}/ by the client.
    const baseVoiceId = rawVoiceId || `vs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (!/^vs_[a-z0-9]+$/i.test(baseVoiceId)) {
      throw new HttpsError("invalid-argument", "Invalid voice id.");
    }
    const prefix = `users/${uid}/voices/${baseVoiceId}/`;
    if (!sourcePaths.every((p) => typeof p === "string" && p.startsWith(prefix))) {
      throw new HttpsError("invalid-argument", "Invalid source path.");
    }

    const trainUrl = modalTrainUrlSecret.value();
    const sharedSecret = modalSharedSecret.value();
    const cbSecret = voiceCallbackSecret.value();
    if (!trainUrl || !sharedSecret || !cbSecret) {
      throw new HttpsError("failed-precondition", "Tier 3 training is not configured.");
    }

    // Signed read URLs so Modal can pull the private source audio (no GCP creds
    // on Modal). Long expiry: the job may queue briefly before prep downloads.
    const sourceUrls = await Promise.all(sourcePaths.map((p) => signedReadUrl(p, 720)));

    const created: Record<string, VoiceSkin> = {};
    const consentRec = { speakerConsent: true, ownsRights: true, at: new Date().toISOString() };

    for (const baseModel of models) {
      // A/B siblings need distinct ids (separate checkpoints); single-model runs
      // reuse the base id. evalGroupId groups siblings trained from one corpus.
      const suffix = models.length > 1 ? (baseModel === "chatterbox" ? "cb" : "dt") : "";
      const voiceId = `${baseVoiceId}${suffix}`;
      const trainKind: "lora" | "full" = baseModel === "chatterbox" ? "lora" : "full";

      const skin: VoiceSkin = {
        id: voiceId,
        displayName: models.length > 1 ? `${name} (${baseModel === "chatterbox" ? "chatterbox" : "dots"})` : name,
        provider: "selfhosted",
        tier: 3,
        mode: "finetune",
        baseModel,
        trainKind,
        evalGroupId: baseVoiceId,
        sourcePaths,
        status: "training",
        consent: consentRec,
        createdAt: Date.now(),
      };
      await settingsDoc(uid).set({ voiceSkins: { [voiceId]: skin } }, { merge: true });

      try {
        const resp = await fetch(trainUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            secret: sharedSecret,
            uid,
            voice_id: voiceId,
            display_name: skin.displayName,
            base_model: baseModel,
            train_kind: trainKind,
            source_urls: sourceUrls,
            callback_url: callbackUrl(),
            callback_secret: cbSecret,
          }),
        });
        if (!resp.ok) throw new Error(`Modal /train ${resp.status}: ${await resp.text()}`);
        const data = (await resp.json()) as { job_id?: string };
        skin.trainingJobId = data.job_id;
        await settingsDoc(uid).update({ [`voiceSkins.${voiceId}.trainingJobId`]: data.job_id || "" });
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to start training";
        skin.status = "failed";
        skin.error = message;
        await settingsDoc(uid).update({
          [`voiceSkins.${voiceId}.status`]: "failed",
          [`voiceSkins.${voiceId}.error`]: message,
        });
      }
      created[voiceId] = skin;
    }
    return { voiceSkins: created };
  },
);

export const listVoiceSkins = onCall(
  { timeoutSeconds: 30 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const snap = await settingsDoc(uid).get();
    const voiceSkins = (snap.data()?.voiceSkins as Record<string, VoiceSkin>) || {};
    return { voiceSkins };
  },
);

export const deleteVoiceSkin = onCall(
  { timeoutSeconds: 60 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { voiceId } = request.data as { voiceId?: string };
    if (!voiceId) throw new HttpsError("invalid-argument", "voiceId is required.");

    // What a voice service holds stays there: bitsin has no key to delete it with.
    const settings = await getUserSettings(uid);
    await admin.storage().bucket()
      .deleteFiles({ prefix: `users/${uid}/voices/${voiceId}/` })
      .catch((err) => console.warn("deleteVoiceSkin: storage cleanup failed:", err));

    const updates: Record<string, unknown> = {
      [`voiceSkins.${voiceId}`]: admin.firestore.FieldValue.delete(),
    };
    if (settings.narrator === `voice:${voiceId}`) updates.narrator = "";
    await settingsDoc(uid).update(updates);

    return { ok: true };
  },
);
