import type { OpenRouterModelEntry } from "./api";

export interface TtsModelOption extends OpenRouterModelEntry {
  requiredKey: "gemini" | "deepinfra" | "fal" | "fish" | null;
}

export const TTS_FAST_MODELS: TtsModelOption[] = [
  { id: "google/cloud-tts", name: "Google Cloud TTS", requiredKey: null },
  { id: "deepinfra/hexgrad/Kokoro-82M", name: "DeepInfra: Kokoro 82M", requiredKey: "deepinfra" },
  { id: "fal/elevenlabs/turbo-v2.5", name: "fal: ElevenLabs Turbo v2.5", requiredKey: "fal" },
];

export const TTS_FULL_MODELS: TtsModelOption[] = [
  { id: "gemini-3.1-flash-tts-preview", name: "Google: Gemini 3.1 Flash TTS", requiredKey: "gemini" },
  { id: "gemini-2.5-flash-preview-tts", name: "Gemini 2.5 Flash TTS", requiredKey: "gemini" },
  { id: "fal/qwen-3-tts/text-to-speech/1.7b", name: "fal: Qwen3-TTS 1.7B", requiredKey: "fal" },
  { id: "fal/elevenlabs/tts/eleven-v3", name: "fal: ElevenLabs Eleven-v3", requiredKey: "fal" },
];

/** True if the user has the API key a given TTS model requires. */
export function hasRequiredKey(
  model: TtsModelOption,
  keys: { gemini?: boolean; deepinfra?: boolean; fal?: boolean; fish?: boolean },
): boolean {
  if (!model.requiredKey) return true;
  if (model.requiredKey === "gemini") return !!keys.gemini;
  if (model.requiredKey === "deepinfra") return !!keys.deepinfra;
  if (model.requiredKey === "fal") return !!keys.fal;
  if (model.requiredKey === "fish") return !!keys.fish;
  return false;
}
