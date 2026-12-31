// Moves the libraries from when visitors had pages of their own (visitors/{uid}/articles and texts) into `articles`, where everybody's
// are now. Prints how many, never what. An article keeps its id, so running it again moves nothing twice.
//   node scripts/move-visitors.mjs            counts
//   node scripts/move-visitors.mjs --apply    moves; the old ones stay until
//   node scripts/move-visitors.mjs --forget   deletes those that are in `articles`
// Needs functions-visitor/node_modules, and a sign-in to Google Cloud (`gcloud auth print-access-token`) or the emulators.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(new URL("../functions-visitor/index.js", import.meta.url));
const admin = require("firebase-admin");
const [apply, forget] = ["--apply", "--forget"].map((a) => process.argv.includes(a));
const token = () => execFileSync("gcloud", ["auth", "print-access-token"], { encoding: "utf8" }).trim();
admin.initializeApp({
  projectId: process.env.GCLOUD_PROJECT || "bitsin",
  ...(process.env.FIRESTORE_EMULATOR_HOST ? {} : { credential: { getAccessToken: async () => ({ access_token: token(), expires_in: 1800 }) } }),
});
const { moved } = require("./library");
const db = admin.firestore();
const count = { people: 0, articles: 0, already: 0, moved: 0, forgotten: 0, broken: 0 };

for (const person of await db.collection("visitors").listDocuments()) {
  count.people += 1;
  for (const head of (await person.collection("articles").get()).docs) {
    count.articles += 1;
    const to = db.collection("articles").doc(head.id), there = (await to.get()).exists;
    if (there) count.already += 1;
    if (apply && !there) {
      const body = (await person.collection("texts").doc(head.id).get()).data();
      if (!body?.parts) { count.broken += 1; continue; }
      await to.create(moved(person.id, head.data(), body));
      count.moved += 1;
    }
    if (forget && there) {
      await person.collection("texts").doc(head.id).delete();
      await head.ref.delete();
      count.forgotten += 1;
    }
  }
}
console.log(JSON.stringify(count));
