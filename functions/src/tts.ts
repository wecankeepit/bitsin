import { onCall, HttpsError } from "firebase-functions/v2/https";
import { randomUUID } from "crypto";
import { requirePerson } from "./auth";
import { listVoices as offered } from "./bloomwinnow";
import { narrate } from "./narration";
import { MODAL_SECRETS } from "./selfHosted";
import { metered } from "./meter";
import { AI_SECRETS, subscriptionsOf } from "./who";

/** Reads one article aloud with a voice the reader picked. */
export const generateTts = onCall(
  { secrets: MODAL_SECRETS, timeoutSeconds: 1800, memory: "2GiB" },
  async (request) => {
    const uid = await requirePerson(request.auth);
    const { articleId, level, force, voice } = request.data as {
      articleId: string;
      level: string;
      force?: boolean;
      voice?: string;
    };
    if (!articleId || !level) throw new HttpsError("invalid-argument", "articleId and level are required.");
    try {
      return await metered(uid, () => narrate({ uid, articleId, level, voice, force, name: randomUUID() }));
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
    const uid = await requirePerson(request.auth);
    const who = await subscriptionsOf(uid);
    return { voices: who ? await offered(who.key) : [] };
  },
);
