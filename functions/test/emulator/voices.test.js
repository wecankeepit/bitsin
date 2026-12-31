// A voice server of the reader's own: trained on, read by, and never somebody else's.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const admin = require("firebase-admin");
const { standIn, tone } = require("../stand-in");

Object.assign(process.env, {
  OWNER_UID: "owner", OPENROUTER_SEAL: "a".repeat(64), BLOOMWINNOW_KEY: "bw_test", MODAL_SHARED_SECRET: "the site's own", MODAL_TRAIN_URL: "https://site--bitsin-train.modal.run",
  VOICE_CALLBACK_SECRET: "report words", DRIVE_FOLDER_ID: "the-site-folder",
});

process.env.FIREBASE_CONFIG = JSON.stringify({ projectId: "demo-bitsin", storageBucket: "demo-bitsin.appspot.com" });
const site = require("../../lib/index");
const { narrate } = require("../../lib/narration");
const { reportSecret } = require("../../lib/voiceSkins");

const db = admin.firestore(), bucket = admin.storage().bucket();
const text = "This is a sentence of the article, long enough to be read. ".repeat(60);
const person = (uid) => ({ auth: { uid, token: { email_verified: true } } });
const call = (name, uid, data) => site[name].run({ ...person(uid), data });
const SECRET = "ann's own secret words", HERS = "https://ann--bitsin-";
const seen = [];
const real = globalThis.fetch;
let there, trailing = null;

before(async () => {
  there = await standIn();
  const file = Object.getPrototypeOf(bucket.file("x"));
  file.getSignedUrl = async function () { return [`https://files.example/${this.name}`]; };
  globalThis.fetch = async (url, init) => {
    const at = String(url);
    if (!at.includes(".modal.run")) return real(url, init);
    const body = init?.body ? JSON.parse(init.body) : null;
    seen.push({ at, body });
    if (trailing && !at.includes("/later")) return new Response(null, { status: 303, headers: { location: trailing } });
    if (at.includes("align")) return real(`${there.home}/align`, init);
    if (at.includes("train")) return Response.json({ job_id: "j" });
    return new Response(tone((body ?? seen.at(-2).body).text.length), { headers: { "content-type": "audio/wav" } });
  };
  for (const name of ["settings", "keys", "grants", "meter", "articles"]) await db.recursiveDelete(db.collection(name));
  await db.doc("allowedUsers/owner").set({});
  for (const uid of ["ann", "bob"]) await db.doc(`articles/${uid}`).set({ userId: uid, guest: true, bytes: 1000, title: "T", fullText: text });
});
after(async () => { globalThis.fetch = real; there.close(); await admin.app().delete(); });

test("only addresses at Modal are taken, and what was saved is sealed", async () => {
  const save = (addresses, secret = SECRET) => call("updateSettings", "ann", { server: { addresses, secret } });
  for (const bad of ["", "http://a--b.modal.run", "https://a.modal.run.evil.example", "https://evil.example/a.modal.run", "https://169.254.169.254/"]) await assert.rejects(save(bad), /modal deploy/);
  await assert.rejects(save(`${HERS}align.modal.run`, "short"), /at least 16/);
  await assert.rejects(call("grantRecordings", "ann", { sizes: [1] }), /server of your own/);
  await save(`${HERS}align.modal.run\n${HERS}dots-synth.modal.run ${HERS}tts-train-train.modal.run`);
  const kept = JSON.stringify((await db.doc("keys/ann").get()).data());
  assert.ok(!kept.includes(SECRET) && !kept.includes("modal.run"));
  const { server, timings, trains } = await call("getSettings", "ann", {});
  assert.deepEqual([server, timings, trains], ["own", true, true]);
  assert.equal((await call("getSettings", "bob", {})).server, "");
  await call("updateSettings", "ann", { bloomwinnowKey: "" });
  assert.equal((await call("getSettings", "ann", {})).server, "own");
});

