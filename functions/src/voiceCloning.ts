import * as admin from "firebase-admin";
import { execFile } from "child_process";
import { promisify } from "util";
import { randomUUID } from "crypto";
import * as os from "os";
import * as path from "path";
import * as fs from "fs/promises";
import ffmpegPath from "ffmpeg-static";
import type { SettingsCache, VoiceSkin } from "./openrouter";

const execFileAsync = promisify(execFile);

// Audio short enough (single clip) for instant zero-shot cloning. Anything
// longer / multi-file is treated as "full audio" and routed to a long-audio
// clone provider (Fish, then DeepInfra), falling back to a trimmed single-shot.
const SHORT_MAX_SEC = 40;
// Window we trim a long recording down to for the fal-only last-resort path.
const TRIM_SECONDS = 18;

const FAL_CLONE_MODEL = "fal-ai/qwen-3-tts/clone-voice/1.7b";
const FAL_TTS_MODEL = "fal-ai/qwen-3-tts/text-to-speech/1.7b";
// Free-first with a funded fallback (2026-08-31; moved to S3 Pro
// 2026-12-04): s3-pro-free is Fish's flagship at $0 under fair-use limits; if
// it 402s we retry once on the paid tier of the same model, drawing on the API
// wallet. Same model either way, so the voice character doesn't shift between
// free and paid renditions. S3 keeps word timestamps on the streaming endpoint.
const FISH_MODEL = "s3-pro-free";
const FISH_MODEL_PAID = "s3-pro";

function bucket() {
  return admin.storage().bucket();
}

/** Time-limited read URL so external providers (fal) can fetch a private object. */
export async function signedReadUrl(storagePath: string, minutes = 30): Promise<string> {
  const [url] = await bucket().file(storagePath).getSignedUrl({
    action: "read",
    expires: Date.now() + minutes * 60 * 1000,
  });
  return url;
}

async function downloadToTmp(storagePath: string): Promise<string> {
  const tmp = path.join(os.tmpdir(), `${randomUUID()}-${path.basename(storagePath)}`);
  await bucket().file(storagePath).download({ destination: tmp });
  return tmp;
}

