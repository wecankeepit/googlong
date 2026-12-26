import { db, sha1 } from "./common.js";

const OL_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Measured 2026-09-06: search.json answers in 2.0-8.0 s (Ulysses 2.0, Moby Dick 4.0, Brothers
 * Karamazov 8.0). A 4 s budget aborted roughly half of them, which made the lookup dead code.
 * The call runs alongside the Google Books request and its result is cached for 30 days, so
 * only the first search for a query ever waits.
 */
const OL_TIMEOUT_MS = 10_000;
const OL_LIMIT = 20;

/**
 * Open Library asks callers to identify themselves so they can get in touch about traffic.
 * The project's own address does that; the user's personal email is deliberately not sent to
 * a third-party service without them asking for it.
 */
const OL_USER_AGENT = "googlong/1.0 (+https://your-project-id.web.app)";

export interface OlDoc {
  key: string;
  title?: string;
  author_name?: string[];
  isbn?: string[];
  number_of_pages_median?: number;
  edition_count?: number;
  first_publish_year?: number;
}

const FIELDS = [
  "key",
  "title",
  "author_name",
  "isbn",
  "number_of_pages_median",
  "edition_count",
  "first_publish_year",
].join(",");

function queryKey(query: string): string {
  return sha1(query.toLowerCase().replace(/\s+/g, " ").trim());
}

/**
 * Open Library's works for a query, cached for 30 days. Returns null on failure or timeout so
 * the caller can fall back to title-key grouping rather than lose the books entirely.
 */
export async function loadWorks(query: string): Promise<OlDoc[] | null> {
  const ref = db.collection("works").doc(queryKey(query));
  try {
    const snap = await ref.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < OL_TTL_MS) return (d.docs as OlDoc[]) ?? [];
    }
  } catch (e) {
    console.warn("openlibrary cache read failed", e instanceof Error ? e.message : e);
  }

  const url =
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}` +
    `&fields=${encodeURIComponent(FIELDS)}&limit=${OL_LIMIT}`;
  try {
    const res = await fetch(url, {
      headers: { "user-agent": OL_USER_AGENT, accept: "application/json" },
      signal: AbortSignal.timeout(OL_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn(`openlibrary ${res.status}; falling back to title-key grouping`);
      return null;
    }
    const data = (await res.json()) as { docs?: OlDoc[] };
    // Only the fields we asked for, so one query's cache entry stays small.
    const docs = (data.docs ?? []).slice(0, OL_LIMIT).map((d) => ({
      key: d.key,
      title: d.title,
      author_name: d.author_name?.slice(0, 4),
      // A popular work carries hundreds of ISBNs and they are what makes edition matching
      // work; 20 docs of them is ~16 KB, far inside the Firestore document limit.
      isbn: d.isbn?.slice(0, 1_000),
      number_of_pages_median: d.number_of_pages_median,
      edition_count: d.edition_count,
      first_publish_year: d.first_publish_year,
    }));
    await ref.set({ docs, query, fetchedAt: Date.now() }).catch((e) => {
      console.warn("openlibrary cache write failed", e instanceof Error ? e.message : e);
    });
    return docs;
  } catch (e) {
    console.warn("openlibrary lookup failed; falling back to title-key grouping", e instanceof Error ? e.message : e);
    return null;
  }
}

// ---------- matching ----------

const STOPWORDS = new Set(["the", "a", "an", "of", "and", "or", "in", "on", "by", "for", "to"]);

export function tokens(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .split(/\s+/)
    // Single letters are possessive debris ("James Joyce's" -> "james joyce s").
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

/** Digits only, so ISBN-13 with hyphens and the bare form compare equal. */
export function normIsbn(s: string): string {
  return s.replace(/[^0-9xX]/g, "").toUpperCase();
}

/**
 * A work the query actually names, as opposed to a book about it. Deliberately strict: every
 * word of the work's title must appear in the query, and the query must either name the author
 * or be almost entirely the title. When nothing matches, no book is tiered and the sort is
 * unchanged.
 */
const TITLE_COVERAGE = 0.8;

export function isWorkMatch(doc: OlDoc, query: string): boolean {
  const q = new Set(tokens(query));
  if (q.size === 0) return false;
  const title = tokens(doc.title ?? "");
  if (title.length === 0) return false;
  if (!title.every((t) => q.has(t))) return false;

  const surnames = (doc.author_name ?? []).map((a) => tokens(a).pop() ?? "").filter(Boolean);
  if (surnames.some((s) => q.has(s))) return true;
  return title.length / q.size >= TITLE_COVERAGE;
}