test("recordings are let in by size, for their own reader", async () => {
  const { voiceId } = await call("grantRecordings", "ann", { sizes: [4] });
  const token = (uid) => ["{\"alg\":\"none\"}", JSON.stringify({ sub: uid, user_id: uid, aud: "demo-bitsin", iss: "https://securetoken.google.com/demo-bitsin", iat: 1, exp: 9e9 })]
    .map((s) => Buffer.from(s).toString("base64url")).join(".") + ".";
  const put = async (uid, name, body) => (await real(`http://${process.env.FIREBASE_STORAGE_EMULATOR_HOST}/v0/b/${bucket.name}/o?name=${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { authorization: `Firebase ${token(uid)}`, "x-goog-upload-protocol": "multipart", "content-type": "multipart/related; boundary=x" },
    body: `--x\r\nContent-Type: application/json\r\n\r\n${JSON.stringify({ name, contentType: "audio/mpeg" })}\r\n--x\r\nContent-Type: audio/mpeg\r\n\r\n${body}\r\n--x--`,
  })).status;
  const at = `training/ann/${voiceId}`;
  assert.deepEqual([await put("ann", `${at}/0`, "12345"), await put("ann", `${at}/1`, "1234"), await put("bob", `${at}/0`, "1234"), await put("ann", "users/ann/voices/x", "1234")], [403, 403, 403, 403]);
  assert.equal(await put("ann", `${at}/0`, "1234"), 200);
  assert.equal(await put("ann", `${at}/0`, "1234"), 403);
  await assert.rejects(call("grantRecordings", "ann", { sizes: [3 * 1024 ** 3] }), /over 2 GB/);

  const consent = { speakerConsent: true, ownsRights: true };
  const from = seen.length;
  const { voiceSkins } = await call("createFinetuneVoice", "ann", { voiceId, displayName: "Ann", sourcePaths: [`${at}/0`], baseModels: ["dots_tts"], consent });
  const asked = seen[from];
  assert.deepEqual([asked.at, asked.body.secret, voiceSkins[voiceId].status], [`${HERS}tts-train-train.modal.run`, SECRET, "training"]);
  assert.notEqual(asked.body.callback_secret, "report words");

  const report = async (body) => {
    let status = 200;
    const res = { status(n) { status = n; return this; }, send() {}, json() {}, on() {} };
    await site.voiceTrainingCallback({ method: "POST", body, headers: {}, get: () => "" }, res);
    return status;
  };
  assert.equal(await report({ uid: "ann", voiceId, status: "ready", modelPath: "/vol/a", secret: reportSecret("report words", "bob") }), 401);
  assert.equal(await report({ uid: "ann", voiceId, status: "ready", modelPath: "/vol/a", secret: asked.body.callback_secret }), 200);
  assert.equal((await db.doc("settings/ann").get()).data().voiceSkins[voiceId].status, "ready");
  assert.deepEqual((await bucket.getFiles({ prefix: at }))[0], []);
});

test("the voice reads on its reader's server, and what it makes counts in their library", async () => {
  const id = Object.keys((await db.doc("settings/ann").get()).data().voiceSkins)[0], voice = `voice:${id}`;
  const from = seen.length;
  const made = await narrate({ uid: "ann", articleId: "ann", level: "full", voice, name: "1" });
  assert.ok(seen.slice(from).every((s) => s.at.startsWith(HERS) && s.body.secret === SECRET));
  const article = (await db.doc("articles/ann").get()).data();
  assert.equal(article.ttsFiles[made.key].verified, true);
  assert.equal(article.bytes, 1000 + article.ttsFiles[made.key].sizeBytes);

  trailing = "https://ann--bitsin-dots-synth.modal.run/later";
  await narrate({ uid: "ann", articleId: "ann", level: "full", voice, name: "2", force: true });
  assert.equal((await db.doc("articles/ann").get()).data().bytes, article.bytes);
  trailing = "https://elsewhere.example/later";
  await assert.rejects(narrate({ uid: "ann", articleId: "ann", level: "full", voice, name: "3", force: true }), /another address/);
  trailing = null;

  await db.doc("settings/bob").set({ voiceSkins: { [id]: { id, displayName: "Taken", provider: "selfhosted", baseModel: "dots_tts", modelPath: "/vol/a", status: "ready" } } });
  await assert.rejects(narrate({ uid: "bob", articleId: "bob", level: "full", voice, name: "4" }), /server of your own/);
});

test("a key to save pages with is shown once, and an archive is an Apps Script", async () => {
  const { key } = await call("updateSettings", "ann", { saving: "new" });
  assert.match(key, /^bitsin_[\w-]{43}$/);
  assert.ok(!JSON.stringify((await db.doc("keys/ann").get()).data()).includes(key));
  assert.equal((await call("getSettings", "ann", {})).saving, "own");
  await call("updateSettings", "ann", { saving: "" });
  assert.equal((await call("getSettings", "ann", {})).saving, "");
  await assert.rejects(call("updateSettings", "ann", { archive: { address: "https://evil.example/exec", secret: SECRET } }), /Apps Script/);
  await call("updateSettings", "ann", { archive: { address: `https://script.google.com/macros/s/${"A".repeat(40)}/exec`, secret: SECRET } });
  assert.equal((await call("getSettings", "ann", {})).archive, "own");
});

test("the folder set up with the site is told to its owner alone", async () => {
  assert.equal((await call("getSettings", "owner", {})).watched, "the-site-folder");
  assert.equal((await call("getSettings", "bob", {})).watched, "");
  await db.doc("settings/bob").set({ driveFolderId: "bobs" }, { merge: true });
  assert.equal((await call("getSettings", "bob", {})).watched, "bobs");
});