/** Probe duration (seconds) by parsing ffmpeg's stderr banner. */
async function probeDurationSec(localPath: string): Promise<number> {
  if (!ffmpegPath) return 0;
  let stderr = "";
  try {
    await execFileAsync(ffmpegPath, ["-i", localPath, "-hide_banner"]);
  } catch (e) {
    stderr = (e as { stderr?: string }).stderr || "";
  }
  const m = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return 0;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

/** Trim a recording down to a short mono 24kHz reference clip (wav). */
async function trimToClip(localPath: string, seconds = TRIM_SECONDS): Promise<string> {
  if (!ffmpegPath) throw new Error("ffmpeg binary unavailable");
  const out = path.join(os.tmpdir(), `${randomUUID()}-clip.wav`);
  await execFileAsync(ffmpegPath, [
    "-y", "-ss", "1", "-i", localPath, "-t", String(seconds),
    "-ar", "24000", "-ac", "1", out,
  ]);
  return out;
}

async function readFiles(sourcePaths: string[]): Promise<{ buffer: Buffer; name: string }[]> {
  const out: { buffer: Buffer; name: string }[] = [];
  for (const p of sourcePaths) {
    const [buf] = await bucket().file(p).download();
    out.push({ buffer: buf, name: path.basename(p) });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Provider registration (produces a durable artifact / voice id)
// ---------------------------------------------------------------------------

/** fal qwen3 clone-voice: reference audio URL -> speaker embedding (.safetensors) URL. */
async function falCloneVoice(falKey: string, audioUrl: string, refText?: string): Promise<string> {
  const body: Record<string, unknown> = { audio_url: audioUrl };
  if (refText) body.reference_text = refText;
  const resp = await fetch(`https://fal.run/${FAL_CLONE_MODEL}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${falKey}` },
    body: JSON.stringify(body),
  });
  if (!resp.ok) throw new Error(`fal clone-voice error ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const url = data?.speaker_embedding?.url;
  if (!url) throw new Error("fal clone-voice returned no embedding URL");
  return url;
}

/** Fish Audio: create a persistent voice model from one or more samples -> reference id. */
async function fishCreateModel(
  fishKey: string,
  files: { buffer: Buffer; name: string }[],
  title: string,
  description: string,
): Promise<string> {
  const form = new FormData();
  form.append("type", "tts");
  form.append("title", title);
  form.append("description", description);
  form.append("visibility", "private");
  form.append("train_mode", "fast");
  for (const f of files) {
    form.append("voices", new Blob([new Uint8Array(f.buffer)]), f.name);
  }
  const resp = await fetch("https://api.fish.audio/model", {
    method: "POST",
    headers: { Authorization: `Bearer ${fishKey}` },
    body: form,
  });
  if (!resp.ok) throw new Error(`Fish create-model error ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const id = data?._id || data?.id;
  if (!id) throw new Error("Fish create-model returned no id");
  return id;
}

/** DeepInfra: register a custom voice from one or more samples -> voice_id. */
async function deepinfraAddVoice(
  diKey: string,
  files: { buffer: Buffer; name: string }[],
  name: string,
  description: string,
): Promise<string> {
  const form = new FormData();
  form.append("name", name);
  form.append("description", description);
  for (const f of files) {
    form.append("files", new Blob([new Uint8Array(f.buffer)]), f.name);
  }
  const resp = await fetch("https://api.deepinfra.com/v1/voices/add", {
    method: "POST",
    headers: { Authorization: `Bearer ${diKey}` },
    body: form,
  });
  if (!resp.ok) throw new Error(`DeepInfra add-voice error ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const id = data?.voice_id;
  if (!id) throw new Error("DeepInfra add-voice returned no voice_id");
  return id;
}

async function rehostFromUrl(url: string, destPath: string, contentType: string): Promise<void> {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`Failed to download artifact: ${resp.status}`);
  const buf = Buffer.from(await resp.arrayBuffer());
  await bucket().file(destPath).save(buf, { contentType });
}

export interface RegisterArgs {
  uid: string;
  voiceId: string;
  displayName: string;
  sourcePaths: string[];
  settings: SettingsCache;
}

/**
 * Adaptive router. Chooses the best managed cloning strategy from the uploaded
 * audio and the keys the user has, and returns the resolved VoiceSkin fields
 * (provider/mode/artifact). Never routes cloning to Gemini/ElevenLabs.
 */
export async function registerVoiceSkin(
  args: RegisterArgs,
): Promise<Pick<VoiceSkin, "provider" | "tier" | "mode" | "remoteVoiceId" | "embeddingPath">> {
  const { uid, voiceId, displayName, sourcePaths, settings } = args;
  if (sourcePaths.length === 0) throw new Error("No source audio provided");

  // Measure total duration to decide short vs. full-audio handling.
  let totalSec = 0;
  let longestPath = sourcePaths[0];
  let longestSec = 0;
  for (const sp of sourcePaths) {
    const tmp = await downloadToTmp(sp);
    try {
      const sec = await probeDurationSec(tmp);
      totalSec += sec;
      if (sec > longestSec) { longestSec = sec; longestPath = sp; }
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  const isShort = sourcePaths.length === 1 && totalSec > 0 && totalSec <= SHORT_MAX_SEC;
  const desc = `bitsin voice skin: ${displayName}`;

  // --- Tier 1: short single clip -> fal qwen3 zero-shot embedding ---
  if (isShort) {
    if (!settings.falApiKey) {
      throw new Error("A fal.ai API key is required to clone from a short sample.");
    }
    const embUrl = await falCloneVoice(settings.falApiKey, await signedReadUrl(sourcePaths[0]));
    const embeddingPath = `users/${uid}/voices/${voiceId}/embedding.safetensors`;
    await rehostFromUrl(embUrl, embeddingPath, "application/octet-stream");
    return { provider: "fal_qwen3", tier: 1, mode: "embedding", embeddingPath };
  }

  // --- Tier 2: full / long / multi-file audio ---
  // 1) Fish Audio (headline) if a key is present.
  if (settings.fishApiKey) {
    const files = await readFiles(sourcePaths);
    const refId = await fishCreateModel(settings.fishApiKey, files, displayName, desc);
    return { provider: "fish_audio", tier: 2, mode: "voice_id", remoteVoiceId: refId };
  }

  // 2) DeepInfra durable voice_id (ingests the full long audio).
  if (settings.deepinfraApiKey) {
    const files = await readFiles(sourcePaths);
    const voiceIdRemote = await deepinfraAddVoice(settings.deepinfraApiKey, files, displayName, desc);
    return { provider: "deepinfra", tier: 2, mode: "voice_id", remoteVoiceId: voiceIdRemote };
  }

  // 3) Last resort (fal-only): trim the longest recording to a short window
  //    and run it through the Tier-1 single-shot fal path.
  if (settings.falApiKey) {
    const tmp = await downloadToTmp(longestPath);
    let clipPath = "";
    try {
      const clip = await trimToClip(tmp);
      clipPath = `users/${uid}/voices/${voiceId}/trimmed.wav`;
      await bucket().upload(clip, { destination: clipPath, metadata: { contentType: "audio/wav" } });
      await fs.unlink(clip).catch(() => undefined);
      const embUrl = await falCloneVoice(settings.falApiKey, await signedReadUrl(clipPath));
      const embeddingPath = `users/${uid}/voices/${voiceId}/embedding.safetensors`;
      await rehostFromUrl(embUrl, embeddingPath, "application/octet-stream");
      return { provider: "fal_qwen3", tier: 2, mode: "embedding", embeddingPath };
    } finally {
      await fs.unlink(tmp).catch(() => undefined);
    }
  }

  throw new Error(
    "No usable provider key. Add a Fish Audio, DeepInfra, or fal.ai key to create a voice.",
  );
}

// ---------------------------------------------------------------------------
// Synthesis (reuse the durable artifact). All voice-skin output is mp3.
// ---------------------------------------------------------------------------

const SYNTH_RETRIES = 3;

async function fetchAudioBytes(resp: Response): Promise<Buffer> {
  const ct = resp.headers.get("content-type") || "";
  if (ct.includes("application/json")) {
    const data = await resp.json();
    let b64: string = data?.audio || "";
    if (b64.includes(",")) b64 = b64.split(",")[1];
    if (!b64) throw new Error("Provider returned no audio data");
    return Buffer.from(b64, "base64");
  }
  return Buffer.from(await resp.arrayBuffer());
}

async function falQwen3Tts(falKey: string, text: string, embeddingUrl: string): Promise<Buffer> {
  const resp = await fetch(`https://fal.run/${FAL_TTS_MODEL}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${falKey}` },
    body: JSON.stringify({ text, speaker_voice_embedding_file_url: embeddingUrl }),
  });
  if (!resp.ok) throw new Error(`fal qwen3 TTS error ${resp.status}: ${await resp.text()}`);
  const data = await resp.json();
  const url = data?.audio?.url;
  if (!url) throw new Error("fal qwen3 TTS returned no audio URL");
  const audio = await fetch(url);
  if (!audio.ok) throw new Error(`Failed to download fal audio: ${audio.status}`);
  return Buffer.from(await audio.arrayBuffer());
}

async function fishTts(
  fishKey: string,
  text: string,
  referenceId: string,
  model: string = FISH_MODEL,
): Promise<Buffer> {
  const resp = await fetch("https://api.fish.audio/v1/tts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${fishKey}`,
      model,
    },
    body: JSON.stringify({ text, reference_id: referenceId, format: "mp3" }),
  });
  if (resp.status === 402 && model === FISH_MODEL) {
    console.warn("fish: free tier 402'd; retrying on the paid model");
    return fishTts(fishKey, text, referenceId, FISH_MODEL_PAID);
  }
  if (!resp.ok) throw new Error(`Fish TTS error ${resp.status}: ${await resp.text()}`);
  return fetchAudioBytes(resp);
}

