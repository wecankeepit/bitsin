/**
 * library.js: a visitor's own library, under their own id and apart from the owner's `articles`.
 *
 *   visitors/{uid}                  how much they keep: { articles, bytes }
 *   visitors/{uid}/articles/{id}    what the list shows: title, tags, where it came from, reading marks
 *   visitors/{uid}/texts/{id}       the words, in parts, and what was made of them
 *   visitorTotals/all               how much everybody keeps together
 *
 * Only text is kept, never the PDF: enough to read, and next to nothing to store. The browser reads its own part
 * directly (firestore.rules) and changes only reading marks there.
 */
const admin = require("firebase-admin");

const LIMITS = {
  articles: 200,                 // for one person
  bytes: 20 * 1024 * 1024,       // for one person
  one: 400 * 1024,               // for one article: a Firestore document holds 1 MiB, and what is made of the text goes with it
  everybody: 4 * 1024 ** 3,      // for everybody: under a dollar a month
};
const MADE_CHARS = 60_000;

const say = (words, status = 400) => Object.assign(new Error(words), { say: true, status });
const db = () => admin.firestore();
const now = () => admin.firestore.FieldValue.serverTimestamp();
const add = (n) => admin.firestore.FieldValue.increment(n);
const person = (uid) => db().collection("visitors").doc(uid);
const listed = (uid, id) => person(uid).collection("articles").doc(id);
const words = (uid, id) => person(uid).collection("texts").doc(id);
const totals = () => db().collection("visitorTotals").doc("all");
const bytesOf = (parts) => Buffer.byteLength(parts.join("\n\n"));
const preview = (parts) => (parts.find((p) => p) || "").replace(/^(## |- |> )/gm, "").replace(/\s+/g, " ").slice(0, 300);

/** A name for what came without one, until a model or the reader's own page gives a better one. */
const firstWords = (parts) => { const t = preview(parts); return t.length <= 80 ? t : `${t.slice(0, 80).replace(/\s+\S*$/, "")}…`; };

async function save(uid, { parts, title, sourceUrl = "", kind, publishedAt = null }, limits = LIMITS) {
  const bytes = bytesOf(parts), text = parts.join(" ");
  if (bytes > limits.one) throw say("That is longer than one article can be here: about 65,000 words is the most. A single chapter works.");
  const id = db().collection("visitors").doc().id;
  await db().runTransaction(async (t) => {
    const [mine, all] = await Promise.all([t.get(person(uid)), t.get(totals())]);
    const { articles = 0, bytes: kept = 0 } = mine.data() || {};
    if (articles >= limits.articles) throw say(`Your library is full: ${limits.articles} articles is the most. Delete some to make room.`, 409);
    if (kept + bytes > limits.bytes) throw say("Your library is full. Delete some long articles to make room.", 409);
    if ((all.data()?.bytes || 0) + bytes > limits.everybody) throw say("bitsin has no more room for new articles right now. What you have stays.", 503);
    t.set(person(uid), { articles: add(1), bytes: add(bytes), lastAt: now(), ...(mine.exists ? {} : { since: now() }) }, { merge: true });
    t.set(totals(), { articles: add(1), bytes: add(bytes) }, { merge: true });
    t.set(listed(uid, id), {
      title: (title || firstWords(parts)).slice(0, 300), headline: "", tags: [], kind, sourceUrl: sourceUrl.slice(0, 2000), preview: preview(parts),
      words: (text.match(/\S+/g) || []).length, bytes, createdAt: now(), publishedAt, lastReadAt: null, place: 0,
    });
    t.set(words(uid, id), { parts, tidied: [], summaries: {}, before: [], after: [] });
  });
  return id;
}

async function open(uid, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(id)) throw say("Article not found.", 404);
  const [head, body] = await Promise.all([listed(uid, id).get(), words(uid, id).get()]);
  if (!head.exists || !body.exists) throw say("Article not found.", 404);
  return { ...head.data(), ...body.data() };
}

const rename = (uid, id, { title, headline, tags }) => listed(uid, id).update({ title, headline, tags });

/** Keeps what a model made. When the document has no room left, the visitor still has it on the page. */
async function keep(uid, id, field, text) {
  if (text.length > MADE_CHARS) return;
  const value = field === "before" || field === "after" ? admin.firestore.FieldValue.arrayUnion(text) : text;
  await words(uid, id).update({ [field]: value }).catch((error) => console.warn("[reader] not kept:", error.code || error.message));
}

/** One part, tidied. `was` guards against two windows tidying the same one. */
const replacePart = (uid, id, at, was, text) => db().runTransaction(async (t) => {
  const snap = await t.get(words(uid, id)), { parts, tidied } = snap.data() || {};
  if (!parts || parts[at] !== was) return false;
  const next = parts.map((p, i) => (i === at ? text : p)), more = bytesOf(next) - bytesOf(parts);
  t.update(words(uid, id), { parts: next, tidied: [...new Set([...tidied, at])] });
  t.update(listed(uid, id), { bytes: add(more), ...(at ? {} : { preview: preview(next) }) });
  t.update(person(uid), { bytes: add(more) });
  t.set(totals(), { bytes: add(more) }, { merge: true });
  return true;
});

const remove = (uid, id) => db().runTransaction(async (t) => {
  const head = await t.get(listed(uid, id));
  if (!head.exists) return;
  const { bytes = 0 } = head.data();
  t.delete(listed(uid, id));
  t.delete(words(uid, id));
  t.update(person(uid), { articles: add(-1), bytes: add(-bytes) });
  t.set(totals(), { articles: add(-1), bytes: add(-bytes) }, { merge: true });
});

/** Everything about a person, and their account here. */
async function leave(uid) {
  for (const { id } of await person(uid).collection("articles").listDocuments()) await remove(uid, id);
  await db().recursiveDelete(person(uid));
  await admin.auth().deleteUser(uid);
}

module.exports = { LIMITS, save, open, rename, keep, replacePart, remove, leave, say };
