import type { ParsedQuery, Clause } from "../query.js";
import { lengthDocId, LENGTH_NULL_TTL_MS, LENGTH_POSITIVE_TTL_MS, type LengthAnswer, type LengthStore } from "../lengths.js";
import type { SourceResult } from "./types.js";

/**
 * The Internet Archive's items — books, audio and video — found by title, subject and description
 * (PLAN, "archive.org search", 2026-12-23). Not the Wayback Machine, and not text inside books.
 *
 * **Asked only when the reader ticks it** (`SearchRequest.archive`), anonymously, straight from the
 * cloud: at most two searches and one small record per hit whose length the search did not carry.
 * One fixed User-Agent, never rotated; no paging; a 429 or 503 is a hold every later search obeys.
 */
export const ARCHIVE_SEARCH_UA = "googlong-search/1 (+https://your-project-id.web.app)";
const SEARCH_URL = "https://archive.org/advancedsearch.php";
const FIELDS = ["identifier", "title", "mediatype", "imagecount", "runtime", "creator", "publisher", "date", "year", "description", "subject", "access-restricted-item"];

const SEARCH_TIMEOUT_MS = 15_000;
const ITEM_TIMEOUT_MS = 6_000;
/** All the record lookups of one search together: past it a hit goes without, and is not cached. */
const LENGTHS_BUDGET_MS = 12_000;
const ITEM_CONCURRENCY = 4;
/** A few items hold 100,000 files and a 40 MB record; no length is worth reading that. */
const ITEM_MAX_BYTES = 3_000_000;
/** The hold when a refusal names no time, and the bounds on one that does. */
const HOLD_DEFAULT_MS = 60 * 60_000;
const HOLD_MIN_MS = 15 * 60_000;
const HOLD_MAX_MS = 24 * 60 * 60_000;
const SNIPPET_CHARS = 600;

export interface ArchiveDeps {
  fetch: typeof fetch;
  now: () => number;
  lengths: LengthStore;
  /** When the Archive may be asked again (epoch ms), or null. Shared by every instance. */
  readHold: () => Promise<number | null>;
  writeHold: (until: number) => Promise<void>;
}

/** The Archive refused, now or earlier: nothing is asked until `until`. */
export class ArchiveHeld extends Error {
  constructor(readonly until: number, message: string) {
    super(message);
    this.name = "ArchiveHeld";
  }
}

// ---------- the question ----------

const quoted = (c: Clause) => `"${c.raw.replace(/["\\]/g, " ").replace(/\s+/g, " ").trim()}"`;
const inTitle = (c: Clause) => `title:${quoted(c)}`;
const inAny = (c: Clause) => `(title:${quoted(c)} OR subject:${quoted(c)} OR description:${quoted(c)})`;

function expression(p: ParsedQuery, field: (c: Clause) => string): string {
  const parts = [...p.required.map(field), ...p.orGroups.map((g) => `(${g.map(field).join(" OR ")})`)];
  // An excluded word is excluded wherever it appears, whichever field the rest is asked of.
  const not = p.excluded.map((c) => ` AND NOT ${inAny(c)}`).join("");
  return `${parts.join(" AND ")}${not} AND mediatype:(texts OR audio OR movies)`;
}

/**
 * The query in the Archive's own grammar, twice: every term in the title, then every term anywhere
 * in title, subject or description.
 *
 * Two questions because its own order is no order: measured 2026-12-23, "semicolon" put a city's
 * mural video first, and boosting the title field changed nothing. Items *named* for the query come
 * first here, which is an order a reader can predict.
 *
 * Null when it cannot be asked: nothing required, or a `site:` that names some other site.
 */
export function archiveQueries(p: ParsedQuery): { title: string; any: string } | null {
  if (p.required.length + p.orGroups.length === 0) return null;
  if (p.sites.length > 0 && !p.sites.some((s) => s === "archive.org" || s.endsWith(".archive.org"))) return null;
  return { title: expression(p, inTitle), any: expression(p, inAny) };
}

// ---------- lengths ----------

