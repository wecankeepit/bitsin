/**
 * Voices trained on, and read by, the owner's own GPU endpoints at Modal. Each base model is an app of its own there.
 * They are reached with bitsin's shared secret, not with a provider key, so they don't go through bloomwinnow.
 */
import { defineSecret } from "firebase-functions/params";
import type { VoiceSkin } from "./openrouter";

const urls = {
  dots_tts: defineSecret("MODAL_SYNTH_URL"),
  chatterbox: defineSecret("MODAL_SYNTH_URL_CHATTERBOX"),
  f5_tts: defineSecret("MODAL_SYNTH_URL_F5"),
};
const alignUrl = defineSecret("MODAL_ALIGN_URL");
const shared = defineSecret("MODAL_SHARED_SECRET");

export const MODAL_SECRETS = [...Object.values(urls), alignUrl, shared];

/** Where words are matched to the audio, when that endpoint is set up. */
export function aligner(): { url: string; secret: string } | undefined {
  return alignUrl.value() && shared.value() ? { url: alignUrl.value(), secret: shared.value() } : undefined;
}

export async function readSelfHosted(text: string, skin: VoiceSkin): Promise<Buffer> {
  const url = urls[skin.baseModel || "dots_tts"].value();
  if (!url || !shared.value()) throw new Error("This voice's own server is not set up.");
  if (!skin.modelPath) throw new Error("This voice has no trained model.");
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: shared.value(),
      text,
      base_model: skin.baseModel,
      model_path: skin.modelPath, // on the Modal volume
      voice_id: skin.id, // warm-cache key
    }),
  });
  if (!resp.ok) throw new Error(`Modal synth error ${resp.status}: ${(await resp.text()).slice(0, 300)}`);
  if ((resp.headers.get("content-type") || "").includes("application/json")) {
    const { audio = "" } = (await resp.json()) as { audio?: string };
    if (!audio) throw new Error("Modal returned no audio data");
    return Buffer.from(audio.slice(audio.indexOf(",") + 1), "base64");
  }
  return Buffer.from(await resp.arrayBuffer());
}
