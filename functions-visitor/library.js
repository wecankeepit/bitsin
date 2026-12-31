/**
 * library.js: a reader's articles, as the free part of bitsin (reader.js) adds, changes and deletes them.
 *
 * Everybody's articles are in one collection, `articles`, each with the id of its reader in `userId`, in the shape that
 * functions-python/main.py writes. `open` is the only way to one here, and it gives nobody an article of somebody else's.
 * Files stand beside it: `pdfs/{id}/` the PDF it came from, `articles/{id}/` pictures and recordings.
 */
const admin = require("firebase-admin");

/* For anybody but the house. functions-python/people.py holds the same numbers. */
const LIMITS = { articles: 1000, bytes: 1024 ** 3, everybody: 10 * 1024 ** 3 };
/* A Firestore document holds 1 MiB. The text stands in it twice, as words and as a page, and what is made of it goes with it. */
const ONE = 300 * 1024;
const MADE_CHARS = 60_000;

const say = (words, status = 400) => Object.assign(new Error(words), { say: true, status });
const db = () => admin.firestore();
const now = () => admin.firestore.FieldValue.serverTimestamp();
const articles = () => db().collection("articles");
const ofTheHouse = async (uid) => (await db().collection("allowedUsers").doc(uid).get()).exists;

const escape = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const words = (block) => block.replace(/^(## |- |> )/, "");
const blocksOf = (text) => text.split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);

/** A name for what came without one, until a model gives a better one. */
function firstWords(text) {
  const t = words(blocksOf(text)[0] || "").replace(/\s+/g, " ");
  return t.length <= 80 ? t : `${t.slice(0, 80).replace(/\s+\S*$/, "")}…`;
}
const heading = (title) => `<h1>${escape(title)}</h1>`;

/** Blocks of text (text.js) as a page. Everything in it is escaped, so nothing a stranger wrote runs in a browser. */
function pageOf(title, text) {
  const out = [heading(title)];
  let list = false;
  for (const [i, block] of blocksOf(text).entries()) {
    const entry = block.startsWith("- ");
    if (entry !== list) { out.push(entry ? "<ul>" : "</ul>"); list = entry; }
    const inner = escape(words(block)).replace(/\n/g, "<br>");
    if (!i && words(block) === title) continue;
    out.push(entry ? `<li>${inner}</li>` : block.startsWith("## ") ? `<h2>${inner}</h2>` : block.startsWith("> ") ? `<blockquote><p>${inner}</p></blockquote>` : `<p>${inner}</p>`);
  }
  if (list) out.push("</ul>");
  return out.join("\n");
}

/** What marks an article of anybody but the house, whose library has a limit. Throws when there is no room. */
async function room(uid, bytes, limits) {
  if (await ofTheHouse(uid)) return {};
  const { AggregateField } = admin.firestore;
  const kept = async (query) => (await query.aggregate({ n: AggregateField.count(), bytes: AggregateField.sum("bytes") }).get()).data();
  const [mine, all] = await Promise.all([kept(articles().where("userId", "==", uid)), kept(articles().where("guest", "==", true))]);
  if (mine.n >= limits.articles) throw say(`Your library is full: ${limits.articles} articles is the most. Delete some to make room.`, 409);
  if (mine.bytes + bytes > limits.bytes) throw say("Your library is full. Delete some long articles to make room.", 409);
  if (all.bytes + bytes > limits.everybody) throw say("bitsin has no more room for new articles right now. What you have stays.", 503);
  return { guest: true, bytes };
}

const fresh = (uid, { title, sourceUrl = "", publishedAt = null }) => ({
  title: title.slice(0, 300), drudgeTitle: "", sourceUrl: sourceUrl.slice(0, 2000), driveUrl: null, tags: [], imageUrl: null,
  createdAt: now(), uploadedAt: now(), publishedAt, lastReadAt: null, summaries: {}, extrapolations: { before: [], after: [] }, ttsLastPosition: {},
  driveFileId: "", driveFileName: "", userId: uid, addedBy: "hand", spineReady: false, earsStatus: "unavailable",
});

async function save(uid, { text, title, sourceUrl, publishedAt }, limits = LIMITS) {
  if (Buffer.byteLength(text) > ONE) throw say("That is longer than one article can be here: about 50,000 words is the most. A single chapter works.");
  const named = title || firstWords(text), fullHtml = pageOf(named, text), fullText = blocksOf(text).map(words).join("\n\n");
  const mark = await room(uid, Buffer.byteLength(fullHtml) * 2, limits);
  const { id } = await articles().add({
    ...fresh(uid, { title: named, sourceUrl, publishedAt }), ...mark, fullText, fullHtml,
    pdfWordCount: (fullText.match(/\S+/g) || []).length, pipeline: "text", status: "ready", processedAt: now(), unlabelled: true,
  });
  return id;
}

/** A PDF goes in unread. `reprocess_article` reads it, as it reads the ones from Drive; the page asks for that next. */
async function savePdf(uid, { bytes, name, sourceUrl }, limits = LIMITS) {
  const file = `${name.replace(/\.pdf$/i, "").replace(/[\\/\u0000-\u001f#?%*[\]]/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) || "article"}.pdf`;
  const mark = await room(uid, bytes.length, limits), ref = articles().doc();
  await admin.storage().bucket().file(`pdfs/${ref.id}/${file}`).save(bytes, { contentType: "application/pdf", resumable: false });
  await ref.set({ ...fresh(uid, { title: file.slice(0, -4), sourceUrl }), ...mark, driveFileName: file, fullText: "", fullHtml: "", status: "processing" });
  return ref.id;
}

/** An article from when visitors had a library of their own shape, as one of these (scripts/move-visitors.mjs). */
function moved(uid, head, { parts, summaries = {}, before = [], after = [] }) {
  const text = parts.join("\n\n"), fullHtml = pageOf(head.title, text), fullText = blocksOf(text).map(words).join("\n\n");
  return {
    ...fresh(uid, head), guest: true, bytes: Buffer.byteLength(fullHtml) * 2, fullText, fullHtml,
    drudgeTitle: head.headline || "", tags: head.tags || [], createdAt: head.createdAt, uploadedAt: head.createdAt, lastReadAt: head.lastReadAt || null,
    summaries, extrapolations: { before, after }, pdfWordCount: head.words || 0, pipeline: "text", status: "ready", processedAt: head.createdAt,
    ...(head.headline ? {} : { unlabelled: true }),
  };
}

async function open(uid, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{10,60}$/.test(id)) throw say("Article not found.", 404);
  const article = (await articles().doc(id).get()).data();
  if (!article || article.userId !== uid) throw say("Article not found.", 404);
  return article;
}

