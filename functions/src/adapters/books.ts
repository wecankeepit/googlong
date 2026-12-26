import { logShapeOnce, type BooksOpts, type SourceResult } from "./types.js";
import { isWorkMatch, normIsbn, tokens, type OlDoc } from "../openlibrary.js";

const seen = { done: false };

/** Brysbaert-style prose rate applied to a printed page; see PLAN. */
export const WORDS_PER_PAGE = 300;
/** Novels set more words per page than non-fiction: fewer figures, notes and headings. */
export const FICTION_WORDS_PER_PAGE = 340;
/** Below this share of the group's longest edition, the chosen record is an abridgement. */
const SUSPECT_PAGE_RATIO = 0.6;
/** A novel this short, with nothing to compare it against, is a condensation or one volume. */
const SUSPECT_SOLO_FICTION_PAGES = 120;
/** How far a chosen edition may sit from Open Library's median before we distrust it. */
const OL_PAGE_DEVIATION = 0.4;

const FICTION_CATEGORY = /fiction|novel|literary/i;
/** "Literary Criticism" and "Fiction — History and Criticism" are books *about* novels. */
const ABOUT_FICTION_CATEGORY = /criticism|stud(y|ies)|essays|history|biography/i;

export function isFiction(categories: string[] | undefined): boolean {
  return (categories ?? []).some((c) => FICTION_CATEGORY.test(c) && !ABOUT_FICTION_CATEGORY.test(c));
}

export function wordsPerPage(categories: string[] | undefined): number {
  return isFiction(categories) ? FICTION_WORDS_PER_PAGE : WORDS_PER_PAGE;
}

interface Volume {
  volumeInfo?: {
    title?: string;
    subtitle?: string;
    authors?: string[];
    publisher?: string;
    publishedDate?: string;
    description?: string;
    pageCount?: number;
    categories?: string[];
    industryIdentifiers?: { type?: string; identifier?: string }[];
    canonicalVolumeLink?: string;
    infoLink?: string;
    previewLink?: string;
  };
  accessInfo?: {
    viewability?: string;
    epub?: { isAvailable?: boolean };
  };
  searchInfo?: { textSnippet?: string };
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
  apos: "'",
  nbsp: " ",
};

