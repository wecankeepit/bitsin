import { useState, type FormEvent } from "react";
import { updateUserSettings, type UserSettingsResponse } from "../services/api";
import { Problem } from "./ui";

/** What a reader can bring of their own beyond an AI account: a voice server, a key to save pages with, and a Drive archive. */

const CODE = "https://github.com/wecankeepit/bitsin/blob/main";
const SAVE_AT = `https://us-central1-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net/ingest_external`;

const small = { fontSize: "0.65rem", marginBottom: "0.5rem" };
const muted = "text-(--color-muted) dark:text-(--color-dark-muted)";
const border = "border-(--color-border) dark:border-(--color-dark-border)";
const field = { width: "100%", padding: "0.4rem 0.5rem", fontSize: "0.75rem", borderWidth: 1, borderStyle: "solid", borderRadius: "0.25rem", background: "transparent" };
const sample = { ...field, fontSize: "0.65rem", overflowX: "auto" as const, maxWidth: "100%" };
const button = { padding: "0.35rem 0.7rem", fontSize: "0.7rem", border: "1px solid currentColor", borderRadius: "0.25rem", cursor: "pointer" };
const press = "hover:opacity-80 transition-opacity disabled:opacity-50";

type Change = Parameters<typeof updateUserSettings>[0];

/** Sends one change and keeps what went wrong with it. `onChange` reads the settings again. */
function useChange(onChange: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const send = async (change: Change) => {
    setBusy(true);
    setProblem("");
    try {
      const got = await updateUserSettings(change);
      await onChange();
      return got;
    } catch (err) {
      setProblem(err instanceof Error ? err.message : "That did not work. Try again.");
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { busy, problem, send };
}

interface Props { settings: UserSettingsResponse; onChange: () => Promise<void> }

export function VoiceServer({ settings, onChange }: Props) {
  const { busy, problem, send } = useChange(onChange);
  const [addresses, setAddresses] = useState("");
  const [secret, setSecret] = useState("");
  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (await send({ server: { addresses, secret } })) { setAddresses(""); setSecret(""); }
  };
  return (
    <div style={{ marginTop: "1rem", paddingTop: "0.75rem", borderTopWidth: 1, borderTopStyle: "dashed" }} className={border}>
      <div style={{ fontSize: "0.7rem", fontWeight: 600, marginBottom: "0.25rem" }}>Your own voice server</div>
      {settings.server === "own" ? (
        <>
          <div className={muted} style={small}>
            Your server at Modal {[settings.trains && "trains your voices", settings.timings && "lights up each word as it is read"].filter(Boolean).join(" and ") || "reads your voices"}.
          </div>
          <button type="button" onClick={() => void send({ server: null })} disabled={busy} style={button} className={press}>Take it out</button>
        </>
      ) : (
        <details>
          <summary className={muted} style={{ ...small, cursor: "pointer" }}>
            {settings.server === "site" ? "The one that came with the site is used. Bring another." : "It trains a voice from recordings, and lights up each word as it is read. Set one up."}
          </summary>
          <p className={muted} style={small}>
            It runs in an account of yours at Modal, which bills you by the second while it works.{" "}
            <a href={`${CODE}/tier3/SETUP.md`} target="_blank" rel="noopener noreferrer" className="underline">Set it up in four steps</a>, then paste
            here what it printed.
          </p>
          <form onSubmit={(e) => void save(e)} style={{ display: "grid", gap: "0.5rem" }}>
            <textarea
              rows={4} value={addresses} onChange={(e) => setAddresses(e.target.value)} aria-label="Addresses of your voice server"
              placeholder={"https://you--bitsin-align.modal.run\nhttps://you--bitsin-dots-synth.modal.run"} style={field} className={border}
            />
            <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} aria-label="Secret of your voice server" placeholder="Its secret" style={field} className={border} />
            <button type="submit" disabled={busy || !addresses.trim() || !secret.trim()} style={{ ...button, justifySelf: "start" }} className={press}>Save</button>
          </form>
        </details>
      )}
      {problem && <div style={{ marginTop: "0.5rem" }}><Problem>{problem}</Problem></div>}
    </div>
  );
}

