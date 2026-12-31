const test = require("node:test");
const assert = require("node:assert/strict");
const { admin, google, made, call } = require("./setup");
const free = require("../../wikiware/free");
const accounts = require("../../wikiware/accounts");
const library = require("../../library");

const db = admin.firestore();
const PARA = "The first paragraph of an article with enough words in it to be kept and asked about.";
let asked = [], answer = () => "An answer.";
free.asker = () => async (prompt, read) => { asked.push(["free", prompt]); const text = answer(prompt); return { text, value: read(text) }; };
const openPass = accounts.openPass;
accounts.openPass = (pass) => (pass === "good" ? { provider: "openrouter", key: "k" } : openPass(pass));
accounts.asker = (held) => async (prompt, read) => { asked.push([held.provider, prompt]); const text = answer(prompt); return { text, value: read(text), cost: 0.002 }; };
test.beforeEach(() => { asked = []; answer = () => "An answer."; });
const doc = async (id) => (await db.doc(`articles/${id}`).get()).data();
const files = async (prefix) => (await admin.storage().bucket().getFiles({ prefix }))[0].map((f) => f.name);

test("only a person with a confirmed address comes in", async () => {
  assert.equal((await call(null, { do: "leave" })).status, 401);
  assert.equal((await call({ token: "junk" }, { do: "leave" })).status, 401);
  assert.equal((await call(await made("made-up"), { do: "add", kind: "text", text: PARA })).status, 403);
  const a = await google("ann0");
  assert.equal((await call(a, { do: "constructor" })).status, 404);
  assert.equal((await call(a, { do: "leave" }, { method: "GET" })).status, 405);
});

test("text is added, asked about and removed", async () => {
  const a = await google("ann");
  const { id, status, unread } = await call(a, { do: "add", kind: "text", text: `${PARA}\n\n<script>alert(1)</script>\n\n- one\n\n- two` });
  assert.deepEqual([status, unread], [200, false]);
  const TITLE = "The first paragraph of an article with enough words in it to be kept and asked…";
  let kept = await doc(id);
  assert.deepEqual([kept.title, kept.userId, kept.guest, kept.unlabelled], [TITLE, a.uid, true, true]);
  assert.equal(kept.fullText, `${PARA}\n\n<script>alert(1)</script>\n\none\n\ntwo`);
  assert.equal(kept.fullHtml, `<h1>${TITLE}</h1>\n<p>${PARA}</p>\n<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>\n<ul>\n<li>one</li>\n<li>two</li>\n</ul>`);

  answer = () => '{"title":"T & <U>","headline":"H","tags":["x"]}';
  assert.equal((await call(a, { do: "label", id })).headline, "H");
  kept = await doc(id);
  assert.deepEqual([kept.title, kept.drudgeTitle, kept.tags, kept.unlabelled], ["T & <U>", "H", ["x"], undefined]);
  assert.match(kept.fullHtml, /^<h1>T &amp; &lt;U&gt;<\/h1>\n<p>The first/);

  answer = () => "Shorter.";
  assert.equal((await call(a, { do: "shorten", id, level: "tldr" })).text, "Shorter.");
  asked = [];
  assert.equal((await call(a, { do: "shorten", id, level: "tldr" })).text, "Shorter.");
  assert.equal(asked.length, 0, "a kept one is not asked for again");
  assert.equal((await call(a, { do: "shorten", id, level: "toString" })).status, 400);
  assert.equal((await call(a, { do: "extend", id, direction: "after" })).status, 200);
  assert.deepEqual((await doc(id)).extrapolations, { before: [], after: ["Shorter."] });

  assert.equal((await call(a, { do: "chat", id, messages: [{ role: "user", content: "Why?" }] })).text, "Shorter.");
  assert.match(asked.at(-1)[1], /The first paragraph[\s\S]*User: Why\?/);
  assert.equal((await call(a, { do: "chat", id, messages: [] })).status, 400);

  assert.equal((await call(a, { do: "remove", id })).status, 200);
  assert.equal(await doc(id), undefined);
});

test("nobody reaches another person's article", async () => {
  const a = await google("ann2"), b = await google("bob2");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  for (const what of [{ do: "label" }, { do: "shorten", level: "half" }, { do: "extend", direction: "before" }, { do: "chat", messages: [{ role: "user", content: "?" }] }, { do: "remove" }]) {
    assert.equal((await call(b, { ...what, id })).status, 404, what.do);
  }
  assert.equal((await call(b, { do: "chat", id: `../${a.uid}/articles/${id}`, messages: [{ role: "user", content: "?" }] })).status, 404);
  assert.equal(asked.length, 0);
});

test("a person's own account pays when it comes along, and a run-out one says so", async () => {
  const a = await google("ann3");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  const got = await call(a, { do: "extend", id, direction: "before", pass: "good" });
  assert.deepEqual([got.status, got.cost, asked[0][0]], [200, 0.002, "openrouter"]);
  const out = await call(a, { do: "extend", id, direction: "before", pass: "stale" });
  assert.deepEqual([out.status, out.account], [401, "signin"]);
});

