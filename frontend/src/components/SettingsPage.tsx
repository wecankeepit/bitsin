import { useState, useEffect, useCallback } from "react";
import { Link, useNavigate } from "react-router-dom";
import type { User } from "firebase/auth";
import { useAccount } from "../box";
import {
  DRIVE_ACCOUNT,
  getSettings,
  updateUserSettings,
  setDriveFolder,
  signOutHere,
  leaveBitsin,
  type UserSettingsResponse,
  listVoices,
  addVoice,
  createFinetuneVoice,
  deleteVoiceSkin,
  renameVoiceSkin,
  type OfferedVoice,
  type VoiceSkin,
  type FinetuneBaseModel,
} from "../services/api";
import { clearAllCaches, fmtBytes } from "../services/cache";
import {
  ensurePersistentStorage,
  getStorageEstimate,
  getPins,
  type StorageEstimate,
} from "../services/offline";

import ConfirmModal from "./ConfirmModal";
import { SavingPages, VoiceServer } from "./OwnServices";
import { Problem } from "./ui";


interface Props {
  user: User;
}

/** Clones kept at DeepInfra can't be read through Bloomwinnow. */
const readable = (v: VoiceSkin) => v.status === "ready" && v.provider !== "deepinfra";

export default function SettingsPage({ user }: Props) {
  const navigate = useNavigate();
  const account = useAccount();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const [settings, setSettings] = useState<UserSettingsResponse | null>(null);
  const [folder, setFolder] = useState("");
  const [folderProblem, setFolderProblem] = useState("");
  const [ownKey, setOwnKey] = useState("");
  const [keyProblem, setKeyProblem] = useState("");
  const [leaving, setLeaving] = useState<"" | "signOut" | "leave">("");
  const [leaveProblem, setLeaveProblem] = useState("");
  const [narrator, setNarrator] = useState("");
  const [offered, setOffered] = useState<OfferedVoice[]>([]);
  const [offerProblem, setOfferProblem] = useState("");

  const [voiceSkins, setVoiceSkins] = useState<Record<string, VoiceSkin>>({});
  const [voiceName, setVoiceName] = useState("");
  const [fishId, setFishId] = useState("");
  const [voiceFiles, setVoiceFiles] = useState<File[]>([]);
  const [consentSpeaker, setConsentSpeaker] = useState(false);
  const [consentRights, setConsentRights] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [finetuneModels, setFinetuneModels] = useState<FinetuneBaseModel[]>(["dots_tts"]);

  // --- On-device storage -------------------------------------------------
  const [storage, setStorage] = useState<StorageEstimate | null>(null);
  const [pinCount, setPinCount] = useState(0);
  const [pinBytes, setPinBytes] = useState(0);
  const [storageBusy, setStorageBusy] = useState(false);

  const refreshStorage = useCallback(async () => {
    setStorage(await getStorageEstimate());
    const pins = await getPins();
    setPinCount(pins.length);
    setPinBytes(pins.reduce((sum, p) => sum + (p.bytes || 0), 0));
  }, []);

  useEffect(() => {
    refreshStorage();
  }, [refreshStorage]);

  const handlePersist = async () => {
    setStorageBusy(true);
    try {
      const ok = await ensurePersistentStorage();
      setStatus(ok
        ? "Storage is now persistent — the browser won't silently evict pinned articles."
        : "The browser declined persistent storage. Installing bitsin to the home screen usually flips this.");
      await refreshStorage();
    } finally {
      setStorageBusy(false);
    }
  };

  const handleClearPinned = async () => {
    if (!window.confirm("Delete every article, audio blob and set of timings stored on this device? Nothing in the cloud is touched.")) return;
    setStorageBusy(true);
    try {
      await clearAllCaches();
      setStatus("Cleared all on-device copies.");
      await refreshStorage();
    } catch (err) {
      setStatus(`Clear failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setStorageBusy(false);
    }
  };

  // Escape hatch: a bad service-worker deploy can otherwise brick the app for
  // everyone, with no way out from inside the app itself.
  const handleResetServiceWorker = async () => {
    if (!window.confirm("Unregister the offline service worker and clear its caches, then reload? Pinned articles and audio are kept.")) return;
    setStorageBusy(true);
    try {
      if ("serviceWorker" in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map((r) => r.unregister()));
      }
      if ("caches" in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
      window.location.reload();
    } catch (err) {
      setStatus(`Reset failed: ${err instanceof Error ? err.message : String(err)}`);
      setStorageBusy(false);
    }
  };

  const loadSettings = useCallback(async () => {
    try {
      const s = await getSettings();
      setSettings(s);
      setNarrator(s.narrator);
      setVoiceSkins(s.voiceSkins || {});
    } catch (err) {
      console.error("Failed to load settings:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
    listVoices().then(setOffered).catch((err) => setOfferProblem(err instanceof Error ? err.message : "Bloomwinnow didn't answer."));
  }, [loadSettings]);

  const handleSaveDriveFolder = async (folder: string) => {
    setSaving(true);
    setFolderProblem("");
    try {
      const { folderId, name, found } = await setDriveFolder(folder);
      setSettings((s) => s && { ...s, driveFolderId: folderId, driveFolderName: name, driveProblem: "" });
      setFolder("");
      setStatus(folderId
        ? `“${name}” is watched from now on. ${found ? `It holds ${found} PDF${found === 1 ? "" : "s"}, which come in a few at a time.` : "It holds no PDFs yet."}`
        : "The folder isn’t watched any more.");
    } catch (err) {
      setFolderProblem(err instanceof Error ? err.message : "That did not work. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const handleKey = async (bloomwinnowKey: string) => {
    setSaving(true);
    setKeyProblem("");
    try {
      await updateUserSettings({ bloomwinnowKey });
      setOwnKey("");
      setStatus(bloomwinnowKey ? "Your bloomwinnow answers from now on." : "Your key is deleted here.");
      await loadSettings();
      listVoices().then(setOffered).catch(() => {});
    } catch (err) {
      setKeyProblem(err instanceof Error ? err.message : "That did not work. Try again.");
    } finally {
      setSaving(false);
    }
  };

  const handleSignOut = () => {
    if (pinCount > 0) setLeaving("signOut");
    else void signOutHere();
  };

  const handleLeave = async () => {
    setLeaving("");
    setSaving(true);
    setLeaveProblem("");
    try { await leaveBitsin(); } catch (err) {
      setLeaveProblem(err instanceof Error ? err.message : "That did not work. Try again.");
      setSaving(false);
    }
  };

  const handlePickNarrator = async (picked: string) => {
    const before = narrator;
    setNarrator(picked);
    try {
      await updateUserSettings({ narrator: picked });
      setStatus(picked ? "Voice saved." : "The browser's own voice reads from now on.");
    } catch (err) {
      setNarrator(before);
      setStatus("Failed: " + (err instanceof Error ? err.message : ""));
    }
  };

  const handleAddVoice = async () => {
    setVoiceBusy(true);
    try {
      const { voiceId, voiceSkin } = await addVoice(voiceName.trim(), fishId, { speakerConsent: consentSpeaker, ownsRights: consentRights });
      setVoiceSkins((v) => ({ ...v, [voiceId]: voiceSkin }));
      setVoiceName("");
      setFishId("");
      setConsentSpeaker(false);
      setConsentRights(false);
      setStatus(`Voice "${voiceSkin.displayName}" added.`);
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : ""));
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleFinetuneVoice = async () => {
    if (!voiceName.trim() || voiceFiles.length === 0) return;
    if (!consentSpeaker || !consentRights) {
      setStatus("Please confirm consent and rights to create a voice.");
      return;
    }
    if (finetuneModels.length === 0) {
      setStatus("Select at least one base model to fine-tune.");
      return;
    }
    setVoiceBusy(true);
    setStatus("Uploading audio & starting the fine-tune (training runs on GPU for ~1-3h)...");
    try {
      const { voiceSkins: created } = await createFinetuneVoice(
        voiceName.trim(), voiceFiles, finetuneModels,
        { speakerConsent: consentSpeaker, ownsRights: consentRights },
      );
      setVoiceSkins((v) => ({ ...v, ...created }));
      setVoiceName("");
      setVoiceFiles([]);
      setConsentSpeaker(false);
      setConsentRights(false);
      setStatus(`Training started for ${Object.keys(created).length} voice(s). They'll show "ready" when done.`);
    } catch (err) {
      setStatus("Fine-tune failed to start: " + (err instanceof Error ? err.message : ""));
    } finally {
      setVoiceBusy(false);
    }
  };

  const toggleFinetuneModel = (m: FinetuneBaseModel) => {
    setFinetuneModels((cur) =>
      cur.includes(m) ? cur.filter((x) => x !== m) : [...cur, m],
    );
  };

  const handleRenameVoice = async (voiceId: string, current: string) => {
    const name = prompt(`Rename voice "${current}" to:`, current);
    if (name === null) return;
    const trimmed = name.trim();
    if (!trimmed || trimmed === current) return;
    setVoiceBusy(true);
    try {
      await renameVoiceSkin(voiceId, trimmed);
      setVoiceSkins((v) => ({ ...v, [voiceId]: { ...v[voiceId], displayName: trimmed } }));
      setStatus(`Renamed to "${trimmed}". It updates in the article voice picker too.`);
    } catch (err) {
      setStatus("Rename failed: " + (err instanceof Error ? err.message : ""));
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleDeleteVoice = async (voiceId: string, name: string) => {
    if (!confirm(`Delete voice "${name}"? This removes the clone and its audio.`)) return;
    setVoiceBusy(true);
    try {
      await deleteVoiceSkin(voiceId);
      setVoiceSkins((v) => {
        const next = { ...v };
        delete next[voiceId];
        return next;
      });
      if (narrator === `voice:${voiceId}`) await handlePickNarrator("");
      setStatus("Voice deleted.");
    } catch (err) {
      setStatus("Delete failed: " + (err instanceof Error ? err.message : ""));
    } finally {
      setVoiceBusy(false);
    }
  };

  const sectionStyle: React.CSSProperties = {
    marginBottom: "1.5rem",
    padding: "1rem",
    borderRadius: "0.75rem",
    border: "1px solid var(--color-border)",
  };

  const labelStyle: React.CSSProperties = {
    fontSize: "0.7rem",
    fontWeight: 600,
    textTransform: "uppercase" as const,
    letterSpacing: "0.05em",
    marginBottom: "0.5rem",
    display: "block",
  };

  const inputStyle: React.CSSProperties = {
    width: "100%",
    padding: "0.5rem 0.625rem",
    fontSize: "0.8rem",
    borderRadius: "0.375rem",
    border: "1px solid var(--color-border)",
    background: "transparent",
    color: "inherit",
    outline: "none",
    boxSizing: "border-box",
  };

  const btnStyle: React.CSSProperties = {
    padding: "0.375rem 0.75rem",
    fontSize: "0.75rem",
    fontWeight: 500,
    borderRadius: "0.375rem",
    cursor: "pointer",
    border: "1px solid var(--color-border)",
    background: "transparent",
    color: "inherit",
  };

  if (loading) {
    return (
      <div style={{ maxWidth: "36rem", margin: "0 auto", padding: "2rem 0.75rem" }}>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.8rem" }}>
          Loading settings...
        </div>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: "36rem", margin: "0 auto", padding: "1.5rem 0.75rem 3rem" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1 data-story="account" className="font-sans font-bold" style={{ fontSize: "1.25rem" }}>Settings</h1>
        <button
          onClick={() => navigate("/")}
          className="text-(--color-muted) dark:text-(--color-dark-muted) hover:text-(--color-ink) dark:hover:text-(--color-dark-ink)"
          style={{ ...btnStyle, border: "none" }}
        >
          Done
        </button>
      </div>

      {status && (
        <div
          className="text-(--color-muted) dark:text-(--color-dark-muted) bg-(--color-surface-dim) dark:bg-(--color-dark-surface-dim) font-mono"
          style={{ padding: "0.5rem 0.75rem", borderRadius: "0.5rem", fontSize: "0.7rem", marginBottom: "1rem", cursor: "pointer" }}
          onClick={() => setStatus(null)}
        >
          {status}
        </div>
      )}

      {/* Account */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Account</span>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}>
          {user.photoURL && (
            <img
              src={user.photoURL}
              alt=""
              style={{ width: "2.5rem", height: "2.5rem", borderRadius: "50%" }}
              referrerPolicy="no-referrer"
            />
          )}
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: "0.85rem", fontWeight: 600 }}>{user.displayName}</div>
            <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.7rem" }}>
              {user.email}
            </div>
            <div className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono" style={{ fontSize: "0.6rem", opacity: 0.5 }}>
              {user.uid}
            </div>
          </div>
          <button
            onClick={handleSignOut}
            style={btnStyle}
            className="hover:opacity-80 transition-opacity"
          >
            Sign out
          </button>
        </div>
      </div>

      {/* On-device storage */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">On-device storage</span>

        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: "0.5rem", fontSize: "0.8rem" }}>
          <span>
            {pinCount} pinned {pinCount === 1 ? "article" : "articles"} · {fmtBytes(pinBytes)}
          </span>
          {storage && (
            <span className="text-(--color-muted) dark:text-(--color-dark-muted) font-mono" style={{ fontSize: "0.7rem" }}>
              {fmtBytes(storage.usage)} / {fmtBytes(storage.quota)}
            </span>
          )}
        </div>

        {storage && storage.quota > 0 && (
          <div
            style={{ height: "0.3rem", borderRadius: "9999px", overflow: "hidden", background: "rgba(128,128,128,0.2)", marginTop: "0.5rem" }}
            role="progressbar"
            aria-valuenow={Math.round((storage.usage / storage.quota) * 100)}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <div
              className="bg-(--color-accent) dark:bg-(--color-dark-accent)"
              style={{ height: "100%", width: `${Math.min(100, (storage.usage / storage.quota) * 100)}%` }}
            />
          </div>
        )}

        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.5rem" }}>
          {storage?.persisted
            ? "Persistent: the browser has promised not to evict this storage under disk pressure."
            : "Best-effort: the browser may evict pinned articles when the device runs low on space."}
        </div>

        <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.625rem", flexWrap: "wrap" }}>
          {!storage?.persisted && (
            <button onClick={handlePersist} disabled={storageBusy} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
              Make persistent
            </button>
          )}
          <button onClick={refreshStorage} disabled={storageBusy} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
            Refresh
          </button>
          <button onClick={handleClearPinned} disabled={storageBusy || pinCount === 0} style={{ ...btnStyle, color: "#f87171" }} className="hover:opacity-80 transition-opacity disabled:opacity-50">
            Clear all pinned
          </button>
          <button onClick={handleResetServiceWorker} disabled={storageBusy} style={{ ...btnStyle, fontSize: "0.7rem" }} className="hover:opacity-80 transition-opacity disabled:opacity-50" title="Unregister the offline service worker and clear its caches, then reload">
            Reset offline app
          </button>
        </div>
      </div>

      {/* Google Drive */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Google Drive Folder</span>
        {settings?.driveFolderId ? (
          <div style={{ display: "flex", gap: "0.5rem", alignItems: "center", flexWrap: "wrap", fontSize: "0.8rem" }}>
            <span style={{ flex: 1, minWidth: "12rem" }}>
              <a href={`https://drive.google.com/drive/folders/${settings.driveFolderId}`} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
                {settings.driveFolderName || "Your folder"}
              </a>{" "}
              is watched. New PDFs in it come in by themselves within a few minutes.{" "}
              <Link to="/bookmark" className="underline underline-offset-2">Save web pages into it</Link> with a bookmark.
            </span>
            <button onClick={() => void handleSaveDriveFolder("")} disabled={saving} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
              Stop watching
            </button>
          </div>
        ) : (
          <>
            <p style={{ fontSize: "0.8rem", marginBottom: "0.5rem" }}>
              {settings?.subscriptions === "site"
                ? "The folder that was set up with the site is watched. Another one takes its place:"
                : "bitsin can watch a folder in your Google Drive and bring in every PDF you put there."}
            </p>
            <ol style={{ fontSize: "0.75rem", listStyle: "decimal", paddingLeft: "1.25rem", marginBottom: "0.625rem", display: "grid", gap: "0.25rem" }}>
              <li><a href="https://drive.google.com/drive/my-drive" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">Open Google Drive</a> and make a folder, or pick one.</li>
              <li>
                Share it with{" "}
                <button
                  type="button" title="Copy the address" className="font-mono underline underline-offset-2 cursor-pointer" style={{ wordBreak: "break-all", textAlign: "left" }}
                  onClick={() => { void navigator.clipboard.writeText(DRIVE_ACCOUNT).then(() => setStatus("Address copied."), () => {}); }}
                >{DRIVE_ACCOUNT}</button>{" "}
                as a Viewer. That is bitsin’s own address, and it sees nothing else of your Drive.
              </li>
              <li>Open the folder, copy its web address and paste it here.</li>
            </ol>
            <p className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.7rem", marginBottom: "0.625rem" }}>
              Or let <Link to="/bookmark" className="underline">the bookmark for saving web pages</Link> make the folder for you.
            </p>
            <form onSubmit={(e) => { e.preventDefault(); void handleSaveDriveFolder(folder); }} style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
              <input
                type="text" value={folder} onChange={(e) => setFolder(e.target.value)} aria-label="Web address of the folder"
                placeholder="https://drive.google.com/drive/folders/…" style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)"
              />
              <button type="submit" disabled={saving || !folder.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
                {saving ? "Looking…" : "Watch"}
              </button>
            </form>
          </>
        )}
        {(folderProblem || settings?.driveProblem) && <div style={{ marginTop: "0.5rem" }}><Problem>{folderProblem || settings!.driveProblem}</Problem></div>}
      </div>

      {/* Who answers */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Who answers</span>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap", fontSize: "0.8rem" }}>
          <span style={{ flex: 1, minWidth: "12rem" }}>
            {account.on || !settings?.subscriptions ? account.text : "Your own subscriptions, through bloomwinnow."}
          </span>
          <button onClick={account.act} disabled={account.busy} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
            {account.on || !settings?.subscriptions ? account.button : "Use another account"}
          </button>
        </div>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.375rem" }}>
          {settings?.subscriptions
            ? "For summaries, questions, pictures and reading PDFs. OpenRouter helps out when bloomwinnow or the computer behind it is off, and is paid from your balance there."
            : "Free AI writes the summaries and answers questions. It has a daily limit that all readers share, and some of its services keep what they are sent. Pictures, recorded voices and the more careful reading of PDFs need an AI account of your own: OpenRouter, or your subscriptions through a bloomwinnow of yours."}
        </div>
        {settings?.subscriptions !== "site" && (
          <div style={{ marginTop: "0.75rem", paddingTop: "0.75rem", borderTop: "1px dashed var(--color-border)" }}>
            <div style={{ fontSize: "0.7rem", fontWeight: 600, marginBottom: "0.25rem" }}>Your subscriptions, through your bloomwinnow</div>
            {settings?.subscriptions === "own" ? (
              <button onClick={() => void handleKey("")} disabled={saving} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Delete my key here</button>
            ) : (
              <>
                <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginBottom: "0.5rem" }}>
                  With <a href="https://bloomwinnow.web.app" target="_blank" rel="noopener noreferrer" className="underline">bloomwinnow</a> and
                  onebrowser on a computer of yours, the ChatGPT, Claude or Gemini plan you already pay for does all of this. Make an API key there and paste it
                  here. bitsin keeps it locked and uses it for your library alone. A new key answers 40 times a day, which many new PDFs use up; “change…” beside it in bloomwinnow raises that.
                </div>
                <form onSubmit={(e) => { e.preventDefault(); void handleKey(ownKey.trim()); }} style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                  <input
                    type="password" autoComplete="off" value={ownKey} onChange={(e) => setOwnKey(e.target.value)} aria-label="Your bloomwinnow key"
                    placeholder="bw_…" style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)"
                  />
                  <button type="submit" disabled={saving || !ownKey.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
                </form>
              </>
            )}
            {keyProblem && <div style={{ marginTop: "0.5rem" }}><Problem>{keyProblem}</Problem></div>}
          </div>
        )}
      </div>

      {/* Reading aloud */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <label htmlFor="narrator" style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Reading aloud</label>
        <select
          id="narrator"
          value={narrator}
          onChange={(e) => void handlePickNarrator(e.target.value)}
          style={inputStyle}
          className="bg-(--color-paper) dark:bg-(--color-dark-paper) border-(--color-border) dark:border-(--color-dark-border)"
        >
          <option value="">This browser’s own voice (free)</option>
          {Object.values(voiceSkins).some(readable) && (
            <optgroup label="My voices">
              {Object.values(voiceSkins).filter(readable).map((v) => <option key={v.id} value={`voice:${v.id}`}>{v.displayName}</option>)}
            </optgroup>
          )}
          {offered.length > 0 && <optgroup label="Paid from my API credit, through bloomwinnow">
            {offered.filter((v) => !v.id.startsWith("fish/")).map((v) => (
              <option key={v.id} value={`model:${v.id}`} disabled={!v.available}>
                {v.title}{v.usdPer1kChars ? ` · about $${(v.usdPer1kChars * 15).toFixed(2)} an article` : ""}{v.available ? "" : " (not now)"}
              </option>
            ))}
          </optgroup>}
          {narrator && !offered.some((v) => `model:${v.id}` === narrator) && !(narrator.startsWith("voice:") && voiceSkins[narrator.slice(6)])
            && <option value={narrator}>{narrator.replace(/^\w+:/, "")}</option>}
        </select>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.375rem" }}>
          The browser’s voice starts at once, works offline and costs nothing, but may stop when a phone’s screen locks. Any other
          voice makes an audio file first.{" "}
          {settings?.subscriptions ? "Prices are for 15,000 letters, about 2,500 words." : "Those need a bloomwinnow key of yours, see “Who answers”."}
          {settings && settings.subscriptions !== "site" && (
            <>
              {" "}They are paid with a voice service’s key that you share with bloomwinnow through onebrowser. On{" "}
              <a href="https://bloomwinnow.web.app" target="_blank" rel="noopener noreferrer" className="underline">bloomwinnow</a>’s keys page, set a
              monthly limit under “Paid features” and tick “voices” for the key you use here.
            </>
          )}
        </div>
        {offerProblem && <div style={{ fontSize: "0.65rem", marginTop: "0.375rem", color: "#f87171" }}>The paid voices can’t be listed now: {offerProblem}</div>}
      </div>

      {/* My Voices */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">My Voices</span>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginBottom: "0.75rem" }}>
          A voice made at Fish Audio is added by its id.{" "}
          It is read through your bloomwinnow, like the paid voices above.{" "}
          {settings?.trains ? "A voice can also be trained here from recordings." : "With a voice server of your own, a voice can also be trained here from recordings."}
        </div>

        {Object.values(voiceSkins).length > 0 && (
          <div style={{ marginBottom: "0.75rem", display: "flex", flexDirection: "column", gap: "0.375rem" }}>
            {Object.values(voiceSkins)
              .sort((a, b) => b.createdAt - a.createdAt)
              .map((v) => (
                <div key={v.id} style={{ display: "flex", alignItems: "center", gap: "0.5rem", fontSize: "0.75rem" }}>
                  <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{v.displayName}</span>
                  <span style={{
                    fontSize: "0.6rem",
                    color: v.provider === "deepinfra" ? "#d97706" : v.status === "ready" ? "#4ade80" : v.status === "failed" ? "#f87171" : "#facc15",
                  }} title={v.error || undefined}>
                    {v.provider === "deepinfra" ? "can’t be read any more" : v.status === "ready"
                      ? `ready · ${v.provider === "selfhosted" ? `tier 3 ${v.baseModel === "chatterbox" ? "chatterbox" : "dots"}` : v.provider.replace("_", " ")}`
                      : v.status === "training" ? "training…" : v.status}
                  </span>
                  <button onClick={() => handleRenameVoice(v.id, v.displayName)} disabled={voiceBusy} style={{ ...btnStyle, fontSize: "0.65rem" }}>Rename</button>
                  <button onClick={() => handleDeleteVoice(v.id, v.displayName)} disabled={voiceBusy} style={{ ...btnStyle, fontSize: "0.65rem", color: "#f87171" }}>Delete</button>
                </div>
              ))}
          </div>
        )}

        <div style={{ display: "flex", flexDirection: "column", gap: "0.5rem" }}>
          <input
            type="text"
            value={voiceName}
            onChange={(e) => setVoiceName(e.target.value)}
            placeholder="Voice name (e.g. My voice)"
            style={inputStyle}
            className="border-(--color-border) dark:border-(--color-dark-border)"
          />
          <input
            type="text"
            value={fishId}
            onChange={(e) => setFishId(e.target.value)}
            placeholder="Id or page address of the voice at Fish Audio"
            style={inputStyle}
            className="border-(--color-border) dark:border-(--color-dark-border)"
          />
          <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
            <input type="checkbox" checked={consentSpeaker} onChange={(e) => setConsentSpeaker(e.target.checked)} />
            <span>The speaker has consented to having their voice cloned.</span>
          </label>
          <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
            <input type="checkbox" checked={consentRights} onChange={(e) => setConsentRights(e.target.checked)} />
            <span>I own or have the rights to use this recording.</span>
          </label>
          <button
            onClick={handleAddVoice}
            disabled={voiceBusy || !voiceName.trim() || !fishId.trim() || !consentSpeaker || !consentRights}
            style={{ ...btnStyle, fontWeight: 600, alignSelf: "flex-start" }}
            className="hover:opacity-80 transition-opacity disabled:opacity-50"
          >
            {voiceBusy ? "Working..." : "Add voice"}
          </button>
        </div>

        {settings && <VoiceServer settings={settings} onChange={loadSettings} />}

        {/* Tier 3: self-hosted fine-tune */}
        {settings?.trains && <div style={{ marginTop: "1rem", paddingTop: "0.75rem", borderTop: "1px dashed var(--color-border)" }}
          className="border-(--color-border) dark:border-(--color-dark-border)">
          <div style={{ fontSize: "0.7rem", fontWeight: 600, marginBottom: "0.25rem" }}>
            Fine-tune a voice (Tier 3)
          </div>
          <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", marginBottom: "0.5rem" }}>
            Use the name and consent above and the recordings (mp3 or wav) chosen here to train a self-hosted model
            (best with many minutes to hours of clean speech).
            Training runs on GPU for ~1-3h; the voice shows "ready" when done.
            Pick one model, or both to A/B them on the same corpus.
          </div>
          <div style={{ marginBottom: "0.5rem" }}>
          <input
            type="file"
            accept=".mp3,.wav,audio/mpeg,audio/wav"
            multiple
            onChange={(e) => setVoiceFiles(Array.from(e.target.files || []))}
            style={{ fontSize: "0.7rem" }}
          />
          {voiceFiles.length > 0 && (
            <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem" }}>
              {voiceFiles.length} file{voiceFiles.length > 1 ? "s" : ""} selected
            </div>
          )}
          </div>
          <div style={{ display: "flex", gap: "1rem", marginBottom: "0.5rem" }}>
            <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "center" }}>
              <input type="checkbox" checked={finetuneModels.includes("dots_tts")} onChange={() => toggleFinetuneModel("dots_tts")} />
              <span>dots.tts (48 kHz, full FT)</span>
            </label>
            <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "center" }}>
              <input type="checkbox" checked={finetuneModels.includes("chatterbox")} onChange={() => toggleFinetuneModel("chatterbox")} />
              <span>Chatterbox (LoRA)</span>
            </label>
          </div>
          <button
            onClick={handleFinetuneVoice}
            disabled={voiceBusy || !voiceName.trim() || voiceFiles.length === 0 || !consentSpeaker || !consentRights || finetuneModels.length === 0}
            style={{ ...btnStyle, fontWeight: 600, alignSelf: "flex-start" }}
            className="hover:opacity-80 transition-opacity disabled:opacity-50"
          >
            {voiceBusy ? "Working..." : "Fine-tune a voice"}
          </button>
        </div>}
      </div>

      {/* Saving pages from elsewhere */}
      {settings && (
        <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
          <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Saving pages from onebrowser</span>
          <SavingPages settings={settings} onChange={loadSettings} />
        </div>
      )}

      {/* Leaving. The account that runs the site can't be deleted from here. */}
      {settings && !settings.house && (
        <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
          <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Leave bitsin</span>
          <p className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.7rem", marginBottom: "0.5rem" }}>
            This deletes your library and your account here, at once and for good. Your Drive folder stays as it is.
          </p>
          <button onClick={() => setLeaving("leave")} disabled={saving} style={{ ...btnStyle, color: "#f87171" }} className="hover:opacity-80 transition-opacity disabled:opacity-50">
            Delete my library and account
          </button>
          {leaveProblem && <div style={{ marginTop: "0.5rem" }}><Problem>{leaveProblem}</Problem></div>}
        </div>
      )}
      {leaving === "leave" && (
        <ConfirmModal title="Delete everything?" body="All your articles and your account here go for good." confirmLabel="Delete everything" destructive onCancel={() => setLeaving("")} onConfirm={() => void handleLeave()} />
      )}
      {leaving === "signOut" && (
        <ConfirmModal title="Sign out?" body={`The ${pinCount === 1 ? "article" : `${pinCount} articles`} kept on this device for reading offline will be deleted from it. Your library stays.`} confirmLabel="Sign out" onCancel={() => setLeaving("")} onConfirm={() => void signOutHere()} />
      )}
    </div>
  );
}
