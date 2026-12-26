export const TAB_SEARCH_KEY = "googlong.tabSearch";

export interface TabSearch {
  /** `JSON.stringify` of the request body that was answered (without the page's trace). */
  body: string;
  /** The stored search's key, as the server answered it. */
  key: string;
}

/** What the tab saved, or null for anything that is not a usable entry. Never throws. */
export function parseTabSearch(raw: string | null): TabSearch | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<TabSearch> | null;
    if (!v || typeof v.body !== "string" || !v.body || typeof v.key !== "string") return null;
    const key = v.key.trim();
    return key && key.length <= 128 ? { body: v.body, key } : null;
  } catch {
    return null;
  }
}

/** The stored key to ask for, when the saved search is exactly this request; else null. */
export function tabReplayKey(saved: TabSearch | null, body: string): string | null {
  return saved && saved.body === body ? saved.key : null;
}

type Store = Pick<Storage, "getItem" | "setItem">;

/** The tab's saved search; null when storage is empty, blocked or absent (a private window, a test). */
export function readTabSearch(store: Store | undefined = globalThis.sessionStorage): TabSearch | null {
  try {
    return parseTabSearch(store?.getItem(TAB_SEARCH_KEY) ?? null);
  } catch {
    return null;
  }
}

/** Remember the search now on screen; a failure to write only costs the next reopen a fresh search. */
export function writeTabSearch(s: TabSearch, store: Store | undefined = globalThis.sessionStorage): void {
  try {
    store?.setItem(TAB_SEARCH_KEY, JSON.stringify(s));
  } catch {
    /* storage full or blocked: nothing to do */
  }
}
