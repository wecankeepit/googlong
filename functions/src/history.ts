/**
 * The left rail's search history, kept under the account (`users/{uid}/visits/{id}`).
 *
 * The operator asked for the history and the results to be "stored on the server so they fast and
 * cheap to retrieve from anywhere signed into the same account". Until 2026-11-23 the rail lived
 * only in each browser's localStorage, so a second device started empty and a revisit there bought
 * the search again. Everything that decides what is stored lives here, apart from Firestore, so it
 * can be tested offline against an in-memory store; `index.ts` only supplies the store.
 */
import { createHash } from "node:crypto";
import { visitedBy } from "./seats.js";

/** What the rail can show. The page shows the same number, so nothing listed is hidden. */
export const HISTORY_LIST_MAX = 100;
/** One call's entries: a device's whole local history fits, with room to spare. */
export const HISTORY_SAVE_MAX = 200;
/** Long enough for a pasted prompt, which is what the derivation path exists for. */
export const HISTORY_Q_MAX = 2000;
export const HISTORY_BRIEF_MAX = 4000;
/** A clock a day fast is a skewed laptop; anything further ahead would pin an entry to the top. */
const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;
const SEARCH_KEY = /^[0-9a-f]{40}$/;

export interface StoredVisit {
  q: string;
  /**
   * When the search was made, epoch ms. **0 means undated**: entries written before the rail had
   * timestamps have none, and the list orders on this field, so a missing one would drop them from
   * the listing altogether rather than put them last.
   */
  at: number;
  ran?: string;
  brief?: string;
  /** The `searches` document the visit showed, so a revisit can open it instead of buying it again. */
  key?: string;
}

export class HistoryRefusal extends Error {}

/** A `searches` document id: sha1 hex, which is all `search` ever writes. */
export function isSearchKey(v: unknown): v is string {
  return typeof v === "string" && SEARCH_KEY.test(v);
}

/**
 * The params to replay a stored search under, or null when it must not be replayed.
 *
 * **Only the caller's own searches**: a document with no visit of theirs on it is refused, as
 * `seatAsk` refuses one, so a key read off somebody else's screen opens nothing. The params come
 * from the document, not from the device asking — that is the point, because the device's own
 * settings (sources, language, curated sets) are what made the same words a different key on a
 * second machine. A null here is never an error to the page: `search` runs an ordinary search.
 */
export function replayParams(doc: unknown, uid: string | undefined): Record<string, unknown> | null {
  if (!doc || typeof doc !== "object") return null;
  const d = doc as { traces?: unknown; params?: unknown; results?: unknown };
  if (!visitedBy(d.traces, uid)) return null;
  if (!Array.isArray(d.results)) return null;
  const p = d.params;
  if (!p || typeof p !== "object" || Array.isArray(p)) return null;
  if (typeof (p as { query?: unknown }).query !== "string") return null;
  return p as Record<string, unknown>;
}

/**
 * The document id: the lower-cased words, hashed. The rail already treats two spellings that differ
 * only in case as one entry, so the store must too, or a second device would show both.
 */
export function visitId(q: string): string {
  return createHash("sha1").update(q.toLowerCase()).digest("hex");
}

const text = (v: unknown, max: number, what: string): string | undefined => {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") throw new HistoryRefusal(`${what} must be a string`);
  if (v.length > max) throw new HistoryRefusal(`${what} is longer than ${max} characters`);
  // A blank choice is no choice; the page's reader drops it the same way.
  return /\S/u.test(v) ? v : undefined;
};

/** One entry as a caller sent it, checked field by field. Throws `HistoryRefusal` on anything off. */
export function parseVisit(raw: unknown, now: number): StoredVisit {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new HistoryRefusal("an entry must be an object");
  const r = raw as Record<string, unknown>;
  const q = text(r.q, HISTORY_Q_MAX, "q");
  if (!q) throw new HistoryRefusal("q is required");
  let at = 0;
  if (r.at !== undefined && r.at !== null) {
    if (typeof r.at !== "number" || !Number.isInteger(r.at) || r.at < 0 || r.at > now + FUTURE_SLACK_MS) {
      throw new HistoryRefusal("at must be a time in epoch milliseconds, not in the future");
    }
    at = r.at;
  }
  const ran = text(r.ran, HISTORY_Q_MAX, "ran");
  const brief = text(r.brief, HISTORY_BRIEF_MAX, "brief");
  let key: string | undefined;
  if (r.key !== undefined && r.key !== null) {
    if (!isSearchKey(r.key)) throw new HistoryRefusal("key must be a search id (40 hex characters)");
    key = r.key;
  }
  // Built field by field so an absent value is absent, never `undefined`, in what is written.
  return { q, at, ...(ran && ran !== q ? { ran } : {}), ...(brief ? { brief } : {}), ...(key ? { key } : {}) };
}

