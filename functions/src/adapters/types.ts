export type SourceName =
  | "exa"
  | "google"
  | "marginalia"
  | "books"
  | "video"
  | "scholar"
  | "ia_scholar"
  | "podcast"
  | "captions"
  | "tv"
  | "film"
  | "archive"
  | "wikipedia";

/** Fixed order: dedupe keeps the first occurrence, and the interleave rotates in this order. */
export const SOURCE_ORDER: SourceName[] = [
  "exa",
  "google",
  "marginalia",
  "books",
  "video",
  "scholar",
  "ia_scholar",
  "podcast",
  "captions",
  "tv",
  "film",
  "archive",
  "wikipedia",
];

export const OPT_IN_SOURCES: SourceName[] = ["archive"];

export interface SourceResult {
  url: string;
  title: string;
  snippet: string;
  publishedDate: string | null;
  author: string | null;
  /** Full page text, which only Exa returns with the result list. */
  text: string | null;
  source: SourceName;
  /** Wikipedia only: the length its search states, so nothing need be fetched to know it. */
  words?: number;
  /** Exa cut the text at its ceiling, so `words` is a floor and not the whole work. */
  truncated?: boolean;
  /** Marginalia only: its own quality score, passed through in case we rank on it later. */
  quality?: number;
  /** Marginalia only: "html", "pdf", … — a PDF cannot be read by our own fetch path. */
  format?: string;
  /** A book's length comes from pageCount, a video's and a podcast's from durationSec. */
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  /** Films only: the work the page is about, and which archive it came from. */
  film?: {
    title: string;
    year: number | null;
    host: string;
    /** From subslikescript's own URL; the exact key Wikidata's P345 takes. */
    imdbId?: string;
    season?: number;
    episode?: number;
    /** The host's own structure named the work, rather than a title-shaped guess. */
    confident?: boolean;
    /** The Wikidata item, when the work resolved to one. */
    wikidata?: string;
    /** Whether the lookup found the work at all. False means the card shows no film chip. */
    resolved?: boolean;
  };
  /** Papers only. An open-access copy, preferred over the landing page when measuring. */
  pdfUrl?: string;
  /** Journal, conference or press, parsed out of Scholar's publicationInfo. */
  venue?: string;
  year?: number;
  citedBy?: number;
  scholarId?: string;
  /** Digital object identifier, when a source knew one; the strongest merge key for a paper. */
  doi?: string;
  /** Internet Archive Scholar's work id. */
  fatcatWorkId?: string;
  /** Open-access copies from OpenAlex, tried after Scholar's own pdfUrl. */
  oaUrls?: string[];
  /** Papers only: who wrote it, from OpenAlex, for placing it against a set of authors. */
  authors?: { id?: string; orcid?: string; name?: string }[];
  /** Videos only. Runtime in seconds, or null when the listing gave no duration. */
  durationSec?: number | null;
  channel?: string;
  /** YouTube channel id, where a source knows one: the only sure key into the video roster. */
  channelId?: string;
  /** Podcasts only: the show, the episode's id on Tapesearch, and the matched passage's time. */
  show?: string;
  episodeId?: string;
  matchTimestampSec?: number | null;
  /** Filmot only: the language of the caption track the hit was found in ("en", "sw", …). */
  captionLang?: string;
  /** Filmot only: the seconds at which the query was said, with the words around it. */
  captionHits?: { startSec: number; text: string }[];
  /** Which video engines found this: google_videos, youtube, vimeo, filmot. */
  engines?: string[];
  /**
   * Where this hit sat in its own engine's list, 1-based and adjusted for the page: round two
   * of ten is 11-20. It is the far-down-ness the reader needs to judge a hit that sorts high
   * on length alone — a 500,000-word directory at Books #7 is a different thing from one at #1.
   */
  position?: number;
  /** TV news only: the Internet Archive program id, and the span its clips cover. */
  iaShowId?: string;
  clipSpanSec?: number | null;
  runtimeSource?: "archive" | "clips" | "wikidata" | null;
  /** "YouTube", "Vimeo", … — Serper's `source` field. */
  platform?: string;
  thumbnail?: string;
  pageCount?: number;
  viewability?: "ALL_PAGES" | "PARTIAL" | "NO_PAGES";
  epub?: boolean;
  /** Internet Archive only: the item is not openly readable (many can be borrowed). */
  restricted?: boolean;
  /** The chosen edition's pageCount looks like an abridgement, not the whole work. */
  pageCountSuspect?: boolean;
  /** ISBNs from the catalogue entry, used to map the edition onto an Open Library work. */
  isbns?: string[];
  /** Open Library work key when the edition mapped onto one, else the local title key. */
  workKey?: string;
  /** The query names this work, rather than naming something written about it. */
  workMatch?: boolean;
  /** Open Library's edition count for the work. */
  editionCount?: number;
  /** Whether pageCount came from Open Library's median or from the Google Books record. */
  /** Where pageCount came from: Open Library's median, the Google Books record, or, for a
   *  paper, OpenAlex's biblio page range. */
  pagesSource?: "ol" | "gb" | "openalex" | "ia";
  publisher?: string;
  description?: string;
  categories?: string[];
}

export interface BooksOpts {
  /** Google Books `filter`: "" | "full" | "partial" | "ebooks". */
  filter?: string;
  /** Google Books `printType`: "all" | "books" | "magazines". */
  printType?: string;
  /** Two-letter language for `langRestrict`. */
  lang?: string;
}

/**
 * The retrieval modes googlong will ask Exa for.
 *
 * `auto` and `fast` are deliberately absent. Both are *routing* rather than retrieval: Exa
 * documents `auto` as "a balanced mode that optimizes for both quality and speed" and `fast` as
 * "high-quality results with reduced latency" over streamlined versions of its models. Neither
 * names which retrieval it performs, and the user's instruction is to send everything explicitly
 * under a named mode so that "keyword" and "neural" can become a real axis in the product rather
 * than an accident of whatever the vendor's router chose that day.
 */
export type ExaMode = "keyword" | "neural";

export interface SearchOpts {
  type?: ExaMode;
  category?: string;
  startPublishedDate?: string;
  /** cse mode: restrict Exa to these root domains. */
  includeDomains?: string[];
  books?: BooksOpts;
}

/** "ok" | "unavailable" | "error: …" */
export type SourceStatus = string;

/** Logged once per source so response shapes can be confirmed when real keys land. */
export function logShapeOnce(source: SourceName, seen: { done: boolean }, body: unknown) {
  if (seen.done) return;
  seen.done = true;
  const keys = body && typeof body === "object" ? Object.keys(body as object) : typeof body;
  console.log(`[${source}] top-level response keys:`, keys);
}
