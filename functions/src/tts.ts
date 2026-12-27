import { onCall, HttpsError } from "firebase-functions/v2/https";
import { randomUUID } from "crypto";
import { requireAllowedUser } from "./auth";
import { listVoices as offered } from "./bloomwinnow";
import { narrate } from "./narration";
import { MODAL_SECRETS } from "./selfHosted";
import { AI_SECRETS, whoAsks } from "./who";

/** Reads one article aloud with a voice the reader picked. */
export const generateTts = onCall(
  { secrets: [...AI_SECRETS, ...MODAL_SECRETS], timeoutSeconds: 1800, memory: "2GiB" },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    const { articleId, level, force, voice } = request.data as {
      articleId: string;
      level: string;
      force?: boolean;
      voice?: string;
    };
    if (!articleId || !level) throw new HttpsError("invalid-argument", "articleId and level are required.");
    try {
      return await narrate({ uid, articleId, level, voice, force, name: randomUUID() });
    } catch (err) {
      console.error(`generateTts: ${articleId}/${level}:`, err);
      if (err instanceof HttpsError) throw err;
      throw new HttpsError("internal", err instanceof Error ? err.message : "The narration failed.");
    }
  },
);

/** The voices bloomwinnow offers and what each costs, for the picker. */
export const listVoices = onCall(
  { secrets: AI_SECRETS, timeoutSeconds: 30 },
  async (request) => {
    const uid = await requireAllowedUser(request.auth);
    return { voices: await offered(whoAsks(uid).key) };
  },
);
