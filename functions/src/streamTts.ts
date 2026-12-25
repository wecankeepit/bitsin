import { onRequest } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { getUserSettings } from "./openrouter";

function firebaseStorageUrl(path: string): string {
  const bucket = admin.storage().bucket().name;
  const encoded = path.split("/").map(encodeURIComponent).join("%2F");
  return `https://firebasestorage.googleapis.com/v0/b/${bucket}/o/${encoded}?alt=media`;
}

function estimateMp3Duration(buf: Buffer): number {
  let offset = 0;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) {
    offset = 10 + ((buf[6] << 21) | (buf[7] << 14) | (buf[8] << 7) | buf[9]);
  }
  while (offset < buf.length - 4) {
    if (buf[offset] === 0xFF && (buf[offset + 1] & 0xE0) === 0xE0) {
      const version = (buf[offset + 1] >> 3) & 3;
      const layerBits = (buf[offset + 1] >> 1) & 3;
      const brIdx = (buf[offset + 2] >> 4) & 0xF;
      const srIdx = (buf[offset + 2] >> 2) & 3;
      const isMpeg1 = version === 3;
      const brTable = isMpeg1
        ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
        : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
      const srTable = isMpeg1
        ? [44100, 48000, 32000]
        : version === 2 ? [22050, 24000, 16000] : [11025, 12000, 8000];
      const samplesPerFrame = isMpeg1 ? 1152 : 576;
      const bitrate = brTable[brIdx];
      const sampleRate = srTable[srIdx];
      if (bitrate > 0 && sampleRate > 0 && layerBits > 0) {
        const frameSizeBase = isMpeg1
          ? Math.floor(144000 * bitrate / sampleRate)
          : Math.floor(72000 * bitrate / sampleRate);
        const dataSize = buf.length - offset;
        const frames = Math.floor(dataSize / Math.max(frameSizeBase, 1));
        return (frames * samplesPerFrame) / sampleRate;
      }
      break;
    }
    offset++;
  }
  return (buf.length * 8) / (64 * 1000);
}

/**
 * HTTP Cloud Function that proxies fal.ai ElevenLabs Turbo v2.5 streaming.
 * Keeps the fal API key server-side and streams audio chunks back to the
 * client as they arrive. After the stream completes, the full audio is
 * cached to Cloud Storage for future requests.
 */
export const streamTts = onRequest(
  { timeoutSeconds: 300, memory: "512MiB", cors: true },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }

    if (req.method !== "POST") {
      res.status(405).json({ error: "Method not allowed" });
      return;
    }

    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      res.status(401).json({ error: "Missing auth token" });
      return;
    }
    const idToken = authHeader.slice(7);

    let uid: string;
    try {
      const decoded = await admin.auth().verifyIdToken(idToken);
      uid = decoded.uid;
      const allowed = await admin.firestore()
        .collection("allowedUsers").doc(uid).get();
      if (!allowed.exists) {
        res.status(403).json({ error: "Unauthorized user" });
        return;
      }
    } catch {
      res.status(401).json({ error: "Invalid auth token" });
      return;
    }

    const { articleId, level } = req.body as {
      articleId?: string;
      level?: string;
    };
    if (!articleId || !level) {
      res.status(400).json({ error: "articleId and level are required" });
      return;
    }

    const bucket = admin.storage().bucket();
    const cachedPath = `articles/${articleId}/tts-fast-${level}.mp3`;
    const [cachedExists] = await bucket.file(cachedPath).exists();
    if (cachedExists) {
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("X-Cached", "true");
      const stream = bucket.file(cachedPath).createReadStream();
      stream.pipe(res);
      return;
    }

    const db = admin.firestore();
    const articleRef = db.collection("articles").doc(articleId);
    const snap = await articleRef.get();
    if (!snap.exists) {
      res.status(404).json({ error: "Article not found" });
      return;
    }
    const article = snap.data()!;

    let text: string;
    if (level === "full") {
      text = article.earText || article.hearText || article.fullText || "";
    } else {
      text = article.summaries?.[level] || "";
    }
    if (!text) {
      res.status(400).json({ error: "No text available for TTS" });
      return;
    }

    const settings = await getUserSettings(uid);
    const falApiKey = settings.falApiKey;
    if (!falApiKey) {
      res.status(400).json({ error: "No fal.ai API key configured" });
      return;
    }

    const falUrl = "https://fal.run/fal-ai/elevenlabs/tts/turbo-v2.5/stream";
    const falBody = {
      text,
      voice: "Rachel",
      stream: true,
    };

    let falResp: Response;
    try {
      falResp = await fetch(falUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Key ${falApiKey}`,
          Accept: "text/event-stream",
        },
        body: JSON.stringify(falBody),
      });
    } catch (err) {
      console.error("streamTts: fal.ai fetch failed:", err);
      res.status(502).json({ error: "Failed to connect to TTS provider" });
      return;
    }

    if (!falResp.ok) {
      const errText = await falResp.text();
      console.error(`streamTts: fal.ai error ${falResp.status}:`, errText);
      res.status(502).json({ error: `TTS provider error: ${falResp.status}` });
      return;
    }

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Transfer-Encoding", "chunked");
    res.setHeader("Cache-Control", "no-cache");

    const reader = falResp.body?.getReader();
    if (!reader) {
      res.status(502).json({ error: "No response body from TTS provider" });
      return;
    }

    const audioChunks: Buffer[] = [];
    const decoder = new TextDecoder();
    let sseBuffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        sseBuffer += decoder.decode(value, { stream: true });

        const lines = sseBuffer.split("\n");
        sseBuffer = lines.pop() || "";

        for (const line of lines) {
          if (line.startsWith("data:")) {
            const dataStr = line.slice(5).trim();
            if (!dataStr || dataStr === "[DONE]") continue;

            try {
              const event = JSON.parse(dataStr);
              if (event.audio) {
                const audioBuf = Buffer.from(event.audio, "base64");
                audioChunks.push(audioBuf);
                res.write(audioBuf);
              }
            } catch {
              // Non-JSON SSE line; skip
            }
          }
        }
      }
    } catch (err) {
      console.error("streamTts: streaming error:", err);
    } finally {
      reader.releaseLock();
    }

    res.end();

    if (audioChunks.length > 0) {
      const fullAudio = Buffer.concat(audioChunks);
      try {
        await bucket.file(cachedPath).save(fullAudio, {
          contentType: "audio/mpeg",
          metadata: { cacheControl: "public, max-age=31536000" },
        });
        const durationSec = estimateMp3Duration(fullAudio);
        await articleRef.update({
          [`ttsFiles.fast-${level}`]: {
            durationSec,
            sizeBytes: fullAudio.length,
            createdAt: admin.firestore.FieldValue.serverTimestamp(),
            audioUrl: firebaseStorageUrl(cachedPath),
          },
        });
        console.log(`streamTts: cached ${(fullAudio.length / 1024).toFixed(0)} KB to ${cachedPath}`);
      } catch (err) {
        console.error("streamTts: failed to cache audio:", err);
      }
    }
  },
);