/**
 * What to write when `incoming` arrives for an entry that may already exist; `null` writes nothing.
 *
 * **A newer `at` replaces; an older one is ignored; an equal one merges.** The page saves a visit
 * twice with one timestamp — once when the search starts, again with the result's key when it
 * arrives — and both saves are fire-and-forget, so they can land in either order. Merging on a tie,
 * with the incoming fields winning and a key never lost to a save that lacks one, makes the order
 * not matter. The one-time upload of a device's old history is the case for "older is ignored": it
 * must never overwrite what another device did since.
 */
export function mergeVisit(existing: StoredVisit | null, incoming: StoredVisit): StoredVisit | null {
  if (!existing || incoming.at > existing.at) return incoming;
  if (incoming.at < existing.at) return null;
  const merged: StoredVisit = { ...existing, ...incoming };
  if (!incoming.key && existing.key) merged.key = existing.key;
  // Same words, same time, same fields: nothing to write.
  return JSON.stringify(merged) === JSON.stringify(existing) ? null : merged;
}

/** A stored entry read back for the page: undated is absent rather than 1970. */
export function listView(v: StoredVisit): Omit<StoredVisit, "at"> & { at?: number } {
  const { at, ...rest } = v;
  return at > 0 ? { ...rest, at } : rest;
}

/** The store, as `index.ts` supplies it for one user. `update` is atomic, as a transaction is. */
export interface HistoryStore {
  /** Read the entry, call `fn`, and write what it returns unless that is null. Resolves to whether it wrote. */
  update(id: string, fn: (existing: StoredVisit | null) => StoredVisit | null): Promise<boolean>;
  /** Newest first by `at`, at most `limit`. */
  list(limit: number): Promise<unknown[]>;
  /** Delete every entry; resolves to how many there were. */
  clear(): Promise<number>;
}

export type HistoryRequest =
  | { op: "list" }
  | { op: "save"; entry?: unknown; entries?: unknown }
  | { op: "clear" };

export type HistoryResponse =
  | { visits: ReturnType<typeof listView>[] }
  | { saved: number; received: number }
  | { cleared: number };

/** The `history` callable's whole behaviour, minus authentication. Throws `HistoryRefusal`. */
export async function historyOp(store: HistoryStore, data: unknown, now: number): Promise<HistoryResponse> {
  const req = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  if (req.op === "list") {
    const rows = await store.list(HISTORY_LIST_MAX);
    // Read back through the same check as a write, so a document edited by hand cannot reach the
    // page in a shape the page was never promised. An unreadable row is skipped, not fatal.
    const visits: ReturnType<typeof listView>[] = [];
    for (const row of rows) {
      try {
        visits.push(listView(parseVisit(row, Number.MAX_SAFE_INTEGER)));
      } catch {
        // skipped, as above
      }
    }
    return { visits };
  }
  if (req.op === "save") {
    const raw = req.entries !== undefined ? req.entries : req.entry !== undefined ? [req.entry] : undefined;
    if (!Array.isArray(raw)) throw new HistoryRefusal("save needs entry or entries");
    if (raw.length > HISTORY_SAVE_MAX) throw new HistoryRefusal(`at most ${HISTORY_SAVE_MAX} entries a call`);
    // Every entry is checked before anything is written, so a refused call has written nothing.
    const parsed = raw.map((r) => parseVisit(r, now));
    let saved = 0;
    // One at a time: an upload may carry two spellings of the same words, and both go through the
    // same merge against whatever the first one wrote.
    for (const v of parsed) {
      if (await store.update(visitId(v.q), (existing) => mergeVisit(existing, v))) saved++;
    }
    return { saved, received: parsed.length };
  }
  if (req.op === "clear") return { cleared: await store.clear() };
  throw new HistoryRefusal("op must be list, save or clear");
}
