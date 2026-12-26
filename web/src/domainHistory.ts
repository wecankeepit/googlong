/**
 * A domain page's own search history, per domain, in this browser.
 *
 * Kept apart from the web search's history (App.tsx `Visit`): a domain query replayed as a web
 * search, or the reverse, would search the wrong corpus. Local only, like that history.
 *
 * An entry is the query and the scope it was searched in (PLAN, "The domain map"): the same words
 * over /drugs/ and over the whole corpus are two searches, and re-opening one restores its scope.
 * Entries stored before scopes were bare strings; they read back as unscoped.
 */
import { parseScope, scopeKey, type Scope } from "./scope.ts";

const HISTORY_PREFIX = "googlong.domainHistory.";
const HISTORY_MAX = 30;

export interface DomainHistoryEntry {
  q: string;
  /** Absent for the whole corpus. */
  scope?: Scope;
}

/** One stored item as an entry, or null when it is not one. A malformed scope is dropped, not widened. */
export function readEntry(x: unknown): DomainHistoryEntry | null {
  if (typeof x === "string") return { q: x };
  if (!x || typeof x !== "object") return null;
  const { q, scope } = x as { q?: unknown; scope?: unknown };
  if (typeof q !== "string") return null;
  if (scope === undefined) return { q };
  const s = parseScope(scope);
  if (typeof s === "string") return null;
  return s.prefixes.length ? { q, scope: s } : { q };
}

export function domainHistory(domain: string): DomainHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_PREFIX + domain);
    const arr: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.map(readEntry).filter((x): x is DomainHistoryEntry => x !== null) : [];
  } catch {
    return [];
  }
}

const same = (a: DomainHistoryEntry, b: DomainHistoryEntry) => a.q === b.q && scopeKey(a.scope) === scopeKey(b.scope);

export function rememberDomainQuery(domain: string, q: string, scope?: Scope | null): void {
  try {
    const entry: DomainHistoryEntry = scope && scope.prefixes.length ? { q, scope } : { q };
    const next = [entry, ...domainHistory(domain).filter((x) => !same(x, entry))].slice(0, HISTORY_MAX);
    localStorage.setItem(HISTORY_PREFIX + domain, JSON.stringify(next));
  } catch {
    // A private window: the search still runs, it is just not remembered.
  }
}
