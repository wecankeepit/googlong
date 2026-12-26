import { useCallback, useState } from "react";
import { BY_HAND, LEVEL_KEY, TICKS_KEY, initialLevel, initialTicks, modelKey, pickModel, type SeatSiteView } from "./seats";

/**
 * Which panel sites are ticked, the level they are asked at, and the model each is asked for when
 * models are chosen by hand — one set of picks, shared by the
 * picker's panel box and the right panel's "add panel search", remembered in this browser.
 *
 * Storage is read and written only inside `try`: a private window or blocked site data leaves the
 * picks for this page only, and the first use ticks every drivable site.
 */
function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage closed: the pick holds for this page only.
  }
}

export interface SeatPicksState {
  ticked: string[];
  models: Record<string, string | null>;
  level: number | null;
  /** Take a catalog's sites: the remembered ticks and models, kept to what it offers. Call where the catalog arrives. */
  adopt: (views: SeatSiteView[]) => void;
  tick: (site: string, on: boolean) => void;
  choose: (site: string, label: string) => void;
  setLevel: (n: number | null) => void;
}

export function useSeatPicks(): SeatPicksState {
  const [ticked, setTicked] = useState<string[]>([]);
  const [models, setModels] = useState<Record<string, string | null>>({});
  const [level, setLevelState] = useState<number | null>(null);
  const setLevel = useCallback((n: number | null) => {
    setLevelState(n);
    remember(LEVEL_KEY, n === null ? BY_HAND : String(n));
  }, []);
  const adopt = useCallback((views: SeatSiteView[]) => {
    setTicked(initialTicks(views, stored(TICKS_KEY)));
    setLevelState(initialLevel(views, stored(LEVEL_KEY)));
    setModels(Object.fromEntries(views.map((v) => [v.site, pickModel(v, stored(modelKey(v.site)))])));
  }, []);
  const tick = useCallback((site: string, on: boolean) => {
    setTicked((t) => {
      const next = on ? [...new Set([...t, site])] : t.filter((x) => x !== site);
      remember(TICKS_KEY, JSON.stringify(next));
      return next;
    });
  }, []);
  const choose = useCallback((site: string, label: string) => {
    setModels((m) => ({ ...m, [site]: label }));
    remember(modelKey(site), label);
  }, []);
  return { ticked, models, level, adopt, tick, choose, setLevel };
}
