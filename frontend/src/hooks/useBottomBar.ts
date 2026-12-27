import { useCallback, useRef } from "react";

/**
 * For a bar fixed to the bottom: `ref={useBottomBar()}` leaves as much room at the end of the page as the bar is tall, so that nothing,
 * the prompt box's answers included, ends up under it.
 */
export function useBottomBar(): (bar: HTMLElement | null) => void {
  const watching = useRef<ResizeObserver | null>(null);
  return useCallback((bar) => {
    watching.current?.disconnect();
    watching.current = null;
    const leave = (room: string) => {
      document.body.style.paddingBottom = room;
      // What is scrolled into view stops above the bar.
      document.documentElement.style.scrollPaddingBottom = room && `calc(${room} + var(--wikiware-room, 0px))`;
    };
    if (!bar) return leave("");
    watching.current = new ResizeObserver(() => leave(`${bar.offsetHeight}px`));
    watching.current.observe(bar);
  }, []);
}
