/**
 * Saves a clean page as a PDF in the reader's own Google Drive, in the folder that bitsin watches.
 *
 * Google makes the PDF: the page goes up as a Google Doc, is fetched back as a PDF and the Doc is deleted. So every script has its letters,
 * nothing of it is computed at bitsin's cost, and the reading of the PDF is the one bitsin does anyway for a watched folder.
 *
 * The permission asked for is `drive.file`: bitsin's page sees only what it made itself, and a folder that its reader picked for it.
 */
import { deleteApp, initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, GoogleAuthProvider, inMemoryPersistence, setPersistence, signInWithPopup } from "firebase/auth";
import { auth, firebaseConfig } from "../firebase";
import { DRIVE_ACCOUNT, fetchPicture, getSettings, setDriveFolder } from "../services/api";

const SCOPE = "https://www.googleapis.com/auth/drive.file";
const API = "https://www.googleapis.com/drive/v3/files", UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const DOC = "application/vnd.google-apps.document", FOLDER = "application/vnd.google-apps.folder";
const WIDEST = 624;   // what fits between the margins of a page, in CSS pixels

const UNPICKED = "Not saved: Google lets bitsin save to your folder only once you have picked it, the same one that bitsin watches. Try again, click it once and press Select.";

const OPENED = "If you opened it with a double click, press “Folders” above the list to get back.";

export class SaveError extends Error {}
class DriveError extends Error { constructor(readonly status: number, readonly reason: string) { super(`Drive ${status} ${reason}`); } }

// --- Permission ---

const TOKEN = "bitsin:drive";
interface Token { uid: string; token: string; until: number }

function kept(): string {
  try {
    const got = JSON.parse(sessionStorage.getItem(TOKEN) || "null") as Token | null;
    return got && got.uid === auth.currentUser?.uid && got.until > Date.now() ? got.token : "";
  } catch { return ""; }
}
export function forgetDrive(): void { try { sessionStorage.removeItem(TOKEN); } catch { /* no storage */ } }

/** Opens Google's window unless it was open within the hour, so call it straight from a click. Signs in to bitsin too when nobody is. */
export async function allow(): Promise<string> {
  const had = kept();
  if (had) return had;
  const provider = new GoogleAuthProvider();
  provider.addScope(SCOPE);
  const email = auth.currentUser?.email;
  if (email) provider.setCustomParameters({ login_hint: email });
  // Whoever is signed in stays so, also with a password: the window belongs to a second sign-in that is forgotten at once.
  const beside = auth.currentUser ? initializeApp(firebaseConfig, `drive-${Date.now()}`) : null;
  try {
    const at = beside ? getAuth(beside) : auth;
    if (beside && import.meta.env.VITE_EMULATORS) connectAuthEmulator(at, "http://127.0.0.1:9099", { disableWarnings: true });
    if (beside) void setPersistence(at, inMemoryPersistence);
    const got = await signInWithPopup(at, provider);
    if (email && got.user.email?.toLowerCase() !== email.toLowerCase()) throw new SaveError(`Pick the Google account that you use here: ${email}.`);
    const token = GoogleAuthProvider.credentialFromResult(got)?.accessToken;
    if (!token) throw new SaveError("Google gave no permission to save. Try again.");
    try { sessionStorage.setItem(TOKEN, JSON.stringify({ uid: auth.currentUser!.uid, token, until: Date.now() + 50 * 60_000 } satisfies Token)); } catch { /* asked again next time */ }
    return token;
  } catch (e) {
    if (e instanceof SaveError) throw e;
    const code = (e as { code?: string }).code || "";
    if (/popup-closed|cancelled-popup/.test(code)) throw new SaveError("Google’s window was closed before it was done.");
    if (/popup-blocked/.test(code)) throw new SaveError("Your browser stopped Google’s window. Allow this page to open windows, then try again.");
    throw new SaveError("Google could not be reached. Try again.");
  } finally { if (beside) void deleteApp(beside); }
}

// --- Drive ---

