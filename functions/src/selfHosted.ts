/**
 * Voices trained on, and read by, a GPU server at Modal, and the words matched to the audio there (tier3/). The people of the house
 * use the site's; anybody else can put up the same apps in an account of their own and save their addresses in Settings.
 */
import { HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as crypto from "crypto";
import { ofTheHouse } from "./auth";
import type { VoiceSkin } from "./openrouter";
import { readBrought } from "./ownKey";
import { AI_SECRETS, words } from "./who";

const site = {
  dots_tts: defineSecret("MODAL_SYNTH_URL"),
  chatterbox: defineSecret("MODAL_SYNTH_URL_CHATTERBOX"),
  f5_tts: defineSecret("MODAL_SYNTH_URL_F5"),
  align: defineSecret("MODAL_ALIGN_URL"),
};
const shared = defineSecret("MODAL_SHARED_SECRET");
export const trainUrl = defineSecret("MODAL_TRAIN_URL");

export const MODAL_SECRETS = [...new Set([...AI_SECRETS, ...Object.values(site), shared])];

type Part = keyof typeof site | "train";
export type Server = { secret: string; urls: Partial<Record<Part, string>> };

/** Which app an address belongs to. Modal builds an address from the names in tier3/. */
const partOf = (url: string): Part =>
  /align/.test(url) ? "align" : /train/.test(url) ? "train" : /-cb-|chatterbox/.test(url) ? "chatterbox" : /-f5/.test(url) ? "f5_tts" : "dots_tts";

const AT_MODAL = /^https:\/\/[a-z0-9-]+\.modal\.run(\/[\w./-]*)?$/;

/** What a person typed: the addresses `modal deploy` printed, in any order, and the secret their server asks for. */
export function serverFrom(addresses: string, secret: string): Server {
  const given = addresses.split(/[\s,]+/).filter(Boolean);
  if (!given.length || given.length > 10 || given.some((a) => a.length > 200 || !AT_MODAL.test(a))) {
    throw new HttpsError("invalid-argument", "Give the addresses that `modal deploy` printed, one on a line. Each begins with https:// and ends in .modal.run.");
  }
  if (secret.trim().length < 16 || secret.length > 200) throw new HttpsError("invalid-argument", "Give the server's secret, at least 16 letters long.");
  return { secret: secret.trim(), urls: Object.fromEntries(given.map((a) => [partOf(a), a])) };
}

/** The server this person's voices are read on, if any. A function that calls this names MODAL_SECRETS. */
export async function serverOf(uid: string): Promise<Server | null> {
  const own = await readBrought<Server>(uid, "server", words());
  if (own) return own;
  if (!(await ofTheHouse(uid)) || !shared.value()) return null;
  return { secret: shared.value(), urls: Object.fromEntries(Object.entries(site).map(([part, url]) => [part, url.value()])) };
}

/** Modal answers a call that takes over 150 seconds with an address to go on at. Nowhere but at Modal is followed. */
export async function askServer(url: string, body: object): Promise<Response> {
  let resp = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), redirect: "manual" });
  for (let n = 0; n < 20 && resp.status >= 300 && resp.status < 400; n++) {
    const next = new URL(resp.headers.get("location") || "", url);
    if (next.origin !== new URL(url).origin) throw new Error("The voice server sent us to another address.");
    resp = await fetch(next, { redirect: "manual" });
  }
  return resp;
}

const MOST = 80 * 1024 * 1024; // one piece of an article as WAV is a tenth of this

async function bytesOf(resp: Response): Promise<Buffer> {
  const parts: Uint8Array[] = [];
  let n = 0;
  for await (const part of resp.body as unknown as AsyncIterable<Uint8Array>) {
    if ((n += part.length) > MOST) throw new Error("The voice server's answer is too long.");
    parts.push(part);
  }
  return Buffer.concat(parts);
}

export async function readSelfHosted(server: Server, text: string, skin: VoiceSkin): Promise<Buffer> {
  const url = server.urls[skin.baseModel || "dots_tts"];
  if (!url) throw new HttpsError("failed-precondition", "The server that reads this voice isn't set up. Add its address in Settings, under \"My Voices\".");
  if (!skin.modelPath) throw new Error("This voice has no trained model.");
  const resp = await askServer(url, {
    secret: server.secret,
    text,
    base_model: skin.baseModel,
    model_path: skin.modelPath, // on the Modal volume
    voice_id: skin.id, // warm-cache key
  });
  const got = await bytesOf(resp);
  if (!resp.ok) throw new Error(`Modal synth error ${resp.status}: ${got.toString("utf8", 0, 300)}`);
  if ((resp.headers.get("content-type") || "").includes("application/json")) {
    const { audio = "" } = JSON.parse(got.toString("utf8")) as { audio?: string };
    if (!audio) throw new Error("Modal returned no audio data");
    return Buffer.from(audio.slice(audio.indexOf(",") + 1), "base64");
  }
  return got;
}

export async function alignOn(server: Server, body: object): Promise<unknown> {
  const resp = await askServer(server.urls.align!, { secret: server.secret, ...body });
  const got = await bytesOf(resp);
  if (!resp.ok) throw new Error(`align endpoint ${resp.status}: ${got.toString("utf8", 0, 200)}`);
  return JSON.parse(got.toString("utf8"));
}