/** Google Books snippets arrive as HTML with <b> highlights and numeric entities. */
function stripHtml(s: string): string {
  return s
    .replace(/<[^>]*>/g, "")
    .replace(/&(#?\w+);/g, (m, e: string) => ENTITIES[e] ?? (/^#\d+$/.test(e) ? String.fromCharCode(Number(e.slice(1))) : m))
    .replace(/\s+/g, " ")
    .trim();
}

const VIEW_RANK: Record<string, number> = { ALL_PAGES: 3, PARTIAL: 2, NO_PAGES: 1 };

/** The adapter joins co-authors with ", ", so the first name listed is the one that names the work. */
function authorForms(author: string | null): { surname: string; full: string } {
  const first = (author ?? "").split(",")[0].trim().toLowerCase();
  const words = first.split(/\s+/).filter(Boolean);
  return { surname: words[words.length - 1] ?? "", full: first };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The work behind an edition's title. Google Books retitles freely — "ULYSSES by James Joyce:
 * ULYSSES by James Joyce, the Classic Books" is the same novel as "Ulysses" — so everything
 * after the first subtitle, dash clause or parenthesis goes, then the author's own name where
 * it trails the title. Only the real author's name is stripped, so "Death by Water" survives.
 */
function workTitle(title: string, author: string | null): string {
  const { surname, full } = authorForms(author);
  const bare = (x: string) =>
    x
      // Punctuation becomes a space, not nothing: "Moby-Dick" has to reduce to "moby dick",
      // the form Open Library files it under, and not to "mobydick".
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();

  // "James Joyce: Ulysses" names the author first, so the work is on the other side of the
  // colon; every other colon introduces a subtitle, which is edition packaging. A semicolon
  // does the same for the older "Moby-Dick; or, The Whale" form.
  const [head, ...rest] = title.toLowerCase().split(/\s*[:;]\s*/);
  let t = rest.length && (bare(head) === full || bare(head) === surname) ? rest.join(": ") : head;
  // A dash clause or a parenthesis is packaging too — "- Delphi Classics", "(Annotated)".
  for (const cut of [/\s+[-–—]\s+/, /\s*\(/]) {
    const first = t.split(cut)[0].trim();
    if (first) t = first;
  }
  for (const name of [full, surname]) {
    if (!name) continue;
    t = t.replace(new RegExp(`\\s+by\\s+${escapeRe(name)}\\b.*$`), "").trim();
  }
  // A leading article is the usual difference between two records of one work.
  return bare(t).replace(/^(the|a|an)\s+/, "");
}

/** Editions of one work share a normalized title and an author surname. */
function editionKey(r: SourceResult): string {
  return `${workTitle(r.title, r.author)}|${authorForms(r.author).surname}`;
}

/**
 * Two keys are the same work when one title is the other plus trailing filler — the retitling
 * above still leaves "ulysses by james joyce the classic books" beside "ulysses". The author
 * must match, which is what keeps "Hamlet" away from a different writer's "Hamlet Annotated".
 */
function sameWork(a: string, b: string): boolean {
  const [at, aw] = a.split("|");
  const [bt, bw] = b.split("|");
  if (aw !== bw || !at || !bt) return false;
  return at === bt || at.startsWith(`${bt} `) || bt.startsWith(`${at} `);
}

/** Later tie-break once page count has spoken: the most readable edition, then the newest. */
function byViewThenNewest(a: SourceResult, b: SourceResult): number {
  const dv = (VIEW_RANK[b.viewability ?? ""] ?? 0) - (VIEW_RANK[a.viewability ?? ""] ?? 0);
  return dv !== 0 ? dv : (b.publishedDate ?? "").localeCompare(a.publishedDate ?? "");
}

/**
 * Google Books mixes abridgements, study guides and single volumes of a set in with the work
 * itself, and the most viewable record is very often one of those — which is how a 700-page
 * novel came back as a two-hour read. The median page count is the ordinary edition, so take
 * that and let viewability break the tie.
 */
function pickEdition(group: SourceResult[], ol: OlDoc | null): SourceResult {
  const withPages = group.filter((r) => (r.pageCount ?? 0) > 0);
  let chosen: SourceResult;
  if (withPages.length === 0) {
    chosen = [...group].sort(byViewThenNewest)[0];
  } else {
    const sorted = [...withPages].sort((a, b) => (a.pageCount ?? 0) - (b.pageCount ?? 0));
    // Upper middle, so the median is always a count some edition actually has. Upper rather
    // than lower because a two-edition group is usually the work and one abridgement, and
    // calling a 783-page novel a six-hour read is a worse error than favouring an omnibus.
    const median = sorted[Math.ceil((sorted.length - 1) / 2)].pageCount ?? 0;
    chosen = sorted.filter((r) => r.pageCount === median).sort(byViewThenNewest)[0];
  }

  const pages = chosen.pageCount ?? 0;
  const olPages = ol?.number_of_pages_median ?? 0;
  if (olPages > 0) {
    // Open Library's median across hundreds of editions settles the length, so the record we
    // show is no longer chosen for its page count — it is the one a reader would rather open.
    const shown = [...group].sort(byViewThenNewest)[0];
    return {
      ...shown,
      pageCount: olPages,
      pagesSource: "ol",
      editionCount: ol?.edition_count,
      // Still measured against the median record, not `shown`: picking the most viewable
      // record deliberately favours abridgements, so comparing that one to Open Library would
      // flag the group whenever the rule above did its job, rather than when the data is off.
      pageCountSuspect: pages > 0 && Math.abs(pages - olPages) / olPages > OL_PAGE_DEVIATION,
    };
  }

  const longest = Math.max(0, ...group.map((r) => r.pageCount ?? 0));
  const suspect =
    (pages > 0 && longest > 0 && pages < longest * SUSPECT_PAGE_RATIO) ||
    (group.length === 1 && pages > 0 && pages < SUSPECT_SOLO_FICTION_PAGES && isFiction(chosen.categories));
  return {
    ...chosen,
    pagesSource: "gb",
    editionCount: ol?.edition_count,
    ...(suspect ? { pageCountSuspect: true } : {}),
  };
}

/**
 * The Open Library work this edition belongs to: a shared ISBN is proof, and failing that a
 * normalized title plus the primary author's surname. Returns null when nothing matches.
 */
function matchWork(r: SourceResult, works: OlDoc[]): OlDoc | null {
  const mine = new Set((r.isbns ?? []).map(normIsbn).filter(Boolean));
  if (mine.size > 0) {
    const byIsbn = works.find((w) => (w.isbn ?? []).some((i) => mine.has(normIsbn(i))));
    if (byIsbn) return byIsbn;
  }
  const title = workTitle(r.title, r.author);
  const surname = authorForms(r.author).surname;
  if (!title) return null;
  return (
    works.find((w) => {
      if (workTitle(w.title ?? "", (w.author_name ?? [])[0] ?? null) !== title) return false;
      if (!surname) return true;
      return (w.author_name ?? []).some((a) => (tokens(a).pop() ?? "") === surname);
    }) ?? null
  );
}

/**
 * Group editions of one work.
 *
 * Both signals merge and neither splits, because each misses cases the other catches. The
 * title key collapses retitlings that Open Library files separately — OL carries four distinct
 * work records for Ulysses (OL86318W with 612 editions, plus three more), so grouping on the
 * work key alone would put four Ulysses cards on screen, which is the bug this whole line of
 * work exists to remove. The work key in turn collapses editions whose titles the heuristic
 * cannot reconcile, and it is what carries the page median and the edition count.
 */
export function dedupeEditions(
  results: SourceResult[],
  works: OlDoc[] | null,
  query: string
): SourceResult[] {
  const matched = results.map((r) => {
    const ol = works ? matchWork(r, works) : null;
    return { r, ol };
  });

  const groups: { key: string; olKeys: Set<string>; items: SourceResult[]; ol: OlDoc | null }[] = [];
  for (const { r, ol } of matched) {
    const k = editionKey(r);
    const found = groups.find(
      (g) => sameWork(g.key, k) || (ol !== null && g.olKeys.has(ol.key))
    );
    if (found) {
      found.items.push(r);
      if (ol) {
        found.olKeys.add(ol.key);
        // The work record with the most editions is the canonical one for a classic.
        if (!found.ol || (ol.edition_count ?? 0) > (found.ol.edition_count ?? 0)) found.ol = ol;
      }
    } else {
      groups.push({ key: k, olKeys: new Set(ol ? [ol.key] : []), items: [r], ol });
    }
  }

  // Insertion order is relevance order, so the group keeps its best-ranked edition's position.
  return groups.map((g) => {
    const chosen = pickEdition(g.items, g.ol);
    return {
      ...chosen,
      workKey: g.ol?.key ?? g.key,
      workMatch: g.ol ? isWorkMatch(g.ol, query) : false,
    };
  });
}

export async function booksSearch(
  query: string,
  n: number,
  apiKey: string,
  opts: BooksOpts = {},
  page = 1,
  // A promise, so the Open Library lookup runs alongside the Google Books call rather than after it.
  works: Promise<OlDoc[] | null> = Promise.resolve(null)
): Promise<SourceResult[]> {
  const [items, olDocs] = await Promise.all([fetchVolumes(query, n, apiKey, opts, page), works]);
  const mapped = items
    .map((v): SourceResult | null => {
      const vi = v.volumeInfo ?? {};
      const url = vi.canonicalVolumeLink || vi.infoLink || vi.previewLink;
      if (!url || !vi.title) return null;
      const description = (vi.description ?? "").slice(0, 4_000);
      const snippet = v.searchInfo?.textSnippet
        ? stripHtml(v.searchInfo.textSnippet)
        : description.slice(0, 240);
      const viewability = vi.title && v.accessInfo?.viewability;
      return {
        url,
        title: vi.subtitle ? `${vi.title}: ${vi.subtitle}` : vi.title,
        snippet,
        publishedDate: vi.publishedDate ?? null,
        author: vi.authors?.length ? vi.authors.join(", ") : null,
        text: null,
        source: "books",
        kind: "book",
        pageCount: typeof vi.pageCount === "number" ? vi.pageCount : undefined,
        viewability:
          viewability === "ALL_PAGES" || viewability === "PARTIAL" || viewability === "NO_PAGES"
            ? viewability
            : undefined,
        epub: v.accessInfo?.epub?.isAvailable ?? false,
        isbns: (vi.industryIdentifiers ?? [])
          .map((i) => i.identifier)
          .filter((i): i is string => typeof i === "string"),
        publisher: vi.publisher,
        description: description || undefined,
        categories: vi.categories,
      };
    })
    .filter((r): r is SourceResult => r !== null);

  return dedupeEditions(mapped, olDocs, query);
}

async function fetchVolumes(
  query: string,
  n: number,
  apiKey: string,
  opts: BooksOpts,
  page: number
): Promise<Volume[]> {
  const params = new URLSearchParams({
    q: query,
    maxResults: String(Math.min(40, Math.max(1, n))),
    startIndex: String((page - 1) * n),
    orderBy: "relevance",
    langRestrict: opts.lang || "en",
    key: apiKey,
  });
  if (opts.filter) params.set("filter", opts.filter);
  if (opts.printType && opts.printType !== "all") params.set("printType", opts.printType);

  const res = await fetch(`https://www.googleapis.com/books/v1/volumes?${params.toString()}`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Books ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("books", seen, data);
  const raw = (data as { items?: unknown })?.items;
  return Array.isArray(raw) ? (raw as Volume[]) : [];
}

/**
 * The volume id in a Google Books URL, or null.
 *
 * Scholar returns Google Books volumes as ordinary results — "Trump: The Art of the Deal" came
 * back as its first hit — and the landing page has no readable text, so the card sat in the
 * unmeasured group with no length at all. The catalogue knows the page count; the URL says
 * which volume to ask about.
 */
export function googleBooksVolumeId(url: string): string | null {
  try {
    const u = new URL(url);
    if (!/(^|\.)google\.[a-z.]+$/i.test(u.hostname) || !u.pathname.startsWith("/books")) return null;
    const id = u.searchParams.get("id");
    return id && /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Page count and categories for one volume, for turning a catalogue entry into a reading time. */
export async function volumeLength(
  volumeId: string,
  apiKey: string
): Promise<{ pageCount: number; categories: string[] } | null> {
  const res = await fetch(
    `https://www.googleapis.com/books/v1/volumes/${encodeURIComponent(volumeId)}?key=${apiKey}`,
    { signal: AbortSignal.timeout(8_000) }
  ).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as Volume | null;
  const pageCount = data?.volumeInfo?.pageCount ?? 0;
  if (!pageCount || pageCount < 1) return null;
  return { pageCount, categories: data?.volumeInfo?.categories ?? [] };
}
