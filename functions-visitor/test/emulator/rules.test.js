const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { initializeTestEnvironment, assertSucceeds: ok, assertFails: no } = require("@firebase/rules-unit-testing");
const f = require("firebase/firestore");
const s = require("firebase/storage");

const file = (name) => fs.readFileSync(path.join(__dirname, "../../..", name), "utf8");
let env, own, kin, guest, anyone;

test.before(async () => {
  env = await initializeTestEnvironment({ projectId: "demo-bitsin", firestore: { rules: file("firestore.rules") }, storage: { rules: file("storage.rules") } });
  await env.withSecurityRulesDisabled(async (c) => {
    const db = c.firestore(), set = (p, d) => f.setDoc(f.doc(db, p), d);
    await Promise.all([
      set("allowedUsers/own", {}), set("allowedUsers/kin", {}),
      set("articles/private", { userId: "own", title: "P" }), set("articles/shared", { userId: "own", shared: true }), set("articles/kins", { userId: "kin" }), set("articles/nobodys", { title: "old" }),
      set("articles/private/ttsSync/full", {}), set("articles/shared/ttsSync/full", {}), set("articles/private/ttsAudio/full", {}),
      set("ttsJobs/private", { uid: "own" }), set("settings/own", { apiKey: "secret" }), set("config/visitors", {}), set("wikiwarePrivate/gateway", { refresh: "r" }), set("keys/guest", {}), set("meter/2026-12", {}), set("syncFailures/f", { uid: "guest" }),
      set("articles/guests", { userId: "guest", title: "G" }), set("settings/guest", { narrator: "" }),
    ]);
    const st = c.storage();
    for (const p of ["articles/private/hero.png", "articles/private/spine.json", "articles/private/images/1.png", "pdfs/private/a.pdf", "pdfs/guests/a.pdf", "users/own/voice.wav"]) await s.uploadString(s.ref(st, p), "x");
  });
  own = env.authenticatedContext("own"); kin = env.authenticatedContext("kin"); guest = env.authenticatedContext("guest"); anyone = env.unauthenticatedContext();
});
test.after(() => env.cleanup());
const get = (c, p) => f.getDoc(f.doc(c.firestore(), p));
const mine = (c, uid) => f.getDocs(f.query(f.collection(c.firestore(), "articles"), f.where("userId", "==", uid)));

test("an article is its owner's, also from others of the house", async () => {
  await ok(get(own, "articles/private")); await ok(mine(own, "own")); await ok(mine(kin, "kin"));
  for (const c of [kin, guest, anyone]) {
    await no(get(c, "articles/private")); await no(mine(c, "own")); await no(get(c, "articles/nobodys"));
    await no(f.getDocs(f.collection(c.firestore(), "articles")));
    await no(f.updateDoc(f.doc(c.firestore(), "articles/private"), { title: "x" })); await no(f.deleteDoc(f.doc(c.firestore(), "articles/private")));
    await no(get(c, "articles/private/ttsSync/full")); await no(get(c, "ttsJobs/private"));
  }
  await ok(get(own, "articles/private/ttsSync/full")); await ok(get(own, "ttsJobs/private"));
  await no(f.updateDoc(f.doc(own.firestore(), "articles/private"), { userId: "kin" }));
  await no(f.updateDoc(f.doc(kin.firestore(), "articles/shared"), { title: "x" }));
});

test("a shared article opens for everyone, and is never listed", async () => {
  for (const c of [kin, guest, anyone]) {
    await ok(get(c, "articles/shared")); await ok(get(c, "articles/shared/ttsSync/full"));
    await no(f.getDocs(f.query(f.collection(c.firestore(), "articles"), f.where("shared", "==", true))));
  }
});

test("the browser changes reading marks and nothing else, for everybody alike", async () => {
  for (const [c, id] of [[own, "private"], [guest, "guests"]]) {
    const at = f.doc(c.firestore(), `articles/${id}`);
    await ok(f.updateDoc(at, { lastReadAt: f.serverTimestamp() })); await ok(f.updateDoc(at, { shared: true })); await ok(f.updateDoc(at, { shared: false }));
    await ok(f.updateDoc(at, { "ttsPositions.full.x": { pos: 1, at: 2 }, "ttsLastPosition.full": 1, activeFullVoice: "voice:a" }));
    for (const what of [{ title: "x" }, { fullHtml: "<script>" }, { userId: "kin" }, { shared: "yes" }, { lastReadAt: "x" }, { guest: false }, { bytes: 0 }, { "ttsFiles.a.audioUrl": "x" }]) await no(f.updateDoc(at, what));
    await no(f.deleteDoc(at));
  }
});

test("nobody writes or reads the site's own records", async () => {
  const db = guest.firestore(), set = (p, d) => f.setDoc(f.doc(db, p), d);
  await ok(get(guest, "settings/guest")); await no(get(guest, "settings/own"));
  for (const p of ["allowedUsers/guest", "articles/new", "settings/guest", "ttsJobs/x", "keys/guest", "meter/2026-12", "config/visitors", "syncFailures/f"]) await no(set(p, { uid: "guest", userId: "guest" }));
  for (const p of ["allowedUsers/guest", "keys/guest", "meter/2026-12", "wikiwarePrivate/gateway", "syncFailures/f"]) await no(get(guest, p));
});

test("files: single pictures by address, PDFs for whoever they belong to, nothing from a browser", async () => {
  const url = (c, p) => s.getDownloadURL(s.ref(c.storage(), p)), put = (c, p) => s.uploadString(s.ref(c.storage(), p), "x");
  await ok(url(anyone, "articles/private/hero.png")); await ok(url(anyone, "articles/private/images/1.png"));
  await no(url(anyone, "articles/private/spine.json")); await no(url(guest, "articles/private/spine.json")); await no(s.listAll(s.ref(guest.storage(), "articles/private")));
  await ok(url(own, "pdfs/private/a.pdf")); await ok(url(guest, "pdfs/guests/a.pdf")); for (const c of [kin, guest, anyone]) await no(url(c, "pdfs/private/a.pdf"));
  for (const c of [own, kin]) await no(url(c, "users/own/voice.wav"));
  await no(put(guest, "users/guest/x")); await no(put(guest, "training/guest/vs_x/0")); await no(put(guest, "articles/private/hero.png")); await no(put(guest, "x")); await no(put(own, "articles/private/hero.png"));
});
