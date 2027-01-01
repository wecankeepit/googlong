import type { TraceEvent, TraceVisit } from "./trace.ts";
/**
 * The retrieval modes googlong will ask Exa for.
 *
 * `auto` and `fast` are gone on purpose rather than merely unused. Both are routing: Exa
 * documents `auto` as balancing quality and speed and `fast` as reduced latency over streamlined
 * models, and neither says which retrieval it performs. Leaving either selectable means it comes
 * back the next time somebody opens the settings panel, which is the whole failure being fixed —
 * every one of the 356 cached searches ran `auto` while the server code carried a comment saying
 * keyword was the default.
 */
export type ExaType = "neural" | "keyword";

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

export const SOURCE_LABELS: { value: SourceName; label: string }[] = [
  { value: "exa", label: "exa" },
  { value: "google", label: "google" },
  { value: "marginalia", label: "marginalia" },
  { value: "books", label: "books" },
  { value: "video", label: "video" },
  { value: "scholar", label: "scholar" },
  { value: "ia_scholar", label: "ia scholar" },
  { value: "podcast", label: "podcast" },
  { value: "captions", label: "said in video" },
  { value: "tv", label: "tv news" },
  { value: "film", label: "film" },
  { value: "archive", label: "internet archive" },
  { value: "wikipedia", label: "wikipedia" },
];

/**
 * Sources whose box decides what is **asked**, not only what is shown. Every other box filters the
 * page and costs nothing to toggle; this one adds the source to the search on screen when ticked.
 */
export const OPT_IN_SOURCES: SourceName[] = ["archive"];
export const VISITORS_SOURCES: SourceName[] = ["archive", "wikipedia"];

export interface SearchRequest {
  /** The page's own trace events since "go" (picker, ambiguity, derivation, the choice). Never part of the cache key. */
  trace?: { events: TraceEvent[] };
  query: string;
  /**
   * The words the searcher typed, when `query` is a derived form. Kept out of the server's
   * `params`, so two questions that derive alike share one cache entry.
   */
  asTyped?: string;
  /**
   * A history entry's stored search, by its key: the server serves it as stored when it is the
   * caller's and still current, and otherwise runs this request as an ordinary search. Added at send
   * time, never part of the page's request key — see `replayRef` in App.tsx.
   */
  replay?: string;
  numResults?: number;
  type?: ExaType;
  category?: string;
  startPublishedDate?: string;
  sources?: SourceName[];
  cse?: CseWindow;
  /**
   * The rank windows over the other three sets, and which set answers each modality. These
   * were reaching the function inside a conditional spread, which skips excess-property
   * checking — so a misspelt field would have compiled and quietly done nothing.
   */
  cseVideo?: CseWindow;
  cseFilm?: CseWindow;
  csePaper?: CseWindow;
  cseSets?: CseSetChoice;
  /** The reader's language; search uses it to judge caption tracks, enrich to write in it. */
  language?: string;
  books?: BooksOpts;
  videoEngines?: VideoEngines;
  tv?: TvOpts;
  /** The Internet Archive's box is ticked: ask it too. The server keeps it out of the cache key. */
  archive?: boolean;
}

/** Which engines answer the one video source. */
export interface VideoEngines {
  google: boolean;
  youtube: boolean;
  vimeo: boolean;
}

/** TV news scope: which stations, and how far back. */
export interface TvOpts {
  market: "National" | "all";
  timespan: "1y" | "5y" | "10y";
}

export interface BooksOpts {
  /** "" | "full" | "partial" | "ebooks" */
  filter: string;
  /** "all" | "books" | "magazines" */
  printType: string;
  /** two-letter language code */
  lang: string;
}

/** Which named set answers each modality. "none" is no filter; "custom" is the user's own. */
export interface CseSetChoice {
  web: string;
  video: string;
  film: string;
  paper: string;
}

/** One set as the settings dropdown sees it. */
export interface CseSetInfo {
  id: string;
  modality: string;
  label: string;
  version: string;
  count: number;
}

/** Inclusive 1-based rank window over the curated corpus. */
export interface CseWindow {
  min: number;
  max: number;
}