export interface NativeWord { word: string; start: number; end: number }

/**
 * Fish's timestamps endpoint: same synthesis, but the SSE stream interleaves
 * audio chunks with word-level alignment snapshots straight from the engine.
 * Native timings make the separate forced-alignment pass unnecessary for Fish
 * voices. Falls back to the plain endpoint (no words) on any stream error.
 */
async function fishTtsWithTimestamps(
  fishKey: string,
  text: string,
  referenceId: string,
  model: string = FISH_MODEL,
): Promise<{ pcm: Buffer; words: NativeWord[] }> {
  const resp = await fetch("https://api.fish.audio/v1/tts/stream/with-timestamp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${fishKey}`,
      model,
    },
    body: JSON.stringify({ text, reference_id: referenceId, format: "mp3" }),
  });
  if (resp.status === 402 && model === FISH_MODEL) {
    console.warn("fish: free tier 402'd; retrying on the paid model");
    return fishTtsWithTimestamps(fishKey, text, referenceId, FISH_MODEL_PAID);
  }
  if (!resp.ok || !resp.body) {
    throw new Error(`Fish TTS timestamps error ${resp.status}: ${await resp.text()}`);
  }

  const audioParts: Buffer[] = [];
  // Per chunk_seq: offset into the full audio plus the LATEST alignment
  // snapshot (snapshots are cumulative; newer replaces older).
  const chunks = new Map<number, {
    offset: number;
    segments: { text: string; start: number; end: number }[];
  }>();

  const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      const frame = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      for (const line of frame.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let ev: Record<string, unknown>;
        try { ev = JSON.parse(payload); } catch { continue; }
        if (typeof ev.audio_base64 === "string" && ev.audio_base64) {
          audioParts.push(Buffer.from(ev.audio_base64, "base64"));
        }
        const seq = typeof ev.chunk_seq === "number" ? ev.chunk_seq : 0;
        const entry = chunks.get(seq) || { offset: 0, segments: [] };
        if (typeof ev.chunk_audio_offset_sec === "number") {
          entry.offset = ev.chunk_audio_offset_sec;
        }
        const alignment = ev.alignment as
          | { segments?: { text: string; start: number; end: number }[] }
          | null | undefined;
        if (alignment?.segments) entry.segments = alignment.segments;
        chunks.set(seq, entry);
      }
    }
  }

  const words: NativeWord[] = [];
  for (const seq of [...chunks.keys()].sort((a, b) => a - b)) {
    const { offset, segments } = chunks.get(seq)!;
    for (const seg of segments) {
      if (!seg?.text) continue;
      words.push({ word: seg.text, start: seg.start + offset, end: seg.end + offset });
    }
  }
  return { pcm: Buffer.concat(audioParts), words };
}