export function SavingPages({ settings, onChange }: Props) {
  const { busy, problem, send } = useChange(onChange);
  const [key, setKey] = useState("");
  const [copied, setCopied] = useState("");
  const [address, setAddress] = useState("");
  const [secret, setSecret] = useState("");
  const make = async () => { const got = await send({ saving: "new" }); if (got?.key) setKey(got.key); };
  const copy = (what: string, name: string) => void navigator.clipboard.writeText(what).then(() => setCopied(`${name} copied.`), () => setCopied("Select it and copy it by hand."));
  const archive = async (e: FormEvent) => {
    e.preventDefault();
    if (await send({ archive: { address, secret } })) { setAddress(""); setSecret(""); }
  };
  if (settings.saving === "site") return <p className={muted} style={{ fontSize: "0.7rem" }}>Pages saved with the key that was set up with the site come into this library.</p>;
  return (
    <>
      <p className={muted} style={{ fontSize: "0.7rem", marginBottom: "0.5rem" }}>
        onebrowser on a computer of yours, or any other program, can put the page you are reading into this library. It needs a key,
        which opens nothing but that.
      </p>
      {key && (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr)", gap: "0.375rem", marginBottom: "0.625rem", fontSize: "0.7rem" }}>
          <div>This key is shown only now. Anybody who has it can add pages to your library.</div>
          <input readOnly value={key} aria-label="Your key for saving pages" onFocus={(e) => e.target.select()} style={field} className={`font-mono ${border}`} />
          <input readOnly value={SAVE_AT} aria-label="Address to save pages to" onFocus={(e) => e.target.select()} style={field} className={`font-mono ${border}`} />
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap" }}>
            <button type="button" onClick={() => copy(key, "Key")} style={button} className={press}>Copy the key</button>
            <button type="button" onClick={() => copy(SAVE_AT, "Address")} style={button} className={press}>Copy the address</button>
            <span role="status">{copied}</span>
          </div>
          <details>
            <summary className={muted} style={{ cursor: "pointer" }}>How onebrowser takes it</summary>
            <p style={{ margin: "0.375rem 0" }}>These two lines go into its <code>.env</code> file:</p>
            <pre style={sample} className={border}>{`BITSIN_URL=${SAVE_AT}\nBITSIN_KEY=${key}`}</pre>
            <p style={{ margin: "0.375rem 0" }}>And this into its settings file, with the login you use at Tailscale, which is offered the button:</p>
            <pre style={sample} className={border}>{"bitsin:\n  url: env:BITSIN_URL\n  secret: env:BITSIN_KEY\n  readers: [you@example.com]"}</pre>
            <p style={{ marginTop: "0.375rem" }}>Everything that onebrowser saves then comes into this library, whoever presses the button.</p>
          </details>
        </div>
      )}
      <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
        <button type="button" onClick={() => void make()} disabled={busy} style={button} className={press}>{settings.saving ? "Make a new key" : "Make a key"}</button>
        {settings.saving === "own" && <button type="button" onClick={() => { setKey(""); void send({ saving: "" }); }} disabled={busy} style={button} className={press}>Delete the key</button>}
      </div>
      {settings.saving === "own" && !key && <div className={muted} style={{ ...small, margin: "0.375rem 0 0" }}>You have a key. A new one takes its place.</div>}
      {(settings.saving === "own" || settings.archive) && (
        <div style={{ marginTop: "0.75rem", paddingTop: "0.75rem", borderTopWidth: 1, borderTopStyle: "dashed" }} className={border}>
          <div style={{ fontSize: "0.7rem", fontWeight: 600, marginBottom: "0.25rem" }}>A copy in your Google Drive</div>
          {settings.archive ? (
            <button type="button" onClick={() => void send({ archive: null })} disabled={busy} style={button} className={press}>Stop making copies</button>
          ) : (
            <details>
              <summary className={muted} style={{ ...small, cursor: "pointer" }}>A small script in your Google account can keep the PDF of each saved page.</summary>
              <p className={muted} style={small}>
                Paste <a href={`${CODE}/scripts/drive-archive.gs`} target="_blank" rel="noopener noreferrer" className="underline">this script</a> into
                a new project at <a href="https://script.google.com" target="_blank" rel="noopener noreferrer" className="underline">script.google.com</a> and
                put your folder’s id into it. Make up a secret and save it there as the script property ARCHIVE_SECRET. Deploy it as a web app that runs as
                you and that anyone can reach, then paste its address and the secret here.
              </p>
              <form onSubmit={(e) => void archive(e)} style={{ display: "grid", gap: "0.5rem" }}>
                <input type="text" value={address} onChange={(e) => setAddress(e.target.value)} aria-label="Address of your script" placeholder="https://script.google.com/macros/s/…/exec" style={field} className={border} />
                <input type="password" autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} aria-label="Secret of your script" placeholder="Its secret" style={field} className={border} />
                <button type="submit" disabled={busy || !address.trim() || !secret.trim()} style={{ ...button, justifySelf: "start" }} className={press}>Save</button>
              </form>
            </details>
          )}
        </div>
      )}
      {problem && <div style={{ marginTop: "0.5rem" }}><Problem>{problem}</Problem></div>}
    </>
  );
}
