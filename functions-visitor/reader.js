/**
 * reader.js: what everybody can do with their library without an AI account of their own, as one address. POST { do, … } with their
 * Google sign-in as a bearer token. The functions in ../functions do the questions for whoever has one.
 *
 *   add      { kind: 'link', url } | { kind: 'text', text, title? } | { kind: 'pdf', pdf: base64, name }
 *              → { id, unread }          an unread one is a PDF: the page has it read by `reprocess_article`
 *   picture  { url }                     → { type, data: base64 }     for a page that its reader saves as a PDF (frontend/src/clip)
 *   tidy     { page }                    → { keep: [[from, to]] }     which pieces of such a page are the article
 *   label    { id }                      a title, a headline and tags                       → { title, headline, tags }
 *   shorten  { id, level }               → { text }
 *   extend   { id, direction }           → { text }
 *   chat     { id, level?, messages }    → { text }
 *   remove   { id }
 *   leave    {}                          deletes the library and the account
 *
 * The questions among them (tidy to chat) run on free models, or on the AI account whose `pass` or `plans` comes along, as in wikiware/site.js.
 * There is no third way: this codebase has no key of the owner's to fall back to.
 */
const admin = require("firebase-admin");
const accounts = require("./wikiware/accounts");
const free = require("./wikiware/free");
const limits = require("./wikiware/limits");
const { viaBrowser } = require("./wikiware/plans");
const asks = require("./asks");
const library = require("./library");
const text = require("./text");
const { fetchPage, fetchPicture } = require("./page");
const { site: SITE, secrets } = require("./wikiware.settings");

const { say } = library;
const MOST_PDF = 20 * 1024 * 1024;
const ADDS_A_DAY = 40, PICTURES_A_DAY = 300;
const USED_UP = "Today’s free AI is used up. It comes back at midnight UTC, or you can use your own AI, free or paid.";

const gatewayDoc = () => admin.firestore().doc("wikiwarePrivate/gateway");
const signIn = free.member({ store: { load: async () => (await gatewayDoc().get()).data()?.refresh, save: (refresh) => gatewayDoc().set({ refresh }) } });

/** `config/visitors` { closed: true } stops everything but reading and deleting, without a deploy. */
let door = { at: 0, closed: false };
async function open() {
  if (Date.now() - door.at > 60_000) door = { at: Date.now(), closed: (await admin.firestore().doc("config/visitors").get()).data()?.closed === true };
  return !door.closed;
}

async function whoIs(req) {
  const token = /^Bearer (.+)$/.exec(req.headers.authorization || "")?.[1];
  const who = token && await admin.auth().verifyIdToken(token).catch(() => null);
  if (!who) throw say("Sign in first.", 401);
  // Anyone can make up an email address; a verified one costs something to have.
  if (!who.email_verified) throw say("This account’s email address isn’t confirmed. Sign in with Google instead.", 403);
  return who.uid;
}

/** Asks one thing on whatever pays for it. Gives what `read` makes of the answer, or { ask, kept } for the browser to take to the gateway's window. */
async function question({ prompt, read }, { body, uid, address, started }) {
  const held = accounts.openPass(body.pass);
  if (body.pass && !held) throw Object.assign(say("Your sign-in has run out. Sign in again.", 401), { account: "signin" });
  const over = held ? null : viaBrowser(body.plans), own = held || over;
  if (!limits.burstRateLimit(own ? `own:${uid}` : uid, own ? 40 : 12)) throw say("Too many requests. Try again in a minute.", 429);
  // By person and by address, so that neither a second account nor a second place starts the day again. The site's own share is asked last.
  if (!own && !(await limits.checkDailyIpLimit(`reader:${uid}`) && await limits.checkDailyIpLimit(address) && await limits.checkGlobalDailyCap())) throw say(USED_UP, 503);

  const deadline = started + 240_000;
  const ask = over || (held ? accounts.asker(held, { deadline })
    : free.asker({ signIn, deadline, first: free.CAREFUL, zone: typeof body.zone === "string" ? body.zone.slice(0, 60) : "", log: (line) => console.log("[reader] model", JSON.stringify(line)) }));
  const work = async () => {
    const got = await ask(prompt, read);
    let value = got.value;
    if (value === undefined) {
      try { value = read(got.text); } catch { throw say("The answer that came couldn’t be used. Try again.", 502); }
    }
    return { value, cost: held ? got.cost : null };
  };
  try {
    return over ? await over.carry(work) : await work();
  } catch (error) {
    if (error.say) throw error;
    console.warn("[reader] no answer:", error.message, error.detail || "");
    if (error instanceof free.UsedUp) throw say(USED_UP, 503);
    if (error.account) throw Object.assign(say(error.message, 502), held ? { account: error.account } : {});
    throw say(own ? "No answer came. Try again." : "Free AI can’t answer right now. Try again later, or use your own AI, free or paid.", 503);
  }
}
const waits = (got) => typeof got.ask === "string";

