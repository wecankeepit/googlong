/**
 * A scope, on the reader's side: the web's mirror of `functions/src/scope.ts`, which is the one
 * definition (PLAN, "The domain map"). The map turns a selection of branches into one of these, and
 * the domain page sends it with every search and with "clone only these".
 *
 * Everything below the MIRROR line is a byte-for-byte copy of the server's file from its
 * `SCOPE_MAX_PREFIXES` comment on; `web/test/scope.test.mjs` compares the two and runs the server's
 * own cases against this copy, so a change to one that does not reach the other fails. (The web's
 * lint flags the control-character class in `parseScope`; it is the server's rule, kept as written.)
 */
/* eslint-disable no-control-regex */

// ---- MIRROR of functions/src/scope.ts ----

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
