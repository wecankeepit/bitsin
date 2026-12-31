import * as admin from "firebase-admin";
import { HttpsError } from "firebase-functions/v2/https";
import { askPicture, askText } from "./bloomwinnow";
import type { Who } from "./who";

const OPENROUTER_API_URL = () => `${process.env.OPENROUTER_API || "https://openrouter.ai/api/v1"}/chat/completions`;

/** On a reader's own OpenRouter account its router picks the model, so no name here goes stale. A picture needs one that draws. */
const OPENROUTER_TEXT = "openrouter/auto";
const OPENROUTER_PICTURE = "google/gemini-2.5-flash-image";

export interface VoiceSkin {
  id: string;
  displayName: string;
  provider: "fal_qwen3" | "fish_audio" | "deepinfra" | "selfhosted";
  tier: 1 | 2 | 3;
  mode: "embedding" | "voice_id" | "finetune";
  remoteVoiceId?: string;   // Fish Audio reference_id / DeepInfra voice_id
  embeddingPath?: string;   // re-hosted fal .safetensors path in our Storage
  // --- Tier 3 (self-hosted, fine-tuned) ---
  baseModel?: "chatterbox" | "dots_tts" | "f5_tts"; // swappable backend
  modelPath?: string;       // Modal-volume path to the trained model dir / LoRA adapter
  trainKind?: "lora" | "full";
  trainingJobId?: string;   // Modal call id (status / cancel)
  evalGroupId?: string;     // groups A/B siblings (same source, different baseModel)
  sourcePaths: string[];
  status: "pending" | "training" | "ready" | "failed";
  error?: string;
  consent: { speakerConsent: boolean; ownsRights: boolean; at: string };
  createdAt: number;
}

export interface UserSettings {
  /** The voice picked for full narration, "voice:{id}" or "model:{id}". Empty: the quick voice, which costs nothing extra. */
  narrator: string;
  driveFolderId?: string;
  driveFolderName?: string;
  /** Why the folder could not be read the last time; written by functions-python/main.py. */
  driveProblem?: string;
  voiceSkins?: Record<string, VoiceSkin>;
}

export async function getUserSettings(uid: string): Promise<UserSettings> {
  const raw = (await admin.firestore().collection("settings").doc(uid).get()).data() || {};
  return {
    narrator: typeof raw.narrator === "string" ? raw.narrator : "",
    driveFolderId: raw.driveFolderId || undefined,
    driveFolderName: raw.driveFolderName || undefined,
    driveProblem: raw.driveProblem || undefined,
    voiceSkins: raw.voiceSkins || undefined,
  };
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

interface ChatOptions {
  temperature?: number;
  max_tokens?: number;
  /** How strong a model the owner's subscriptions should use, 1 to 5: 1 for a label, 3 for writing. */
  level?: number;
}

/** One prompt from a conversation: a subscription takes no list of messages. */
export function promptOf(messages: ChatMessage[]): string {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content);
  const said = messages.filter((m) => m.role !== "system");
  const talk = said.length === 1
    ? [said[0].content]
    : [...said.map((m) => `[${m.role === "assistant" ? "Your earlier answer" : "Request"}]\n${m.content}`),
      "Write your next answer to the last request, and only that."];
  return [...system, ...talk].join("\n\n");
}

async function openRouter(key: string, body: Record<string, unknown>): Promise<Record<string, any>> {
  const resp = await fetch(OPENROUTER_API_URL(), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://your-project-id.web.app",
      "X-OpenRouter-Title": "bitsin",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(240_000),
  });
  const data: Record<string, any> = await resp.json().catch(() => ({}));
  const error = data.error || data.choices?.[0]?.error;
  if (!resp.ok || error) throw new HttpsError("unavailable", `OpenRouter did not answer this (${resp.status}): ${String(error?.message || "").slice(0, 300)}`);
  return data.choices?.[0]?.message || {};
}

export async function chatCompletion(who: Who, messages: ChatMessage[], options: ChatOptions = {}): Promise<string> {
  if (who.on === "bloomwinnow") return askText(who.key, promptOf(messages), options.level ?? 3);
  const { content } = await openRouter(who.key, {
    model: OPENROUTER_TEXT,
    messages,
    temperature: options.temperature ?? 0.3,
    max_tokens: options.max_tokens ?? 4096,
  });
  return typeof content === "string" ? content : "";
}

export async function imageGeneration(who: Who, prompt: string): Promise<{ data: Buffer; mime: string }> {
  if (who.on === "bloomwinnow") return askPicture(who.key, prompt);
  const { images } = await openRouter(who.key, {
    model: OPENROUTER_PICTURE,
    messages: [{ role: "user", content: prompt }],
    modalities: ["image", "text"],
  });
  const [, mime, data] = /^data:([^;]+);base64,(.+)$/s.exec(images?.[0]?.image_url?.url || "") || [];
  if (!data) throw new HttpsError("unavailable", "OpenRouter answered without a picture. Try again.");
  return { data: Buffer.from(data, "base64"), mime };
}
