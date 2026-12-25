import * as admin from "firebase-admin";
import { defineSecret } from "firebase-functions/params";

const geminiApiKey = defineSecret("GEMINI_API_KEY");

const OPENROUTER_API_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

const DEFAULT_MODELS = {
  text: "google/gemini-2.5-flash",
  vision: "google/gemini-2.5-flash",
  imageGen: "google/gemini-2.5-flash-image",
  ttsFast: "google/cloud-tts",
  ttsFull: "gemini-3.1-flash-tts-preview",
};

export interface UserModels {
  text: string;
  vision: string;
  imageGen: string;
  ttsFast: string;
  ttsFull: string;
}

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

export interface SettingsCache {
  openrouterApiKey?: string;
  geminiApiKey?: string;
  deepinfraApiKey?: string;
  falApiKey?: string;
  fishApiKey?: string;
  models: UserModels;
  driveFolderId?: string;
  voiceSkins?: Record<string, VoiceSkin>;
}

const settingsCache = new Map<string, { data: SettingsCache; ts: number }>();
const CACHE_TTL_MS = 60_000;

export async function getUserSettings(uid: string): Promise<SettingsCache> {
  const cached = settingsCache.get(uid);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) return cached.data;

  const snap = await admin.firestore().collection("settings").doc(uid).get();
  const raw = snap.data() || {};
  const nested = (raw.models as Record<string, string>) || {};
  const rawModels: Record<string, string> = { ...nested };
  for (const key of ["text", "vision", "imageGen", "ttsFast", "ttsFull", "tts"]) {
    const flatKey = `models.${key}`;
    if (!rawModels[key] && typeof raw[flatKey] === "string") {
      rawModels[key] = raw[flatKey] as string;
    }
  }

  // Migrate deprecated model IDs
  let imageGenModel = rawModels.imageGen || DEFAULT_MODELS.imageGen;
  if (imageGenModel === "google/gemini-2.5-flash-image-preview") {
    imageGenModel = DEFAULT_MODELS.imageGen;
  }

  // Migrate legacy models.tts → models.ttsFull
  const ttsFull = rawModels.ttsFull || rawModels.tts || DEFAULT_MODELS.ttsFull;

  const data: SettingsCache = {
    openrouterApiKey: (raw.openrouterApiKey as string) || undefined,
    geminiApiKey: (raw.geminiApiKey as string) || undefined,
    deepinfraApiKey: (raw.deepinfraApiKey as string) || undefined,
    falApiKey: (raw.falApiKey as string) || undefined,
    fishApiKey: (raw.fishApiKey as string) || undefined,
    voiceSkins: (raw.voiceSkins as Record<string, VoiceSkin>) || undefined,
    driveFolderId: (raw.driveFolderId as string) || undefined,
    models: {
      text: rawModels.text || DEFAULT_MODELS.text,
      vision: rawModels.vision || DEFAULT_MODELS.vision,
      imageGen: imageGenModel,
      ttsFast: rawModels.ttsFast || DEFAULT_MODELS.ttsFast,
      ttsFull,
    },
  };
  settingsCache.set(uid, { data, ts: Date.now() });
  return data;
}

export function clearSettingsCache(uid: string) {
  settingsCache.delete(uid);
}

interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | Array<{ type: string; text?: string; image_url?: { url: string } }>;
}

interface ChatCompletionOptions {
  temperature?: number;
  max_tokens?: number;
  model?: string;
}

