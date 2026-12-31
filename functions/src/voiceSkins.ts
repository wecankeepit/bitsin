import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { createHmac, randomUUID } from "crypto";
import { ofTheHouse, requirePerson } from "./auth";
import { signedReadUrl } from "./files";
import { getUserSettings, type VoiceSkin } from "./openrouter";
import { askServer, MODAL_SECRETS, serverOf, trainUrl, type Server } from "./selfHosted";

// Fine-tuning wants hours of audio across many clips.
const MAX_FINETUNE_SOURCES = 120;

// Tier 3 training plane (Modal). createFinetuneVoice kicks off the GPU job and
// returns immediately; the Modal orchestrator calls voiceTrainingCallback back.
const voiceCallbackSecret = defineSecret("VOICE_CALLBACK_SECRET");

/** What a server reports back with. Each person's is another, so nobody's server can speak for somebody else's. */
export const reportSecret = (words: string, uid: string) => createHmac("sha256", words).update(`report|${uid}`).digest("hex");

/* Recordings lie here only until the voice is trained, and three days at most. storage.rules lets in what a grant names. */
const RECORDINGS = "training/";
const KEPT_MS = 3 * 24 * 60 * 60 * 1000;
const MOST_ONE = 2 * 1024 ** 3, MOST_ALL = 10 * 1024 ** 3;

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
    const uid = await requirePerson(request.auth);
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

async function trainerOf(uid: string): Promise<Server> {
  const server = await serverOf(uid);
  // The site's own address for training isn't among the secrets every reading function names.
  const train = server?.urls.train || (server && await ofTheHouse(uid) ? trainUrl.value() : "");
  if (!server || !train) throw new HttpsError("failed-precondition", "Training a voice needs a server of your own. Add its addresses above first.");
  return { ...server, urls: { ...server.urls, train } };
}

/** Deletes the recordings of voices whose training is over, or was never begun. */
async function sweep(): Promise<void> {
  const [files] = await admin.storage().bucket().getFiles({ prefix: RECORDINGS });
  const old = files.filter((f) => Date.now() - Date.parse(String(f.metadata.timeCreated)) > KEPT_MS);
  await Promise.all(old.map((f) => f.delete({ ignoreNotFound: true })));
}

/** Lets the page upload recordings of exactly these sizes, as `training/{uid}/{voiceId}/{0, 1, …}`. */
export const grantRecordings = onCall(
  { secrets: [...MODAL_SECRETS, trainUrl], timeoutSeconds: 60 },
  async (request) => {
    const uid = await requirePerson(request.auth);
    const { sizes } = request.data as { sizes?: number[] };
    if (!Array.isArray(sizes) || !sizes.length || sizes.length > MAX_FINETUNE_SOURCES || !sizes.every((n) => Number.isInteger(n) && n > 0)) {
      throw new HttpsError("invalid-argument", `Choose up to ${MAX_FINETUNE_SOURCES} recordings.`);
    }
    await trainerOf(uid);
    await sweep().catch((err) => console.warn("grantRecordings: sweep:", err));
    const bytes = sizes.reduce((a, b) => a + b, 0);
    const house = await ofTheHouse(uid);
    const voiceId = `vs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const db = admin.firestore(), held = db.doc("meter/recordings");
    await db.runTransaction(async (t) => {
      type Held = { uid: string; bytes: number; until: number };
      const all = ((await t.get(held)).data()?.held as Held[] | undefined ?? []).filter((h) => h.until > Date.now());
      const sum = (list: Held[]) => list.reduce((n, h) => n + h.bytes, bytes);
      if (!house && sum(all.filter((h) => h.uid === uid)) > MOST_ONE) throw new HttpsError("resource-exhausted", "That is over 2 GB of recordings in three days, which is the most.");
      if (!house && sum(all) > MOST_ALL) throw new HttpsError("resource-exhausted", "bitsin has no room for more recordings right now. Try again in a few days.");
      if (!house) t.set(held, { held: [...all, { uid, bytes, until: Date.now() + KEPT_MS }] });
      t.set(db.doc(`grants/${uid}`), { voiceId, sizes, until: admin.firestore.Timestamp.fromMillis(Date.now() + 6 * 60 * 60 * 1000) });
    });
    return { voiceId };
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
    secrets: [...MODAL_SECRETS, trainUrl, voiceCallbackSecret],
    timeoutSeconds: 120,
    memory: "512MiB",
  },
  async (request) => {
    const uid = await requirePerson(request.auth);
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

    // The page has uploaded them, as grantRecordings let it.
    const baseVoiceId = rawVoiceId || `vs_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    if (!/^vs_[a-z0-9]+$/i.test(baseVoiceId)) {
      throw new HttpsError("invalid-argument", "Invalid voice id.");
    }
    const prefix = `${RECORDINGS}${uid}/${baseVoiceId}/`;
    if (!sourcePaths.every((p) => typeof p === "string" && p.startsWith(prefix))) {
      throw new HttpsError("invalid-argument", "Invalid source path.");
    }

    const { secret, urls } = await trainerOf(uid);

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
        const resp = await askServer(urls.train!, {
          secret,
          uid,
          voice_id: voiceId,
          display_name: skin.displayName,
          base_model: baseModel,
          train_kind: trainKind,
          source_urls: sourceUrls,
          callback_url: callbackUrl(),
          callback_secret: reportSecret(voiceCallbackSecret.value(), uid),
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
    const uid = await requirePerson(request.auth);
    const snap = await settingsDoc(uid).get();
    const voiceSkins = (snap.data()?.voiceSkins as Record<string, VoiceSkin>) || {};
    return { voiceSkins };
  },
);

export const deleteVoiceSkin = onCall(
  { timeoutSeconds: 60 },
  async (request) => {
    const uid = await requirePerson(request.auth);
    const { voiceId } = request.data as { voiceId?: string };
    if (!voiceId) throw new HttpsError("invalid-argument", "voiceId is required.");

    // What a voice service holds stays there: bitsin has no key to delete it with.
    const settings = await getUserSettings(uid);
    await admin.storage().bucket()
      .deleteFiles({ prefix: `users/${uid}/voices/${voiceId}/`, force: true })
      .catch((err) => console.warn("deleteVoiceSkin: storage cleanup failed:", err));

    const updates: Record<string, unknown> = {
      [`voiceSkins.${voiceId}`]: admin.firestore.FieldValue.delete(),
    };
    if (settings.narrator === `voice:${voiceId}`) updates.narrator = "";
    await settingsDoc(uid).update(updates);

    return { ok: true };
  },
);
