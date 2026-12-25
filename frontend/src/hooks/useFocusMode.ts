import { useSyncExternalStore } from "react";

// Focus mode: article pages hide the top bar and the player footer, and the
// browser goes fullscreen where it allows (Android Chrome; not iPhone Safari).
// Persisted per device; shared between the App header and ArticlePage.
const KEY = "bitsin.focusMode";
const EVENT = "bitsin-focus-mode";

let enteredFullscreen = false;

function read(): boolean {
  try { return localStorage.getItem(KEY) === "1"; } catch { return false; }
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useFocusMode(): boolean {
  return useSyncExternalStore(subscribe, read, () => false);
}

export function exitFocusFullscreen(): void {
  if (enteredFullscreen && document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
  enteredFullscreen = false;
}

/** Call from a click handler: fullscreen requests need a user gesture. */
export function setFocusMode(on: boolean): void {
  try { localStorage.setItem(KEY, on ? "1" : "0"); } catch { /* storage unavailable */ }
  window.dispatchEvent(new Event(EVENT));
  if (!on) {
    exitFocusFullscreen();
    return;
  }
  const root = document.documentElement;
  if (!document.fullscreenElement && root.requestFullscreen) {
    root.requestFullscreen({ navigationUI: "hide" })
      .then(() => { enteredFullscreen = true; })
      .catch(() => {});
  }
}

// Leaving fullscreen we entered (Android back gesture, Esc) leaves focus mode.
if (typeof document !== "undefined") {
  document.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement && enteredFullscreen) {
      enteredFullscreen = false;
      setFocusMode(false);
    }
  });
}
