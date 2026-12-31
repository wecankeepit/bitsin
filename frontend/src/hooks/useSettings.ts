import { useEffect, useState } from "react";
import { getSettings, type UserSettingsResponse } from "../services/api";

/** The reader's settings, null until they are there. A change made on the settings page is seen when a page opens. */
export function useSettings(): UserSettingsResponse | null {
  const [settings, setSettings] = useState<UserSettingsResponse | null>(null);
  useEffect(() => {
    let gone = false;
    getSettings().then((s) => { if (!gone) setSettings(s); }).catch(() => {});
    return () => { gone = true; };
  }, []);
  return settings;
}