async function deepinfraVoiceTts(diKey: string, text: string, voiceId: string): Promise<Buffer> {
  const resp = await fetch(
    `https://api.deepinfra.com/v1/text-to-speech/${voiceId}?output_format=mp3`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${diKey}` },
      body: JSON.stringify({ text }),
    },
  );
  if (!resp.ok) throw new Error(`DeepInfra voice TTS error ${resp.status}: ${await resp.text()}`);
  return fetchAudioBytes(resp);
}

/**
 * Tier 3: synthesize via our self-hosted Modal endpoints. dots.tts and
 * Chatterbox are served by separate Modal apps (different images/GPUs), so we
 * route by `baseModel`: `url` is the dots endpoint, `chatterboxUrl` the Chatterbox one.
 */
export interface ModalSynthConfig {
  url: string;
  chatterboxUrl?: string;
  f5Url?: string;
  secret: string;
}

function modalUrlFor(cfg: ModalSynthConfig, skin: VoiceSkin): string {
  if (skin.baseModel === "chatterbox") {
    if (!cfg.chatterboxUrl) throw new Error("Chatterbox voice serving is not configured");
    return cfg.chatterboxUrl;
  }
  if (skin.baseModel === "f5_tts") {
    if (!cfg.f5Url) throw new Error("F5 voice serving is not configured");
    return cfg.f5Url;
  }
  return cfg.url; // dots_tts (default)
}

async function modalSelfHostedTts(
  cfg: ModalSynthConfig,
  text: string,
  skin: VoiceSkin,
): Promise<Buffer> {
  const resp = await fetch(modalUrlFor(cfg, skin), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      secret: cfg.secret,           // shared-secret auth (over HTTPS)
      text,
      base_model: skin.baseModel,   // "dots_tts" | "chatterbox"
      model_path: skin.modelPath,   // path on the Modal volume
      voice_id: skin.id,            // warm-cache key
    }),
  });
  if (!resp.ok) throw new Error(`Modal synth error ${resp.status}: ${await resp.text()}`);
  return fetchAudioBytes(resp);
}

/**
 * Synthesize one chunk in the cloned voice. Returns mp3 bytes plus, when the
 * provider emits them (Fish), engine-native word timings local to this chunk.
 */
export async function synthVoiceSkinChunkTimed(
  settings: SettingsCache,
  text: string,
  skin: VoiceSkin,
  deepinfraSecretFallback: string,
  modalConfig?: ModalSynthConfig,
): Promise<{ pcm: Buffer; words?: NativeWord[] }> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= SYNTH_RETRIES; attempt++) {
    try {
      if (skin.provider === "selfhosted") {
        if (!skin.modelPath) throw new Error("Voice skin missing model path");
        if (!modalConfig?.url || !modalConfig?.secret) {
          throw new Error("Self-hosted voice serving is not configured");
        }
        return { pcm: await modalSelfHostedTts(modalConfig, text, skin) };
      }
      if (skin.provider === "fal_qwen3") {
        if (!settings.falApiKey) throw new Error("No fal.ai API key configured");
        if (!skin.embeddingPath) throw new Error("Voice skin missing embedding");
        return { pcm: await falQwen3Tts(settings.falApiKey, text, await signedReadUrl(skin.embeddingPath)) };
      }
      if (skin.provider === "fish_audio") {
        if (!settings.fishApiKey) throw new Error("No Fish Audio API key configured");
        if (!skin.remoteVoiceId) throw new Error("Voice skin missing reference id");
        try {
          const timed = await fishTtsWithTimestamps(settings.fishApiKey, text, skin.remoteVoiceId);
          if (timed.pcm.length > 0) return timed;
          throw new Error("Fish timestamps stream produced no audio");
        } catch (err) {
          console.warn("fishTtsWithTimestamps failed; falling back to plain endpoint:", err);
          return { pcm: await fishTts(settings.fishApiKey, text, skin.remoteVoiceId) };
        }
      }
      // deepinfra
      const diKey = settings.deepinfraApiKey || deepinfraSecretFallback;
      if (!diKey) throw new Error("No DeepInfra API key configured");
      if (!skin.remoteVoiceId) throw new Error("Voice skin missing voice id");
      return { pcm: await deepinfraVoiceTts(diKey, text, skin.remoteVoiceId) };
    } catch (err) {
      lastErr = err;
      if (attempt < SYNTH_RETRIES) await new Promise((r) => setTimeout(r, attempt * 2000));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("Voice skin synthesis failed");
}

/** Synthesize one chunk in the cloned voice. Returns mp3 bytes. */
export async function synthVoiceSkinChunk(
  settings: SettingsCache,
  text: string,
  skin: VoiceSkin,
  deepinfraSecretFallback: string,
  modalConfig?: ModalSynthConfig,
): Promise<Buffer> {
  return (await synthVoiceSkinChunkTimed(settings, text, skin, deepinfraSecretFallback, modalConfig)).pcm;
}

/** Best-effort cleanup of remote provider artifacts when a skin is deleted. */
export async function deleteRemoteVoice(settings: SettingsCache, skin: VoiceSkin): Promise<void> {
  try {
    // Self-hosted: the trained checkpoint lives on our Modal volume, not in a
    // managed provider, so there's nothing to delete here. (Volume cleanup for
    // self-serve voices is handled by the training plane in M2.)
    if (skin.provider === "selfhosted") return;
    if (skin.provider === "fish_audio" && skin.remoteVoiceId && settings.fishApiKey) {
      await fetch(`https://api.fish.audio/model/${skin.remoteVoiceId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${settings.fishApiKey}` },
      });
    } else if (skin.provider === "deepinfra" && skin.remoteVoiceId && settings.deepinfraApiKey) {
      await fetch(`https://api.deepinfra.com/v1/voices/${skin.remoteVoiceId}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${settings.deepinfraApiKey}` },
      });
    }
  } catch (err) {
    console.warn("deleteRemoteVoice: non-fatal:", err);
  }
}
