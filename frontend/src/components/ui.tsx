import { useAccount } from "../box";
import { useSettings } from "../hooks/useSettings";

export const MUTED = "text-(--color-muted) dark:text-(--color-dark-muted)";
export const ACCENT = "text-(--color-accent) dark:text-(--color-dark-accent)";
export const QUIET = "inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-opacity hover:opacity-80 disabled:opacity-50 disabled:cursor-not-allowed text-xs px-3 py-1.5 bg-(--color-surface-dim) dark:bg-(--color-dark-surface)";
export const STRONG = "inline-flex items-center gap-1 rounded-lg font-medium cursor-pointer transition-opacity hover:opacity-80 disabled:opacity-50 text-xs px-3 py-1.5 bg-(--color-ink) dark:bg-(--color-dark-ink) text-(--color-paper) dark:text-(--color-dark-paper)";
export const FIELD = "w-full px-3 py-2 rounded-lg text-sm bg-(--color-surface) dark:bg-(--color-dark-surface) border border-(--color-border) dark:border-(--color-dark-border) text-(--color-ink) dark:text-(--color-dark-ink) placeholder:text-(--color-muted) dark:placeholder:text-(--color-dark-muted) focus:outline-none focus:ring-2 focus:ring-(--color-accent)/30";
export const LINE = "border-(--color-border) dark:border-(--color-dark-border)";

/** Which AI answers here, and the way to another. The same choice as in the prompt box. */
export function AiLine({ className = "" }: { className?: string }) {
  const { text, button, busy, on, act } = useAccount();
  const plans = !on && !!useSettings()?.subscriptions;
  return (
    <p data-public data-keep data-story="account" className={`text-xs ${MUTED} ${className}`}>
      {plans ? "Your own subscriptions answer, through bloomwinnow." : text}{" "}
      <button type="button" disabled={busy} onClick={act} className="underline underline-offset-2 cursor-pointer hover:text-(--color-ink) dark:hover:text-(--color-dark-ink) disabled:opacity-50">{plans ? "Use another account" : button}</button>
    </p>
  );
}

export function Problem({ children, again }: { children: string; again?: () => void }) {
  return (
    <p role="alert" className="text-sm text-red-700 dark:text-red-300">
      {children}{again && <>{" "}<button type="button" onClick={again} className="underline underline-offset-2 cursor-pointer">Try again</button></>}
    </p>
  );
}
