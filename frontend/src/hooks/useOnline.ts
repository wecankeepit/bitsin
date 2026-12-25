import { useEffect, useState } from "react";

/**
 * `navigator.onLine` as reactive state.
 *
 * Caveat worth knowing: `onLine === true` only means the device has *a* network
 * interface up, not that Firestore is reachable. It's reliable in the direction
 * we care about most — airplane mode reports `false` — so we use it to skip
 * calls that would otherwise hang, never to promise that a call will succeed.
 */
export function useOnline(): boolean {
  const [online, setOnline] = useState(() =>
    typeof navigator === "undefined" ? true : navigator.onLine,
  );

  useEffect(() => {
    const up = () => setOnline(true);
    const down = () => setOnline(false);
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => {
      window.removeEventListener("online", up);
      window.removeEventListener("offline", down);
    };
  }, []);

  return online;
}
