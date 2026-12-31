import { onRequest } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { timingSafeEqual } from "crypto";
import { reportSecret } from "./voiceSkins";
import type { VoiceSkin } from "./openrouter";

const voiceCallbackSecret = defineSecret("VOICE_CALLBACK_SECRET");

function secretsMatch(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

/**
 * Webhook the Modal training orchestrator (train_modal.py) POSTs when a fine-tune
 * finishes. Flips the skin to `ready` (+ modelPath) or `failed` (+ error). Authed
 * with a shared secret threaded through the original /train request, compared in
 * constant time. The settings-driven picker surfaces ready voices automatically.
 */
export const voiceTrainingCallback = onRequest(
  { secrets: [voiceCallbackSecret], timeoutSeconds: 30, memory: "256MiB" },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).send("method not allowed");
      return;
    }
    const body = (req.body || {}) as {
      secret?: string;
      uid?: string;
      voiceId?: string;
      baseModel?: string;
      status?: string;
      modelPath?: string;
      error?: string;
      metrics?: Record<string, unknown>;
    };

    const { uid, voiceId } = body;
    if (typeof uid !== "string" || typeof voiceId !== "string" || !/^\w{1,128}$/.test(uid) || !/^vs_[a-z0-9]+$/i.test(voiceId)) {
      res.status(400).send("uid and voiceId are required");
      return;
    }
    const words = voiceCallbackSecret.value();
    if (!words || typeof body.secret !== "string" || !secretsMatch(body.secret, reportSecret(words, uid))) {
      res.status(401).send("unauthorized");
      return;
    }

    const docRef = admin.firestore().collection("settings").doc(uid);
    const snap = await docRef.get();
    const skin = (snap.data()?.voiceSkins as Record<string, VoiceSkin> | undefined)?.[voiceId];
    if (!skin) {
      res.status(404).send("voice skin not found");
      return;
    }

    const updates: Record<string, unknown> = {};
    if (body.status === "ready" && body.modelPath) {
      updates[`voiceSkins.${voiceId}.status`] = "ready";
      updates[`voiceSkins.${voiceId}.modelPath`] = String(body.modelPath).slice(0, 500);
      updates[`voiceSkins.${voiceId}.error`] = admin.firestore.FieldValue.delete();
    } else {
      updates[`voiceSkins.${voiceId}.status`] = "failed";
      updates[`voiceSkins.${voiceId}.error`] = String(body.error || "Training failed").slice(0, 500);
    }
    await docRef.update(updates);

    // The recordings go once every voice made of them is settled.
    const skins = Object.values(((await docRef.get()).data()?.voiceSkins ?? {}) as Record<string, VoiceSkin>);
    const from = skin.evalGroupId;
    if (from && !skins.some((s) => s.evalGroupId === from && s.status === "training")) {
      await admin.storage().bucket().deleteFiles({ prefix: `training/${uid}/${from}/`, force: true })
        .catch((err) => console.warn("voiceTrainingCallback: recordings:", err));
    }

    res.status(200).json({ ok: true });
  },
);
