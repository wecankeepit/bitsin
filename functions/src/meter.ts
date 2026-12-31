/**
 * What other people's work may cost the house. Their AI runs on their own accounts, but the functions run here, so the seconds are
 * counted, together and for each person, and stop at a limit until the next month (UTC). functions-python/people.py counts into the
 * same documents.
 *
 *   meter/{yyyy-mm}         { seconds }   everybody but the house
 *   meter/{yyyy-mm}_{uid}   { seconds }   one person
 *   config/visitors         { monthlySeconds }   the limit, changed without a deploy
 */
import { HttpsError } from "firebase-functions/v2/https";
import * as admin from "firebase-admin";
import { ofTheHouse } from "./auth";

/** One processor and 2 GB cost about $0.029 for a thousand seconds: this is at most $1.75, and nothing in a month in which the projects
 * on the same bill leave enough of Google's free allowance. */
export const MONTH = 60_000;
const ONE_PERSON = 1 / 4;
/** What the library of anybody but the house may hold, and all of them together. functions-visitor/library.js and people.py hold the same. */
const BYTES = 1024 ** 3, EVERYBODY = 10 * 1024 ** 3;

/** Refuses when a recording doesn't fit into this person's library any more. */
export async function roomFor(uid: string, bytes: number): Promise<void> {
  const articles = admin.firestore().collection("articles");
  const kept = async (q: FirebaseFirestore.Query) => (await q.aggregate({ bytes: admin.firestore.AggregateField.sum("bytes") }).get()).data().bytes;
  const [mine, all] = await Promise.all([kept(articles.where("userId", "==", uid)), kept(articles.where("guest", "==", true))]);
  if (mine + bytes > BYTES) throw new HttpsError("resource-exhausted", "Your library is full. Delete some long articles to make room.");
  if (all + bytes > EVERYBODY) throw new HttpsError("resource-exhausted", "bitsin has no more room for new recordings right now. What you have stays.");
}

const month = () => new Date().toISOString().slice(0, 7);

export async function metered<T>(uid: string, work: () => Promise<T>): Promise<T> {
  if (await ofTheHouse(uid)) return work();
  const db = admin.firestore();
  const all = db.doc(`meter/${month()}`), mine = db.doc(`meter/${month()}_${uid}`);
  const [a, m, config] = await db.getAll(all, mine, db.doc("config/visitors"));
  const most = Number(config.data()?.monthlySeconds ?? MONTH);
  if ((a.data()?.seconds ?? 0) >= most) throw new HttpsError("resource-exhausted", "bitsin has no more computing time for this month. It goes on when the next one begins.");
  if ((m.data()?.seconds ?? 0) >= most * ONE_PERSON) throw new HttpsError("resource-exhausted", "You have used your share of bitsin's computing time for this month. It goes on when the next one begins.");
  const begun = Date.now();
  try {
    return await work();
  } finally {
    const seconds = admin.firestore.FieldValue.increment(Math.ceil((Date.now() - begun) / 1000));
    await Promise.all([all, mine].map((ref) => ref.set({ seconds }, { merge: true }))).catch((err) => console.error("meter:", err));
  }
}