// OpenRouter model ids for Gemini ("google/gemini-2.5-flash", alias form
// "~google/gemini-flash-latest") map onto Gemini API ids by dropping the prefix.
function geminiModelId(model: string): string {
  return model.replace(/^~/, "").replace(/^google\//, "");
}

function isGeminiModel(model: string): boolean {
  return geminiModelId(model).startsWith("gemini");
}

// Gemini models go straight to the Gemini API (billed to the project behind
// GEMINI_API_KEY); OpenRouter only carries non-Google models.
async function getApiKeyAndModel(
  uid: string,
  modelKey: keyof UserModels,
): Promise<{ apiKey: string; model: string; isOpenRouter: boolean }> {
  const settings = await getUserSettings(uid);
  const model = settings.models[modelKey];
  if (settings.openrouterApiKey && !isGeminiModel(model)) {
    return { apiKey: settings.openrouterApiKey, model, isOpenRouter: true };
  }
  return {
    apiKey: settings.geminiApiKey || geminiApiKey.value(),
    model,
    isOpenRouter: false,
  };
}

export async function chatCompletion(
  uid: string,
  messages: ChatMessage[],
  modelKey: keyof UserModels = "text",
  options: ChatCompletionOptions = {},
): Promise<string> {
  const { apiKey, model, isOpenRouter } = await getApiKeyAndModel(uid, modelKey);

  if (!isOpenRouter) {
    return geminiChatFallback(apiKey, model, messages, options);
  }

  const resp = await fetch(OPENROUTER_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://your-project-id.web.app",
      "X-Title": "bitsin",
    },
    body: JSON.stringify({
      model: options.model || model,
      messages,
      temperature: options.temperature ?? 0.3,
      max_tokens: options.max_tokens ?? 4096,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenRouter API error ${resp.status}: ${errText}`);
  }

  const data = await resp.json();
  return data.choices?.[0]?.message?.content || "";
}

export async function imageGeneration(
  uid: string,
  prompt: string,
  modelKey: keyof UserModels = "imageGen",
): Promise<{ imageData: string; mimeType: string }> {
  const { apiKey, model, isOpenRouter } = await getApiKeyAndModel(uid, modelKey);

  if (!isOpenRouter) {
    return geminiImageFallback(apiKey, model, prompt);
  }

  const resp = await fetch(OPENROUTER_API_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://your-project-id.web.app",
      "X-Title": "bitsin",
    },
    body: JSON.stringify({
      model,
      messages: [{ role: "user", content: prompt }],
      modalities: ["image", "text"],
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`OpenRouter Image API error ${resp.status}: ${errText}`);
  }

  const data = await resp.json();
  const message = data.choices?.[0]?.message;

  // OpenRouter returns images in message.images[].image_url.url as base64 data URLs
  if (message?.images?.length) {
    const imageUrl: string = message.images[0].image_url?.url || "";
    const match = imageUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      return { imageData: match[2], mimeType: match[1] };
    }
  }

  // Fallback: check content field (some models may use this)
  const content = message?.content;
  if (typeof content === "string" && content.startsWith("data:")) {
    const match = content.match(/^data:([^;]+);base64,(.+)$/);
    if (match) {
      return { imageData: match[2], mimeType: match[1] };
    }
  }

  if (Array.isArray(content)) {
    for (const part of content) {
      if (part.type === "image_url" && part.image_url?.url) {
        const m = part.image_url.url.match(/^data:([^;]+);base64,(.+)$/);
        if (m) return { imageData: m[2], mimeType: m[1] };
      }
    }
  }

  throw new Error("No image data in OpenRouter response");
}

async function geminiChatFallback(
  apiKey: string,
  model: string,
  messages: ChatMessage[],
  options: ChatCompletionOptions,
): Promise<string> {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });

  const geminiModel = geminiModelId(model);

  let systemInstruction: string | undefined;
  const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      systemInstruction = typeof msg.content === "string" ? msg.content : "";
      continue;
    }
    const text = typeof msg.content === "string"
      ? msg.content
      : msg.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    contents.push({
      role: msg.role === "assistant" ? "model" : "user",
      parts: [{ text }],
    });
  }

  const response = await ai.models.generateContent({
    model: geminiModel,
    contents,
    config: {
      systemInstruction,
      temperature: options.temperature ?? 0.3,
      maxOutputTokens: options.max_tokens ?? 4096,
      // Flash models think by default and the thinking counts against
      // maxOutputTokens, truncating short answers (headlines, tags) to a word.
      ...(geminiModel.includes("flash") ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  });

  return response.text || "";
}

async function geminiImageFallback(
  apiKey: string,
  model: string,
  prompt: string,
): Promise<{ imageData: string; mimeType: string }> {
  const { GoogleGenAI } = await import("@google/genai");
  const ai = new GoogleGenAI({ apiKey });

  const geminiModel = geminiModelId(model);

  const response = await ai.models.generateContent({
    model: geminiModel,
    contents: prompt,
    config: { responseModalities: ["IMAGE"] },
  });

  const parts = response.candidates?.[0]?.content?.parts;
  if (!parts?.length) throw new Error("Image generation returned no results");

  const imagePart = parts.find((p) => "inlineData" in (p as Record<string, unknown>) && (p as Record<string, unknown>).inlineData);
  const inlineData = imagePart && "inlineData" in (imagePart as Record<string, unknown>)
    ? (imagePart as unknown as { inlineData: { data: string; mimeType: string } }).inlineData
    : null;
  if (!inlineData?.data) throw new Error("No image data in Gemini response");

  return {
    imageData: inlineData.data,
    mimeType: inlineData.mimeType || "image/png",
  };
}

export async function listOpenRouterModels(apiKey: string) {
  const resp = await fetch(OPENROUTER_MODELS_URL, {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  if (!resp.ok) {
    throw new Error(`OpenRouter models API error ${resp.status}`);
  }
  const data = await resp.json();
  const models = data.data || [];

  const text: Array<{ id: string; name: string }> = [];
  const vision: Array<{ id: string; name: string }> = [];
  const imageGen: Array<{ id: string; name: string }> = [];

  const cmp = (a: { name: string }, b: { name: string }) =>
    a.name.localeCompare(b.name);

  for (const m of models) {
    const modality: string = m.architecture?.modality || "";
    const name = m.name || m.id;
    const entry = { id: m.id, name };

    const [inputs, outputs] = modality.split("->");
    const acceptsText = inputs?.includes("text") ?? false;
    const acceptsImage = inputs?.includes("image") ?? false;
    const producesImage = outputs?.includes("image") ?? false;

    if (acceptsText) text.push(entry);
    if (acceptsImage) vision.push(entry);
    if (producesImage) imageGen.push(entry);
  }

  text.sort(cmp);
  vision.sort(cmp);
  imageGen.sort(cmp);

  return { text, vision, imageGen };
}

export { DEFAULT_MODELS };
