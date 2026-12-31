/**
 * Asking bloomwinnow (its docs/run-contract.md §15.22). Text and pictures run on the asker's own subscriptions and never cost money.
 * Speech is a paid model they picked themselves: the ask then names it, says that it may be paid, and says how much at most.
 */
import { randomUUID } from "crypto";
import { HttpsError } from "firebase-functions/v2/https";

const API = () => process.env.BLOOMWINNOW_API || "https://bloomwinnow.web.app/v1";
const WAIT_S = 45; // the longest it holds a request

type Reply = Record<string, any>;

/** An ask that ended without an answer, in words for the reader: a page is told nothing but an HttpsError's. */
export class NoAnswer extends HttpsError {
  constructor(words: string) { super("unavailable", words); }
}

const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function call(key: string, path: string, body: Reply | undefined, left: number): Promise<{ status: number; got: Reply }> {
  const res = await fetch(API() + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${key}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(Math.max(1_000, Math.min(left, (WAIT_S + 15) * 1000))),
  });
  return { status: res.status, got: await res.json().catch(() => ({})) };
}

/** Where an unfinished ask is read again: the address it names, else its run. */
function placeOf(got: Reply): string {
  const read = typeof got.read === "string" ? got.read.replace(/^https:\/\/[^/]+/, "").replace(/^\/v1/, "") : "";
  if (read) return read;
  if (typeof got.run_id === "string") return `/ask/${got.run_id}`;
  throw new NoAnswer("bloomwinnow started this but did not say where to read it.");
}

/** Sends one ask and stays until it has ended. The same `requestId` goes with every try, so nothing runs twice. */
export async function ask(key: string, body: Reply, { ms = 480_000, requestId = randomUUID() as string } = {}): Promise<Reply> {
  const until = Date.now() + ms;
  let place = "";
  let got: Reply = {};
  let misses = 0;
  while (Date.now() < until) {
    let status = 0;
    try {
      const reply: { status: number; got: Reply } = place
        ? await call(key, `${place}${place.includes("?") ? "&" : "?"}wait=${WAIT_S}`, undefined, until - Date.now())
        : await call(key, "/ask", { ...body, requestId, wait: WAIT_S }, until - Date.now());
      ({ status, got } = reply);
    } catch (err) {
      console.warn("bloomwinnow could not be reached:", (err as Error).name);
    }
    if (status === 200 || status === 202) {
      misses = 0;
      if (got.status === "done") return got;
      if (got.status === "refused") throw new NoAnswer(String(got.error?.message || got.refusal || "The model declined to answer this."));
      if (got.status === "failed") throw new NoAnswer(`Your subscriptions could not answer this${why(got)}.`);
      place ||= placeOf(got);
      if (status === 202) await later(2_000); // it answered at once instead of holding
      continue;
    }
    // Out of allowance for a while, or something this ask got wrong: asking again would not help.
    if (status >= 400 && status < 500 && status !== 429 || got.error?.reason === "allowance") {
      throw new NoAnswer(`bloomwinnow did not take this${why(got)}.`);
    }
    misses += 1;
    if (misses > 4) break;
    await later(misses * 2_000);
  }
  throw new NoAnswer("Your subscriptions took too long to answer. Try again, or use OpenRouter in the box at the foot of the page.");
}

const why = (got: Reply) => {
  const said = got.error?.message || (Array.isArray(got.errors) && got.errors[0]) || got.reason;
  return said ? `: ${String(typeof said === "string" ? said : JSON.stringify(said)).slice(0, 300)}` : "";
};

/** `level`: 1 for a label, 3 for writing. */
export async function askText(key: string, prompt: string, level: number): Promise<string> {
  const got = await ask(key, { need: { out: "text", level }, prompt });
  if (typeof got.answer !== "string" || !got.answer.trim()) throw new NoAnswer("The answer came back empty. Try again.");
  return got.answer;
}

async function fetched(from: unknown): Promise<{ data: Buffer; mime: string }> {
  const { url, mime } = (from || {}) as { url?: string; mime?: string };
  if (!url) throw new NoAnswer("bloomwinnow answered without a file.");
  const res = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new NoAnswer(`The file bloomwinnow made could not be fetched (${res.status}).`);
  return { data: Buffer.from(await res.arrayBuffer()), mime: mime || res.headers.get("content-type") || "" };
}

/** ChatGPT takes about four minutes for one, and pictures wait for each other. Gemini's page draws only when ChatGPT can't take it. */
export const askPicture = async (key: string, prompt: string) =>
  fetched((await ask(key, { need: { out: "image" }, prompt, first: "openai" }, { ms: 780_000 })).image);

/** One line of bloomwinnow's list (§15.26). `takesId`: it reads with a voice made beforehand at the service, named by its id. */
export interface Voice {
  id: string;
  title: string;
  tier: "paid" | "free";
  usdPer1kChars?: number;
  voices: string[];
  takesId?: string;
  available: boolean;
  why?: string;
}

/** One question whose answer the page waits for. */
async function quick(key: string, path: string): Promise<{ status: number; got: Reply }> {
  const reply = await call(key, path, undefined, 20_000).catch(() => null);
  if (!reply || reply.status >= 500) throw new NoAnswer("bloomwinnow can't be reached now. Try again later.");
  return reply;
}

/** The voices bloomwinnow can read with, and what each costs. */
export async function listVoices(key: string): Promise<Voice[]> {
  const { status, got } = await quick(key, "/voices");
  return status === 200 && Array.isArray(got.voices) ? got.voices : [];
}

/** Whether bloomwinnow knows a key. Reading its list of voices runs nothing and costs nothing. */
export async function keyWorks(key: string): Promise<boolean> {
  const { status } = await quick(key, "/voices");
  return status !== 401 && status !== 403;
}

/** `requestId` names one reading of one piece of text: the same one never pays twice, and brings back what was made. */
export async function askSpeech(
  key: string,
  text: string,
  voice: { model: string; id?: string; style?: string },
  requestId: string,
  capUsd?: number,
): Promise<Buffer> {
  const spend = capUsd ? { spend: { allowPaid: true, capUsd } } : {};
  const got = await ask(key, { need: { out: "audio" }, text, voice, ...spend }, { requestId, ms: 360_000 });
  return (await fetched(got.audio)).data;
}