export interface SearchResultItem {
  title: string;
  url: string;
  domain: string;
  publishedDate: string | null;
  author: string | null;
  words: number | null;
  /** Exa cut the extraction at its ceiling, so `words` is a floor: show "at least". */
  truncated?: boolean;
  snippet: string;
  source: SourceName;
  sources: SourceName[];
  /** No page text yet: the client should call measure() for it. */
  needsText: boolean;
  format?: string;
  /** cse mode: the domain's rank in the curated corpus. */
  cseRank?: number | null;
  /** Where the hit stood in each engine's own list, keyed by that engine's name. */
  enginePositions?: Record<string, number>;
  /** cse mode, papers: the laureate or paper that placed this hit, and which key did it. */
  cseMatch?: { label: string; via: "doi" | "titleYear" | "orcid" | "openalex" | "name" };
  /** Position after rank fusion; what "sort by relevance" sorts on. */
  relevanceRank?: number | null;
  /** A book's length is its page count, a video's its runtime; a paper reads like a page. */
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  /** Where a runtime came from: archive.org, a clip span, or Wikidata for a film. */
  runtimeSource?: "archive" | "clips" | "wikidata" | null;
  /** Films only: the work the page is about, and which archive it came from. */
  film?: {
    title: string;
    year: number | null;
    host: string;
    imdbId?: string;
    season?: number;
    episode?: number;
    confident?: boolean;
    /** The Wikidata item; present only when the work was identified. */
    wikidata?: string;
    resolved?: boolean;
  };
  /** Podcasts only: the show, the episode id, and where Tapesearch matched the query. */
  show?: string;
  episodeId?: string;
  matchTimestampSec?: number | null;
  /** Filmot only: the seconds the query was said at, with the words around it. */
  captionHits?: { startSec: number; text: string }[];
  /** Which video engines found this: google_videos, youtube, vimeo. */
  engines?: string[];
  /** Papers only: an open-access copy, measured in preference to the landing page. */
  pdfUrl?: string;
  doi?: string;
  fatcatWorkId?: string;
  /** Open-access copies from OpenAlex, measured after Scholar's own pdfUrl. */
  oaUrls?: string[];
  venue?: string;
  year?: number | null;
  citedBy?: number | null;
  /** Videos only: runtime in seconds, null when the listing carried no duration. */
  durationSec?: number | null;
  channel?: string;
  /** "YouTube", "Vimeo", … */
  platform?: string;
  thumbnail?: string;
  pageCount?: number | null;
  viewability?: "ALL_PAGES" | "PARTIAL" | "NO_PAGES";
  epub?: boolean;
  /** Internet Archive only: the item is not openly readable (many can be borrowed). */
  restricted?: boolean;
  /** The chosen edition's page count looks like an abridgement; render it as "272 pages?". */
  pageCountSuspect?: boolean;
  /** Open Library work key, or the local title key when nothing matched. */
  workKey?: string;
  /** The query names this work rather than something written about it. */
  workMatch?: boolean;
  editionCount?: number | null;
  pagesSource?: "ol" | "gb" | "openalex" | "ia";
  publisher?: string;
  categories?: string[];
}

export interface SearchResponse {
  results: SearchResultItem[];
  cached: boolean;
  /** This search's cache-entry id — what `grade` is asked to grade. */
  key?: string;
  /** Served by a replay: the stored answer, perhaps older than a day, and `requestedAt` is its date. */
  stored?: boolean;
  /**
   * The retrieval Exa says it billed. Ground truth, as against the mode we asked for — absent
   * when Exa did not say, which the footer reports as unverified rather than asserting.
   */
  exaResolved?: string | null;
  costDollars: number | null;
  requestedAt: number;
  /** The words the searcher typed, when this search ran a derived form. Absent otherwise. */
  asTyped?: string;
  /** "ok" | "unavailable" | "error: …" per source. */
  sourceStatus: Record<string, string>;
  /** What a source actually did, when that differs from what was asked (e.g. tv's phrase). */
  sourceNotes?: Record<string, string>;
  /** Sources re-run because the cache entry had them non-ok; absent on a full search. */
  refreshed?: SourceName[];
  /** Results returned by each source, before dedupe. */
  counts: Record<string, number>;
  /**
   * What each source was actually asked, per engine. A source ABSENT from this map was not asked;
   * a source present with a zero count was asked and answered with nothing. The map itself being
   * absent means the search predates the field, which is a third thing again — see `asked.ts`.
   */
  askedAs?: Record<string, { engine: string; q: string }[]>;
  /** Sources that went to a paid engine without the mini being asked, and why. Not a failure. */
  onebrowserSkipped?: Record<string, string>;
  cseWindow?: CseWindow;
  cseVideoWindow?: CseWindow;
  cseVideoCount?: number;
  cseFilmWindow?: { min: number; max: number };
  csePaperWindow?: { min: number; max: number };
  cseChosen?: Record<string, { id: string; label: string; count: number } | null>;
  cseMatched?: number;
  cseDropped?: number;
  /** Every queried source came back short, so fetching more will not help. */
  cseExhausted?: boolean;
  /** Requests the mini answered, and any §3 code that sent a source to Serper instead. */
  onebrowserCalls?: number;
  onebrowserFallbacks?: Record<string, string>;
  onebrowserMs?: number | null;
  fusion?: { k: number; modalities: Record<string, number> };
  /** The per-search trace: one visit per call that asked anything, events only (`trace.ts`). */
  traces?: TraceVisit[];
  /** Events from stages after the search — grade, round 2, the duo request — filed by `visit`. */
  traceStages?: TraceEvent[];
  /** Set on a chunk; absent on the final response of a non-streaming call. */
  complete?: boolean;
  pending?: SourceName[];
}