const rename = (id, article, { title, headline, tags }) => articles().doc(id).update({
  title, drudgeTitle: headline, tags, unlabelled: admin.firestore.FieldValue.delete(),
  ...(article.addedBy === "hand" && article.fullHtml.startsWith(heading(article.title)) ? { fullHtml: heading(title) + article.fullHtml.slice(heading(article.title).length) } : {}),
});

/** Keeps what a model made. When the document has no room left, the reader still has it on the page. */
async function keep(id, field, text) {
  if (text.length > MADE_CHARS) return;
  const value = field.startsWith("extrapolations.") ? admin.firestore.FieldValue.arrayUnion(text) : text;
  await articles().doc(id).update({ [field]: value }).catch((error) => console.warn("[reader] not kept:", error.code || error.message));
}

async function remove(uid, id) {
  const { driveFileId } = await open(uid, id);
  // The sync leaves a file alone that was given up, so it doesn't bring back what its reader deleted (functions-python/main.py).
  if (driveFileId) await db().collection("syncFailures").doc(`${uid}_${driveFileId}`).set({ uid, fileId: driveFileId, count: 99, lastError: "deleted by its reader" });
  await db().recursiveDelete(articles().doc(id));
  await db().collection("ttsJobs").doc(id).delete();
  const files = admin.storage().bucket();
  await Promise.all([`articles/${id}/`, `pdfs/${id}/`].map((prefix) => files.deleteFiles({ prefix, force: true })));
}

/** Everything about a person, and their account here. */
async function leave(uid) {
  if (await ofTheHouse(uid)) throw say("This account runs the site, so it can’t be deleted here.", 409);
  for (const { id } of (await articles().where("userId", "==", uid).select().get()).docs) await remove(uid, id);
  for (const name of ["ttsJobs", "syncFailures"]) for (const { ref } of (await db().collection(name).where("uid", "==", uid).get()).docs) await ref.delete();
  for (const name of ["settings", "keys", "grants", "driveSeen", "visitors"]) await db().recursiveDelete(db().collection(name).doc(uid));
  // The month's seconds under this name (functions/src/meter.ts); older months are looked for too. What everybody used together stays counted.
  const months = Array.from({ length: 13 }, (_, n) => { const d = new Date(); return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - n)).toISOString().slice(0, 7); });
  for (const month of months) await db().doc(`meter/${month}_${uid}`).delete();
  await db().runTransaction(async (t) => {
    const ref = db().doc("meter/recordings"), held = (await t.get(ref)).data()?.held;
    if (held?.some((h) => h.uid === uid)) t.update(ref, { held: held.filter((h) => h.uid !== uid) });
  });
  for (const at of ["users", "training"]) await admin.storage().bucket().deleteFiles({ prefix: `${at}/${uid}/`, force: true });
  await admin.auth().deleteUser(uid);
}

module.exports = { LIMITS, ONE, moved, save, savePdf, open, rename, keep, remove, leave, pageOf, say };
