/**
 * The prompt box at the foot of every page, for changing bitsin and asking about it. It is shared with the sibling sites (src/wikiware/,
 * never edited here) and stands outside what React draws.
 *
 * It also holds which AI answers: free models, or an AI account of the reader's own. The visitors' pages ask through that too (`own`).
 *
 * This page shows people's own articles. So the box and the record of a visit get only the words inside data-public.
 */
import { useSyncExternalStore } from "react";
import { BLOOMWINNOW } from "./wikiware/account.js";
import { startSite } from "./wikiware/site.js";

export const SERVER = import.meta.env.VITE_SERVER || `https://us-central1-${import.meta.env.VITE_FIREBASE_PROJECT_ID}.cloudfunctions.net`;

let site: ReturnType<typeof startSite> | null = null;
let version = 0;
const listeners = new Set<() => void>();

/** Before React draws: it puts back the address a sign-in at OpenRouter came from. */
export function startBox(): void {
  site = startSite({
    name: "bitsin",
    server: `${SERVER}/wikiware`,
    gateway: BLOOMWINNOW,
    tab: BLOOMWINNOW.tab,
    words: "public",
    watch: { words: "public" },
    protect: ["[data-keep]"],
    suggestions: ["What can I do here?", "Make the letters larger", "Give it a warm paper look"],
    story: "/story.json",
    changed: () => { version += 1; listeners.forEach((l) => l()); },
  });
}

export function showBox(shown: boolean): void {
  site?.host.style.setProperty("display", shown ? "block" : "none", "important");
  site?.place();
}

export const own = () => site!.own;

/** Which AI answers, for a line on the page: what it is, and the button that changes it. */
export function useAccount() {
  useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, () => version);
  const { line, on, busy } = own();
  return { ...line, on, busy, act: () => { if (on) void own().signOut(); else site!.choose(); } };
}