/** A streamed partial search: the whole merged list so far, never a delta. */
export interface SearchChunk extends SearchResponse {
  complete: boolean;
  /** Sources still working when this chunk was sent. */
  pending: SourceName[];
}

export interface MeasureRequest {
  url: string;
  title?: string;
  pdfUrl?: string;
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  doi?: string;
}

export interface MeasureResponse {
  words: number | null;
  source: "stored" | "exa-search" | "fetch" | "exa-contents" | "none";
  truncated?: boolean;
}

export type MeasureState =
  | { status: "pending" }
  | { status: "done"; words: number | null; truncated?: boolean }
  | { status: "error" };

export interface PageTextRequest {
  url: string;
}

export interface PageTextResponse {
  text: string | null;
  /** Word count as stored, taken before the storage cap — the timestamp denominator. */
  words: number;
  truncated: boolean;
}

export interface UsageResponse {
  month: string;
  searches: number;
  costDollars: number;
  geminiCalls: number;
  geminiCostDollars: number;
  serperCalls: number;
  serperVideoCalls: number;
  serperScholarCalls: number;
  onebrowserCalls: number;
  onebrowserFallbacks: number;
  marginaliaCalls: number;
  booksCalls: number;
  measureFetch: number;
  measureExa: number;
  cseSearches: number;
  sourcesAvailable: Record<SourceName, boolean>;
  cse: { version: string; count: number };
  cseVideo: { version: string; count: number };
  cseSets: CseSetInfo[];
  filmot: {
    requestsRemaining: number | null;
    subtitleSearchesRemaining: number | null;
    resultRowsRemaining: number | null;
    observedAt: number | null;
  } | null;
}

export interface PageSummary {
  title: string;
  pageType: string;
  /** "unknown" is a video with no transcript: nothing says how much is really in it. */
  access: "full" | "paywalled" | "limited" | "unknown";
  estimatedFullWords: number;
  /** Written from the source's snippet because the page yielded no text. */
  fromSnippet?: boolean;
  /**
   * The title in the reader's language, and the language it was published in. The card shows
   * the translation and names the source language; `title` stays the citation form.
   */
  titleLang?: string;
  titleTranslated?: string;
  summary: string;
}

export interface EnrichRequest {
  /** BCP-47 tag for every generated line; titles stay in the source's own language. */
  language?: string;
  /** The source's own snippet, used only when the page yields no text. */
  snippet?: string;
  /**
   * Summarise the snippet and stop — no page fetch, no episode call. Sent for results the
   * client has deliberately decided not to fetch, so the card still gets a summary.
   */
  snippetOnly?: boolean;
  url: string;
  query: string;
  title?: string;
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  station?: string;
  snippets?: string[];
  show?: string;
  matchTimestampSec?: number | null;
  venue?: string;
  year?: number | null;
  pdfUrl?: string;
  oaUrls?: string[];
  doi?: string;
  pages?: number | null;
  channel?: string;
  platform?: string;
  durationSec?: number | null;
  transcripts?: boolean;
  author?: string | null;
  publisher?: string;
  description?: string;
  viewability?: SearchResultItem["viewability"];
  pageCount?: number | null;
  pageCountSuspect?: boolean;
  categories?: string[];
  publishedDate?: string | null;
}

