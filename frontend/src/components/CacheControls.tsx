import { useState, useEffect, useCallback, useMemo } from "react";
import type { TtsFileMeta } from "../types";
import {
  getCacheStatus,
  cacheArticleText,
  deleteCachedArticle,
  downloadAndCacheAudio,
  deleteCachedAudio,
  deleteCachedSync,
  fmtWordCount,
  fmtDuration,
  type CacheStatus,
} from "../services/cache";
import {
  triggerTtsSync,
  deleteTtsSync,
  reprocessArticle,
  generateTts,
  generateFastTts,
} from "../services/api";
import { useTapActions } from "../hooks/useTapActions";
import { useOnline } from "../hooks/useOnline";
import ConfirmModal from "./ConfirmModal";

interface Props {
  articleId: string;
  level: string;
  articleTitle: string;
  fullText: string;
  fullHtml?: string;
  hearText?: string;
  hearHtml?: string;
  pdfWordCount?: number;
  eyesSource?: "html";
  processedAt?: Date;
  ttsFiles?: Record<string, TtsFileMeta>;
  hasSyncData?: boolean;
  selectedTier: "fast" | "full" | null;
  onSelectTier: (tier: "fast" | "full") => void;
  /** Cache-key suffix for a selected custom voice (e.g. "--vs_abc"), or "". */
  fullKeySuffix?: string;
  /** Called when html/pdf regeneration starts, so parent can navigate away. */
  onHtmlPdfRegenerateStart?: () => void;
}

function fmtCacheDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  const h = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${y}${m}${day}-${h}${min}`;
}

function fmtProcessedDate(d?: Date): string | undefined {
  if (!d) return undefined;
  return fmtCacheDate(d.getTime());
}

type BusyKind = null | "cloud" | "local";

interface ItemState {
  cloudPresent: boolean;
  localPresent: boolean;
  busy: BusyKind;
}

/** The `fast` tier renders with the global fast model — it has no voice dimension. */
function suffixFor(tier: "fast" | "full", fullKeySuffix: string): string {
  return tier === "full" ? fullKeySuffix : "";
}

export default function CacheControls({
  articleId,
  level,
  articleTitle,
  fullText,
  fullHtml,
  hearText,
  hearHtml,
  pdfWordCount,
  eyesSource,
  processedAt,
  ttsFiles,
  hasSyncData,
  selectedTier,
  onSelectTier,
  fullKeySuffix = "",
  onHtmlPdfRegenerateStart,
}: Props) {
  const [status, setStatus] = useState<CacheStatus | null>(null);
  const [busyMap, setBusyMap] = useState<Record<string, BusyKind>>({});
  const [confirm, setConfirm] = useState<null | {
    title: string;
    body: string;
    onConfirm: () => void;
  }>(null);

  const online = useOnline();

  const refresh = useCallback(async () => {
    try {
      const s = await getCacheStatus(articleId, level, fullKeySuffix);
      setStatus(s);
    } catch {
      // IndexedDB unavailable
    }
  }, [articleId, level, fullKeySuffix]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Refresh when AudioPlayer (or any other part of the app) caches audio
  // in the background.
  useEffect(() => {
    const onCached = (e: Event) => {
      const detail = (e as CustomEvent).detail as { articleId?: string } | undefined;
      if (!detail || detail.articleId === articleId) void refresh();
    };
    window.addEventListener("bitsin:audioCached", onCached);
    return () => window.removeEventListener("bitsin:audioCached", onCached);
  }, [articleId, refresh]);

  const fastMeta = ttsFiles?.[`fast-${level}`];
  const fullMeta = ttsFiles?.[`full-${level}${fullKeySuffix}`]
    || (fullKeySuffix ? undefined : ttsFiles?.[`gemini-${level}`]);

  const setBusy = (id: string, kind: BusyKind) =>
    setBusyMap((m) => ({ ...m, [id]: kind }));

  // --- Actions ---------------------------------------------------------

  const toggleLocalText = async () => {
    setBusy("html", "local");
    try {
      if (status?.text) await deleteCachedArticle(articleId);
      else {
        await cacheArticleText(articleId, {
          title: articleTitle,
          fullText,
          fullHtml,
          hearText,
          hearHtml,
        });
      }
      await refresh();
    } finally { setBusy("html", null); }
  };

  const toggleLocalAudio = async (tier: "fast" | "full") => {
    const meta = tier === "fast" ? fastMeta : fullMeta;
    const cached = tier === "fast" ? status?.fastAudio : status?.fullAudio;
    const suffix = suffixFor(tier, fullKeySuffix);
    setBusy(tier, "local");
    try {
      if (cached) {
        // Delete under whichever key the blob actually landed on: a legacy
        // default-voice blob may still be sitting on the `gemini` tier.
        await deleteCachedAudio(articleId, level, cached.tier, cached.voiceSuffix ?? suffix);
      } else if (meta?.audioUrl) {
        await downloadAndCacheAudio(meta.audioUrl, articleId, level, tier, meta.durationSec, suffix);
      }
      await refresh();
    } catch (err) {
      console.error(`toggleLocalAudio(${tier}) failed:`, err);
    } finally { setBusy(tier, null); }
  };

  const regenHtmlPdf = async () => {
    setBusy("html", "cloud");
    try {
      onHtmlPdfRegenerateStart?.();
      await reprocessArticle(articleId);
    } catch (err) {
      console.error("reprocessArticle failed:", err);
    } finally { setBusy("html", null); }
  };

  const regenAudio = async (tier: "fast" | "full") => {
    const id = tier;
    const suffix = suffixFor(tier, fullKeySuffix);
    setBusy(id, "cloud");
    try {
      try { await deleteCachedAudio(articleId, level, tier, suffix); } catch { /* ok */ }
      if (tier === "fast") await generateFastTts(articleId, level, { force: true });
      else await generateTts(articleId, level, { force: true });
      setBusy(id, "local");
      const meta = tier === "fast" ? fastMeta : fullMeta;
      if (meta?.audioUrl) {
        await downloadAndCacheAudio(meta.audioUrl, articleId, level, tier, meta.durationSec, suffix);
      }
      await refresh();
    } catch (err) {
      console.error(`regenAudio(${tier}) failed:`, err);
    } finally { setBusy(id, null); }
  };

  const regenSync = async () => {
    setBusy("sync", "cloud");
    try {
      await deleteTtsSync(articleId, level, fullKeySuffix);
      await deleteCachedSync(articleId, level, fullKeySuffix).catch(() => {});
      await triggerTtsSync(articleId, level, fullKeySuffix);
    } catch (err) {
      console.error("regenSync failed:", err);
    } finally { setBusy("sync", null); }
  };

  // --- Item descriptors -----------------------------------------------

  const items = useMemo(() => {
    const list: {
      id: string;
      label: string;
      detail?: string;
      state: ItemState;
      playTier?: "fast" | "full";
      canToggleLocal: boolean;
      hasCloudAction: boolean;
      confirmCopy: { title: string; body: string };
      onToggleLocal: () => void;
      onRegenerate: () => void;
    }[] = [];

    // html/pdf item — cloud presence = article text exists in Firestore (always
    // true if we're rendering this page), local = IndexedDB article text cache.
    {
      const earWc = (hearText || fullText || "").split(/\s+/).filter(Boolean).length;
      const num = fmtWordCount(earWc);
      const den = pdfWordCount ? fmtWordCount(pdfWordCount) : null;
      const ratio = `${num}${den ? `/${den}` : ""}`;
      const detail = fmtProcessedDate(processedAt);
      const fromHtml = eyesSource === "html";
      list.push({
        id: "html",
        label: fromHtml ? `html ${num}` : `html/pdf ${ratio}`,
        detail,
        state: {
          cloudPresent: true,
          localPresent: !!status?.text,
          busy: busyMap.html || null,
        },
        canToggleLocal: true,
        hasCloudAction: true,
        confirmCopy: fromHtml ? {
          title: "Rebuild from reader HTML",
          body: "This rebuilds the article text from the stored reader HTML and images. Audio is kept.\n\nContinue?",
        } : {
          title: "Re-run PDF extraction pipeline",
          body: "This will delete the extracted text, all generated audio, and sync data — then re-run the PDF→HTML pipeline from scratch. The article will be unavailable until processing completes (can take several minutes).\n\nContinue?",
        },
        onToggleLocal: toggleLocalText,
        onRegenerate: regenHtmlPdf,
      });
    }

    if (fastMeta) {
      list.push({
        id: "fast",
        label: `${fmtDuration(fastMeta.durationSec)} fast`,
        state: {
          cloudPresent: true,
          localPresent: !!status?.fastAudio,
          busy: busyMap.fast || null,
        },
        playTier: "fast",
        canToggleLocal: true,
        hasCloudAction: true,
        confirmCopy: {
          title: "Regenerate fast audio",
          body: "This will delete the current fast audio from the cloud and this device, then regenerate it.\n\nContinue?",
        },
        onToggleLocal: () => toggleLocalAudio("fast"),
        onRegenerate: () => regenAudio("fast"),
      });
    }

    if (fullMeta) {
      list.push({
        id: "full",
        label: `${fmtDuration(fullMeta.durationSec)} slow`,
        state: {
          cloudPresent: true,
          localPresent: !!status?.fullAudio,
          busy: busyMap.full || null,
        },
        playTier: "full",
        canToggleLocal: true,
        hasCloudAction: true,
        confirmCopy: {
          title: "Regenerate slow (HD) audio",
          body: "This will delete the current slow audio from the cloud and this device, delete sync data, then regenerate both. Slow audio generation can take a few minutes.\n\nContinue?",
        },
        onToggleLocal: () => toggleLocalAudio("full"),
        onRegenerate: () => regenAudio("full"),
      });
    }

    if (fastMeta || fullMeta) {
      list.push({
        id: "sync",
        label: "sync",
        state: {
          cloudPresent: !!hasSyncData,
          // Mirrored into our own IndexedDB store whenever the sync doc is read
          // (ArticlePage) or an article is pinned — so this is real local truth.
          localPresent: !!status?.sync,
          busy: busyMap.sync || null,
        },
        // Sync has no independent phone/local toggle: cloud ← == phone state.
        // Single-click acts as a generate-or-delete cloud action.
        canToggleLocal: false,
        hasCloudAction: true,
        confirmCopy: {
          title: "Regenerate sync data",
          body: "This will delete existing word-level timestamps and re-run speech-to-text over the slow audio to generate new ones. Usually takes 1-3 minutes.\n\nContinue?",
        },
        onToggleLocal: () => {
          // For sync, single-tap toggles cloud presence directly:
          // present → delete; absent → generate. No modal.
          if (hasSyncData) {
            setBusy("sync", "cloud");
            deleteTtsSync(articleId, level, fullKeySuffix)
              .then(() => deleteCachedSync(articleId, level, fullKeySuffix))
              .then(() => refresh())
              .catch((e) => console.error("deleteTtsSync failed:", e))
              .finally(() => setBusy("sync", null));
          } else {
            regenSync();
          }
        },
        onRegenerate: regenSync,
      });
    }

    // Offline: every ☁ action is a callable that would hang. Keep the ▣ delete
    // path live — throwing away a local copy is exactly what you'd want to do
    // on a plane that's running out of disk.
    if (!online) {
      for (const it of list) {
        it.hasCloudAction = false;
        it.canToggleLocal = it.id !== "sync" && it.state.localPresent;
      }
    }

    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, busyMap, ttsFiles, hasSyncData, pdfWordCount, eyesSource, processedAt, fullKeySuffix, online]);

  return (
    <>
      {items.map((it, idx) => (
        <span key={it.id} style={{ display: "inline-flex", alignItems: "center", gap: "0.375rem" }}>
          {idx > 0 && <span style={{ opacity: 0.4 }}>|</span>}
          <CacheItem
            item={it}
            selected={it.playTier ? selectedTier === it.playTier : false}
            onSelectTier={it.playTier ? () => onSelectTier(it.playTier!) : undefined}
            onRequestConfirm={(title, body, action) =>
              setConfirm({ title, body, onConfirm: () => { setConfirm(null); action(); } })
            }
          />
        </span>
      ))}
      {confirm && (
        <ConfirmModal
          title={confirm.title}
          body={confirm.body}
          confirmLabel="Yes, regenerate"
          destructive
          onConfirm={confirm.onConfirm}
          onCancel={() => setConfirm(null)}
        />
      )}
    </>
  );
}

/**
 * A single row-item rendered as:
 *   [☁] [📱] label detail [▶]
 *
 *  - Single tap on the item (anywhere except the play icon) toggles the phone
 *    (local) state when cloud is present. For `sync`, it directly flips the
 *    cloud state since sync has no separate local cache.
 *  - Double-click (desktop) or long-press (mobile) opens the confirm modal
 *    which, on accept, wipes cloud + local and regenerates both.
 *  - The play icon (fast/slow only) selects that tier as the playback source.
 */
function CacheItem({
  item,
  selected,
  onSelectTier,
  onRequestConfirm,
}: {
  item: {
    id: string;
    label: string;
    detail?: string;
    state: ItemState;
    playTier?: "fast" | "full";
    canToggleLocal: boolean;
    hasCloudAction: boolean;
    confirmCopy: { title: string; body: string };
    onToggleLocal: () => void;
    onRegenerate: () => void;
  };
  selected: boolean;
  onSelectTier?: () => void;
  onRequestConfirm: (title: string, body: string, action: () => void) => void;
}) {
  const { cloudPresent, localPresent, busy } = item.state;
  const singleEnabled =
    busy === null &&
    (item.id === "sync" ? item.hasCloudAction : cloudPresent && item.canToggleLocal);

  const tap = useTapActions(
    () => { if (singleEnabled) item.onToggleLocal(); },
    () => {
      if (busy) return;
      if (!item.hasCloudAction) return;
      onRequestConfirm(item.confirmCopy.title, item.confirmCopy.body, item.onRegenerate);
    },
    { disabled: busy !== null },
  );

  const cloudGlyph = busy === "cloud" ? "◐" : "☁";
  const phoneGlyph = busy === "local" ? "◐" : "▣";
  // Using ▣ as a compact "phone/device" mark. Alternatives: ◉, ▢, ⊡.
  // Using ◐ for the spinner because it has clear rotational asymmetry
  // that reads as "spinning" when rotated.

  const cloudOpacity = busy === "cloud" ? 1 : !item.hasCloudAction ? 0.15 : cloudPresent ? 1 : 0.3;
  const phoneOpacity = busy === "local" ? 1 : localPresent ? 1 : 0.3;

  return (
    <span
      className={busy ? "cache-item-busy" : undefined}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "0.25rem",
        cursor: singleEnabled ? "pointer" : busy ? "wait" : "default",
        userSelect: "none",
      }}
      title={
        busy === "cloud" ? "Regenerating…" :
        busy === "local" ? "Working locally…" :
        !item.hasCloudAction
          ? (localPresent ? "Offline — tap to delete the local copy" : "Offline — not available on this device") :
        !cloudPresent && item.id !== "sync" ? "Not yet available on server" :
        item.id === "sync"
          ? (cloudPresent ? "Tap to delete sync; double-click / long-press to regenerate" : "Tap to generate sync data")
          : (localPresent ? "Tap to delete local copy; double-click / long-press to force regenerate" : "Tap to download to this device; double-click / long-press to force regenerate")
      }
      {...tap}
    >
      <span
        aria-hidden
        className={busy === "cloud" ? "cache-spin" : undefined}
        style={{ opacity: cloudOpacity, fontSize: "0.75rem", lineHeight: 1, display: "inline-block" }}
      >
        {cloudGlyph}
      </span>
      <span
        aria-hidden
        className={busy === "local" ? "cache-spin" : undefined}
        style={{ opacity: phoneOpacity, fontSize: "0.75rem", lineHeight: 1, display: "inline-block" }}
      >
        {phoneGlyph}
      </span>
      <span style={{ opacity: busy ? 0.6 : 0.9 }}>{item.label}</span>
      {item.detail && <span style={{ opacity: 0.5 }}>{item.detail}</span>}
      {item.playTier && localPresent && (
        <button
          onClick={(e) => { e.stopPropagation(); onSelectTier?.(); }}
          onDoubleClick={(e) => e.stopPropagation()}
          onTouchEnd={(e) => e.stopPropagation()}
          className="hover:opacity-100"
          style={{
            background: "none",
            border: "none",
            padding: 0,
            marginLeft: "0.15rem",
            cursor: "pointer",
            fontSize: "0.75rem",
            lineHeight: 1,
            opacity: selected ? 1 : 0.35,
          }}
          title={selected ? "Selected for playback" : "Click to select this tier for playback"}
          aria-label={selected ? "Selected for playback" : "Select for playback"}
        >
          ▶
        </button>
      )}
    </span>
  );
}
