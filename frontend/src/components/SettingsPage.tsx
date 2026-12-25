import { useState, useEffect, useCallback, useRef } from "react";
import { useNavigate } from "react-router-dom";
import { signOut, type User } from "firebase/auth";
import { auth } from "../firebase";
import {
  getSettings,
  updateUserSettings,
  saveOpenRouterKey,
  removeOpenRouterKey,
  saveProviderKey,
  removeProviderKey,
  fetchOpenRouterModels,
  createVoiceSkin,
  createFinetuneVoice,
  deleteVoiceSkin,
  renameVoiceSkin,
  type UserSettingsResponse,
  type OpenRouterModelsList,
  type OpenRouterModelEntry,
  type ProviderName,
  type VoiceSkin,
  type FinetuneBaseModel,
} from "../services/api";
import { TTS_FAST_MODELS, TTS_FULL_MODELS } from "../services/ttsModels";
import { clearAllCaches, fmtBytes } from "../services/cache";
import {
  ensurePersistentStorage,
  getStorageEstimate,
  getPins,
  type StorageEstimate,
} from "../services/offline";

const OR_AUTH_URL = "https://openrouter.ai/auth";
const OR_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";

function SearchableSelect({
  options,
  value,
  onChange,
  placeholder = "Search models...",
}: {
  options: OpenRouterModelEntry[];
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const filtered = query
    ? options.filter((m) => {
        try {
          return new RegExp(query, "i").test(m.name) || new RegExp(query, "i").test(m.id);
        } catch {
          const q = query.toLowerCase();
          return m.name.toLowerCase().includes(q) || m.id.toLowerCase().includes(q);
        }
      })
    : options;

  const selectedName = options.find((m) => m.id === value)?.name || value;

  return (
    <div ref={containerRef} style={{ position: "relative" }}>
      <button
        type="button"
        onClick={() => { setOpen(!open); setQuery(""); setTimeout(() => inputRef.current?.focus(), 0); }}
        style={{
          width: "100%",
          padding: "0.5rem 0.625rem",
          fontSize: "0.8rem",
          borderRadius: "0.375rem",
          border: "1px solid var(--color-border)",
          background: "transparent",
          color: "inherit",
          textAlign: "left",
          cursor: "pointer",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          boxSizing: "border-box",
        }}
        className="border-(--color-border) dark:border-(--color-dark-border)"
      >
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
          {selectedName}
        </span>
        <span style={{ fontSize: "0.6rem", marginLeft: "0.5rem", opacity: 0.5, flexShrink: 0 }}>
          {open ? "▲" : "▼"}
        </span>
      </button>

      {open && (
        <div
          style={{
            position: "absolute",
            top: "100%",
            left: 0,
            right: 0,
            zIndex: 50,
            marginTop: "0.25rem",
            borderRadius: "0.5rem",
            border: "1px solid var(--color-border)",
            boxShadow: "0 8px 24px rgba(0,0,0,0.3)",
            overflow: "hidden",
          }}
          className="bg-(--color-paper) dark:bg-(--color-dark-paper) border-(--color-border) dark:border-(--color-dark-border)"
        >
          <div style={{ padding: "0.375rem" }}>
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={placeholder}
              style={{
                width: "100%",
                padding: "0.375rem 0.5rem",
                fontSize: "0.75rem",
                borderRadius: "0.25rem",
                border: "1px solid var(--color-border)",
                background: "transparent",
                color: "inherit",
                outline: "none",
                boxSizing: "border-box",
              }}
              className="border-(--color-border) dark:border-(--color-dark-border)"
            />
          </div>
          <div style={{ maxHeight: "16rem", overflowY: "auto" }}>
            {filtered.length === 0 && (
              <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ padding: "0.5rem 0.75rem", fontSize: "0.7rem" }}>
                No matches
              </div>
            )}
            {filtered.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => { onChange(m.id); setOpen(false); setQuery(""); }}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: "0.375rem 0.75rem",
                  fontSize: "0.75rem",
                  border: "none",
                  background: m.id === value ? "rgba(59,130,246,0.2)" : "transparent",
                  color: "inherit",
                  cursor: "pointer",
                }}
                className="hover:bg-(--color-surface-dim) dark:hover:bg-(--color-dark-surface-dim)"
              >
                <div style={{ fontWeight: m.id === value ? 600 : 400 }}>{m.name}</div>
                <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", fontFamily: "monospace" }}>
                  {m.id}
                </div>
              </button>
            ))}
          </div>
          <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ padding: "0.25rem 0.75rem", fontSize: "0.6rem", borderTop: "1px solid var(--color-border)", textAlign: "right" }}>
            {filtered.length} of {options.length}
          </div>
        </div>
      )}
    </div>
  );
}