export interface EnrichResponse {
  domainSummary: string | null;
  page: PageSummary | null;
  /** Videos with a transcript: its word count, which stands in for a missing duration. */
  transcriptWords?: number;
  /** The opening words, for the card's hover preview; the body comes from pageText(). */
  transcriptPreview?: string;
  /** Podcasts: the episode route is the only place §4.4 carries a duration. */
  durationSec?: number | null;
  /** Podcasts: real timings, or null when the page offered none. */
  segments?: { startSec: number; text: string }[] | null;
  segmentsOmitted?: boolean;
  audioUrl?: string | null;
  costDollars: number;
}

export type EnrichState =
  | { status: "pending" }
  | { status: "done"; data: EnrichResponse }
  | { status: "error"; message: string };

/**
 * What a derivation would be for an input, computed without searching it. The measurement travels
 * with the forms, because it is the context the model was handed and a reader should be able to
 * see that rather than infer it. Nothing branches on it.
 */
export interface DeriveResponse {
  input: string;
  /**
   * One per segmented word; a whole quoted phrase counts once, as it does against an index.
   * Reported, not acted on — it used to decide whether an input was derived at all, and now it is
   * only what the model was told.
   */
  terms: number;
  /** The input as typed is always the first, put there by us rather than by the model. */
  queries: string[];
  /** The exact-phrase form as it would be searched: quoted, and carrying the input's operators. */
  phrase: string;
  /** The natural-language form. **Nothing consumes it today** — every source runs keyword-only. */
  prompt: string;
  /** A Latin-script form of the same search, carried alongside `queries` and never replacing it. */
  crossScript: string[];
  /** The query spans writing systems. True even when the cross-script leg was not asked for. */
  mixedScript: boolean;
  unchanged: boolean;
  cached: boolean;
  costDollars: number;
  version: string;
}

/** What the client sends round 2: inputs it alone has, never the selection itself. */
export interface Round2Item {
  url: string;
  grade: string;
  /** `null` when the length never arrived. Not zero — zero would claim it is the shortest. */
  minutes: number | null;
}

export interface Round2Response {
  /** This stage's trace event, as written to the search entry. */
  traceEvent?: TraceEvent;
  grades: Record<string, Verdict>;
  cached: boolean;
  costDollars: number;
  calls: number;
  /** How many of the pool reached the grader with no generated summary, per kind. */
  thin: number;
  thinByKind: Record<string, number>;
}

/** One reading of an ambiguous input: the query it would run, and why a person would pick it. */
export interface Reading {
  query: string;
  why: string;
}