async function drive(token: string, url: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(url, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  if (res.ok) return res;
  const said = await res.json().catch(() => null) as { error?: { errors?: { reason?: string }[] } } | null;
  throw new DriveError(res.status, said?.error?.errors?.[0]?.reason || "");
}

async function put(token: string, about: object, file?: Blob): Promise<string> {
  const query = "supportsAllDrives=true&fields=id";
  const json = JSON.stringify(about);
  if (!file) return (await (await drive(token, `${API}?${query}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: json })).json()).id;
  const edge = `bitsin${crypto.randomUUID()}`;
  const body = new Blob([`--${edge}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${json}\r\n--${edge}\r\nContent-Type: ${file.type}\r\n\r\n`, file, `\r\n--${edge}--`]);
  return (await (await drive(token, `${UPLOAD}?uploadType=multipart&${query}`, { method: "POST", headers: { "Content-Type": `multipart/related; boundary=${edge}` }, body })).json()).id;
}

async function pdfOf(token: string, name: string, html: string): Promise<Blob> {
  const doc = await put(token, { name, mimeType: DOC }, new Blob([html], { type: "text/html" }));
  try {
    return await (await drive(token, `${API}/${doc}/export?mimeType=${encodeURIComponent("application/pdf")}`)).blob();
  } finally { await drive(token, `${API}/${doc}`, { method: "DELETE" }).catch((e) => console.warn("The Google Doc in between is still in Drive:", e)); }
}

/** A folder of bitsin's own making, shared with bitsin and watched from now on. One it made before is taken again. */
async function makeFolder(token: string): Promise<string> {
  const had = await (await drive(token, `${API}?fields=files(id)&q=${encodeURIComponent(`name='bitsin' and mimeType='${FOLDER}' and trashed=false and 'me' in owners`)}`)).json() as { files?: { id: string }[] };
  const id = had.files?.[0]?.id || await put(token, { name: "bitsin", mimeType: FOLDER });
  await drive(token, `${API}/${id}/permissions?sendNotificationEmail=false`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "user", role: "reader", emailAddress: DRIVE_ACCOUNT }),
  });
  await setDriveFolder(id);
  return id;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Has the reader confirm the folder that bitsin watches, if they made it themselves: only so may this page put a file into it. Google's
 * window shows that folder alone, and once is enough. After a window that was closed without it the next one shows all folders, by `name` if
 * there is one, in case Google didn't show it. Gives the id of what was picked, or nothing.
 */
let closed = false;
async function pick(token: string, folder: string, name: string): Promise<string> {
  const w = window as any;
  try {
    if (!w.gapi) await new Promise<void>((resolve, reject) => {
      const s = document.createElement("script");
      s.src = "https://apis.google.com/js/api.js";
      s.onload = () => resolve(); s.onerror = () => { s.remove(); reject(new Error("gapi")); };
      document.head.append(s);
    });
    await new Promise<void>((callback, onerror) => w.gapi.load("picker", { callback, onerror }));
  } catch { throw new SaveError("Google Drive could not be opened. Try again."); }
  const { picker } = w.google;
  const view = new picker.DocsView(picker.ViewId.FOLDERS).setIncludeFolders(true).setSelectFolderEnabled(true).setMimeTypes(FOLDER);
  if (!closed) view.setFileIds(folder); else if (name) view.setQuery(name);
  return new Promise((resolve) => {
    new picker.PickerBuilder().addView(view).setOAuthToken(token).setDeveloperKey(firebaseConfig.apiKey).setAppId(firebaseConfig.messagingSenderId)
      .setTitle("Click your folder once, then press Select").setMaxItems(1)
      .setCallback((got: any) => {
        if (got.action === picker.Action.PICKED) resolve(got.docs?.[0]?.id || "");
        else if (got.action === picker.Action.CANCEL || got.action === picker.Action.ERROR) resolve("");
      }).build().setVisible(true);
  });
}
/* eslint-enable */

// --- The page as Google reads it ---

/** A picture as a JPEG in the page itself: Google's converter leaves out the newer kinds, and many sites hand theirs to nobody else. */
async function jpeg(src: string, width: number): Promise<{ data: string; width: number } | null> {
  const blob = await fetch(src, { referrerPolicy: "no-referrer", credentials: "omit" }).then((r) => (r.ok ? r.blob() : Promise.reject())).catch(() => fetchPicture(src)).catch(() => null);
  if (!blob) return null;
  const at = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = at;
    await img.decode();
    const w = Math.min(img.naturalWidth || width, width), h = Math.round(w * (img.naturalHeight / (img.naturalWidth || w)) || w);
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h }), pen = canvas.getContext("2d")!;
    pen.fillStyle = "#fff"; pen.fillRect(0, 0, w, h); pen.drawImage(img, 0, 0, w, h);
    return { data: canvas.toDataURL("image/jpeg", 0.8), width: img.naturalWidth || w };
  } catch { return null; } finally { URL.revokeObjectURL(at); }
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** `page` is a copy of what is on the screen, with the reader's own cuts; it is changed. */
async function forGoogle(page: HTMLElement, title: string, width: number): Promise<string> {
  const waiting = [...page.querySelectorAll("img")];
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let img = waiting.shift(); img; img = waiting.shift()) {
      const got = await jpeg(img.src, width), shown = Number(img.getAttribute("width")) || got?.width || WIDEST;
      if (got) img.src = got.data;   // otherwise Google tries the address itself
      img.setAttribute("width", String(Math.min(shown, WIDEST)));
      img.removeAttribute("height");
    }
  }));
  for (const caption of page.querySelectorAll("figcaption")) {
    const p = document.createElement("p"), i = document.createElement("i");
    i.append(...caption.childNodes); p.append(i); caption.replaceWith(p);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${escape(title)}</title><style>p,ul,ol,blockquote,pre,table{margin:0 0 10pt}</style></head><body>${page.innerHTML}</body></html>`;
}

/**
 * Makes the PDF and puts it into the watched folder. `copy` gives a fresh copy of the page on the screen, `tell` hears what is going on.
 * Gives the address of the PDF.
 */
export async function save(token: string, { copy, title, url, tell }: { copy: () => HTMLElement; title: string; url: string; tell: (what: string) => void }): Promise<string> {
  try {
    tell("Making the PDF…");
    const name = title.replace(/[\\/\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 150) || "article";
    const settings = await getSettings();
    // The folder that bitsin has already. Only a reader without one gets a new one.
    const folder = settings.watched || settings.driveFolderId || await makeFolder(token);
    let pdf: Blob;
    try { pdf = await pdfOf(token, name, await forGoogle(copy(), title, copy().querySelectorAll("img").length > 15 ? 800 : 1200)); } catch (e) {
      // Google makes PDFs of up to 10 MB.
      if (!(e instanceof DriveError) || !(e.reason === "exportSizeLimitExceeded" || e.status === 413)) throw e;
      tell("Making the pictures smaller…");
      pdf = await pdfOf(token, name, await forGoogle(copy(), title, 500));
    }
    tell("Saving it to Google Drive…");
    const about = { name: `${name}.pdf`, parents: [folder], description: url };
    let id: string;
    try { id = await put(token, about, pdf); } catch (e) {
      if (!(e instanceof DriveError) || !(e.status === 404 || e.reason === "insufficientFilePermissions" || e.reason === "insufficientParentPermissions")) throw e;
      tell(`Show Google that bitsin may save to your folder: click it once, then press Select. ${OPENED}`);
      closed = await pick(token, folder, settings.driveFolderName) !== folder;
      if (closed) throw new SaveError(UNPICKED);
      tell("Saving it to Google Drive…");
      id = await put(token, about, pdf);
    }
    return `https://drive.google.com/file/d/${id}/view`;
  } catch (e) {
    if (e instanceof SaveError) throw e;
    if ((e as { code?: string }).code === "functions/failed-precondition") throw new SaveError((e as Error).message);
    if (!(e instanceof DriveError)) { console.error("Saving:", e); throw new SaveError(navigator.onLine ? "That did not work. Try again." : "You are offline, and this needs a connection."); }
    if (e.status === 401 || e.reason === "insufficientPermissions") { forgetDrive(); throw new SaveError("Google didn’t let bitsin save. Try again, and leave the tick for Google Drive on in its window."); }
    if (e.reason === "storageQuotaExceeded") throw new SaveError("Your Google Drive is full.");
    console.error("Saving to Drive:", e);
    throw new SaveError("Google Drive didn’t take it. Try again.");
  }
}
