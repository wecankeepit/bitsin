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
const total = async () => (await db.doc("visitorTotals/all").get()).data() || { articles: 0, bytes: 0 };

test("only a person with a confirmed address comes in", async () => {
  assert.equal((await call(null, { do: "leave" })).status, 401);
  assert.equal((await call({ token: "junk" }, { do: "leave" })).status, 401);
  assert.equal((await call(await made("made-up"), { do: "add", kind: "text", text: PARA })).status, 403);
  const a = await google("ann0");
  assert.equal((await call(a, { do: "constructor" })).status, 404);
  assert.equal((await call(a, { do: "leave" }, { method: "GET" })).status, 405);
});

test("text is added, asked about, tidied and removed, and the count comes back to where it was", async () => {
  const a = await google("ann"), before = await total();
  const { id, status } = await call(a, { do: "add", kind: "text", text: `${PARA}\n\n${PARA}` });
  assert.equal(status, 200);
  const head = (await db.doc(`visitors/${a.uid}/articles/${id}`).get()).data();
  assert.equal(head.title, "The first paragraph of an article with enough words in it to be kept and asked…");
  assert.equal(head.words, 34);

  answer = () => '{"title":"T","headline":"H","tags":["x"]}';
  assert.equal((await call(a, { do: "label", id })).headline, "H");
  assert.equal((await db.doc(`visitors/${a.uid}/articles/${id}`).get()).data().title, "T");

  answer = () => "Shorter.";
  assert.equal((await call(a, { do: "shorten", id, level: "tldr" })).text, "Shorter.");
  asked = [];
  assert.equal((await call(a, { do: "shorten", id, level: "tldr" })).text, "Shorter.");
  assert.equal(asked.length, 0, "a kept one is not asked for again");
  assert.equal((await call(a, { do: "shorten", id, level: "toString" })).status, 400);
  assert.equal((await call(a, { do: "extend", id, direction: "after" })).status, 200);

  assert.equal((await call(a, { do: "chat", id, messages: [{ role: "user", content: "Why?" }] })).text, "Shorter.");
  assert.match(asked.at(-1)[1], /The first paragraph[\s\S]*User: Why\?/);
  assert.equal((await call(a, { do: "chat", id, messages: [] })).status, 400);

  answer = () => "Other words entirely.";
  const refused = await call(a, { do: "tidy", id, part: 0 });
  assert.equal(refused.status, 503);
  answer = () => `## ${PARA}\n\n${PARA}`;
  assert.equal((await call(a, { do: "tidy", id, part: 0 })).status, 200);
  const kept = (await db.doc(`visitors/${a.uid}/texts/${id}`).get()).data();
  assert.deepEqual([kept.parts[0].slice(0, 3), kept.tidied], ["## ", [0]]);

  assert.equal((await call(a, { do: "remove", id })).status, 200);
  const after = await total();
  assert.deepEqual([after.articles, after.bytes], [before.articles || 0, before.bytes || 0]);
});

test("nobody reaches another person's article", async () => {
  const a = await google("ann2"), b = await google("bob2");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  for (const what of [{ do: "label" }, { do: "shorten", level: "half" }, { do: "extend", direction: "before" }, { do: "chat", messages: [{ role: "user", content: "?" }] }, { do: "tidy", part: 0 }, { do: "remove" }]) {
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

test("the limits of a library hold", async () => {
  const a = await google("ann6"), one = { parts: ["x".repeat(100)], title: "T", kind: "text" };
  const small = { ...library.LIMITS, articles: 2, bytes: 250 };
  await library.save(a.uid, one, small);
  await assert.rejects(library.save(a.uid, { ...one, parts: ["x".repeat(200)] }, small), /full/);
  await library.save(a.uid, one, small);
  await assert.rejects(library.save(a.uid, one, small), /2 articles/);
  await assert.rejects(library.save(a.uid, { ...one, parts: ["x".repeat(500 * 1024)] }), /longer than one article/);
  await assert.rejects(library.save((await google("cat6")).uid, one, { ...small, everybody: 10 }), /no more room/);
});

test("two at once can't pass the limit together", async () => {
  const a = await google("ann7"), one = { parts: ["x"], title: "T", kind: "text" };
  const got = await Promise.allSettled([1, 2, 3, 4].map(() => library.save(a.uid, one, { ...library.LIMITS, articles: 2 })));
  assert.equal(got.filter((g) => g.status === "fulfilled").length, 2);
});

test("a PDF is read and only its text is kept", async () => {
  const a = await google("ann8");
  const pdf = require("node:fs").readFileSync(require("node:path").join(__dirname, "../../../test_arxiv.pdf"));
  const { id, status, error } = await call(a, { do: "add", kind: "pdf", pdf: pdf.toString("base64"), name: "paper.pdf" });
  assert.equal(status, 200, error);
  assert.match((await db.doc(`visitors/${a.uid}/articles/${id}`).get()).data().title, /Scaling Agent Systems/);
  assert.equal((await call(a, { do: "add", kind: "pdf", pdf: Buffer.from("hello").toString("base64") })).status, 400);
  assert.match((await call(a, { do: "add", kind: "pdf", pdf: Buffer.from("%PDF-1.7 broken").toString("base64") })).error, /couldn’t be read/);
  assert.match((await call(a, { do: "add", kind: "link", url: "http://127.0.0.1/" })).error, /public web pages/);
});

test("leaving deletes everything and the account", async () => {
  const a = await google("ann9");
  const { id } = await call(a, { do: "add", kind: "text", text: PARA });
  const before = await total();
  assert.equal((await call(a, { do: "leave" })).status, 200);
  assert.equal((await db.doc(`visitors/${a.uid}`).get()).exists, false);
  assert.equal((await db.doc(`visitors/${a.uid}/texts/${id}`).get()).exists, false);
  await assert.rejects(admin.auth().getUser(a.uid));
  assert.equal((await total()).articles, before.articles - 1);
});
