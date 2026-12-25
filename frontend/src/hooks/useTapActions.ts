import { useRef } from "react";

/**
 * Hook that distinguishes between:
 *  - Single tap / click  -> onSingle
 *  - Double-click (desktop) OR long-press (mobile) -> onDouble
 *
 * Attach the returned `props` object to an element (e.g. a `<span>`).
 *
 * Implementation: on desktop, a short delay after `onClick` lets us detect a
 * subsequent `onDoubleClick`. On touch devices, a 550 ms long-press timer
 * fires onDouble; a shorter touchend fires onSingle.
 */
export function useTapActions(
  onSingle: () => void,
  onDouble: () => void,
  opts?: { disabled?: boolean; longPressMs?: number; singleDelayMs?: number },
) {
  const singleTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const touchActiveRef = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);

  const longPressMs = opts?.longPressMs ?? 550;
  const singleDelayMs = opts?.singleDelayMs ?? 220;

  const clearSingleTimer = () => {
    if (singleTimerRef.current !== null) {
      window.clearTimeout(singleTimerRef.current);
      singleTimerRef.current = null;
    }
  };
  const clearLongPressTimer = () => {
    if (longPressTimerRef.current !== null) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const onClick = () => {
    if (opts?.disabled) return;
    if (touchActiveRef.current) return;
    if (singleTimerRef.current !== null) {
      clearSingleTimer();
      return;
    }
    singleTimerRef.current = window.setTimeout(() => {
      singleTimerRef.current = null;
      onSingle();
    }, singleDelayMs);
  };

  const onDoubleClick = () => {
    if (opts?.disabled) return;
    if (touchActiveRef.current) return;
    clearSingleTimer();
    onDouble();
  };

  const onTouchStart = (e: React.TouchEvent) => {
    if (opts?.disabled) return;
    touchActiveRef.current = true;
    longPressFiredRef.current = false;
    const t = e.touches[0];
    touchStartRef.current = { x: t.clientX, y: t.clientY };
    clearLongPressTimer();
    longPressTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      longPressTimerRef.current = null;
      onDouble();
    }, longPressMs);
  };

  const onTouchMove = (e: React.TouchEvent) => {
    const start = touchStartRef.current;
    if (!start) return;
    const t = e.touches[0];
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > 10 || Math.abs(dy) > 10) {
      clearLongPressTimer();
    }
  };

  const onTouchEnd = (e: React.TouchEvent) => {
    if (!touchActiveRef.current) return;
    e.preventDefault();
    clearLongPressTimer();
    if (!longPressFiredRef.current) {
      onSingle();
    }
    longPressFiredRef.current = false;
    touchStartRef.current = null;
    window.setTimeout(() => { touchActiveRef.current = false; }, 100);
  };

  const onTouchCancel = () => {
    clearLongPressTimer();
    longPressFiredRef.current = false;
    touchStartRef.current = null;
    touchActiveRef.current = false;
  };

  return { onClick, onDoubleClick, onTouchStart, onTouchMove, onTouchEnd, onTouchCancel };
}
