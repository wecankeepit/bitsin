import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { signOut, type User } from "firebase/auth";
import { auth } from "../firebase";
import { useAccount } from "../box";
import {
  getSettings,
  updateUserSettings,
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

  const [driveFolderId, setDriveFolderId] = useState("");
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
      setDriveFolderId(s.driveFolderId);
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

  const handleSaveDriveFolder = async () => {
    setSaving(true);
    try {
      await updateUserSettings({ driveFolderId: driveFolderId.trim() });
      setStatus("Drive folder updated.");
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : ""));
    } finally {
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
        <h1 className="font-sans font-bold" style={{ fontSize: "1.25rem" }}>Settings</h1>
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
            onClick={() => signOut(auth)}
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
        <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
          <input
            type="text"
            value={driveFolderId}
            onChange={(e) => setDriveFolderId(e.target.value)}
            placeholder="Drive folder ID (leave blank for default)"
            style={inputStyle}
            className="border-(--color-border) dark:border-(--color-dark-border)"
          />
          <button
            onClick={handleSaveDriveFolder}
            disabled={saving}
            style={btnStyle}
            className="hover:opacity-80 transition-opacity disabled:opacity-50"
          >
            Save
          </button>
        </div>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.375rem" }}>
          The GDrive folder ID from the folder URL. Overrides the server default.
        </div>
      </div>

      {/* Who answers */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Who answers</span>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap", fontSize: "0.8rem" }}>
          <span style={{ flex: 1, minWidth: "12rem" }}>
            {account.on ? account.text : "Your own subscriptions, through Bloomwinnow."}
          </span>
          <button onClick={account.act} disabled={account.busy} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">
            {account.on ? account.button : "Use OpenRouter instead"}
          </button>
        </div>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.375rem" }}>
          For summaries, questions, pictures and reading PDFs. OpenRouter helps out when Bloomwinnow or the computer behind it is
          off, and is paid from your balance there. bitsin keeps no key of yours.
        </div>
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
          <optgroup label="Paid from my API credit, through Bloomwinnow">
            {offered.filter((v) => !v.id.startsWith("fish/")).map((v) => (
              <option key={v.id} value={`model:${v.id}`} disabled={!v.available}>
                {v.title}{v.usdPer1kChars ? ` · about $${(v.usdPer1kChars * 15).toFixed(2)} an article` : ""}{v.available ? "" : " (not now)"}
              </option>
            ))}
          </optgroup>
          {narrator && !offered.some((v) => `model:${v.id}` === narrator) && !(narrator.startsWith("voice:") && voiceSkins[narrator.slice(6)])
            && <option value={narrator}>{narrator.replace(/^\w+:/, "")}</option>}
        </select>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginTop: "0.375rem" }}>
          The browser’s voice starts at once, works offline and costs nothing, but may stop when a phone’s screen locks. Any other
          voice makes an audio file first. Prices are for 15,000 letters, about 2,500 words.
        </div>
        {offerProblem && <div style={{ fontSize: "0.65rem", marginTop: "0.375rem", color: "#f87171" }}>The paid voices can’t be listed now: {offerProblem}</div>}
      </div>

      {/* My Voices */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">My Voices</span>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginBottom: "0.75rem" }}>
          A voice made at Fish Audio is added by its id. A voice can also be trained here from recordings.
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

        {/* Tier 3: self-hosted fine-tune */}
        <div style={{ marginTop: "1rem", paddingTop: "0.75rem", borderTop: "1px dashed var(--color-border)" }}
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
        </div>
      </div>
    </div>
  );
}
