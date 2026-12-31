const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { standIn } = require("./stand-in");

Object.assign(process.env, { OWNER_UID: "owner", OPENROUTER_SEAL: "a".repeat(64), BLOOMWINNOW_KEY: "bw_test" });
const { openPass, whoAsks } = require("../lib/who");
const { chatCompletion, imageGeneration, promptOf } = require("../lib/openrouter");
const { ask, askText, NoAnswer } = require("../lib/bloomwinnow");
const { openOwnKey, sealOwnKey } = require("../lib/ownKey");
const { pieces } = require("../lib/narration");

let reply = () => null;
let there;
before(async () => { there = await standIn((body, req) => reply(body, req)); });
after(() => there.close());

test("a pass made by the wikiware function opens here, once it is the same words and not too old", async () => {
  const { seal } = require("../../functions-visitor/wikiware/accounts")._test;
  const pass = seal({ provider: "openrouter", key: "sk-or-v1-made-up" }, "pass");
  const words = process.env.OPENROUTER_SEAL;
  assert.equal(openPass(pass, words), "sk-or-v1-made-up");
  assert.equal(openPass(pass, "b".repeat(64)), null);
  assert.equal(openPass(pass, words, Date.now() + 6 * 60_000), null);
  assert.equal(openPass(seal({ provider: "openrouter", key: "sk" }, "cookie"), words), null);
  assert.deepEqual(await whoAsks("anyone", { pass }), { uid: "anyone", on: "openrouter", key: "sk-or-v1-made-up" });
});

test("the site's own key is for the owner's questions", async () => {
  assert.deepEqual(await whoAsks("owner"), { uid: "owner", on: "bloomwinnow", key: "bw_test" });
  await assert.rejects(whoAsks("owner", { pass: "x".repeat(60) }), /run out/);
});

test("a person's own key opens for them and nobody else", () => {
  const sealed = sealOwnKey("someone", "bw_theirs", "words");
  assert.equal(openOwnKey("someone", sealed, "words"), "bw_theirs");
  for (const [uid, words] of [["another", "words"], ["someone", "other words"]]) assert.equal(openOwnKey(uid, sealed, words), null);
  assert.equal(openOwnKey("someone", "nonsense", "words"), null);
});

test("a question and a picture on the subscriptions name no money", async () => {
  const who = await whoAsks("owner");
  assert.equal(await chatCompletion(who, [{ role: "user", content: "Hello" }], { level: 1 }), "Answered.");
  const { data, mime } = await imageGeneration(who, "a violin");
  assert.equal(mime, "image/png");
  assert.equal(data.subarray(1, 4).toString(), "PNG");
  const [text, picture] = there.asks();
  assert.equal(text.auth, "Bearer bw_test");
  assert.deepEqual(text.body.need, { out: "text", level: 1 });
  assert.deepEqual(picture.body.need, { out: "image" });
  assert.equal(picture.body.first, "openai");
  for (const { body } of [text, picture]) assert.equal(body.spend, undefined);
});

test("an unfinished ask is read until it ends; an outage and a refusal are said", async () => {
  let reads = 0;
  reply = (body) => (body ? { status: 202, body: { status: "running", run_id: "c1/t1" } }
    : ++reads < 2 ? { body: { status: "running" } } : { body: { status: "done", answer: "At last." } });
  assert.equal(await askText("k", "slow", 3), "At last.");
  assert.equal(there.seen.at(-1).url, "/ask/c1/t1?wait=45");

  reply = () => ({ status: 503, body: { error: { code: "unavailable", reason: "allowance", message: "every plan is used up" } } });
  const before = there.seen.length;
  await assert.rejects(askText("k", "x", 3), (e) => e instanceof NoAnswer && /every plan is used up/.test(e.message));
  assert.equal(there.seen.length, before + 1);

  // The same name goes with each try, so a lost reply doesn't start a second run.
  let tries = 0;
  reply = () => (++tries === 1 ? { status: 502, body: {} } : null);
  await ask("k", { need: { out: "text" }, prompt: "y" });
  const [a, b] = there.asks().slice(-2);
  assert.equal(a.body.requestId, b.body.requestId);
  reply = () => null;
});

test("a conversation becomes one prompt", () => {
  assert.equal(promptOf([{ role: "user", content: "Hi" }]), "Hi");
  const long = promptOf([{ role: "system", content: "Be kind." }, { role: "user", content: "A" }, { role: "assistant", content: "B" }, { role: "user", content: "C" }]);
  assert.match(long, /^Be kind\.\n\n\[Request\]\nA\n\n\[Your earlier answer\]\nB\n\n\[Request\]\nC/);
});

test("pieces cover the text, in order, none too long", () => {
  const text = `${"One sentence here. ".repeat(500)}${"x".repeat(9000)} end`;
  const all = pieces(text);
  assert.ok(all.every((p) => p.text.length <= 4000 && text.slice(p.charStart, p.charEnd).trim() === p.text));
  assert.equal(all[0].charStart, 0);
  for (let i = 1; i < all.length; i++) assert.equal(all[i].charStart, all[i - 1].charEnd);
  assert.equal(all.at(-1).charEnd, text.length);
});
