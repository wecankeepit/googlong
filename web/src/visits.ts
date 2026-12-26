/**
 * The left rail's entries as this browser caches them and the account stores them (since
 * 2026-11-23, `users/{uid}/visits` through the `history` callable), and the one reader of both.
 *
 * Kept apart from App.tsx so the reader can be tested: it once returned only `q` and `at`, which
 * silently dropped the chosen pair on every page load. A revisit after a reload then derived again,
 * bought a second search under the typed words, and showed an empty panel, because the panel's
 * answers are stored on the search the chosen query ran (found 2026-11-23, "robot animation",
 * whose picker choice had run "robot animation techniques").
 */
/**
 * A remembered search. `at` is absent for everything stored before the rail existed.
 *
 * **Both shapes are read rather than migrated.** A rail blank for every entry written before today
 * is a worse first impression than one with some undated rows, and the same reasoning as leaving
 * `RUBRIC_VERSION` unbumped applies: old records stay valid, new ones are richer, and the reader is
 * never asked to care which is which.
 */
export interface Visit {
  q: string;
  at?: number;
  /**
   * The pair the reader chose for these words, so a revisit replays it instead of asking again.
   *
   * Absent on entries written before the picker existed, and on a query that arrived by URL — both
   * fall back to deriving, which is what the app did for all of history. **The popup is never shown
   * on a revisit**: the choice was already made for these words, and asking again on every visit is
   * the nag that trains people to dismiss it.
   */
  ran?: string;
  brief?: string;
  /**
   * The stored search this visit showed (its `searches` id), so a revisit — from any device signed
   * into the account — opens that answer instead of buying the search again. Absent until the
   * search's response is known, and on everything written before 2026-11-23.
   */
  key?: string;
}

const kept = (t: unknown): string | undefined => (typeof t === "string" && /\S/u.test(t) ? t : undefined);
const searchKey = (t: unknown): string | undefined => (typeof t === "string" && /^[0-9a-f]{40}$/.test(t) ? t : undefined);

/**
 * Parse the history: this browser's stored copy (a JSON string) or the server's list (already an
 * array). One reader for both, so the two can never disagree about what an entry is. Anything
 * unreadable is an empty rail; an entry is never half-kept.
 */
export function parseVisits(raw: unknown, max: number): Visit[] {
  let arr: unknown;
  try {
    arr = typeof raw === "string" ? (raw ? JSON.parse(raw) : []) : (raw ?? []);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  return arr
    .map((x): Visit | null => {
      // The bare string is what every entry looked like until the rail was built.
      if (typeof x === "string") return { q: x };
      if (x && typeof x === "object" && typeof (x as Visit).q === "string") {
        const v = x as Visit;
        const ran = kept(v.ran);
        const brief = kept(v.brief);
        const key = searchKey(v.key);
        return { q: v.q, at: typeof v.at === "number" ? v.at : undefined, ...(ran ? { ran } : {}), ...(brief ? { brief } : {}), ...(key ? { key } : {}) };
      }
      return null;
    })
    .filter((v): v is Visit => v !== null)
    .slice(0, max);
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * The server's list, adopted over what the rail shows now.
 *
 * The server is the record, so its list replaces this browser's — except for visits made on this
 * page since the list was asked for (`since`): their saves may have reached the server after it
 * answered, and dropping them would make a search vanish from the rail the moment the list landed.
 */
export function adoptServerList(server: Visit[], shown: Visit[], since: number, max: number): Visit[] {
  const fresh = shown.filter((v) => (v.at ?? 0) >= since && !server.some((s) => same(s.q, v.q) && (s.at ?? 0) >= (v.at ?? 0)));
  return [...fresh, ...server.filter((s) => !fresh.some((v) => same(s.q, v.q)))].slice(0, max);
}

/**
 * The rail with `key` attached to the entry for `q`, and that entry, or null when there is nothing
 * to change — no entry for these words (a `?q=` load is not in the history), or it already has it.
 */
export function withKey(list: Visit[], q: string, key: string): { list: Visit[]; entry: Visit } | null {
  const i = list.findIndex((v) => same(v.q, q));
  if (i < 0 || list[i].key === key) return null;
  const entry = { ...list[i], key };
  return { list: list.map((v, j) => (j === i ? entry : v)), entry };
}
