/**
 * Runs before anything else on the page (main.tsx): takes a handed-over page out of the address, so that neither the history nor
 * anything that notes the address keeps it, and holds it for this tab, so that a reload or a sign-in doesn't lose it.
 */
const KEY = "bitsin:handed";
let held = "";

if (window.location.pathname === "/save" && window.location.hash.startsWith("#1.")) {
  held = window.location.hash.slice(1);
  window.history.replaceState(null, "", "/save");
  try { sessionStorage.setItem(KEY, held); } catch { try { sessionStorage.removeItem(KEY); } catch { /* no storage: this visit only */ } }
}

export function handed(): string {
  if (held) return held;
  try { return sessionStorage.getItem(KEY) || ""; } catch { return ""; }
}