export interface AmbiguityResponse {
  readings: Reading[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

/** One offered way to run an input: the runnable text, and what it would find. */
export interface ColumnItem {
  text: string;
  why: string;
}

export interface ColumnsResponse {
  /** Ways to run it as a keyword query. Readings of an ambiguous input lead, variants follow. */
  queries: ColumnItem[];
  /** Ways to run it as a brief for the panel. */
  briefs: ColumnItem[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

export interface Settings {
  wpm: number;
  type: ExaType;
  category: string;
  enrich: boolean;
  /** Buy a video transcript from Exa when we have none stored. */
  videoTranscripts: boolean;
  videoEngines: VideoEngines;
  tv: TvOpts;
  /** Which curated set answers each modality when cse mode is on. */
  cseSets: CseSetChoice;
  /**
   * The rank window last applied to each set, by set id. A window belongs to the list it
   * indexes into: #1–496 means one thing in a 496-domain corpus and nothing in an 871-domain
   * one, so switching set restores that set's own window rather than carrying the last one over.
   */
  cseWindows: Record<string, { min: number; max: number | null }>;
  /**
   * BCP-47 tag every generated line is written in — summaries, backstories, transcript notes.
   * Defaults to the browser's own language, because that is the best guess at what the reader
   * reads. Titles are never translated.
   */
  language: string;
  /**
   * Show the two-column picker on every search, and search only what was chosen.
   *
   * On by default: the whole point is that the reader sees what the words would become before a
   * paid call is made. Off restores the previous path exactly — ambiguity check, derive, search —
   * for a reader who wants the box and the button and nothing between them.
   */
  interactive: boolean;
  hideDimmed: boolean;
  sources: SourceName[];
  /**
   * "graded" asks what each hit is worth and sorts by the answer, longest first within a grade.
   * "longest" is the old default: length alone, which is the axis the whole app is built on.
   * "relevance" is the engines' own fused opinion, kept because it is the thing to compare a
   * grade against when the grader is wrong.
   */
  order: "graded" | "longest" | "relevance";
  cse: { enabled: boolean };
  /**
   * Show what a derived keyword query *would* be for what was typed, without searching it.
   *
   * Default off, and deliberately so: a derivation rewrites what the person asked, and whether
   * that should be on screen by default is a decision to make after looking at real ones. It
   * changes nothing about what is searched while it is only a display.
   */
  showDerivations: boolean;
  /**
   * Also derive a Latin-script form when a query mixes scripts.
   *
   * Default off, and separately from `showDerivations`, because this is the one trigger that
   * spends on an input which is otherwise free: a mixed-script query is usually terse, and terse
   * has never cost anything. With it off the surface still reports that the trigger fired, so the
   * signal is visible without being paid for.
   */
  crossScript: boolean;
  books: BooksOpts;
  /** Bumped when a new source ships, so stored settings adopt it instead of hiding it. */
  schema: number;
}

export const DEFAULT_SETTINGS: Settings = {
  wpm: 238,
  type: "keyword",
  category: "",
  enrich: true,
  videoTranscripts: true,
  videoEngines: { google: true, youtube: true, vimeo: true },
  tv: { market: "National", timespan: "10y" },
  cseSets: { web: "web-curated", video: "video-nebula", film: "film-oscars", paper: "none" },
  cseWindows: {},
  // `navigator` is absent when settings are read outside a browser (tests, SSR); English is
  // the fallback rather than a crash.
  language:
    (typeof navigator !== "undefined" && navigator.language ? navigator.language : "en").slice(0, 35),
  interactive: true,
  hideDimmed: false,
  sources: [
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
  ],
  order: "graded",
  cse: { enabled: false },
  showDerivations: false,
  crossScript: false,
  books: { filter: "", printType: "all", lang: "en" },
  schema: 19,
};

/** One hit's verdict: the letter that sorts it, and the reason shown under the summary. */
export interface Verdict {
  grade: "A" | "B" | "C" | "D" | "F";
  why: string;
}

export interface GradeResponse {
  /** This stage's trace event, as written to the search entry. */
  traceEvent?: TraceEvent;
  /** url → verdict. A url absent from this map is ungraded, which is not the same as an F. */
  grades: Record<string, Verdict>;
  /** The request as the grader restated it, shown so a bad reading is visible rather than felt. */
  interpretation: string;
  distribution: Record<string, number>;
  costDollars: number;
  calls: number;
  ms: number;
}

export const CATEGORIES: { value: string; label: string }[] = [
  { value: "", label: "any" },
  { value: "personal site", label: "personal site" },
  { value: "news", label: "news" },
  { value: "research paper", label: "research paper" },
  { value: "pdf", label: "pdf" },
];

/**
 * What `duoStatus` returns. Every field is what the server read out of the runner's document, except
 * `retryable`, which the server DERIVES from `errorCode` — the contract defines no such field, and a
 * client reading one off the wire would get `undefined` for ever and never retry.
 */
export interface DuoStatusResponse {
  /** The response's own version. 1 and 2 are read by the same client code. */
  schemaVersion?: number;
  /** v2: the seats and how each ended. Absent on v1 — which is "not said", never "none". */
  members?: { member: string; outcome: string; errorCode?: string | null; taskUrl?: string | null }[];
  /** v2: a person must act. The flag wins over the code when the document carries one. */
  needsHuman?: boolean;
  /** v2/§3: paused members and the page that unblocks them. `taskUrl` is validated server-side. */
  deferredMembers?: { member: string; taskUrl: string }[];
  status: string;
  links?: DuoLinkWire[];
  unattributed?: number;
  /** `linkAudit.attributed` — see `mergeProseCitations`: `links[]` alone is a floor. */
  attributed?: { url: string; members: string[] }[];
  costKind?: string;
  costClass?: string;
  template?: string | null;
  errorCode?: string | null;
  retryable?: boolean;
  resumable?: boolean;
}

export interface DuoLinkWire {
  url: string;
  /** §5 of the runner contract: the anchor's rendered text. A label, never a title. */
  text: string;
  /** Normalized server-side from `citedBy` (v1/v2 object or null) and `citedBy[]` (v3 list). */
  citers: { member: string; phase: string }[];
  attribution: "panel" | "synthesis-only" | "panel-prose";
  /** v3: one short line on what the page is. Absent until `url-surfacing/2` ships. */
  note?: string | null;
}
