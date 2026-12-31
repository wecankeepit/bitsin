// Narration, listening text apart, against emulated Firestore and Storage and a stand-in for bloomwinnow.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { standIn, tone } = require("../stand-in");

Object.assign(process.env, { OWNER_UID: "owner", OPENROUTER_SEAL: "a".repeat(64), BLOOMWINNOW_KEY: "bw_test", MODAL_SHARED_SECRET: "s" });
admin.initializeApp({ projectId: "demo-bitsin", storageBucket: "demo-bitsin.appspot.com" });
const { narrate } = require("../../lib/narration");

const db = admin.firestore();
const text = "This is a sentence of the article, long enough to be read. ".repeat(150);
let reply = () => null;
let there;

before(async () => {
  there = await standIn((body, req) => reply(body, req));
  // Links to the emulator's files can't be signed without an account; the stand-ins don't open them.
  const file = Object.getPrototypeOf(admin.storage().bucket().file("x"));
  file.getSignedUrl = async function () { return [`https://files.example/${this.name}`]; };
  await db.doc("allowedUsers/owner").set({});
  await db.doc("articles/a").set({ userId: "owner", title: "T", fullText: text, summaries: { tldr: "Short and sweet." } });
  await db.doc("settings/owner").set({
    voiceSkins: {
      vs_fish: { id: "vs_fish", displayName: "A voice", provider: "fish_audio", remoteVoiceId: "f".repeat(32), status: "ready" },
      vs_di: { id: "vs_di", displayName: "Old", provider: "deepinfra", remoteVoiceId: "x", status: "ready" },
    },
  });
});
after(async () => { there.close(); await admin.app().delete(); });

test("with no voice picked nothing is asked for, and nobody else spends the owner's money", async () => {
  await assert.rejects(narrate({ uid: "owner", articleId: "a", level: "full", name: "1" }), /Pick a voice/);
  await assert.rejects(narrate({ uid: "other", articleId: "a", level: "full", voice: "model:fish/s3-pro", name: "1" }), /not found/);
  await db.doc("articles/b").set({ userId: "other", title: "T", fullText: text });
  await assert.rejects(narrate({ uid: "other", articleId: "b", level: "full", voice: "model:google/gemini-3.8-flash-tts", name: "1" }), /Add a key of yours/);
  assert.equal(there.seen.length, 0);
});

test("a picked voice is read in pieces, each with a limit on what it may cost, and gets word timings", async () => {
  const made = await narrate({ uid: "owner", articleId: "a", level: "full", voice: "model:google/gemini-3.8-flash-tts", name: "1" });
  assert.equal(made.key, "full-full--m-google_gemini_3_8_flash_tts");
  const spoken = there.asks().filter((s) => s.body.need.out === "audio");
  assert.equal(spoken.length, 3);
  for (const { body } of spoken) {
    assert.deepEqual(body.voice, { model: "google/gemini-3.8-flash-tts", style: "Answered." });
    assert.equal(body.spend.allowPaid, true);
    assert.ok(body.spend.capUsd > 0.01 && body.spend.capUsd < 0.3);
  }
  assert.equal(spoken.map((s) => s.body.text).join(" "), text.trim());
  assert.ok(Math.abs(made.durationSec - text.length / 13) < 3, `${made.durationSec}`);
  const align = there.seen.find((s) => s.url === "/align").body;
  assert.equal(align.spans.length, 3);
  assert.ok(Math.abs(align.spans[2].t_end - made.durationSec) < 0.01);

  const article = (await db.doc("articles/a").get()).data();
  assert.equal(article.ttsFiles[made.key].verified, true);
  assert.equal(article.ttsStyleInstruction, "Answered.");
  assert.ok((await db.doc("articles/a/ttsSync/full--m-google_gemini_3_8_flash_tts").get()).data().wordCount > 1000);

  const n = there.seen.length;
  const again = await narrate({ uid: "owner", articleId: "a", level: "full", voice: "model:google/gemini-3.8-flash-tts", name: "2" });
  assert.deepEqual([again.made, again.audioUrl, there.seen.length], [false, made.audioUrl, n]);
});

test("a cloned voice goes to Fish's free tier first, and to the paid one with a limit when that is used up", async () => {
  reply = (body) => (body?.voice?.model === "fish/s3-pro-free" ? { body: { status: "refused", error: { message: "fair use is used up" } } } : null);
  const from = there.seen.length;
  const made = await narrate({ uid: "owner", articleId: "a", level: "tldr", voice: "voice:vs_fish", name: "3" });
  assert.equal(made.key, "full-tldr--vs_fish");
  const [free, paid] = there.seen.slice(from).filter((s) => s.body?.need?.out === "audio").map((s) => s.body);
  assert.deepEqual([free.voice.model, free.spend, free.voice.id], ["fish/s3-pro-free", undefined, "f".repeat(32)]);
  assert.deepEqual([paid.voice.model, paid.spend.allowPaid], ["fish/s3-pro", true]);
  reply = () => null;
  await assert.rejects(narrate({ uid: "owner", articleId: "a", level: "full", voice: "voice:vs_di", name: "4" }), /Old can't be read/);
});

test("a cut-off piece is asked for again, and a retry takes up what was already read", async () => {
  let cut = 0;
  reply = (body) => {
    if (body?.need?.out !== "audio") return null;
    cut += 1;
    return cut === 1 ? { body: { status: "done", audio: { url: `data:audio/wav;base64,${tone(2).toString("base64")}` } } } : null;
  };
  const from = there.seen.length;
  await narrate({ uid: "owner", articleId: "a", level: "tldr", voice: "model:fish/s3-pro", name: "job", force: true });
  const ids = () => there.seen.slice(from).filter((s) => s.body?.need?.out === "audio").map((s) => s.body.requestId);
  const first = ids();
  assert.equal(first.length, 2);
  assert.notEqual(first[0], first[1]);
  await narrate({ uid: "owner", articleId: "a", level: "tldr", voice: "model:fish/s3-pro", name: "job", force: true });
  assert.equal(ids()[2], first[0]);
  reply = () => null;
});