test("Continue with onebrowser: the question goes to the browser and its answer comes back", async () => {
  const a = await google("ann4");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  const first = await call(a, { do: "extend", id, direction: "before", plans: { answers: [], by: "", kept: {} } });
  assert.equal(first.status, 200);
  assert.match(first.ask, /The first paragraph/);
  assert.equal(asked.length, 0);
  const second = await call(a, { do: "extend", id, direction: "before", plans: { answers: ["What came before."], by: "Claude", kept: first.kept } });
  assert.equal(second.text, "What came before.", JSON.stringify(second));
});

test("used-up free AI says so kindly", async () => {
  const a = await google("ann5");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  let last;
  for (let i = 0; i < 40; i += 1) {
    last = await call(a, { do: "chat", id, messages: [{ role: "user", content: "?" }] }, { address: `198.51.100.${i}` });
    if (last.status !== 200) break;
  }
  assert.ok([429, 503].includes(last.status));
  assert.equal(asked.length, 12, "twelve a minute");
});

test("the limits of a library hold, and not for the house", async () => {
  const a = await google("ann6"), one = { text: "x".repeat(100), title: "T" };   // 236 bytes as it is kept
  const small = { ...library.LIMITS, articles: 2, bytes: 600 };
  await library.save(a.uid, one, small);
  await assert.rejects(library.save(a.uid, { ...one, text: "x".repeat(400) }, small), /full/);
  await library.save(a.uid, one, small);
  await assert.rejects(library.save(a.uid, one, small), /2 articles/);
  await assert.rejects(library.save(a.uid, { ...one, text: "x".repeat(500 * 1024) }), /longer than one article/);
  await assert.rejects(library.save((await google("cat6")).uid, one, { ...small, everybody: 10 }), /no more room/);
  await db.doc(`allowedUsers/${a.uid}`).set({});
  assert.equal((await doc(await library.save(a.uid, one, small))).guest, undefined);
  assert.equal((await call(a, { do: "leave" })).status, 409);
});

test("a PDF is kept to be read; what is no PDF is refused", async () => {
  const a = await google("ann8");
  const pdf = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../../test_arxiv.pdf"));
  const { id, status, error, unread } = await call(a, { do: "add", kind: "pdf", pdf: pdf.toString("base64"), name: "../a/pa#per.PDF" });
  assert.deepEqual([status, unread], [200, true], error);
  const kept = await doc(id);
  assert.deepEqual([kept.status, kept.title, kept.driveFileName, kept.bytes, kept.guest], ["processing", ".. a pa per", ".. a pa per.pdf", pdf.length, true]);
  assert.deepEqual(await files(`pdfs/${id}/`), [`pdfs/${id}/.. a pa per.pdf`]);
  assert.equal((await call(a, { do: "add", kind: "pdf", pdf: Buffer.from("hello").toString("base64") })).status, 400);
  assert.match((await call(a, { do: "add", kind: "link", url: "http://127.0.0.1/" })).error, /public web pages/);
  assert.equal((await call(a, { do: "remove", id })).status, 200);
  assert.deepEqual(await files(`pdfs/${id}/`), []);
});

test("a picture for a page that is being saved needs a signed-in person and a public address", async () => {
  assert.equal((await call(null, { do: "picture", url: "https://example.com/a.png" })).status, 401);
  const got = await call(await google("pictures"), { do: "picture", url: "http://127.0.0.1/a.png" });
  assert.equal(got.status, 400);
  assert.match(got.error, /could not be fetched/);
});

test("an article from Drive that its reader deletes doesn't come back", async () => {
  const a = await google("ann10");
  await db.doc("articles/fromdrive10").set({ userId: a.uid, driveFileId: "file10" });
  await db.doc("articles/fromdrive10/ttsSync/full").set({});
  assert.equal((await call(a, { do: "remove", id: "fromdrive10" })).status, 200);
  const left = (await db.doc(`syncFailures/${a.uid}_file10`).get()).data();
  assert.deepEqual([left.uid, left.fileId, left.count], [a.uid, "file10", 99]);
  assert.equal((await db.doc("articles/fromdrive10/ttsSync/full").get()).exists, false);
});

test("leaving deletes everything and the account, and nothing of anybody else's", async () => {
  const a = await google("ann9"), b = await google("bob9");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA }), other = await call(b, { do: "add", kind: "text", text: PARA });
  const own = ["settings", "keys", "grants", "driveSeen"].map((at) => `${at}/${a.uid}`).concat(`meter/${new Date().toISOString().slice(0, 7)}_${a.uid}`);
  await db.doc("meter/recordings").set({ held: [a, b].map(({ uid }) => ({ uid, bytes: 1, until: 9e15 })) });
  for (const p of own) await db.doc(p).set({ x: 1 });
  await db.doc("ttsJobs/any").set({ uid: a.uid });
  assert.equal((await call(a, { do: "leave" })).status, 200);
  for (const p of [`articles/${id}`, ...own, "ttsJobs/any"]) assert.equal((await db.doc(p).get()).exists, false, p);
  assert.deepEqual((await db.doc("meter/recordings").get()).data().held.map((h) => h.uid), [b.uid]);
  await assert.rejects(admin.auth().getUser(a.uid));
  assert.ok(await doc(other.id));
});