/** "01:00:00", "29:21", "3355.1" → seconds. Null for anything else. */
function seconds(raw: unknown): number | null {
  const s = String(raw ?? "").trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) > 0 ? Number(s) : null;
  if (!/^\d+(:\d{1,2}){1,2}(\.\d+)?$/.test(s)) return null;
  const n = s.split(":").map(Number).reduce((a, x) => a * 60 + x, 0);
  return n > 0 ? n : null;
}

/**
 * An item's own `runtime`, only in the one form that has one meaning, h:mm:ss. Uploaders type it by
 * hand: one show says "90:00" in one item and "90" in the next (minutes, not the seconds a bare
 * number is in the files list), and "1:30" is a film or a jingle. The files say which.
 */
export function statedRuntime(raw: unknown): number | null {
  const s = String(Array.isArray(raw) ? raw[0] : (raw ?? "")).trim();
  return /^\d{1,3}:\d{2}:\d{2}(\.\d+)?$/.test(s) ? seconds(s) : null;
}

const count = (raw: unknown): number | null => {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const MEDIA_FILE = /\.(mp3|ogg|oga|opus|flac|wav|aiff?|m4a|m4b|wma|shn|mp4|m4v|ogv|webm|avi|mov|wmv|mkv|mpe?g|flv|3gp|ts)$/i;
interface ItemFile {
  name?: string;
  format?: string;
  length?: string;
  filecount?: string;
}

/**
 * A length from an item's file list, or null.
 *
 * Audio and video: the lengths added up within each format, and the longest sum taken. The Archive
 * keeps every recording in several formats, so adding across them would count each track two or
 * three times over; a format that covers only some tracks loses to one that covers them all.
 *
 * Text: the page images in the scan archive (`…_jp2.zip`, `…_tif.zip`), added over volumes. A page
 * image is a leaf side, so covers and blanks are in it — the same thing `imagecount` counts.
 */
export function lengthFromFiles(files: ItemFile[], mediatype: string): { seconds: number } | { pages: number } | null {
  if (mediatype === "texts") {
    const byKind = new Map<string, number>();
    for (const f of files) {
      const kind = /_(jp2|tif)\.(zip|tar)$/i.exec(f.name ?? "")?.[1]?.toLowerCase();
      const n = count(f.filecount);
      if (kind && n) byKind.set(kind, (byKind.get(kind) ?? 0) + n);
    }
    const pages = Math.max(0, ...byKind.values());
    return pages > 0 ? { pages } : null;
  }
  const byFormat = new Map<string, number>();
  for (const f of files) {
    if (!MEDIA_FILE.test(f.name ?? "")) continue;
    const s = seconds(f.length);
    if (s) byFormat.set(f.format ?? "", (byFormat.get(f.format ?? "") ?? 0) + s);
  }
  const best = Math.max(0, ...byFormat.values());
  return best > 0 ? { seconds: Math.round(best) } : null;
}

// ---------- the results ----------

interface Doc {
  identifier?: string;
  title?: string | string[];
  mediatype?: string;
  imagecount?: string | number;
  runtime?: string | string[];
  creator?: string | string[];
  publisher?: string | string[];
  date?: string;
  year?: string | number;
  description?: string | string[];
  subject?: string | string[];
  "access-restricted-item"?: string | boolean;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Uploaders write HTML in descriptions and it arrives as such. */
const plain = (v: string | string[] | undefined, join = " "): string =>
  (Array.isArray(v) ? v : [v ?? ""])
    .join(join)
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (/^#\d{1,6}$/.test(e) ? String.fromCodePoint(Number(e.slice(1))) : m))
    .replace(/\s+/g, " ")
    .trim();

/**
 * The part of a description around the first query word in it. Some descriptions are a document's
 * whole text, and its first lines say nothing about why it matched.
 */
export function excerpt(text: string, terms: string[], max = SNIPPET_CHARS): string {
  if (text.length <= max) return text;
  const low = text.toLowerCase();
  const at = terms.map((t) => low.indexOf(t.toLowerCase())).filter((i) => i >= 0);
  const first = at.length ? Math.min(...at) : 0;
  const start = first < max * 0.7 ? 0 : first - 120;
  const cut = text.slice(start, start + max).trim();
  return `${start > 0 ? "… " : ""}${cut}${start + max < text.length ? " …" : ""}`;
}

export function toResult(d: Doc, terms: string[]): SourceResult | null {
  const id = d.identifier;
  const mediatype = d.mediatype ?? "";
  if (!id || !["texts", "audio", "movies"].includes(mediatype)) return null;
  const subject = plain(d.subject, "; ");
  const description = plain(d.description);
  const creator = plain(d.creator, ", ") || null;
  const restricted = String(d["access-restricted-item"] ?? "") === "true";
  const text = mediatype === "texts";
  const pages = text ? count(d.imagecount) : null;
  // The Archive dates a book known only by its year to 1 January.
  const date = typeof d.date === "string" && /^\d{4}-\d{2}-\d{2}/.test(d.date) ? d.date.slice(0, 10) : null;
  return {
    url: `https://archive.org/details/${encodeURIComponent(id)}`,
    title: plain(d.title) || id,
    snippet: excerpt(description, terms) || (subject ? `Subjects: ${subject}`.slice(0, SNIPPET_CHARS) : ""),
    publishedDate: date ?? (d.year ? String(d.year) : null),
    author: creator,
    text: null,
    source: "archive",
    kind: text ? "book" : mediatype === "audio" ? "audio" : "video",
    platform: "Internet Archive",
    ...(text ? { publisher: plain(d.publisher, ", ") || undefined } : { channel: creator ?? undefined }),
    ...(pages ? { pageCount: pages, pagesSource: "ia" as const } : {}),
    ...(text ? {} : { durationSec: statedRuntime(d.runtime) }),
    ...(restricted ? { restricted: true } : text ? { viewability: "ALL_PAGES" as const } : {}),
    // Whole, for the term gate; the caller drops it before the hit is stored.
    description: [subject, description].filter(Boolean).join(" \n "),
  };
}

// ---------- asking ----------

/** When a refusal says to come back, bounded; an hour when it does not say. */
export function holdUntil(retryAfter: string | null, now: number): number {
  const s = (retryAfter ?? "").trim();
  const ms = /^\d+$/.test(s) ? Number(s) * 1000 : s ? Date.parse(s) - now : NaN;
  return now + (Number.isFinite(ms) ? Math.min(HOLD_MAX_MS, Math.max(HOLD_MIN_MS, ms)) : HOLD_DEFAULT_MS);
}

async function get(url: string, timeoutMs: number, d: ArchiveDeps): Promise<Response> {
  const res = await d.fetch(url, {
    headers: { "User-Agent": ARCHIVE_SEARCH_UA, Accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 429 || res.status === 503) {
    const until = holdUntil(res.headers.get("retry-after"), d.now());
    await d.writeHold(until).catch((e) => console.warn("archive hold not written", e instanceof Error ? e.message : e));
    throw new ArchiveHeld(until, `archive.org ${res.status}; not asked again before ${new Date(until).toISOString()}`);
  }
  return res;
}

async function ask(q: string, rows: number, d: ArchiveDeps): Promise<Doc[]> {
  const params = new URLSearchParams({ q, rows: String(rows), page: "1", output: "json" });
  for (const f of FIELDS) params.append("fl[]", f);
  const res = await get(`${SEARCH_URL}?${params}`, SEARCH_TIMEOUT_MS, d);
  if (!res.ok) throw new Error(`archive.org ${res.status}`);
  // A query it cannot parse is answered 200 with an `error` or a page of HTML, never an empty list.
  const body = await res.text();
  let data: { response?: { docs?: Doc[] }; error?: unknown };
  try {
    data = JSON.parse(body) as typeof data;
  } catch {
    throw new Error(`archive.org answered something other than JSON: ${plain(body).slice(0, 120)}`);
  }
  if (!Array.isArray(data.response?.docs)) throw new Error(`archive.org: ${JSON.stringify(data.error ?? "no result list").slice(0, 160)}`);
  return data.response.docs;
}

/** A body read up to `max` bytes; null, and the connection dropped, past that. */
async function boundedText(res: Response, max: number): Promise<string | null> {
  if (Number(res.headers.get("content-length") ?? 0) > max) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let n = 0;
  if (!res.body) return "";
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    n += c.byteLength;
    if (n > max) return null;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Put a known length on a hit. */
function applyLength(r: SourceResult, a: LengthAnswer): void {
  if (a.unit === "pages") {
    r.pageCount = a.value;
    r.pagesSource = "ia";
  } else r.durationSec = Math.round(a.value * 60);
}

/**
 * One hit's length from its item record, kept in `lengths/` for 30 days (a record with none, one
 * day). True when the question was settled, by the cache or the Archive.
 */
async function itemLength(r: SourceResult, d: ArchiveDeps, signalMs: number): Promise<boolean> {
  const id = decodeURIComponent(r.url.split("/details/")[1]);
  const key = `archive-item|${id}`;
  const docId = lengthDocId(key);
  const cached = await d.lengths.get(docId).catch(() => null);
  if (cached && d.now() - cached.at < (cached.answer ? LENGTH_POSITIVE_TTL_MS : LENGTH_NULL_TTL_MS)) {
    if (cached.answer) applyLength(r, cached.answer);
    return true;
  }
  const res = await get(`https://archive.org/metadata/${encodeURIComponent(id)}`, signalMs, d);
  if (!res.ok) return false;
  const body = await boundedText(res, ITEM_MAX_BYTES);
  const files = body === null ? [] : ((JSON.parse(body) as { files?: ItemFile[] }).files ?? []);
  const found = lengthFromFiles(files, r.kind === "book" ? "texts" : r.kind === "audio" ? "audio" : "movies");
  const value = !found ? null : "pages" in found ? found.pages : found.seconds / 60;
  const answer: LengthAnswer | null =
    found && value
      ? {
          unit: "pages" in found ? "pages" : "minutes",
          value,
          low: value,
          high: value,
          evidence: { source: "Internet Archive", what: "pages" in found ? `${value} page images` : `${value.toFixed(1)} min of files`, url: r.url },
          matchedTitle: r.title,
          tier: "stated",
        }
      : null;
  if (answer) applyLength(r, answer);
  const at = d.now();
  await d.lengths
    .set(docId, { key, answer, at, expireAt: new Date(at + (answer ? LENGTH_POSITIVE_TTL_MS : LENGTH_NULL_TTL_MS)) })
    .catch((e) => console.warn("lengths write failed", e instanceof Error ? e.message : e));
  return true;
}

const needsLength = (r: SourceResult) => (r.kind === "book" ? !r.pageCount : !r.durationSec);

export interface ArchiveSearch {
  results: SourceResult[];
  /** Hits whose item record could not be read this time. */
  unread: number;
}

export async function archiveSearch(parsed: ParsedQuery, q: { title: string; any: string }, want: number, d: ArchiveDeps): Promise<ArchiveSearch> {
  const held = await d.readHold().catch(() => null);
  if (held !== null && held > d.now()) {
    throw new ArchiveHeld(held, `archive.org asked us to wait; not asked again before ${new Date(held).toISOString()}`);
  }
  const named = await ask(q.title, want, d);
  const docs = new Map(named.map((x) => [x.identifier ?? "", x]));
  // Enough items named for the query is an answer; the wider question is for when there are not.
  if (docs.size < want) {
    for (const x of await ask(q.any, want, d)) if (!docs.has(x.identifier ?? "")) docs.set(x.identifier ?? "", x);
  }
  const terms = [...parsed.required, ...parsed.orGroups.flat()].map((c) => c.raw);
  const results = [...docs.values()]
    .map((x) => toResult(x, terms))
    .filter((r): r is SourceResult => r !== null)
    .slice(0, want);

  const until = Date.now() + LENGTHS_BUDGET_MS;
  const queue = results.filter(needsLength);
  let unread = 0;
  let stopped = false;
  const worker = async () => {
    for (let r = queue.shift(); r; r = queue.shift()) {
      const left = until - Date.now();
      if (stopped || left < 500) {
        unread++;
        continue;
      }
      try {
        if (!(await itemLength(r, d, Math.min(ITEM_TIMEOUT_MS, left)))) unread++;
      } catch (e) {
        unread++;
        // The results are in hand and stay; only the lengths stop.
        if (e instanceof ArchiveHeld) stopped = true;
        console.warn("archive item record failed", r.url, e instanceof Error ? e.message : e);
      }
    }
  };
  await Promise.all(Array.from({ length: ITEM_CONCURRENCY }, worker));
  return { results, unread };
}
