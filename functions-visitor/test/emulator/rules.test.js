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
      set("ttsJobs/private", { uid: "own" }), set("settings/own", { apiKey: "secret" }), set("config/visitors", {}), set("wikiwarePrivate/gateway", { refresh: "r" }),
      set("visitors/guest", { articles: 1 }), set("visitors/guest/articles/a", { title: "G", lastReadAt: null, place: 0 }), set("visitors/guest/texts/a", { parts: ["x"] }), set("visitorTotals/all", {}),
    ]);
    const st = c.storage();
    for (const p of ["articles/private/hero.png", "articles/private/spine.json", "articles/private/images/1.png", "pdfs/private/a.pdf", "users/own/voice.wav"]) await s.uploadString(s.ref(st, p), "x");
  });
  own = env.authenticatedContext("own"); kin = env.authenticatedContext("kin"); guest = env.authenticatedContext("guest"); anyone = env.unauthenticatedContext();
});
test.after(() => env.cleanup());
const get = (c, p) => f.getDoc(f.doc(c.firestore(), p));
const mine = (c, uid) => f.getDocs(f.query(f.collection(c.firestore(), "articles"), f.where("userId", "==", uid)));

test("an article is its owner's, also from others on the allowlist", async () => {
  await ok(get(own, "articles/private")); await ok(mine(own, "own")); await ok(mine(kin, "kin"));
  for (const c of [kin, guest, anyone]) {
    await no(get(c, "articles/private")); await no(mine(c, "own")); await no(get(c, "articles/nobodys"));
    await no(f.getDocs(f.collection(c.firestore(), "articles")));
    await no(f.updateDoc(f.doc(c.firestore(), "articles/private"), { title: "x" })); await no(f.deleteDoc(f.doc(c.firestore(), "articles/private")));
    await no(get(c, "articles/private/ttsSync/full")); await no(get(c, "articles/private/ttsAudio/full")); await no(get(c, "ttsJobs/private"));
  }
  await ok(get(own, "articles/private/ttsSync/full")); await ok(get(own, "ttsJobs/private"));
  await ok(f.updateDoc(f.doc(own.firestore(), "articles/private"), { title: "y" }));
  await no(f.updateDoc(f.doc(own.firestore(), "articles/private"), { userId: "kin" }));
  await no(f.updateDoc(f.doc(kin.firestore(), "articles/shared"), { title: "x" }));
});

test("a shared article opens for everyone, and is never listed", async () => {
  for (const c of [kin, guest, anyone]) {
    await ok(get(c, "articles/shared")); await ok(get(c, "articles/shared/ttsSync/full"));
    await no(f.getDocs(f.query(f.collection(c.firestore(), "articles"), f.where("shared", "==", true))));
  }
});

test("a visitor can't come in by writing", async () => {
  const db = guest.firestore(), set = (p, d) => f.setDoc(f.doc(db, p), d);
  await no(set("allowedUsers/guest", {})); await no(set("articles/new", { userId: "guest" })); await no(set("settings/guest", {})); await no(set("ttsJobs/x", { uid: "guest" }));
  await no(set("visitors/guest", { articles: -100 })); await no(set("visitors/guest/articles/b", { title: "x" })); await no(set("visitors/guest/texts/a", { parts: [] })); await no(set("visitorTotals/all", { bytes: 0 })); await no(set("config/visitors", { closed: true }));
  await no(get(guest, "settings/own")); await no(get(guest, "allowedUsers/own")); await no(get(guest, "wikiwarePrivate/gateway")); await no(get(guest, "visitorTotals/all"));
});

test("a visitor reads their own library and changes only its reading marks", async () => {
  await ok(get(guest, "visitors/guest")); await ok(get(guest, "visitors/guest/texts/a")); await ok(f.getDocs(f.collection(guest.firestore(), "visitors/guest/articles")));
  const at = f.doc(guest.firestore(), "visitors/guest/articles/a");
  await ok(f.updateDoc(at, { lastReadAt: f.serverTimestamp(), place: 12 }));
  await no(f.updateDoc(at, { title: "x" })); await no(f.updateDoc(at, { place: "x".repeat(1000) })); await no(f.updateDoc(at, { place: 1, more: 1 })); await no(f.deleteDoc(at));
  for (const c of [own, kin, anyone]) { await no(get(c, "visitors/guest")); await no(get(c, "visitors/guest/articles/a")); await no(get(c, "visitors/guest/texts/a")); }
  await no(f.getDocs(f.collectionGroup(guest.firestore(), "texts")));
});

test("files: single pictures by address, PDFs for their owner, nothing from a visitor", async () => {
  const url = (c, p) => s.getDownloadURL(s.ref(c.storage(), p)), put = (c, p) => s.uploadString(s.ref(c.storage(), p), "x");
  await ok(url(anyone, "articles/private/hero.png")); await ok(url(anyone, "articles/private/images/1.png"));
  await no(url(anyone, "articles/private/spine.json")); await no(url(guest, "articles/private/spine.json")); await no(s.listAll(s.ref(guest.storage(), "articles/private")));
  await ok(url(own, "pdfs/private/a.pdf")); for (const c of [kin, guest, anyone]) await no(url(c, "pdfs/private/a.pdf"));
  await ok(url(own, "users/own/voice.wav")); await no(url(kin, "users/own/voice.wav"));
  await no(put(guest, "users/guest/x")); await no(put(guest, "articles/private/hero.png")); await no(put(guest, "x")); await no(put(own, "articles/private/hero.png"));
});
