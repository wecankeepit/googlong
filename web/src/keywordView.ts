/**
 * The domain page's keyword search, as the page shows it (PLAN, "S12: keyword search by default"):
 * the answer's shape (mirrored from functions-corpus/src/read/keywordSearch.ts) and the plain
 * functions that turn it into words and pieces. No markup comes from the server: a matched word is a
 * character range, and `segmentsOf` cuts the line into the pieces the page wraps in <mark>.
 * Pure and free of Firebase, so it has a test.
 */

export interface ShownLine {
  line: number;
  text: string;
  /** [start, end) in `text`. */
  ranges: [number, number][];
}

export interface KeywordRelaxed {
  /** One sentence: the total is for the query with its phrases relaxed to their words. */
  why: string;
  conditions: string[];
  candidates: number;
  shards: number;
}

export interface KeywordHit {
  url: string;
  title: string;
  capturedAt: string | null;
  words: number;
  minutes: number;
  /** Occurrences of the search words in the page's title and text. */
  count: number;
  lines: ShownLine[];
  /** The page's id in a text-page address (functions-corpus text/pages.ts). Unused here; optional because an answer from a build before 2026-12-03 has none. */
  doc?: string;
  /** Its phrase (or punctuated term) was not checked: the answer is relaxed. */
  unchecked?: true;
}

export interface KeywordCost {
  bytes: number;
  requests: number;
}

export interface KeywordAnswer {
  domain: string;
  version: number;
  /** A newer version is not searched yet: one sentence, shown as it is. */
  behind?: string;
  query: string;
  path: "index" | "scan";
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  /** Set when the total is not the exact query's: `why` says so. */
  relaxed?: KeywordRelaxed;
  order: "count" | "url";
  /** One sentence, shown as it is. */
  orderSentence: string;
  results: KeywordHit[];
  read: KeywordCost & { ms: number };
  docs: number;
  docsInScope: number;
}

export interface KeywordRequest {
  domain: string;
  query: string;
  warm?: boolean;
  scope?: { prefixes: string[] };
  page?: number;
  wpm?: number;
}

/** A line cut into the pieces the page draws: the matched words are `hit`. */
export function segmentsOf(text: string, ranges: [number, number][]): { text: string; hit: boolean }[] {
  const rs = ranges
    .map(([a, b]) => [Math.max(0, Math.min(text.length, a)), Math.max(0, Math.min(text.length, b))] as [number, number])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const [a, b] of rs) {
    if (b <= at) continue;
    const from = Math.max(a, at);
    if (from > at) out.push({ text: text.slice(at, from), hit: false });
    out.push({ text: text.slice(from, b), hit: true });
    at = b;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}

/** Which way the answer was found, in the reader's words. */
export const pathLabel = (path: KeywordAnswer["path"]) => (path === "index" ? "from the index" : "read every page's text");

/** The count of matching pages, exactly. */
export function totalLine(a: Pick<KeywordAnswer, "total" | "docsInScope"> & { relaxed?: { why: string } }): string {
  // A relaxed total is never shown as the exact one: the heading is the sentence that says what it counts.
  if (a.relaxed) return a.relaxed.why;
  // What was searched, never the domain: a search may be within a branch, and a corpus holds only part of a domain.
  if (a.total === 0) return `None of the ${a.docsInScope.toLocaleString("en-US")} pages searched contains those words. Zero means zero.`;
  return `${a.total.toLocaleString("en-US")} ${a.total === 1 ? "page matches" : "pages match"} (of ${a.docsInScope.toLocaleString("en-US")} searched)`;
}

const KB = 1024;
/** Bytes a remote reader fetched, in a few characters. */
export function bytesLabel(n: number): string {
  if (n < KB) return `${n} B`;
  if (n < KB * KB) return `${(n / KB).toFixed(n < 10 * KB ? 1 : 0)} KB`;
  return `${(n / KB / KB).toFixed(n < 10 * KB * KB ? 1 : 0)} MB`;
}

export const secondsLabel = (ms: number) => `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;

/** The result's number in the whole list, from 1. */
export const rankOf = (a: Pick<KeywordAnswer, "page" | "pageSize">, i: number) => (a.page - 1) * a.pageSize + i + 1;

/** "2025-01-01T00:00:00Z" as "2025-01-01"; null as nothing. */
export const capturedLabel = (iso: string | null) => (iso && /^\d{4}-\d{2}-\d{2}/.test(iso) ? iso.slice(0, 10) : "");

/** The line under the heading: how it was found, how long, what was read. */
export function statusLine(a: KeywordAnswer, wallMs: number): string {
  return `${pathLabel(a.path)} · ${secondsLabel(wallMs)} · read ${bytesLabel(a.read.bytes)} in ${a.read.requests.toLocaleString("en-US")} ${a.read.requests === 1 ? "request" : "requests"}`;
}

/** A result's occurrence count, as the chip says it. */
export const countLabel = (n: number) => (n === 0 ? "in its address" : n === 1 ? "1 match" : `${n.toLocaleString("en-US")} matches`);

/** The mark on each result of a relaxed answer. */
export const UNCHECKED_LABEL = "phrase not checked";