async function fetched(body) {
  if (body.kind === "text") return { title: text.oneLine(body.title).slice(0, 300), text: text.fromPaste(typeof body.text === "string" ? body.text.slice(0, 2_000_000) : "") };
  if (body.kind === "pdf") return { ...pdf(Buffer.from(typeof body.pdf === "string" ? body.pdf : "", "base64")), name: text.oneLine(body.name) };
  if (body.kind === "link") {
    const page = await fetchPage(String(body.url || "").trim().slice(0, 2000));
    if (page.type === "pdf") return { ...pdf(page.body), name: decoded(new URL(page.url).pathname.split("/").pop()), sourceUrl: page.url };
    if (page.type === "text") return { text: text.fromPaste(page.body), sourceUrl: page.url };
    const got = text.fromHtml(page.body, page.url);
    if (!got || text.wordsIn(got.text).length < 40) throw say("bitsin found no article on that page. Some pages only show their text to a signed-in reader: save the page as a PDF and add that, or paste its text.");
    return got;
  }
  throw say("Add a link, a PDF or some text.");
}
const decoded = (name) => { try { return decodeURIComponent(name); } catch { return name; } };
function pdf(bytes) {
  if (bytes.length > MOST_PDF) throw say("That PDF is over 20 MB, which is the most.");
  if (bytes.subarray(0, 1024).indexOf("%PDF-") < 0) throw say("That file isn’t a PDF.");
  return { bytes };
}

const DO = {
  async add({ body, uid }) {
    if (!limits.burstRateLimit(`add:${uid}`, 10)) throw say("Too many at once. Try again in a minute.", 429);
    if (!await limits.checkDailyIpLimit(`add:${uid}`, ADDS_A_DAY)) throw say(`${ADDS_A_DAY} new articles a day is the most. Come back tomorrow.`, 429);
    const got = await fetched(body);
    if (got.bytes) return { id: await library.savePdf(uid, got), unread: true };
    if (!got.text.trim()) throw say("There is no text to keep yet.");
    return { id: await library.save(uid, got), unread: false };
  },
  async picture({ body, uid }) {
    if (!limits.burstRateLimit(`picture:${uid}`, 60) || !await limits.checkDailyIpLimit(`picture:${uid}`, PICTURES_A_DAY)) throw say("Too many pictures. Try again later.", 429);
    const { type, body: bytes } = await fetchPicture(String(body.url || "").slice(0, 4000));
    return { type, data: bytes.toString("base64") };
  },
  async tidy(at) {
    const page = typeof at.body.page === "string" ? at.body.page : "";
    if (!page.trim()) throw say("There is no page to look at.");
    if (page.length > asks.MOST_PAGE) throw say("This page is too long for the AI.");
    const got = await question(asks.tidy(page), at);
    return waits(got) ? got : { keep: got.value, cost: got.cost };
  },
  async label(at) {
    const { uid, body: { id } } = at, article = await library.open(uid, id);
    const got = await question(asks.label(article.title, article.fullText), at);
    if (waits(got)) return got;
    await library.rename(id, article, got.value);
    return { ...got.value, cost: got.cost };
  },
  async shorten(at) {
    const { uid, body: { id, level } } = at;
    if (!Object.hasOwn(asks.LEVELS, level)) throw say("No such length.");
    const article = await library.open(uid, id), whole = article.fullText;
    if (article.summaries?.[level]) return { text: article.summaries[level] };
    if (whole.length > (asks.MOST_FOR[level] || Infinity)) throw say("This article is too long to be shortened so little. Pick a shorter length.");
    const got = await question(asks.shorten(level, whole), at);
    if (waits(got)) return got;
    await library.keep(id, `summaries.${level}`, got.value);
    return { text: got.value, cost: got.cost };
  },
  async extend(at) {
    const { uid, body: { id, direction } } = at;
    if (!Object.hasOwn(asks.EXTEND, direction)) throw say("Before or after?");
    const article = await library.open(uid, id);
    const got = await question(asks.extend(direction, article.fullText), at);
    if (waits(got)) return got;
    await library.keep(id, `extrapolations.${direction}`, got.value);
    return { text: got.value, cost: got.cost };
  },
  async chat(at) {
    const { uid, body: { id, level, messages } } = at;
    const talk = (Array.isArray(messages) ? messages : []).slice(-12).filter((m) => m && typeof m.content === "string" && m.content.trim())
      .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content.slice(0, 6000) }));
    if (talk[talk.length - 1]?.role !== "user") throw say("Ask something first.");
    const article = await library.open(uid, id);
    const got = await question(asks.chat(talk, (Object.hasOwn(asks.LEVELS, level) && article.summaries?.[level]) || article.fullText), at);
    return waits(got) ? got : { text: got.value, cost: got.cost };
  },
  async remove({ uid, body: { id } }) { await library.remove(uid, id); return {}; },
  async leave({ uid }) { await library.leave(uid); return {}; },
};
const ALWAYS = ["remove", "leave"];

async function handler(req, res) {
  const started = Date.now(), body = req.body && typeof req.body === "object" ? req.body : {};
  res.set("Cache-Control", "private, no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only." });
  try {
    if (typeof body.do !== "string" || !Object.hasOwn(DO, body.do)) throw say("No such thing here.", 404);
    const address = limits.addressOf(req);
    if (!limits.burstRateLimit(`reader:${address}`, 90)) throw say("Too many requests. Try again in a minute.", 429);
    const uid = await whoIs(req);
    if (!ALWAYS.includes(body.do) && !await open()) throw say("bitsin isn’t taking new articles or questions right now. Your library is still here.", 503);
    return res.json(await DO[body.do]({ body, uid, address, started }));
  } catch (error) {
    if (error.say) return res.status(error.status || 400).json({ error: error.message, ...(error.account ? { account: error.account } : {}) });
    console.error("[reader]", error);
    return res.status(500).json({ error: "That did not work. Try again." });
  }
}

const options = {
  region: "us-central1", cors: [...SITE.origins, /^http:\/\/localhost(:\d+)?$/], invoker: "public",
  timeoutSeconds: 300, memory: "1GiB", maxInstances: 4, concurrency: 8,
  secrets,   // the sealing words of the prompt box: the only secret here
};

module.exports = { handler, options };
