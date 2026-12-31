import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as admin from "firebase-admin";
import { ofTheHouse, requirePerson } from "./auth";
import { keyWorks } from "./bloomwinnow";
import { getUserSettings } from "./openrouter";
import { forgetOwnKey, forgetSavingKey, looksLikeKey, newSavingKey, saveBrought, saveOwnKey, whatIsKept } from "./ownKey";
import { MODAL_SECRETS, serverFrom, serverOf } from "./selfHosted";
import { isOwner, words } from "./who";

/** The Drive folder set up with the site. It is watched for the site's owner until they name another. */
const siteFolder = defineSecret("DRIVE_FOLDER_ID");

export const getSettings = onCall(
  { secrets: [...MODAL_SECRETS, siteFolder], timeoutSeconds: 10 },
  async (request) => {
    const uid = await requirePerson(request.auth);
    const [{ narrator, driveFolderId = "", driveFolderName = "", driveProblem = "", voiceSkins = {} }, house, kept, server] =
      await Promise.all([getUserSettings(uid), ofTheHouse(uid), whatIsKept(uid), serverOf(uid)]);
    // `subscriptions`: whose bloomwinnow answers when the box has no other account: the site's own key is the owner's alone.
    return {
      narrator, driveFolderId, driveFolderName, driveProblem, voiceSkins, house,
      watched: driveFolderId || (isOwner(uid) ? siteFolder.value().trim() : ""),
      subscriptions: isOwner(uid) ? "site" : kept.bloomwinnow ? "own" : "",
      // The voice server, the key onebrowser saves with and the Drive archive: the site's, their own, or none.
      server: kept.server ? "own" : server ? "site" : "",
      timings: !!server?.urls.align,
      trains: house || !!server?.urls.train,
      saving: isOwner(uid) ? "site" : kept.savingHash ? "own" : "",
      archive: isOwner(uid) ? "site" : kept.archive ? "own" : "",
    };
  },
);

export const updateSettings = onCall(
  { secrets: MODAL_SECRETS, timeoutSeconds: 30 },
  async (request) => {
    const uid = await requirePerson(request.auth);
    const { narrator, bloomwinnowKey, voiceName, server, archive, saving } = request.data as {
      narrator?: string;
      /** A key made in the reader's own bloomwinnow; empty takes it out. */
      bloomwinnowKey?: string;
      voiceName?: { id?: string; name?: string };
      /** Their voice server and their Drive archive; null takes them out. */
      server?: { addresses?: string; secret?: string } | null;
      archive?: { address?: string; secret?: string } | null;
      /** "new" makes a key for saving pages from onebrowser, and "" takes it out. */
      saving?: string;
    };
    if (server !== undefined) {
      await saveBrought(uid, "server", server && serverFrom(String(server.addresses ?? ""), String(server.secret ?? "")), words());
      return { ok: true };
    }
    if (archive !== undefined) {
      const address = String(archive?.address ?? "").trim(), secret = String(archive?.secret ?? "").trim();
      if (archive && !/^https:\/\/script\.google\.com\/macros\/s\/[\w-]{20,200}\/exec$/.test(address)) {
        throw new HttpsError("invalid-argument", "That is not the address of an Apps Script web app. It begins with https://script.google.com/macros/s/ and ends in /exec.");
      }
      if (archive && (secret.length < 16 || secret.length > 200)) throw new HttpsError("invalid-argument", "Give the script's secret, at least 16 letters long.");
      await saveBrought(uid, "archive", archive && { address, secret }, words());
      return { ok: true };
    }
    if (saving !== undefined) {
      if (saving === "new") return { ok: true, key: await newSavingKey(uid) };
      await forgetSavingKey(uid);
      return { ok: true };
    }
    const updates: Record<string, unknown> = {};
    if (typeof narrator === "string") {
      if (narrator && !/^(voice|model):[\w./-]{1,120}$/.test(narrator)) {
        throw new HttpsError("invalid-argument", "Unknown voice.");
      }
      updates.narrator = narrator;
    }
    if (voiceName) {
      const { voiceSkins = {} } = await getUserSettings(uid);
      const id = String(voiceName.id), name = String(voiceName.name || "").trim().slice(0, 80);
      if (!Object.hasOwn(voiceSkins, id) || !name) throw new HttpsError("invalid-argument", "Name one of your voices.");
      updates.voiceSkins = { [id]: { displayName: name } };
    }
    if (typeof bloomwinnowKey === "string") {
      const key = bloomwinnowKey.trim();
      if (!key) await forgetOwnKey(uid);
      else {
        if (!looksLikeKey(key)) throw new HttpsError("invalid-argument", "That is not a bloomwinnow key. One begins with bw_.");
        if (!(await keyWorks(key))) throw new HttpsError("invalid-argument", "bloomwinnow doesn't know that key. Make a new one there and paste it whole.");
        await saveOwnKey(uid, key, words());
      }
    } else if (Object.keys(updates).length === 0) {
      throw new HttpsError("invalid-argument", "No valid fields to update.");
    }
    if (Object.keys(updates).length) await admin.firestore().collection("settings").doc(uid).set(updates, { merge: true });
    return { ok: true };
  },
);
