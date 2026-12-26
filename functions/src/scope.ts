/**
 * A scope: the part of one domain's corpus a search or a clone is limited to.
 *
 * The bottom panel's map of a domain (PLAN, "The domain map") lets the reader select branches of
 * the site; a selection is a list of URL path prefixes, and this file is the one definition of what
 * a prefix matches. The cloner, the map, the full read and the agentic search all import it, so
 * "search only this branch" and "clone only this branch" can never mean two different sets of pages.
 *
 * A prefix is a path, not a URL: it begins with "/", carries no scheme and no host, and matches a
 * document when the path of the document's URL (path plus query, as published) starts with it.
 * Any host of the domain matches — `www.` or not, a subdomain or not — because the corpus is one
 * domain's and the map groups by path. Matching is case-sensitive, as paths are. An empty scope, or
 * one holding "/", is the whole corpus.
 */

/** At most this many prefixes in one scope; a selection larger than this is a different question. */
export const SCOPE_MAX_PREFIXES = 50;
/** No prefix longer than this. */
export const SCOPE_MAX_PREFIX_CHARS = 500;

export interface Scope {
  /** Normalised: each begins with "/", none is "/", none is covered by another, sorted. */
  prefixes: string[];
}

/** The whole corpus. */
export const WHOLE: Scope = { prefixes: [] };

/**
 * Read a scope from a request. Returns the scope, or a sentence saying why it was refused — never a
 * silently narrowed or widened one: a malformed scope that quietly became "everything" would spend
 * a whole-corpus read the reader did not ask for.
 */
export function parseScope(raw: unknown): Scope | string {
  if (raw === undefined || raw === null) return WHOLE;
  if (typeof raw !== "object" || Array.isArray(raw)) return "a scope is an object with a list of path prefixes";
  const list = (raw as { prefixes?: unknown }).prefixes;
  if (list === undefined) return WHOLE;
  if (!Array.isArray(list)) return "a scope's prefixes are a list";
  if (list.length > SCOPE_MAX_PREFIXES) return `a scope holds at most ${SCOPE_MAX_PREFIXES} prefixes; this one has ${list.length}`;
  const seen = new Set<string>();
  for (const p of list) {
    if (typeof p !== "string") return "every prefix in a scope is a string";
    if (!p.startsWith("/")) return `a prefix begins with "/": ${JSON.stringify(p.slice(0, 60))} does not`;
    if (p.length > SCOPE_MAX_PREFIX_CHARS) return `a prefix is at most ${SCOPE_MAX_PREFIX_CHARS} characters`;
    if (/[\s\u0000-\u001f]/u.test(p)) return "a prefix holds no whitespace or control characters";
    if (p === "/") return WHOLE;
    seen.add(p);
  }
  // A prefix covered by a shorter one adds nothing; dropping it keeps cache keys stable.
  const sorted = [...seen].sort();
  const prefixes = sorted.filter((p, i) => !sorted.some((q, j) => j !== i && q.length < p.length && p.startsWith(q)));
  return { prefixes };
}

/** Whether a scope is the whole corpus. */
export function isWhole(scope: Scope | null | undefined): boolean {
  return !scope || scope.prefixes.length === 0;
}

/**
 * The part of a URL a prefix is matched against: its path plus its query, exactly as written.
 * Returns null for something that is not an http(s) URL — such a document is in no scope but the
 * whole corpus.
 */
export function pathOfUrl(url: string): string | null {
  const m = /^https?:\/\/[^/?#]*([^#]*)/iu.exec(url);
  if (!m) return null;
  const rest = m[1];
  return rest === "" ? "/" : rest.startsWith("/") ? rest : `/${rest}`;
}

/** Whether a document at this URL is inside the scope. */
export function inScope(url: string, scope: Scope | null | undefined): boolean {
  if (isWhole(scope)) return true;
  const path = pathOfUrl(url);
  if (path === null) return false;
  return scope!.prefixes.some((p) => path.startsWith(p));
}

/** A stable string for cache keys and records: "" for the whole corpus. */
export function scopeKey(scope: Scope | null | undefined): string {
  return isWhole(scope) ? "" : scope!.prefixes.join("\n");
}