function generateCodeVerifier(length = 128): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
  const arr = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(arr, (b) => chars[b % chars.length]).join("");
}

async function generateCodeChallenge(verifier: string): Promise<string> {
  const data = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

interface Props {
  user: User;
}

export default function SettingsPage({ user }: Props) {
  const navigate = useNavigate();
  const [settings, setSettings] = useState<UserSettingsResponse | null>(null);
  const [models, setModels] = useState<OpenRouterModelsList | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const [driveFolderId, setDriveFolderId] = useState("");
  const [manualKey, setManualKey] = useState("");
  const [selectedModels, setSelectedModels] = useState({
    text: "",
    vision: "",
    imageGen: "",
    ttsFast: "",
    ttsFull: "",
  });

  const [providerKeys, setProviderKeys] = useState<Record<ProviderName, string>>({
    gemini: "", deepinfra: "", fal: "", fish: "",
  });

  const [voiceSkins, setVoiceSkins] = useState<Record<string, VoiceSkin>>({});
  const [voiceName, setVoiceName] = useState("");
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
      setDriveFolderId(s.driveFolderId);
      setSelectedModels(s.models);
      setVoiceSkins(s.voiceSkins || {});
      if (s.hasOpenRouterKey) {
        try {
          const m = await fetchOpenRouterModels();
          setModels(m);
        } catch {
          // Key may be invalid
        }
      }
    } catch (err) {
      console.error("Failed to load settings:", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  // Handle OpenRouter OAuth callback
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    if (!code) return;

    window.history.replaceState({}, "", window.location.pathname);
    const codeVerifier = sessionStorage.getItem("or_code_verifier");
    if (!codeVerifier) return;
    sessionStorage.removeItem("or_code_verifier");

    (async () => {
      try {
        setStatus("Exchanging OpenRouter code...");
        const resp = await fetch(OR_KEY_EXCHANGE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code,
            code_verifier: codeVerifier,
            code_challenge_method: "S256",
          }),
        });
        if (!resp.ok) {
          setStatus("Key exchange failed. Try pasting manually.");
          return;
        }
        const data = await resp.json();
        if (!data.key) {
          setStatus("No key received from OpenRouter.");
          return;
        }
        await saveOpenRouterKey(data.key);
        setStatus("OpenRouter connected!");
        await loadSettings();
      } catch (err) {
        setStatus("OpenRouter callback error: " + (err instanceof Error ? err.message : "Unknown"));
      }
    })();
  }, [loadSettings]);

  const handleOpenRouterOAuth = async () => {
    const verifier = generateCodeVerifier();
    sessionStorage.setItem("or_code_verifier", verifier);
    const challenge = await generateCodeChallenge(verifier);
    const callbackUrl = window.location.origin + "/settings";
    const url =
      `${OR_AUTH_URL}?callback_url=${encodeURIComponent(callbackUrl)}` +
      `&code_challenge=${challenge}&code_challenge_method=S256`;
    window.location.href = url;
  };

  const handleSaveManualKey = async () => {
    if (!manualKey.trim()) return;
    setSaving(true);
    setStatus("Validating key...");
    try {
      await saveOpenRouterKey(manualKey.trim());
      setManualKey("");
      setStatus("OpenRouter key saved!");
      await loadSettings();
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : "Invalid key"));
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveKey = async () => {
    setSaving(true);
    try {
      await removeOpenRouterKey();
      setModels(null);
      setStatus("OpenRouter key removed.");
      await loadSettings();
    } catch (err) {
      setStatus("Failed to remove key: " + (err instanceof Error ? err.message : ""));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveProviderKey = async (provider: ProviderName, label: string) => {
    const key = providerKeys[provider].trim();
    if (!key) return;
    setSaving(true);
    setStatus(`Saving ${label} key...`);
    try {
      await saveProviderKey(provider, key);
      setProviderKeys((k) => ({ ...k, [provider]: "" }));
      setStatus(`${label} key saved!`);
      await loadSettings();
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : "Invalid key"));
    } finally {
      setSaving(false);
    }
  };

  const handleRemoveProviderKey = async (provider: ProviderName, label: string) => {
    setSaving(true);
    try {
      await removeProviderKey(provider);
      setStatus(`${label} key removed.`);
      await loadSettings();
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : ""));
    } finally {
      setSaving(false);
    }
  };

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

  const handleSaveModels = async () => {
    setSaving(true);
    try {
      await updateUserSettings({ models: selectedModels });
      setStatus("Model preferences saved.");
    } catch (err) {
      setStatus("Failed: " + (err instanceof Error ? err.message : ""));
    } finally {
      setSaving(false);
    }
  };

  const handleCreateVoice = async () => {
    if (!voiceName.trim() || voiceFiles.length === 0) return;
    if (!consentSpeaker || !consentRights) {
      setStatus("Please confirm consent and rights to create a voice.");
      return;
    }
    setVoiceBusy(true);
    setStatus("Creating voice — uploading & cloning (this can take a minute)...");
    try {
      const { voiceId, voiceSkin } = await createVoiceSkin(
        voiceName.trim(), voiceFiles,
        { speakerConsent: consentSpeaker, ownsRights: consentRights },
      );
      setVoiceSkins((v) => ({ ...v, [voiceId]: voiceSkin }));
      setVoiceName("");
      setVoiceFiles([]);
      setConsentSpeaker(false);
      setConsentRights(false);
      setStatus(`Voice "${voiceSkin.displayName}" is ready.`);
    } catch (err) {
      setStatus("Voice creation failed: " + (err instanceof Error ? err.message : ""));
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
      if (selectedModels.ttsFull === `voice:${voiceId}`) {
        setSelectedModels((m) => ({ ...m, ttsFull: "gemini-3.1-flash-tts-preview" }));
      }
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

      {/* API Keys */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">API Keys</span>

        {/* OpenRouter */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>OpenRouter</div>
          {settings?.hasOpenRouterKey ? (
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span style={{ fontSize: "0.8rem", color: "#4ade80" }}>Connected</span>
              <button onClick={handleRemoveKey} disabled={saving} style={{ ...btnStyle, fontSize: "0.7rem", color: "#f87171" }}>Disconnect</button>
            </div>
          ) : (
            <div>
              <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.375rem" }}>
                <button onClick={handleOpenRouterOAuth} style={{ ...btnStyle, fontWeight: 600 }} className="hover:opacity-80 transition-opacity">Log in with OpenRouter</button>
              </div>
              <div style={{ display: "flex", gap: "0.5rem" }}>
                <input type="password" value={manualKey} onChange={(e) => setManualKey(e.target.value)} placeholder="sk-or-..." style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)" />
                <button onClick={handleSaveManualKey} disabled={saving || !manualKey.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
              </div>
            </div>
          )}
        </div>

        {/* Gemini */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>Google Gemini</div>
          {settings?.hasGeminiKey ? (
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span style={{ fontSize: "0.8rem", color: "#4ade80" }}>Connected</span>
              <button onClick={() => handleRemoveProviderKey("gemini", "Gemini")} disabled={saving} style={{ ...btnStyle, fontSize: "0.7rem", color: "#f87171" }}>Disconnect</button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <input type="password" value={providerKeys.gemini} onChange={(e) => setProviderKeys((k) => ({ ...k, gemini: e.target.value }))} placeholder="AIza..." style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)" />
              <button onClick={() => handleSaveProviderKey("gemini", "Gemini")} disabled={saving || !providerKeys.gemini.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
            </div>
          )}
        </div>

        {/* DeepInfra */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>DeepInfra</div>
          {settings?.hasDeepInfraKey ? (
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span style={{ fontSize: "0.8rem", color: "#4ade80" }}>Connected</span>
              <button onClick={() => handleRemoveProviderKey("deepinfra", "DeepInfra")} disabled={saving} style={{ ...btnStyle, fontSize: "0.7rem", color: "#f87171" }}>Disconnect</button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <input type="password" value={providerKeys.deepinfra} onChange={(e) => setProviderKeys((k) => ({ ...k, deepinfra: e.target.value }))} placeholder="di-..." style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)" />
              <button onClick={() => handleSaveProviderKey("deepinfra", "DeepInfra")} disabled={saving || !providerKeys.deepinfra.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
            </div>
          )}
        </div>

        {/* fal.ai */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>fal.ai</div>
          {settings?.hasFalKey ? (
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span style={{ fontSize: "0.8rem", color: "#4ade80" }}>Connected</span>
              <button onClick={() => handleRemoveProviderKey("fal", "fal.ai")} disabled={saving} style={{ ...btnStyle, fontSize: "0.7rem", color: "#f87171" }}>Disconnect</button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <input type="password" value={providerKeys.fal} onChange={(e) => setProviderKeys((k) => ({ ...k, fal: e.target.value }))} placeholder="key-id:key-secret" style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)" />
              <button onClick={() => handleSaveProviderKey("fal", "fal.ai")} disabled={saving || !providerKeys.fal.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
            </div>
          )}
        </div>

        {/* Fish Audio */}
        <div>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>Fish Audio</div>
          {settings?.hasFishKey ? (
            <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
              <span style={{ fontSize: "0.8rem", color: "#4ade80" }}>Connected</span>
              <button onClick={() => handleRemoveProviderKey("fish", "Fish Audio")} disabled={saving} style={{ ...btnStyle, fontSize: "0.7rem", color: "#f87171" }}>Disconnect</button>
            </div>
          ) : (
            <div style={{ display: "flex", gap: "0.5rem" }}>
              <input type="password" value={providerKeys.fish} onChange={(e) => setProviderKeys((k) => ({ ...k, fish: e.target.value }))} placeholder="Fish Audio API key" style={inputStyle} className="border-(--color-border) dark:border-(--color-dark-border)" />
              <button onClick={() => handleSaveProviderKey("fish", "Fish Audio")} disabled={saving || !providerKeys.fish.trim()} style={btnStyle} className="hover:opacity-80 transition-opacity disabled:opacity-50">Save</button>
            </div>
          )}
          <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", marginTop: "0.375rem" }}>
            Recommended for cloning your own voices from longer recordings.
          </div>
        </div>
      </div>

      {/* My Voices */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">My Voices</span>
        <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.65rem", marginBottom: "0.75rem" }}>
          Upload one or more mp3/wav recordings to create a custom narration voice.
          We pick the best cloning method for your audio automatically (a fal.ai key
          covers short clips; Fish Audio or DeepInfra handle longer recordings).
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
                    color: v.status === "ready" ? "#4ade80" : v.status === "failed" ? "#f87171" : "#facc15",
                  }} title={v.error || undefined}>
                    {v.status === "ready"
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
          <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
            <input type="checkbox" checked={consentSpeaker} onChange={(e) => setConsentSpeaker(e.target.checked)} />
            <span>The speaker has consented to having their voice cloned.</span>
          </label>
          <label style={{ fontSize: "0.65rem", display: "flex", gap: "0.4rem", alignItems: "flex-start" }}>
            <input type="checkbox" checked={consentRights} onChange={(e) => setConsentRights(e.target.checked)} />
            <span>I own or have the rights to use this recording.</span>
          </label>
          <button
            onClick={handleCreateVoice}
            disabled={voiceBusy || !voiceName.trim() || voiceFiles.length === 0 || !consentSpeaker || !consentRights}
            style={{ ...btnStyle, fontWeight: 600, alignSelf: "flex-start" }}
            className="hover:opacity-80 transition-opacity disabled:opacity-50"
          >
            {voiceBusy ? "Working..." : "Create voice"}
          </button>
        </div>

        {/* Tier 3: self-hosted fine-tune */}
        <div style={{ marginTop: "1rem", paddingTop: "0.75rem", borderTop: "1px dashed var(--color-border)" }}
          className="border-(--color-border) dark:border-(--color-dark-border)">
          <div style={{ fontSize: "0.7rem", fontWeight: 600, marginBottom: "0.25rem" }}>
            Fine-tune a voice (Tier 3)
          </div>
          <div className="text-(--color-muted) dark:text-(--color-dark-muted)" style={{ fontSize: "0.6rem", marginBottom: "0.5rem" }}>
            Use the name, files, and consent above to train a self-hosted model on
            your recordings (best with many minutes to hours of clean speech).
            Training runs on GPU for ~1-3h; the voice shows "ready" when done.
            Pick one model, or both to A/B them on the same corpus.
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

      {/* Models */}
      <div style={sectionStyle} className="border-(--color-border) dark:border-(--color-dark-border)">
        <span style={labelStyle} className="text-(--color-muted) dark:text-(--color-dark-muted)">Models</span>

        {/* Text model */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>Text (chat, summarize, metadata)</div>
          {models ? (
            <SearchableSelect
              options={models.text}
              value={selectedModels.text}
              onChange={(id) => setSelectedModels((m) => ({ ...m, text: id }))}
              placeholder="Search text models..."
            />
          ) : (
            <input
              type="text"
              value={selectedModels.text}
              onChange={(e) => setSelectedModels((m) => ({ ...m, text: e.target.value }))}
              style={inputStyle}
              className="border-(--color-border) dark:border-(--color-dark-border)"
            />
          )}
        </div>

        {/* Vision model */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>Vision (PDF routing, image triage, correction)</div>
          {models ? (
            <SearchableSelect
              options={models.vision}
              value={selectedModels.vision}
              onChange={(id) => setSelectedModels((m) => ({ ...m, vision: id }))}
              placeholder="Search vision models..."
            />
          ) : (
            <input
              type="text"
              value={selectedModels.vision}
              onChange={(e) => setSelectedModels((m) => ({ ...m, vision: e.target.value }))}
              style={inputStyle}
              className="border-(--color-border) dark:border-(--color-dark-border)"
            />
          )}
        </div>

        {/* Image Gen model */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>Image Generation (article hero images)</div>
          {models ? (
            <SearchableSelect
              options={models.imageGen}
              value={selectedModels.imageGen}
              onChange={(id) => setSelectedModels((m) => ({ ...m, imageGen: id }))}
              placeholder="Search image gen models..."
            />
          ) : (
            <input
              type="text"
              value={selectedModels.imageGen}
              onChange={(e) => setSelectedModels((m) => ({ ...m, imageGen: e.target.value }))}
              style={inputStyle}
              className="border-(--color-border) dark:border-(--color-dark-border)"
            />
          )}
        </div>

        {/* TTS Fast model */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>TTS Fast</div>
          <SearchableSelect
            options={TTS_FAST_MODELS.filter((m) => {
              if (!m.requiredKey) return true;
              if (m.requiredKey === "gemini") return settings?.hasGeminiKey;
              if (m.requiredKey === "deepinfra") return settings?.hasDeepInfraKey;
              if (m.requiredKey === "fal") return settings?.hasFalKey;
              return false;
            })}
            value={selectedModels.ttsFast}
            onChange={(id) => setSelectedModels((m) => ({ ...m, ttsFast: id }))}
            placeholder="Search fast TTS models..."
          />
        </div>

        {/* TTS Full model */}
        <div style={{ marginBottom: "0.75rem" }}>
          <div style={{ fontSize: "0.7rem", fontWeight: 500, marginBottom: "0.25rem" }}>TTS Full</div>
          <SearchableSelect
            options={[
              ...TTS_FULL_MODELS.filter((m) => {
                if (!m.requiredKey) return true;
                if (m.requiredKey === "gemini") return settings?.hasGeminiKey;
                if (m.requiredKey === "deepinfra") return settings?.hasDeepInfraKey;
                if (m.requiredKey === "fal") return settings?.hasFalKey;
                if (m.requiredKey === "fish") return settings?.hasFishKey;
                return false;
              }),
              ...Object.values(voiceSkins)
                .filter((v) => v.status === "ready")
                .map((v) => ({ id: `voice:${v.id}`, name: `My voice: ${v.displayName}` })),
            ]}
            value={selectedModels.ttsFull}
            onChange={(id) => setSelectedModels((m) => ({ ...m, ttsFull: id }))}
            placeholder="Search full TTS models..."
          />
        </div>

        <button
          onClick={handleSaveModels}
          disabled={saving}
          style={{ ...btnStyle, fontWeight: 600 }}
          className="hover:opacity-80 transition-opacity disabled:opacity-50"
        >
          Save Models
        </button>
      </div>
    </div>
  );
}
