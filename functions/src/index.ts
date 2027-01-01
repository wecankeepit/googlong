import { onCall, HttpsError } from "firebase-functions/v2/https";
import { FieldValue, type DocumentSnapshot } from "firebase-admin/firestore";
import { defineBoolean, defineSecret } from "firebase-functions/params";
import type { GeminiAccess } from "./geminiRoute.js";
import { planAsk, together, type PlanAsk } from "./plans.js";
import {
  addUsage,
  countWords,
  db,
  domainOf,
  keyPresent,
  monthKey,
  normalizeUrl,
  requireAllowed as requireOwner,
  sha1,
  snippetOf,
  wholeDb,
} from "./common.js";
import { randomBytes } from "node:crypto";
import { asVisitor, guestCount, guestUid, isGuest, isVisitorLane, ofCaller, overLimit, readKeys, visitor, withoutKeys, ALL_SPENT, DAILY, GUEST_DAYS, busyMeter } from "./lane.js";
import { exaSearch } from "./adapters/exa.js";
import { serperSearch, serperSiteSearch } from "./adapters/serper.js";
import { marginaliaSearch, marginaliaSiteSearch } from "./adapters/marginalia.js";
import { booksSearch, googleBooksVolumeId, volumeLength, wordsPerPage } from "./adapters/books.js";
import { stripMarkdownLinks, videoSearch } from "./adapters/video.js";
import { scholarSearch } from "./adapters/scholar.js";
import { filmotSearch, hasQuota, type FilmotQuota } from "./adapters/filmot.js";
import { isQuotaError, youtubeSearch, YT_DAILY_UNITS, YT_UNIT_RESERVE } from "./adapters/youtube.js";
import { vimeoSearch } from "./adapters/vimeo.js";
import { programRuntime, tvNewsSearch } from "./adapters/tvnews.js";
import { archiveQueries, archiveSearch, ArchiveHeld, type ArchiveDeps } from "./adapters/archive.js";
import { filmSearch } from "./adapters/film.js";
import { filmFactByImdb, filmRuntimeMinutes } from "./wikidata.js";
import { openAlexKeyFrom, pacedNet, realClock, type HitFields } from "./lengthLookup.js";
import { estimateLength as estimateLengthFor, firestoreLengths, singleFile, withDeadline, type LengthAnswer } from "./lengths.js";
import {
  obEngine,
  obEpisode,
  obResolve,
  obSearch,
  obTapesearch,
  obVideos,
  RESOLVE_BATCH,
  brokenIsFresh,
  brokenReason,
  brokenSince,
  obHealth,
  type HealthRead,
} from "./adapters/onebrowser.js";
import { applyResolved, countNew, landedUrls, pendingTokens } from "./resolve.js";
import {
  DUO_COLLECTION,
  DUO_OFF,
  duoDocId,
  duoView,
  retryDecision,
  type DuoView,
} from "./collabograde.js";
import { domainInventory as readDomainInventory, newestCrawls, normaliseDomain, type Inventory } from "./domains.js";
import { cancelClone, CORPUS_BUCKET, WORKER_TIMEOUT_S, enqueue as enqueueClone, failRun, runBatch, startClone, type CloneField } from "./clone.js";
import { cancelList, failList, runListBatch, startList, type ListingField } from "./listing.js";
import { domainFacetsAnswer, refreshMap, type FacetUrlsResponse, type FacetsResponse, type MapRecord } from "./domainMap.js";
import { FREE_GRADINGS, FREE_USED_UP, askFree, freeModelsReady } from "./freeModels.js";
import { MARGINALIA_PUBLIC, applePodcasts, booksFromWorks, crossrefSearch, peertubeSearch, wikipediaSearch } from "./adapters/keyless.js";
import { gcsStore } from "./objectStore.js";
import { parseScope } from "./scope.js";
import { onTaskDispatched } from "firebase-functions/v2/tasks";

/** Attempts the queue makes at one batch before the run is marked failed. */
const CLONE_MAX_ATTEMPTS = 5;
import { OnebrowserError, onCadence, onebrowserRequest, queueRequestDoc, readRequest, refusalCode, retryAfterFrom, type CadenceWait } from "./onebrowser.js";
import {
  catalogView,
  isFinal,
  planSeatAsk,
  readSeatDoc,
  seatBody,
  briefRefusal,
  parseChoice,
  askedReason,
  visitedBy,
  seatHealth,
  seatTransitions,
  SEAT_DEADLINE_MS,
  SEAT_TEMPLATE,
  type SeatChoice,
  type SeatHealth,
  type SeatRead,
  type SeatRecord,
  type SeatSiteView,
} from "./seats.js";
import { bwClient } from "./bloomwinnow.js";
import { DELETE, FlowRefusal, askViaBloomwinnow, bwFallbackFor, bwLevels, bwStatus, heldModeFor, heldNotes, heldRoutes, heldSites, type FlowEvent, type Patch, type SearchDoc, type RunView, type Store } from "./seatflow.js";
import { appendVisit, BEFORE_STAGES, errorCode, failureCode, fanoutEvents, healthEvent, pageEvents, planAppend, sanitizeClientEvents, stageEvent, type SourceRun, type TraceEvent, type TraceVisit } from "./trace.js";
import { gradeRound2, prepassable, selectForRound2, type Round2Card } from "./round2.js";
import { readingsFor, type Reading } from "./ambiguity.js";
import { columnsFor, mergeQueryColumn, type ColumnItem } from "./columns.js";
import { HistoryRefusal, historyOp, isSearchKey, replayParams, type HistoryRequest, type HistoryResponse, type HistoryStore, type StoredVisit } from "./history.js";
import {
  deriveQueries,
  DERIVE_VERSION,
  mixesScripts,
  queryUnits,
} from "./derive.js";
import { loadWorks, type OlDoc } from "./openlibrary.js";
import { loadWork, PAPER_WORDS_PER_PAGE, type OaWork } from "./openalex.js";
import { englishMarkers, guessLang } from "./langid.js";
import { gradeAll, parseReply, seededShuffle, type Grade, type Verdict } from "./grade.js";
import {
  acceptableLangs,
  baseLang,
  captionLangOk,
  matchesQuery,
  unhonouredTerm,
  parseQuery,
  firstBranch,
  queryBranches,
  queryWithOr,
  type Evidence,
  type ParsedQuery,
} from "./query.js";
import {
  filmKey,
  loadCseIndex,
  loadCseSet,
  loadCustomSet,
  rankInSet,
  rankInSetAny,
  type CseWindow,
  rankPaperInSet,
  personKey,
  altKey,
  CSE_MODALITIES,
  MODALITIES,
  cseSourcePlan,
  type CseModality,
  type CseSet,
} from "./cseSets.js";
import { OPT_IN_SOURCES, SOURCE_ORDER, type SearchOpts, type SourceName, type SourceResult, type SourceStatus } from "./adapters/types.js";
import { loadStoredPage, measureUrl, storePage, type MeasureSource } from "./text.js";
import {
  enrichBook,
  enrichOne,
  enrichPaper,
  enrichBroadcast,
  enrichFromSnippet,
  findSummary,
  fromListing,
  enrichPodcast,
  enrichVideo,
  type BookMeta,
  type PageSummary,
} from "./enrich.js";

const EXA_API_KEY = ofCaller(defineSecret("EXA_API_KEY"));
const GEMINI_API_KEY = ofCaller(defineSecret("GEMINI_API_KEY"));
const SERPER_API_KEY = ofCaller(defineSecret("SERPER_API_KEY"));
const MARGINALIA_API_KEY = ofCaller(defineSecret("MARGINALIA_API_KEY"));
const BOOKS_API_KEY = ofCaller(defineSecret("BOOKS_API_KEY"));
const FILMOT_RAPIDAPI_KEY = ofCaller(defineSecret("FILMOT_RAPIDAPI_KEY"));
const YOUTUBE_API_KEY = ofCaller(defineSecret("YOUTUBE_API_KEY"));
const VIMEO_ACCESS_TOKEN = ofCaller(defineSecret("VIMEO_ACCESS_TOKEN"));
/** Read through `openAlexAuth` (lengthLookup.ts), by every function that asks OpenAlex: search, measure, estimateLength. */
const OPENALEX_API_KEY = ofCaller(defineSecret("OPENALEX_API_KEY"));
const BLOOMWINNOW_API_KEY = defineSecret("BLOOMWINNOW_API_KEY");

function textAi(patienceMs: number, inGroups = false): GeminiAccess {
  if (visitor()) return GEMINI_API_KEY.value();
  const ask = planAsk({ key: () => BLOOMWINNOW_API_KEY.value(), patienceMs });
  if (!inGroups) return { plan: ask };
  let shared = groups.get(patienceMs);
  if (!shared) groups.set(patienceMs, (shared = together(ask)));
  return { plan: shared };
}
const groups = new Map<number, PlanAsk>();
/** A picker's or a wording's call keeps the reader from searching: past this the search goes on without it. */
const BRIEFLY_MS = 25_000;
const SUMMARY_MS = 150_000;
const GRADING_MS = 230_000;

if (isVisitorLane()) openAlexKeyFrom(() => OPENALEX_API_KEY.value());

function requireAllowed(email: string | undefined, verified: boolean | undefined) {
  if (visitor()) return;
  requireOwner(email, verified);
}

const SEARCH_TTL_MS = 24 * 60 * 60 * 1000;
// Bump when the shape of a cached search response changes.
const CACHE_VERSION = "76";

const REGION = "us-central1";

// noragsearch: a domain corpus read whole and graded, then its top forty again (noragsearch.ts);
// the estimate first, for nothing. The domain page's top box calls both when the record has a corpus.
export { domainSearch, domainSearchEstimate } from "./noragsearch.js";
export { domainAgent } from "./domainAgentFn.js";

// ---- cse mode tunables ----
/** How long the opening chunk waits after the first source, so fast sources paint together. */
const FIRST_CHUNK_GRACE_MS = 2_500;
/** Re-send the current list this often, so a slow source cannot leave the stream idle. */
const STREAM_HEARTBEAT_MS = 4_000;

/**
 * onebrowser serializes the anonymous profile: one navigation in flight, a 4 s gap, and a
 * request whose slot is further off than about 3 s is refused rather than queued. Three sources
 * share that profile, so they are started in turn instead of at once — otherwise two of the
 * three are rate-limited, google and videos fall back to Serper for no reason, and ia_scholar,
 * which has no fallback, disappears. Streaming makes a late arrival harmless.
 */
const ONEBROWSER_STAGGER_MS: Partial<Record<SourceName, number>> = {
  google: 0,
  video: 1_500,
  ia_scholar: 3_000,
};
/**
 * Measured on the mini 2026-09-06: it claims one request at a time across every route and
 * profile, and only paces after the claim. So the order of writing matters more than the gap —
 * a fresh IA search holds the claim for ~7 s and a fresh Tapesearch search fails at ~17 s,
 * either of which sitting in front of Google costs the two routes that can fall back. Small
 * gaps keep the intended order without adding latency of our own.
 */
const TAPESEARCH_WAIT_CAP_MS = 20_000;
/**
 * quodb shares the anonymous profile with google, google_videos and ia_scholar and is the
 * slowest of them, so it is written last. The mini refuses a busy profile at once rather than
 * queueing, so this gap is about who claims first, not about waiting out a cadence.
 */
const QUODB_STAGGER_MS = 4_500;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Above this many domains a site: disjunction stops being worth the calls. */
const CSE_SERPER_SITE_MAX = 40;
/** Domains per Serper site: query. */
const CSE_SERPER_BATCH = 12;
/** Above this many domains we stop issuing one Marginalia query per domain. */
const CSE_MARGINALIA_SITE_MAX = 15;
/** Results per source when the window is small enough to query domains directly. */
const CSE_NARROW_N = 10;
/**
 * Wide-window fallbacks, filtered afterwards. Serper ignores `num` on this key — measured
 * 2026-09-05: num 10, 20 and 100 all return the same 8-10 organic results for 1 credit — so
 * more Google candidates come from paging, not from asking for more per page.
 */
const CSE_WIDE_SERPER_N = 10;
const CSE_WIDE_MARGINALIA_N = 100;
/** Extra rounds inside one request when the first pass matches too few domains. */
const CSE_TARGET_MATCHES = 10;
const CSE_MAX_ROUNDS = 3;
/**
 * Hard ceiling on Serper credits for a single cse request.
 *
 * The unwritten consequence, stated because nobody chose it: a full 40-domain window costs
 * ⌈`CSE_SERPER_SITE_MAX` / `CSE_SERPER_BATCH`⌉ = **4** credits, so Serper can serve one whole cse
 * round and part of a second — against a written `CSE_MAX_ROUNDS = 3`. Measured 2026-09-13:
 * `serperCredits` has never exceeded 3 across the 49 recorded cse searches, so this ceiling and
 * the `affordable` truncation below it are **untested paths rather than proven ones**.
 */
const CSE_SERPER_CREDIT_CAP = 6;
/** Exa gets a second, larger call when the first barely matched anything. */
const CSE_EXA_RETRY_BELOW = 5;
const CSE_EXA_RETRY_N = 20;

/**
 * **The duo kill switch, off until the runner exists.**
 *
 * Not a feature flag in the usual sense — it is a spend guard with a specific failure in mind.
 * Once the write path is live every search queues a request document, and nothing claims them until
 * the runner and its credentials exist. When the runner does come up it would work through the whole
 * backlog, five minutes of two subscription seats per stale search, answering questions nobody is
 * still looking at. The switch keeps the queue empty until there is something at the other end.
 *
 * Default `false`, so a deploy that forgets it is the safe one. Flipping it is a redeploy, which is
 * deliberate: the person who turns this on should be the person who knows the runner is up.
 */
const DUO_ENABLED = defineBoolean("DUO_ENABLED", { default: false });

// ---------- search ----------

interface SearchRequest {
  /**
   * What the page observed before this search — the picker, the ambiguity check, the derivation and
   * the reader's choice — as trace events timed from the page's own "go". Read outside `params`, so
   * it can never reach the cache key, and sanitized (`sanitizeClientEvents`).
   */
  trace?: { events?: unknown };
  /**
   * The words the searcher actually typed, when `query` is a derived form rather than their input.
   *
   * **Deliberately not part of `params`**, and the cache key is `sha1(version, setStamp,
   * JSON.stringify(params))` — so two different questions that derive to the same query share one
   * entry, which is the point. Putting this in `params` would split that cache silently and the
   * only symptom would be a bill. `test/derived.test.mjs` fails if it ever moves.
   */
  asTyped?: string;
  /**
   * The brief the searcher chose for the panel, when the picker offered one.
   *
   * **Also deliberately not part of `params`**, and for a second reason on top of `asTyped`'s: the
   * SERP does not depend on it. Two readers who pick the same query and different briefs must share
   * one cached SERP and get two panel runs, because `duoDocId` keys on this string. In `params` they
   * would buy two identical paid searches to ask the panel two questions.
   */
  brief?: string;
  /**
   * A stored search to open again, by its `searches` id, from the history rail (2026-11-23).
   *
   * Outside `params` like the two above: it names an answer, not a question. When the document is
   * the caller's and its own params still hash to its id, it is served whatever its age and nothing
   * is bought; otherwise the request's own params run as an ordinary search. See `replayParams`.
   */
  replay?: string;
  /**
   * Ask the Internet Archive too: its box is ticked (2026-12-23).
   *
   * **Not part of `params`**, so ticking it does not make a different search. It would otherwise miss
   * the cache and buy every paid source again to add one free one. The stored search gains the
   * Archive's hits instead, exactly as a refresh gives it a source that had failed; unticking hides
   * them on the page and asks nothing.
   */
  archive?: boolean;
  query: string;
  numResults?: number;
  type?: SearchOpts["type"];
  category?: string;
  startPublishedDate?: string;
  sources?: SourceName[];
  /** Restrict to the curated corpus, ranks [min, max] inclusive (1-based). */
  cse?: CseWindow;
  /** Restrict video and caption hits to a channel set, ranks [min, max]. */
  cseVideo?: CseWindow;
  /** The reader's language, used to judge whether a caption track could answer this query. */
  language?: string;
  /** Measurement toggle for the film `site:` query; not user-facing. */
  filmAllintext?: boolean;
  /** Restrict paper hits to a paper set, ranks [min, max]. */
  csePaper?: CseWindow;
  /** Restrict film hits to a film set, ranks [min, max]. */
  cseFilm?: CseWindow;
  /** Which curated set answers each modality. "none" turns that modality's filter off. */
  cseSets?: { web?: string; video?: string; film?: string; paper?: string };
  books?: { filter?: string; printType?: string; lang?: string };
  /** Harness escape hatch: "serper" skips the mini entirely, to compare the two paths. */
  via?: "onebrowser" | "serper";
  /** Which engines answer the video source. All on by default. */
  videoEngines?: { google?: boolean; youtube?: boolean; vimeo?: boolean };
  /** TV news scope: a station market and how far back to look. */
  tv?: { market?: string; timespan?: string };
}

/**
 * Sources that returned results but recorded no question. Exported so the rule is testable rather
 * than only observable: it is the invariant that a nineteenth call site cannot quietly break.
 */
export function unrecordedSources(
  bySource: Record<string, unknown[]>,
  askedAs: Record<string, AskedEngine[]>
): string[] {
  return Object.keys(bySource)
    .filter((s) => (bySource[s]?.length ?? 0) > 0 && (askedAs[s]?.length ?? 0) === 0)
    .sort();
}

/** One engine and the string it was handed. See `asked()` for what "handed" means exactly. */
export interface AskedEngine {
  engine: string;
  q: string;
}

export interface SearchResultItem {
  title: string;
  url: string;
  domain: string;
  publishedDate: string | null;
  author: string | null;
  words: number | null; // null = no text yet
  /** The extraction hit Exa's ceiling, so `words` is a floor: show "at least". */
  truncated?: boolean;
  snippet: string;
  source: SourceName; // first source that returned it
  sources: SourceName[]; // every source that returned it
  needsText: boolean; // client should call measure()
  /** Marginalia's format hint ("pdf" means our own fetch will skip straight to Exa). */
  format?: string;
  /** cse mode: the domain's rank in the curated corpus. */
  cseRank?: number;
  /**
   * cse mode, papers: what placed this paper in the chosen paper set — the laureate whose name
   * or id matched, or the paper's own entry — and which key did it. `via: "name"` is the weak
   * case, a name plus a date check and nothing stronger.
   */
  cseMatch?: { label: string; via: "doi" | "titleYear" | "orcid" | "openalex" | "name" };
  /** Position after rank fusion; what "sort by relevance" sorts on. */
  relevanceRank?: number;
  /** A book's length is its page count; a video, podcast or broadcast carries its runtime. */
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  /** Filmot only: the seconds the query was said at, with the words around it. */
  captionHits?: { startSec: number; text: string }[];
  /** Which video engines found this result. */
  engines?: string[];
  /**
   * Where the hit stood in each engine's own list. Sorting is by length, so a 500,000-word
   * directory can sit at the top; this is how the reader sees it was Books #7 rather than #1.
   */
  enginePositions?: Record<string, number>;
  /** TV news only: whether the runtime came from archive.org or from the clip span. */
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
    wikidata?: string;
    resolved?: boolean;
  };
  /** Podcasts only. */
  show?: string;
  episodeId?: string;
  matchTimestampSec?: number | null;
  /** Papers only. */
  doi?: string;
  fatcatWorkId?: string;
  pdfUrl?: string;
  /** Open-access copies from OpenAlex, measured after Scholar's own pdfUrl. */
  oaUrls?: string[];
  authors?: { id?: string; orcid?: string; name?: string }[];
  venue?: string;
  year?: number;
  citedBy?: number;
  /** Videos only: runtime in seconds, null when the listing carried no duration. */
  durationSec?: number | null;
  channel?: string;
  platform?: string;
  thumbnail?: string;
  pageCount?: number;
  viewability?: "ALL_PAGES" | "PARTIAL" | "NO_PAGES";
  epub?: boolean;
  /** Internet Archive only: not openly readable. */
  restricted?: boolean;
  pageCountSuspect?: boolean;
  /** Open Library work key, or the local title key when nothing matched. */
  workKey?: string;
  /** The query names this work rather than something written about it. */
  workMatch?: boolean;
  editionCount?: number;
  pagesSource?: "ol" | "gb" | "openalex" | "ia";
  publisher?: string;
  categories?: string[];
}

/**
 * A chunk of a streaming search. Every chunk carries the whole merged list so far rather than a
 * delta, so a client that misses one is still correct; results already sent keep their place and
 * their `url`, which is the id everything else is keyed on.
 */
export interface SearchChunk extends SearchResponse {
  complete: boolean;
  /** Sources still working when this chunk was sent. */
  pending: SourceName[];
}

interface SearchResponse {
  results: SearchResultItem[];
  cached: boolean;
  /**
   * This search's cache-entry id. The grader needs to name one specific search — the same
   * question with a different source set or a different page size is a different list — and
   * the entry id is the only thing that already means exactly that. It also gives the grader
   * somewhere to write its verdicts back to.
   */
  key?: string;
  /**
   * Served by a replay (`SearchRequest.replay`): the stored answer as it was, past its 24 hours
   * perhaps, with no source asked. `requestedAt` is then that search's own date, not today's.
   */
  stored?: boolean;
  costDollars: number | null;
  requestedAt: number;
  sourceStatus: Record<string, SourceStatus>;
  /** Per-source notes about what was actually done, e.g. the phrase tv could legally search. */
  sourceNotes?: Record<string, string>;
  /** Sources re-run because the cache entry had them non-ok; empty on a full search. */
  refreshed?: SourceName[];
  counts: Record<string, number>;
  cseWindow?: CseWindow;
  cseVideoWindow?: CseWindow;
  cseVideoCount?: number;
  cseFilmWindow?: CseWindow;
  csePaperWindow?: CseWindow;
  /** Which set answered each modality, for the header line and the harness. */
  cseChosen?: Record<string, { id: string; label: string; count: number } | null>;
  cseMatched?: number;
  cseDropped?: number;
  /** Every queried source came back short, so fetching more will not help. */
  cseExhausted?: boolean;
  /** Expansion rounds spent inside this request, and the Serper credits they cost. */
  cseRounds?: number;
  serperCredits?: number;
  /** How many requests the mini answered, and any §3 code that sent a source to Serper. */
  onebrowserCalls?: number;
  onebrowserFallbacks?: Record<string, string>;
  /** Sources that answered `ok` with no results — not an error, and not nothing to record. */
  onebrowserEmpty?: Record<string, boolean>;
  /** Sources that went to a paid engine without the mini being asked, and why. Not a failure. */
  onebrowserSkipped?: Record<string, string>;
  /**
   * What each source was actually asked, per engine. Written on EVERY entry, including `{}`,
   * because a field omitted when it has nothing to say can never be told apart from a field that
   * did not exist yet — the defect this replaces. `{}` means no source was asked at all.
   *
   * A source absent from this map was not asked; a source present whose results are empty was
   * asked and answered with nothing. Those are different facts and the display must not merge them.
   */
  askedAs?: Record<string, AskedEngine[]>;
  /**
   * The words the searcher typed, when this entry's `params.query` is a derived form. Absent on a
   * search that ran the input as typed — which is the ordinary case and must stay distinguishable
   * from "derived, and the original was lost".
   */
  asTyped?: string;
  /** Tokens exchanged for addresses, per source; `{}` when none was. */
  resolvedCount?: Record<string, number>;
  /**
   * Of those, the ones not among the sources that had already landed — the reason to spend the
   * request. Measured against a partial set by design; see `resolve.ts` for the trade.
   */
  resolvedNewAmongLanded?: Record<string, number>;
  /** Rows reachable but unplaceable, so dropped. A counter meant to stay at zero. */
  unresolvedDropped?: Record<string, number>;
  /** Retry hints we capped, with the seconds they sent. Empty when every hint was honoured. */
  onebrowserRetryClamped?: Record<string, number>;
  onebrowserMs?: number | null;
  /** What the relevance order was computed from, for the harness. */
  fusion?: { k: number; modalities: Record<string, number> };
  /** The per-search trace, one visit per call that asked anything (`trace.ts`). */
  traces?: TraceVisit[];
  /** Events from stages after the search (grade, round 2, the duo request), filed by `visit`. */
  traceStages?: TraceEvent[];
  /**
   * The retrieval Exa says it billed — ground truth, as against the mode we asked for. Absent
   * when Exa did not say, which the card reports as unverified rather than asserting.
   */
  exaResolved?: string | null;
}

function availableSources(): Record<SourceName, boolean> {
  const has = {
    exa: keyPresent(EXA_API_KEY.value()),
    serper: keyPresent(SERPER_API_KEY.value()),
  };
  // A visitor's search stands on services that ask for no key wherever they brought none (adapters/keyless.ts).
  if (visitor())
    return {
      exa: has.exa,
      google: has.serper,
      marginalia: true,
      books: true,
      video: true,
      scholar: true,
      ia_scholar: false,
      podcast: true,
      captions: keyPresent(FILMOT_RAPIDAPI_KEY.value()),
      tv: true,
      film: has.serper || has.exa,
      archive: true,
      // Only where nothing of theirs searches the whole web: with that, it finds these articles anyway.
      wikipedia: !has.serper && !has.exa,
    };
  return {
    exa: keyPresent(EXA_API_KEY.value()),
    google: keyPresent(SERPER_API_KEY.value()),
    marginalia: keyPresent(MARGINALIA_API_KEY.value()),
    books: keyPresent(BOOKS_API_KEY.value()),
    // Videos and Scholar come from the same Serper key as Google results.
    video: keyPresent(SERPER_API_KEY.value()),
    scholar: keyPresent(SERPER_API_KEY.value()),
    // The queue needs no key: the mini holds its own credential (contract §1).
    ia_scholar: true,
    podcast: true,
    captions: keyPresent(FILMOT_RAPIDAPI_KEY.value()),
    // GDELT needs no key.
    tv: true,
    // Serper for the site: disjunction, Exa for the same hosts.
    film: keyPresent(SERPER_API_KEY.value()) || keyPresent(EXA_API_KEY.value()),
    // Anonymous, and asked only when ticked (`OPT_IN_SOURCES`).
    archive: true,
    wikipedia: false,
  };
}

function normalize(req: SearchRequest) {
  const query = (req.query ?? "").trim();
  if (!query) throw new HttpsError("invalid-argument", "Empty query");
  const numResults = Math.min(50, Math.max(5, Math.round(req.numResults ?? 10)));
  // Anything that is not an explicitly named retrieval mode becomes keyword. A stored "auto"
  // from an older client, a stale shared URL, or a replayed cache entry must not be able to put
  // Exa's router back in the path.
  const type: SearchOpts["type"] = req.type === "neural" ? "neural" : "keyword";
  const category = req.category?.trim() || undefined;
  const startPublishedDate = req.startPublishedDate?.trim() || undefined;
  const avail = availableSources();
  const asked = Array.isArray(req.sources) && req.sources.length ? req.sources : null;
  // An opt-in source is never in `params`: it is asked beside them (`SearchRequest.archive`), so it
  // cannot change which stored search this is.
  const sources = SOURCE_ORDER.filter((s) => !OPT_IN_SOURCES.includes(s) && (asked ? asked.includes(s) && (!visitor() || avail[s]) : avail[s]));
  const cse =
    req.cse && Number.isFinite(req.cse.min) && Number.isFinite(req.cse.max)
      ? { min: Number(req.cse.min), max: Number(req.cse.max) }
      : undefined;
  const cseVideo =
    req.cseVideo && Number.isFinite(req.cseVideo.min) && Number.isFinite(req.cseVideo.max)
      ? { min: Number(req.cseVideo.min), max: Number(req.cseVideo.max) }
      : undefined;
  const cseFilm =
    req.cseFilm && Number.isFinite(req.cseFilm.min) && Number.isFinite(req.cseFilm.max)
      ? { min: Number(req.cseFilm.min), max: Number(req.cseFilm.max) }
      : undefined;
  const csePaper =
    req.csePaper && Number.isFinite(req.csePaper.min) && Number.isFinite(req.csePaper.max)
      ? { min: Number(req.csePaper.min), max: Number(req.csePaper.max) }
      : undefined;
  const id = (v: unknown, fallback: string) =>
    typeof v === "string" && /^[a-z0-9_-]{1,60}$/i.test(v) ? v : fallback;
  const cseSets = {
    web: id(req.cseSets?.web, "web-curated"),
    video: id(req.cseSets?.video, "video-nebula"),
    film: id(req.cseSets?.film, "none"),
    paper: id(req.cseSets?.paper, "none"),
  };
  const books = {
    filter: typeof req.books?.filter === "string" ? req.books.filter : "",
    printType: typeof req.books?.printType === "string" ? req.books.printType : "all",
    lang: (req.books?.lang ?? "en").slice(0, 2).toLowerCase() || "en",
  };
  const via = req.via === "serper" || visitor() ? ("serper" as const) : ("onebrowser" as const);
  const e = req.videoEngines ?? {};
  const videoEngines = {
    google: e.google !== false,
    youtube: e.youtube !== false,
    vimeo: e.vimeo !== false,
  };
  const tv = {
    market: req.tv?.market === "all" ? "all" : "National",
    timespan: ["1y", "5y", "10y"].includes(req.tv?.timespan ?? "") ? req.tv!.timespan! : "10y",
  };
  return {
    query,
    numResults,
    type,
    category,
    startPublishedDate,
    sources,
    cse,
    books,
    via,
    videoEngines,
    tv,
    cseVideo,
    cseFilm,
    csePaper,
    cseSets,
    filmAllintext: req.filmAllintext === true,
    language:
      typeof req.language === "string" && req.language.trim()
        ? req.language.trim().slice(0, 35)
        : "en",
  };
}

async function loadFilmotQuota(): Promise<FilmotQuota | null> {
  try {
    const snap = await db.collection("usage").doc("filmot").get();
    return snap.exists ? ((snap.data() as { quota?: FilmotQuota }).quota ?? null) : null;
  } catch {
    return null;
  }
}

/**
 * YouTube units spent today, kept in `usage/{month}` under a day key. The quota is a hard daily
 * ceiling rather than a rolling one, so the tally resets with the date rather than by TTL.
 */
async function loadYoutubeUnits(): Promise<number> {
  try {
    const snap = await db.collection("usage").doc(monthKey()).get();
    const d = snap.data() as { youtubeUnits?: Record<string, number> } | undefined;
    return d?.youtubeUnits?.[new Date().toISOString().slice(0, 10)] ?? 0;
  } catch {
    return 0;
  }
}

function quotaReserveStatus(q: FilmotQuota | null): string {
  const resetIn = q?.subtitleSearchesResetSeconds ?? q?.requestsResetSeconds ?? null;
  const when = resetIn ? new Date(Date.now() + resetIn * 1_000).toISOString().slice(0, 10) : "unknown";
  return `quota reserve (resets ${when})`;
}

/**
 * Reciprocal rank fusion. The standard way to merge ranked lists from engines whose scores are
 * not comparable: only each engine's *ordering* is trusted, every engine counts the same, and a
 * hit that several engines return is lifted above one that only one did. k = 60 is the constant
 * from the original TREC work; its effect is to flatten the top of each list so rank 1 does not
 * dominate rank 3.
 */
/**
 * Sources that are several engines answering one question. Their hits carry engine names in
 * `engines`, and fusion needs each engine's list separately so that a hit two of them found
 * outranks one that only a single engine did. A source missing here fuses as one list, which
 * is right for a source that really is one engine — and was silently wrong for film, whose
 * quodb list was built and then never included.
 */
const SOURCE_ENGINES: Partial<Record<SourceName, string[]>> = {
  video: ["google_videos", "youtube", "vimeo", "peertube"],
  film: ["film_serper", "film_exa", "quodb"],
  podcast: ["tapesearch_phrase", "tapesearch_terms", "apple_podcasts"],
  books: ["open_library"],
  scholar: ["crossref"],
};

/**
 * Sources whose engines take no Google grammar, so the gate is what enforces it. Google's own
 * surfaces (google, books, scholar) are kept as they come: Google is the definition of what
 * Google would surface, and its relaxed hits need the "Missing:" annotation to spot rather
 * than a rule of ours.
 */
const GATED_SOURCES: SourceName[] = ["exa", "video", "film", "captions", "tv", "archive"];
/** Crossref and Apple answer with whatever is near, unlike the engines they stand in for. */
const LOOSE_ENGINES = new Set(["crossref", "apple_podcasts"]);
const isGated = (src: SourceName, hits: SourceResult[]) => GATED_SOURCES.includes(src) || hits.some((h) => h.engines?.some((e) => LOOSE_ENGINES.has(e)));

/**
 * Engines whose index requires every term, so a hit of theirs matches by construction even
 * when its title and snippet show only some of the words — the rest are in the full text we
 * never see. Gating these on partial evidence would throw away good hits.
 *
 * Measured 2026-09-07 with two rare unrelated terms ("quokka zaragoza"), where an AND index
 * returns almost nothing and an OR index returns whatever mentions either:
 *
 *     AND, trusted   scholar 0 · marginalia 2 · ia_scholar 2 · google 6 · books 10
 *     OR/fuzzy       film 7 · exa 10 (5 lacked a term) · captions 18 · video 20 (12) · podcast 25 (25)
 *
 * podcast is the extreme case: all 25 hits lacked a required term.
 */
const TRUSTED_SOURCES: SourceName[] = [
  "google",
  "books",
  "scholar",
  "marginalia",
  "ia_scholar",
  "wikipedia",
  // Tapesearch is asked in the site's exact-phrase mode, so a hit contains every term by
  // construction — adjacent and in order, which is stricter than Google's all-terms. It clears
  // the "no hit Google would not surface" floor without an evidence gate, and gating it would
  // only re-drop transcript matches whose titles happen not to carry the words.
  "podcast",
];

/** Nothing to enforce when the query asks for nothing. */
function gateApplies(p: ParsedQuery): boolean {
  return p.required.length + p.excluded.length + p.orGroups.length > 0;
}

/**
 * The only violation a trusted engine's partial evidence can *establish*: an excluded term
 * that is plainly there. A required term or phrase we cannot see may simply be in the body,
 * and guessing otherwise is what the trust is for.
 */
function violatesQuery(p: ParsedQuery, e: Evidence): boolean {
  if (p.excluded.length === 0) return false;
  return !matchesQuery({ ...p, required: [], orGroups: [] }, e);
}

/** Everything a hit offers as evidence that it answers the query. */
function evidenceFor(r: SourceResult): Evidence {
  return {
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    text: r.text,
    extra: [
      r.channel,
      r.show,
      r.venue,
      r.author,
      r.description,
      r.film?.title,
      ...(r.captionHits?.map((h) => h.text) ?? []),
    ],
  };
}

/**
 * The RRF damping constant, 60 as the literature has it.
 *
 * What it means **here** is not in that number, so: against lists of `CSE_NARROW_N = 10`, the
 * score spread within one list (1/61 to 1/70) is far smaller than the gain from appearing in a
 * second list at all. **Fusion therefore rewards being found by many engines much more than
 * ranking highly in one** — a defensible product choice, and an invisible one until written down.
 * It orders rather than gates, so nothing repeats on it.
 */
const RRF_K = 60;

export function rrf(lists: string[][], k = RRF_K): string[] {
  const score = new Map<string, number>();
  const firstSeen = new Map<string, number>();
  let order = 0;
  for (const list of lists) {
    list.forEach((id, i) => {
      score.set(id, (score.get(id) ?? 0) + 1 / (k + i + 1));
      if (!firstSeen.has(id)) firstSeen.set(id, order++);
    });
  }
  // Ties fall back to the order the engines were interleaved in, which is already relevance-ish.
  return [...score.keys()].sort(
    (a, b) => score.get(b)! - score.get(a)! || firstSeen.get(a)! - firstSeen.get(b)!
  );
}

/**
 * Which engines answer each modality. Fusion runs within a modality first — a video found by
 * YouTube and Vimeo should beat one found by YouTube alone before video is weighed against
 * books at all — and then across the six.
 */

function clampWindow(w: CseWindow, count: number): CseWindow {
  const min = Math.max(1, Math.min(count, Math.round(w.min)));
  const max = Math.max(1, Math.min(count, Math.round(w.max)));
  return min > max ? { min: max, max: min } : { min, max };
}

/** Round-robin over several ranked lists: first of each, then second of each, and so on. */
function interleave<T>(lists: T[][]): T[] {
  const out: T[] = [];
  const depth = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < depth; i++) {
    for (const list of lists) if (i < list.length) out.push(list[i]);
  }
  return out;
}

/** Where a hit sat in each engine that returned it, keyed by the engine's own name. */
function positionsOf(r: SourceResult, src: SourceName): Record<string, number> {
  if (r.position === undefined) return {};
  const out: Record<string, number> = {};
  for (const engine of r.engines?.length ? r.engines : [src]) out[engine] = r.position;
  return out;
}

/** Every adapter runs in parallel; one failing source never fails the search. */
interface RoundOpts {
  /** Page cursor for Google and Marginalia. */
  page: number;
  /** Later rounds do not re-query Exa: its one retry already happened in round 1. */
  skipExa: boolean;
  /** Serper calls still affordable this request. */
  serperBudget: number;
  /** Called as each source settles, so the caller can stream a partial result. */
  onSourceDone?: (src: SourceName, results: SourceResult[]) => void;
  /** Sources whose one cadence retry this search has spent, shared across rounds (`onCadence`). */
  cadenceSpent: Set<string>;
  /** The mini's health, read once per search; null when no source in it asks the mini. */
  health: Promise<HealthRead> | null;
}

async function runSources(
  params: ReturnType<typeof normalize>,
  keys: {
    exa: string;
    serper: string;
    marginalia: string;
    books: string;
    filmot: string;
    youtube: string;
    vimeo: string;
  },
  cse: { domains: string[] } | null,
  round: RoundOpts,
  works: Promise<OlDoc[] | null>
): Promise<{
  bySource: Record<SourceName, SourceResult[]>;
  status: Record<string, SourceStatus>;
  /** Short notes about what a source actually did, kept out of `status` (see runSources). */
  notes: Record<string, string>;
  exaCost: number;
  /** The retrieval Exa says it billed, or null when it did not say. */
  exaResolved: string | null;
  serperCalls: number;
  /** Serper credits spent on /videos, counted apart from /search. */
  serperVideoCalls: number;
  /** Requests answered by the mini, and the §3 code where one fell back to Serper. */
  onebrowserCalls: number;
  onebrowserFallbacks: Record<string, string>;
  onebrowserRetryAfter: Record<string, number>;
  onebrowserRetryClamped: Record<string, number>;
  onebrowserEmpty: Record<string, boolean>;
  onebrowserSkipped: Record<string, string>;
  resolvedCount: Record<string, number>;
  resolvedNewAmongLanded: Record<string, number>;
  unresolvedDropped: Record<string, number>;
  askedAs: Record<string, AskedEngine[]>;
  /** Claim-to-done latency of the last onebrowser request, for the harness. */
  onebrowserMs: number | null;
  /** Filmot's own ledger, as of this request's headers. */
  filmotQuota: FilmotQuota | null;
  /** YouTube Data API units spent by this round. */
  youtubeUnits: number;
  /** Serper credits spent on /scholar. */
  serperScholarCalls: number;
  marginaliaCalls: number;
  /** Per source: timing, the counts either side of the gates, and why it was not asked. */
  runs: Record<string, SourceRun>;
  /** Cadence waits taken or declined, per source (`onCadence`). */
  waits: Array<CadenceWait & { source: string }>;
  /** The mini's full refusal behind each fallback: route, params sent, code and message. */
  onebrowserRefusals: Record<string, string>;
  /** True when every source that ran came back with less than it asked for. */
  exhausted: boolean;
}> {
  const avail = availableSources();
  const bySource: Record<SourceName, SourceResult[]> = {
    exa: [],
    google: [],
    marginalia: [],
    books: [],
    video: [],
    scholar: [],
    ia_scholar: [],
    podcast: [],
    captions: [],
    tv: [],
    film: [],
    archive: [],
    wikipedia: [],
  };
  // Parsed once: every source gates against the same reading of the query.
  const parsed = parseQuery(params.query);
  /**
   * The first OR branch, for engines that neither understand `OR` nor are worth fanning out.
   * Sending them the raw string would put the literal token "OR" into a keyword or phrase
   * query, which poisons it rather than widening it.
   */
  const single = firstBranch(parsed);
  /** Says on the source that only one alternative was asked for, without losing another note. */
  const noteAlternatives = (src: SourceName) => {
    if (single.total <= 1) return;
    const msg = `first of ${single.total} alternatives`;
    notes[src] = notes[src] ? `${notes[src]}; ${msg}` : msg;
  };
  /** What GDELT was actually asked, when the query had to be trimmed to fit its five words. */
  let tvPhrase: string | null = null;
  const status: Record<string, SourceStatus> = {};
  /**
   * A short human note about what a source actually did, for sources whose answer needs one.
   * Kept apart from `status` because every consumer treats any status but "ok" as a failure.
   */
  const notes: Record<string, string> = {};
  let exaCost = 0;
  let exaResolved: string | null = null;
  let serperCalls = 0;
  let serperVideoCalls = 0;
  let serperScholarCalls = 0;
  let onebrowserCalls = 0;
  let onebrowserMs: number | null = null;
  let filmotQuota: FilmotQuota | null = null;
  let youtubeUnits = 0;
  const onebrowserFallbacks: Record<string, string> = {};
  /** When the mini said each refused source would be ready, epoch ms. Empty unless it said. */
  const onebrowserRetryAfter: Record<string, number> = {};
  /**
   * Hints we did not honour, with the value they sent.
   *
   * A clamp that leaves no trace is a number quietly meaning something other than what it says —
   * and the first version of the ceiling did exactly that, inside the fix for that very family.
   */
  const onebrowserRetryClamped: Record<string, number> = {};
  /**
   * Sources that answered `ok` with nothing in it.
   *
   * Neither an error nor a fallback — which is the whole problem, because it is indistinguishable
   * from a source that genuinely had nothing. Recorded so a later reconciliation can tell the two
   * apart without asking the other side what their logs say.
   */
  const onebrowserEmpty: Record<string, boolean> = {};
  /**
   * Sources that went to a paid engine **without the mini being asked**, and why.
   *
   * An empty `onebrowserFallbacks` used to mean two things — *the mini answered* and *we never
   * asked it* — and a public statement was made on the strength of reading the one that came to
   * mind. cse mode never enters the try/catch that records a fallback, so a curated search and a
   * successful mini call left the same document.
   *
   * A skip is not a failure and must not read as one; it is the other half of the same question,
   * and the point is that the two are now distinguishable after the fact.
   */
  const onebrowserSkipped: Record<string, string> = {};
  /**
   * Sources that answered with nothing, and **what they were actually asked**.
   *
   * A source that genuinely found nothing is still `ok`, and this does not reclassify it — we are
   * not turning empty answers into failures. It makes the two distinguishable **after the fact**,
   * which is the whole family: the record of a source returning nothing and the record of a source
   * being broken were the same record.
   *
   * The value is the question as sent, because that is the reconciliation question. `marginalia`,
   * `books` and `scholar` answer `ok` with an empty array for a term their index cannot tokenise —
   * the Task 62 case, where the empty result was a true answer to a different question. `tv` is
   * asked a five-word trim of the query, so what it was asked is frequently not what was typed,
   * and that belonged on the entry rather than only in a log nobody reads afterwards.
   */
  /**
   * Count the request, then make it.
   *
   * **A request we sent is a request they served, whether or not it answered.** Every
   * `onebrowserCalls++` used to sit *after* its `await`, inside the `try` — so a refusal, a
   * timeout or a parse failure was a call we made and did not count. Measured 2026-09-13 over the
   * cache: 243 counted against at least 67 made-and-missed, a **21.6% undercount**, and that is a
   * lower bound because it can only see failures we happened to record elsewhere.
   *
   * It matters more now than it did: their google.com site lever is 60 an hour counting searches,
   * videos and resolves **together**, so this number is what we plan a shared budget against. A
   * counter that omits our failures reports the budget we wish we had spent.
   */
  const obCall = async <T>(fn: () => Promise<T>): Promise<T> => {
    onebrowserCalls++;
    return await fn();
  };
  /** Tokens exchanged for addresses, per source. */
  const resolvedCount: Record<string, number> = {};
  /**
   * Of those, how many were addresses **not among the sources that had landed when we asked**.
   * The reason to spend the request at all — and the name says what it is measured against,
   * because a bare `resolvedNew` would be read cold as "new to this search", which it is not.
   */
  const resolvedNewAmongLanded: Record<string, number> = {};
  /** Rows we could reach and could not place, so they were dropped. Meant to stay empty. */
  const unresolvedDropped: Record<string, number> = {};
  const askedAs: Record<string, AskedEngine[]> = {};
  /**
   * Record what an engine was handed, and return it unchanged.
   *
   * The return is the whole design: the recorded string and the sent string are one value, so
   * they cannot drift. A recorder that took the query separately would be a second copy of the
   * argument, and a second copy is a label nobody checked — which is precisely what a panel
   * above the results would turn into.
   *
   * `q` is the string handed to that engine's adapter. Where an adapter shapes it further —
   * Serper's `site:` disjunction, Marginalia's Porter stemming — the ENGINE NAME says so and the
   * display discloses it, because claiming the literal wire string when we hold the pre-adapter
   * one would be the same defect one level down. `tv` is the exception and records what GDELT
   * actually searched, since the adapter reports its own five-word trim.
   *
   * Deduped on (engine, q) so a retry with the same string does not read as two questions.
   */
  const asked = (src: string, engine: string, q: string): string => {
    const list = (askedAs[src] ??= []);
    if (!list.some((x) => x.engine === engine && x.q === q)) list.push({ engine, q });
    return q;
  };
  let marginaliaCalls = 0;
  const short: boolean[] = [];
  // Tapesearch is written only once ia_scholar has settled: it shares the mini's single claim,
  // and a 17 s failure in front of the others delays everything behind it.
  let releaseIa: () => void = () => {};
  const iaSettled = new Promise<void>((res) => {
    releaseIa = res;
  });
  // ia_scholar is the only thing that ever resolves this latch, so when it will not run —
  // not requested, Serper mode, or a later expansion round, where its branch returns before
  // releasing — nothing resolves it and Tapesearch waits out the whole cap for a source that
  // was never coming. Measured 2026-09-07: a podcast-only search took 26.3 s around a 3.4 s
  // call, the other 20 s being this latch and nothing else.
  if (!params.sources.includes("ia_scholar") || params.via === "serper" || round.page > 1) {
    releaseIa();
  }

  const opts: SearchOpts = {
    type: params.type,
    category: params.category,
    startPublishedDate: params.startPublishedDate,
    includeDomains: cse ? cse.domains : undefined,
    books: params.books,
  };
  const narrowSerper = cse !== null && cse.domains.length <= CSE_SERPER_SITE_MAX;
  const narrowMarginalia = cse !== null && cse.domains.length <= CSE_MARGINALIA_SITE_MAX;

  /**
   * When each source started and ended, what it returned before the caption and term gates and
   * what survived them, and — when it chose not to ask — why. The per-search trace is built from
   * this (`trace.ts`); every early return below that does not ask records its reason here, so a
   * source that was never asked cannot read as one that was asked and found nothing.
   */
  const runs: Record<string, SourceRun> = {};
  const notAsked = (src: SourceName, reason: string) => {
    runs[src].notAsked = reason;
  };
  /**
   * The fan-out's budget for a cadence wait: what its slowest source already costs. Film took
   * 26.9 s on 2026-10-05's diagnosed search and the Tapesearch lane waits up to 20 s for its latch
   * before its call, so a wait and retry that end inside 30 s of the round's start are paid for by
   * a search that is still waiting anyway — and `onCadence` also requires another source in flight.
   */
  const fanoutStart = Date.now();
  const FANOUT_BUDGET_MS = 30_000;
  const waits: Array<CadenceWait & { source: string }> = [];
  const cadence = <T>(src: SourceName, engine: string, fn: () => Promise<T>) =>
    onCadence(fn, {
      engine,
      deadline: fanoutStart + FANOUT_BUDGET_MS,
      spent: () => round.cadenceSpent.has(src),
      spend: () => round.cadenceSpent.add(src),
      othersInFlight: () => Object.entries(runs).some(([k, r]) => k !== src && r.endedAt === 0),
      record: (w) => waits.push({ ...w, source: src }),
    });
  /** When the mini's probe has this engine broken, and why; null when it does not, or health was unreadable. */
  const brokenEngine = async (engine: string) => (round.health ? brokenSince(await round.health, engine) : null);
  /**
   * The full refusal behind a fallback — route, the params we sent, the mini's code and message —
   * kept for the trace and logged whole. 2026-10-05's google `parse_failed` was logged as the code
   * alone, and which side it belonged to could not be told from our record.
   */
  const onebrowserRefusals: Record<string, string> = {};
  const refusal = (src: string, route: string, sent: Record<string, unknown>, e: unknown) => {
    const code = e instanceof OnebrowserError ? e.code : "error";
    const message = (e instanceof Error ? e.message : String(e)).replace(/^onebrowser [^:]+: /, "");
    console.warn("onebrowser refusal", JSON.stringify({ source: src, route, code, message, sent }));
    onebrowserRefusals[src] = `${message} — route ${route}, sent ${JSON.stringify(sent)}`.slice(0, 200);
  };
  const askSource = async (src: SourceName) => {
    if (!avail[src]) {
      status[src] = "unavailable";
      notAsked(src, "unavailable: no key is set for it");
      return;
    }
    if (src === "exa" && round.skipExa) {
      notAsked(src, "Exa is asked in the first round only");
      return;
    }
    try {
      if (src === "exa") {
        const want = cse ? CSE_NARROW_N : params.numResults;
        noteAlternatives(src);
        let r = await exaSearch(asked(src, "exa", single.q), want, opts, keys.exa);
        exaCost = r.costDollars;
        exaResolved = r.resolved;
        // A restricted index can come back nearly empty; one larger retry is cheap.
        if (cse && r.results.length < CSE_EXA_RETRY_BELOW) {
          const retry = await exaSearch(asked(src, "exa", single.q), CSE_EXA_RETRY_N, opts, keys.exa);
          exaCost += retry.costDollars;
          exaResolved = retry.resolved ?? exaResolved;
          if (retry.results.length > r.results.length) r = retry;
        }
        bySource.exa = r.results;
        short.push(r.results.length < want);
      } else if (src === "google") {
        if (narrowSerper && cse) {
          // Curated mode goes straight to Serper's site: search — the mini has no equivalent —
          // so it never reaches the catch below and would otherwise leave no trace of not
          // having been asked.
          onebrowserSkipped.google = "cse";
          // Only as many batches as the credit budget allows.
          const affordable = Math.max(0, round.serperBudget) * CSE_SERPER_BATCH;
          const domains = cse.domains.slice(0, affordable);
          if (domains.length === 0) {
            status[src] = "ok";
            notAsked(src, "no Serper credit left in this request for a site: search");
            return;
          }
          const r = await serperSiteSearch(
            asked(src, "serper+site", params.query),
            domains,
            CSE_SERPER_BATCH,
            CSE_NARROW_N,
            keys.serper,
            round.page
          );
          bySource.google = r.results;
          serperCalls = r.calls;
          short.push(r.results.length === 0);
        } else {
          if (cse && round.serperBudget < 1) {
            status[src] = "ok";
            notAsked(src, "no Serper credit left in this request");
            return;
          }
          const want = cse ? CSE_WIDE_SERPER_N : params.numResults;
          // The mini first: a home IP, no credit, and Google's own page. Serper is the
          // fallback rather than the default. cse mode stays on Serper for now — see below.
          let fromMini = false;
          // Said before the attempt rather than inferred from its absence afterwards.
          if (cse) onebrowserSkipped.google = "cse";
          else if (params.via === "serper") onebrowserSkipped.google = "via=serper";
          const googleBroken = !cse && params.via !== "serper" ? await brokenEngine("google") : null;
          if (googleBroken) onebrowserSkipped.google = brokenReason("google", googleBroken);
          if (!cse && params.via !== "serper" && !googleBroken) {
            try {
              await sleep(ONEBROWSER_STAGGER_MS.google ?? 0);
              const r = await cadence(src, "onebrowser", () => obCall(() => obSearch(asked(src, "onebrowser", params.query), round.page)));
              bySource.google = r.results;
              // **An empty `ok` is recorded as an empty `ok`.**
              //
              // The mini's web search was dead for four days and our fallback never fired for
              // most of it: an envelope with `ok: true` and no results is not an exception, so
              // `fromMini` stayed true, the source was marked `ok`, and twelve searches cached as
              // clean successes with an empty web source. Nothing alerted, because nothing
              // failed. Reconciling afterwards, our `google=0` rows could not be told apart from
              // searches where Google genuinely had nothing.
              //
              // The polite failure is the one nobody investigates, so it is written down: not an
              // error, not a fallback, a fact about what came back.
              if (r.results.length === 0) {
                onebrowserEmpty.google = true;
                console.warn("onebrowser web returned ok with no results");
              }
              // Google itself said it relaxed these, so they are hits Google would not
              // surface for the query as asked. Dropped in the adapter, counted here: a
              // silent drop is one nobody can check.
              // Two different drops, reported separately because they mean different things:
              // Google relaxing a query is Google's decision about the search, while a result
              // with no link is ours to explain. We do not set `accept_unlinked`, so `unlinked`
              // should stay zero — and a counter meant to stay at zero is the only kind whose
              // first non-zero reading is worth anything.
              const drops = [
                r.relaxedDropped > 0 ? `${r.relaxedDropped} dropped: relaxed by Google` : "",
                r.unlinked > 0 ? `${r.unlinked} dropped: no link` : "",
              ].filter(Boolean);
              if (drops.length > 0) notes.google = drops.join("; ");
              if (r.unlinked > 0) {
                console.warn(
                  `onebrowser web: ${r.unlinked} results with no url, and accept_unlinked is not set`
                );
              }
              onebrowserMs = r.stats.totalMs;
              fromMini = true;
            } catch (e) {
              onebrowserFallbacks.google = refusalCode(e);
              refusal("google", "search", { params: { accept_unlinked: true } }, e);
              const until = retryAfterFrom(e);
              if (until) {
                onebrowserRetryAfter.google = until.at;
                // A hint we did not honour says so, rather than becoming a different number quietly.
                if (until.clampedFromSec !== null) {
                  onebrowserRetryClamped.google = until.clampedFromSec;
                  console.warn(
                    `onebrowser google: retryAfterSec ${until.clampedFromSec} exceeds the ceiling, capped`
                  );
                }
              }
              console.warn("onebrowser search fell back", onebrowserFallbacks.google);
            }
          }
          if (!fromMini) {
            bySource.google = await serperSearch(asked(src, "serper", params.query), want, keys.serper, round.page);
            serperCalls = 1;
          }
          // **Addresses before the source reports done.** A row arrives from the mini with a
          // token and no link, and `onSourceDone` streams this source to the client the moment
          // the branch ends — so a provisional address left in place would reach a card whose
          // link is `goto:…`. Resolution belongs to what this source *does*, not to a later
          // stage, and that also keeps every merge (streaming partial and final alike) keyed on
          // real URLs without any of them needing to know tokens exist.
          const tokens = pendingTokens(bySource.google, RESOLVE_BATCH);
          if (tokens.length > 0) {
            // **The rule is resolve-until-K-new-among-what-has-landed**, and it is named that
            // way in full because "until K new" reads as a guarantee and this is a best effort.
            // The eleven sources run concurrently, so `landed` is whatever has finished when
            // this branch gets here — a row counted new may be one another source was about to
            // supply.
            //
            // Chosen, not settled for. It **never over-spends** (the batch is the cap either
            // way) and its whole cost is an occasional lookup spent on a row we were getting
            // anyway: one request against a 60-an-hour lever we touch about fifteen times a
            // day, plus two seconds. The strong form buys that back by resolving after every
            // source returns, which costs the guarantee that a source appears the moment its
            // own branch ends — a user-visible property built on purpose.
            const landed = landedUrls(bySource);
            try {
              const rr = await obCall(() => obResolve(tokens));
              onebrowserMs = rr.stats.totalMs;
              const applied = applyResolved(bySource.google, rr.byToken);
              bySource.google = applied.rows;
              resolvedNewAmongLanded.google = countNew(rr.byToken, landed);
              resolvedCount.google = applied.resolved;
              if (applied.unresolved > 0) unresolvedDropped.google = applied.unresolved;
            } catch (e) {
              // A failed resolve is not a failed search. The linked rows stand; the token rows
              // cannot be placed and `applyResolved` drops them, which is the same outcome as
              // before `accept_unlinked` existed and is recorded rather than silent.
              const applied = applyResolved(bySource.google, new Map());
              bySource.google = applied.rows;
              if (applied.unresolved > 0) unresolvedDropped.google = applied.unresolved;
              const code = e instanceof OnebrowserError ? e.code : "error";
              notes.google = notes.google ? `${notes.google}; resolve ${code}` : `resolve ${code}`;
              console.warn("resolve failed", code, e instanceof Error ? e.message : e);
            }
          }
          // `num` is ignored, so "short" here can only mean the page was empty.
          short.push(cse ? bySource.google.length === 0 : bySource.google.length < want);
        }
      } else if (src === "film") {
        const r = await filmSearch(
          asked(src, "film", params.query),
          keys.serper,
          keys.exa,
          opts,
          round.page,
          params.filmAllintext
        );
        // quodb is a third engine of this source, not a source of its own: it answers the
        // same question the two transcript archives do, in the same unit — one line of
        // dialogue with the film it comes from. One query, page one, no expansion rounds,
        // and last in the anonymous lane so it never delays google or ia_scholar.
        //
        // Its failures are recorded as a note rather than as the source's status. film has
        // two other engines, so a refused quodb is not a failed film — and marking it failed
        // would keep the search out of its own cache entry (36b) and re-run all three
        // engines on the next identical query, which is exactly what a 15 s gap guarantees.
        const quodbBroken = round.page === 1 && params.via !== "serper" ? await brokenEngine("quodb") : null;
        if (quodbBroken) notes[src] = [notes[src], `quodb not asked: ${brokenReason("quodb", quodbBroken)}`].filter(Boolean).join("; ");
        if (round.page === 1 && params.via !== "serper" && !quodbBroken) {
          await sleep(QUODB_STAGGER_MS);
          try {
            noteAlternatives(src);
            const q = await cadence(src, "quodb", () => obCall(() => obEngine("quodb", asked(src, "quodb", single.q), 1)));
            r.results.push(...q.results);
            onebrowserMs = q.stats.totalMs;
          } catch (e) {
            const code = e instanceof OnebrowserError ? e.code : "error";
            notes[src] = `quodb unavailable (${code})`;
            console.warn("quodb unavailable", code, e instanceof Error ? e.message : e);
          }
        }
        // Identity first, runtime second. An IMDb id from the host's own URL is exact, so it
        // is tried before any title search; a title search is a guess that happens to be
        // right often enough to be worth making, and its misses are logged rather than
        // hidden, so the residue can be looked at.
        const unresolved: string[] = [];
        // Two different failures, kept apart: a page whose work we could not name at all,
        // and a work we named that Wikidata does not have.
        const unnamed: string[] = [];
        await Promise.all(
          r.results.map(async (f) => {
            if (!f.film?.title) return;
            // Only an identification the host's own structure guarantees is worth looking
            // up. A title-shaped guess off a Yarn page that names no film resolved to the
            // Unicode character 紗 — a wrong answer is worse here than no answer, because
            // the card then claims to be a transcript of something it is not. These still
            // go in the residue: a page whose identity we never read is exactly the thing
            // worth looking at.
            if (!f.film.confident) {
              unnamed.push(`${f.film.host}: ${f.title.slice(0, 70)}`);
              return;
            }
            const fact = f.film.imdbId
              ? await filmFactByImdb(f.film.imdbId).catch(() => null)
              : await filmRuntimeMinutes(f.film.title, f.film.year).catch(() => null);
            if (fact?.qid) {
              f.film = { ...f.film, wikidata: fact.qid, resolved: true };
            } else {
              unresolved.push(`${f.film.host}: ${f.film.title}${f.film.year ? ` (${f.film.year})` : ""}`);
            }
            if (fact?.minutes) {
              f.durationSec = fact.minutes * 60;
              f.runtimeSource = "wikidata";
            }
          })
        );
        const byHost = new Map<string, { n: number; ok: number }>();
        for (const f of r.results) {
          const h = f.film?.host ?? "?";
          const e = byHost.get(h) ?? { n: 0, ok: 0 };
          e.n++;
          if (f.film?.resolved) e.ok++;
          byHost.set(h, e);
        }
        console.log(
          "[film] resolved " +
            [...byHost].map(([h, e]) => `${h} ${e.ok}/${e.n}`).join(" · ") +
            (unnamed.length ? ` | unnamed: ${unnamed.join(" ; ").slice(0, 400)}` : "") +
            (unresolved.length ? ` | no wikidata match: ${unresolved.join(" ; ").slice(0, 400)}` : "")
        );
        bySource.film = r.results;
        serperCalls += r.serperCalls;
        exaCost += r.exaCost;
        short.push(r.results.length === 0);
      } else if (src === "archive") {
        const qs = archiveQueries(parsed);
        if (qs === null) {
          status[src] = "unavailable";
          notAsked(src, "nothing to look up there: no required word, or a site: that is another site's");
          round.onSourceDone?.(src, []);
          return;
        }
        // Handed whole; the adapter puts it to the Archive's title field, then to all three.
        asked(src, "archive", params.query);
        const r = await archiveSearch(parsed, qs, Math.max(ARCHIVE_N, params.numResults), archiveDeps);
        if (r.unread > 0) notes[src] = `${r.unread} item records not read; length unknown`;
        bySource.archive = r.results;
        short.push(r.results.length === 0);
      } else if (src === "tv") {
        // One call per search: GDELT is free and it is worth being a quiet guest.
        const tv = await tvNewsSearch(params.query, params.tv.market, params.tv.timespan);
        // No legal phrase means the question cannot be asked in GDELT's terms, which is not
        // the same as GDELT refusing it. "unavailable" says so, and — unlike a failure — does
        // not stand between this search and its cache entry.
        if (tv.phrase === null) {
          status[src] = "unavailable";
          notAsked(src, "no phrase GDELT can take: the query does not fit its five-word grammar");
          round.onSourceDone?.(src, []);
          return;
        }
        // What was actually searched, when it is not what was asked. The status field cannot
        // carry it: everything reading `sourceStatus` treats any value but "ok" as a failure,
        // so a note there would make a working source look broken.
        tvPhrase = tv.phrase;
        if (tv.phrase !== params.query.trim()) notes[src] = `searched "${tv.phrase}"`;
        const clips = tv.results;
        // A program's runtime is what puts it on the time axis; the archive plays 60-second
        // segments, so a program with none falls back to the span its clips cover.
        await Promise.all(
          clips.map(async (c) => {
            const runtime = c.iaShowId ? await programRuntime(c.iaShowId) : null;
            c.durationSec = runtime ?? c.clipSpanSec ?? null;
            c.runtimeSource = runtime ? "archive" : c.clipSpanSec ? "clips" : null;
          })
        );
        bySource.tv = clips;
        // GDELT is asked a five-word trim, so what it was asked is frequently not what was
        // typed — and an empty answer to a trimmed question reads identically to an empty answer
        // to the real one. The phrase goes on the entry rather than only in a log, because the
        // log is what nobody reads afterwards.
        // Recorded after the call rather than by wrapping the argument: the five-word trim
        // happens inside the adapter, and `tv.phrase` is the adapter's own report of what it
        // searched. That is the string a reader needs, not the one we handed over.
        asked(src, "gdelt", tv.phrase);
        short.push(clips.length === 0);
      } else if (src === "captions") {
        const quota = await loadFilmotQuota();
        if (!hasQuota(quota)) {
          status[src] = quotaReserveStatus(quota);
          notAsked(src, "Filmot's remaining quota is the shared reserve, which is not ours to spend");
          round.onSourceDone?.(src, []);
          return;
        }
        noteAlternatives(src);
        const r = await filmotSearch(asked(src, "filmot", single.q), keys.filmot, round.page);
        bySource.captions = r.results;
        filmotQuota = r.quota;
        short.push(r.results.length === 0);
      } else if (src === "wikipedia") {
        bySource.wikipedia = await wikipediaSearch(asked(src, "wikipedia", params.query), params.numResults, params.language, round.page);
        short.push(bySource.wikipedia.length < params.numResults);
      } else if (src === "podcast" && visitor()) {
        if (round.page > 1) {
          notAsked(src, "asked once per search, not in later rounds");
          return;
        }
        noteAlternatives(src);
        bySource.podcast = await applePodcasts(asked(src, "apple_podcasts", single.q), KEYLESS_LOOSE_N);
        short.push(bySource.podcast.length === 0);
      } else if (src === "podcast") {
        // Tapesearch's cadence on the mini is an 8 s gap and 30 an hour, and an episode
        // fetch costs one of those too, so a search takes one page and no expansion rounds.
        if (params.via === "serper") {
          notAsked(src, "via=serper: Tapesearch is reached only through the mini");
          return;
        }
        const tapesearchBroken = await brokenEngine("tapesearch");
        if (tapesearchBroken) {
          onebrowserSkipped.podcast = brokenReason("tapesearch", tapesearchBroken);
          notAsked(src, onebrowserSkipped.podcast);
          return;
        }
        await Promise.race([iaSettled, sleep(TAPESEARCH_WAIT_CAP_MS)]);
        // Two questions, both admissible under the keyword-first floor, and neither with the
        // recall on its own.
        //
        // The phrase call asks the site's exact-phrase mode: every hit contains all the terms
        // adjacent and in order, which is stricter than Google's all-terms, so those hits are
        // trusted unseen. The any-term call asks the loose form and is held to the evidence
        // gate, so a hit survives only when what we hold of it carries every term — which is
        // the Google floor spelled out. Asking only the phrase cost nineteen legitimate
        // matches on "history of the semicolon"; asking only the loose form was what the gate
        // was built to clean up.
        //
        // Serial, because both share the mini's tapesearch lane.
        const laneStart = Date.now();
        const phrase = await cadence(src, "tapesearch", () => obCall(() => obTapesearch(asked(src, "tapesearch", params.query), round.page, true)));
        const phraseHits = phrase.results.map((x) => ({ ...x, engines: ["tapesearch_phrase"] }));
        onebrowserMs = phrase.stats.totalMs;

        const loose = await cadence(src, "tapesearch", () => obCall(() => obTapesearch(asked(src, "tapesearch", params.query), round.page, false)));
        const looseAll = loose.results.map((x) => ({ ...x, engines: ["tapesearch_terms"] }));
        const looseHits = gateApplies(parsed)
          ? looseAll.filter((x) => matchesQuery(parsed, evidenceFor(x)))
          : looseAll;
        const looseDropped = looseAll.length - looseHits.length;
        const laneMs = Date.now() - laneStart;

        // One episode, however many modes found it; the engines it was found by travel with
        // it so fusion can boost one both agreed on.
        const byEpisode = new Map<string, SourceResult>();
        for (const hit of [...phraseHits, ...looseHits]) {
          const key = hit.episodeId || hit.url;
          const seen = byEpisode.get(key);
          if (seen) {
            seen.engines = [...new Set([...(seen.engines ?? []), ...(hit.engines ?? [])])];
          } else {
            byEpisode.set(key, hit);
          }
        }
        bySource.podcast = [...byEpisode.values()];

        notes[src] =
          `${phraseHits.length} phrase, ${looseHits.length} gated` +
          (looseDropped > 0 ? `; ${looseDropped} dropped: missing terms` : "");
        console.log(
          `[tapesearch lane] ${laneMs} ms for two calls ` +
            `(phrase ${phrase.stats.totalMs} ms, terms ${loose.stats.totalMs} ms); ` +
            `${phraseHits.length} phrase + ${looseHits.length} gated = ${bySource.podcast.length}`
        );
        const r = { results: bySource.podcast };
        short.push(r.results.length === 0);
      } else if (src === "ia_scholar") {
        // The mini's cadence for this recipe is 12 s between queries and 20 an hour, so one
        // query per search and no expansion rounds. There is no fallback yet: the source
        // reports the §3 code and goes unavailable rather than pretending.
        if (round.page > 1 || params.via === "serper") {
          notAsked(src, round.page > 1 ? "asked once per search, not in later rounds" : "via=serper: reached only through the mini");
          return;
        }
        const iaBroken = await brokenEngine("ia_scholar");
        if (iaBroken) {
          // Tapesearch waits on this latch; a skipped ia_scholar must still release it.
          releaseIa();
          onebrowserSkipped.ia_scholar = brokenReason("ia_scholar", iaBroken);
          notAsked(src, onebrowserSkipped.ia_scholar);
          return;
        }
        await sleep(ONEBROWSER_STAGGER_MS.ia_scholar ?? 0);
        try {
          const r = await cadence(src, "ia_scholar", () => obCall(() => obEngine("ia_scholar", asked(src, "ia_scholar", params.query), round.page)));
          bySource.ia_scholar = r.results;
          onebrowserMs = r.stats.totalMs;
          short.push(r.results.length === 0);
        } finally {
          // Whatever happened, Tapesearch may now take the claim.
          releaseIa();
        }
      } else if (src === "scholar" && visitor() && !keyPresent(keys.serper)) {
        noteAlternatives(src);
        bySource.scholar = await crossrefSearch(asked(src, "crossref", single.q), KEYLESS_LOOSE_N, round.page);
        short.push(bySource.scholar.length === 0);
      } else if (src === "scholar") {
        // A paper has no domain we rank, so a cse window does not apply; paging does.
        bySource.scholar = await scholarSearch(asked(src, "serper-scholar", params.query), keys.serper, round.page);
        serperScholarCalls = 1;
        short.push(bySource.scholar.length === 0);
      } else if (src === "video" && visitor() && !keyPresent(keys.serper) && !keyPresent(keys.youtube) && !keyPresent(keys.vimeo)) {
        if (round.page > 1) {
          notAsked(src, "asked once per search, not in later rounds");
          return;
        }
        noteAlternatives(src);
        bySource.video = await peertubeSearch(asked(src, "peertube", single.q), KEYLESS_LOOSE_N);
        short.push(bySource.video.length === 0);
      } else if (src === "video") {
        // Three engines answer the one video source: Google's video tab (the mini, or Serper
        // as its fallback), YouTube's own API, and Vimeo's. Their results merge on the
        // canonical watch URL, so a video found twice is one card that records both engines.
        const engines = params.videoEngines;
        // Kept apart so the three can be interleaved by rank below rather than concatenated
        // in whatever order they happened to finish.
        const fromYoutube: SourceResult[] = [];
        const fromVimeo: SourceResult[] = [];
        const engineWork: Promise<void>[] = [];
        if (engines.youtube && keyPresent(keys.youtube)) {
          engineWork.push(
            (async () => {
              const spent = await loadYoutubeUnits();
              if (spent + 101 > YT_DAILY_UNITS - YT_UNIT_RESERVE) {
                status.videoYoutube = "quota";
                return;
              }
              try {
                // Most of a page is filtered out by the roster, so ask for more of it.
                // YouTube's own OR is `|`: one call asking the right question, rather than
                // three calls and a union of our own.
                const r = await youtubeSearch(
                  asked(src, "youtube", queryWithOr(parsed, "|")),
                  keys.youtube,
                  undefined,
                  cse ? 50 : 10
                );
                fromYoutube.push(...r.results);
                youtubeUnits += r.units;
              } catch (e) {
                status.videoYoutube = isQuotaError(e) ? "quota" : "error";
                console.warn("youtube failed", e instanceof Error ? e.message : e);
              }
            })()
          );
        }
        if (engines.vimeo && keyPresent(keys.vimeo)) {
          engineWork.push(
            (async () => {
              try {
                noteAlternatives(src);
                fromVimeo.push(...await vimeoSearch(asked(src, "vimeo", single.q), keys.vimeo, round.page));
              } catch (e) {
                status.videoVimeo = "error";
                console.warn("vimeo failed", e instanceof Error ? e.message : e);
              }
            })()
          );
        }

        let fromMini = false;
        const videosBroken = params.via !== "serper" && engines.google ? await brokenEngine("google_videos") : null;
        if (videosBroken) onebrowserSkipped.video = brokenReason("google_videos", videosBroken);
        if (params.via !== "serper" && engines.google && !videosBroken) {
          try {
            await sleep(ONEBROWSER_STAGGER_MS.video ?? 0);
            const r = await cadence(src, "onebrowser", () => obCall(() => obVideos(asked(src, "onebrowser", params.query), round.page)));
            bySource.video = r.results;
            if (r.relaxedDropped > 0) notes.video = `${r.relaxedDropped} dropped: relaxed by Google`;
            onebrowserMs = r.stats.totalMs;
            fromMini = true;
          } catch (e) {
            onebrowserFallbacks.video = refusalCode(e);
            refusal("video", "videos", { params: { accept_unlinked: true } }, e);
            const untilVideo = retryAfterFrom(e);
            if (untilVideo) {
              onebrowserRetryAfter.video = untilVideo.at;
              // A hint we did not honour says so, rather than becoming a different number quietly.
              if (untilVideo.clampedFromSec !== null) {
                onebrowserRetryClamped.video = untilVideo.clampedFromSec;
                console.warn(
                  `onebrowser video: retryAfterSec ${untilVideo.clampedFromSec} exceeds the ceiling, capped`
                );
              }
            }
            console.warn("onebrowser videos fell back", onebrowserFallbacks.video);
          }
        }
        const google = engines.google && (!visitor() || keyPresent(keys.serper));
        if (!fromMini && google) {
          bySource.video = await videoSearch(asked(src, "serper", params.query), keys.serper, round.page);
          serperVideoCalls = 1;
        }
        for (const v of bySource.video) v.engines = ["google_videos"];
        await Promise.all(engineWork);
        /**
         * Round-robin by rank, not concatenation: google#1, youtube#1, vimeo#1, google#2, …
         * Appending one engine after another would bury every Vimeo hit behind ten Google
         * ones before the dedupe ever saw them, and the relevance order the client uses as
         * its tiebreak would say more about which engine answered than about the query.
         */
        bySource.video = interleave([bySource.video, fromYoutube, fromVimeo]);
        short.push(bySource.video.length === 0);
      } else if (src === "books" && visitor() && !keyPresent(keys.books)) {
        if (round.page > 1) {
          notAsked(src, "asked once per search, not in later rounds");
          return;
        }
        const found = await works;
        if (!found) throw new Error("Open Library did not answer");
        bySource.books = booksFromWorks(found, asked(src, "open_library", params.query), CSE_NARROW_N);
        short.push(bySource.books.length < CSE_NARROW_N);
      } else if (src === "books") {
        // Books have no domain, so a cse rank window does not apply to them; paging and
        // the user's filters do.
        bySource.books = await booksSearch(
          asked(src, "books", params.query),
          CSE_NARROW_N,
          keys.books,
          opts.books,
          round.page,
          works
        );
        short.push(bySource.books.length < CSE_NARROW_N);
      } else {
        // Marginalia has no `OR`: sending "a OR b" reaches it with the literal word "or" as
        // a keyword, and it searches for it. So an OR query is asked one branch at a time and
        // the answers unioned, which is what OR means. Branch order is preserved through the
        // dedupe, so the per-engine numbering below reads as branch one, then branch two.
        const { branches, capped } = queryBranches(parsed);
        if (cse && keys.marginalia === MARGINALIA_PUBLIC) {
          notAsked(src, "a curated search asks Marginalia once per site, which takes a key of your own");
          return;
        }
        if (capped) notes[src] = `first 3 of the OR branches`;
        const seenUrl = new Set<string>();
        const merged: SourceResult[] = [];
        if (narrowMarginalia && cse) {
          for (const b of branches) {
            const r = await marginaliaSiteSearch(asked(src, "marginalia+site", b), cse.domains, CSE_NARROW_N, keys.marginalia, round.page);
            marginaliaCalls += r.calls;
            for (const hit of r.results) if (!seenUrl.has(hit.url)) { seenUrl.add(hit.url); merged.push(hit); }
          }
          bySource.marginalia = merged;
          short.push(merged.length === 0);
        } else {
          const want = cse ? CSE_WIDE_MARGINALIA_N : params.numResults;
          for (const b of branches) {
            const hits = await marginaliaSearch(asked(src, "marginalia", b), want, keys.marginalia, round.page);
            marginaliaCalls += 1;
            for (const hit of hits) if (!seenUrl.has(hit.url)) { seenUrl.add(hit.url); merged.push(hit); }
          }
          bySource.marginalia = merged;
          // The branches, not the raw query: an OR query reaches Marginalia as several asks and
          // "we asked it this" is only true of what was sent.
          short.push(merged.length < want);
        }
      }
      // Each engine's own ranking, recovered the way `engineRanks` recovers it: the lists
      // were interleaved or concatenated in order, so numbering per engine gives each hit
      // the position it held where it was found. Page-adjusted, so round two of ten reads
      // 11-20 rather than starting again at 1.
      {
        const base = (round.page - 1) * 10;
        const seen: Record<string, number> = {};
        for (const r of bySource[src]) {
          const engine = r.engines?.length ? r.engines[0] : src;
          seen[engine] = (seen[engine] ?? 0) + 1;
          if (r.position === undefined) r.position = base + seen[engine];
        }
      }
      // Filmot indexes auto-generated captions, and speech recognition renders speech it
      // cannot place as word-salad in the wrong language — a Swahili broadcast whose captions
      // read "what is ecology quokka". Those hits satisfy the term gate honestly, because the
      // words really are there, so only the track's own language separates them. Google's
      // index effectively applies the same rule: it does not rank Swahili word-salad for
      // English terms.
      runs[src].returned = bySource[src].length;
      if (src === "captions" && bySource[src].length > 0) {
        const acceptable = acceptableLangs(params.query, params.language);
        const before = bySource[src].length;
        bySource[src] = bySource[src].filter((r) => captionLangOk(r.captionLang, acceptable));
        const dropped = before - bySource[src].length;
        if (dropped > 0) notes[src] = `${dropped} dropped: caption language`;
        // A gate that drops nothing is indistinguishable from a gate reading a field that is
        // never populated. Report what languages were actually seen, so the difference is
        // visible rather than inferred.
        const langs = new Set(bySource[src].map((r) => r.captionLang ?? "(none)"));
        console.log(
          `[caption lang] ${before} hits, ${dropped} dropped; acceptable ${acceptable.join(",") || "(any)"}; ` +
            `seen ${[...langs].join(",")}`
        );

        // The second caption gate, and the one that does the work. A track's declared
        // language cannot separate a Swahili broadcast auto-transcribed into English from a
        // real English video — both honestly say "en" — but the video's own title can.
        //
        // Confident cases only: a non-Latin script, or two function-word markers. A single
        // marker is admitted only when the title carries no English at all, because one word
        // shared between two languages was enough to mislabel a Swahili title as Portuguese
        // during the measurement. Filmot gives only title and channel name, so both are read,
        // and the channel is a weak second marker rather than something relied on.
        //
        // Measured before it was switched on: 2 drops in 250 hits across five ordinary
        // English queries, 7 in 18 on a pathological pair, and every one of the nine a true
        // positive.
        const speechDropped: string[] = [];
        bySource[src] = bySource[src].filter((r) => {
          const own = `${r.title ?? ""} ${r.channel ?? ""}`.trim();
          const guess = guessLang(own);
          const track = baseLang(r.captionLang ?? "");
          if (!track || guess.lang === "unknown" || guess.lang === track) return true;
          // A title naming any of the query's terms is about the query whatever language it
          // is written in, and is never dropped on language alone.
          const hasTerm = parsed.required.some((c) =>
            matchesQuery({ ...parsed, required: [c], excluded: [], orGroups: [] }, { title: own })
          );
          if (hasTerm) return true;
          const confident =
            guess.score >= 2 || (guess.score === 1 && englishMarkers(own) === 0);
          if (!confident) return true;
          speechDropped.push(`${guess.lang}(${guess.score}) | ${(r.title ?? "").slice(0, 90)}`);
          return false;
        });
        if (speechDropped.length > 0) {
          const total = dropped + speechDropped.length;
          notes[src] = `${total} dropped: caption language`;
          // Every drop stays auditable: a gate that removes results without saying which is
          // one nobody can review.
          for (const d of speechDropped) console.log(`[speech lang drop] ${d}`);
        }
      }

      // The gate, for the engines that have no Google grammar of their own. A hit that does
      // not satisfy the query is not shown, whatever found it: the user's rule is that no hit
      // Google would not surface should reach the SERP, and these engines answer their own
      // way — Tapesearch and Yarn in particular return hits matching a single term.
      if (gateApplies(parsed)) {
        const before = bySource[src].length;
        if (isGated(src, bySource[src])) {
          // GDELT was asked a trimmed question — five words at most — so it is held to the
          // terms actually searched rather than to the ones it never saw.
          const q = src === "tv" && tvPhrase ? parseQuery(tvPhrase) : parsed;
          bySource[src] = bySource[src].filter((r) => matchesQuery(q, evidenceFor(r)));
        } else if (TRUSTED_SOURCES.includes(src)) {
          // An engine that showed no sign of honouring a required term is not trusted about it.
          // It is treated as a loose engine for this search and takes the full evidence gate.
          if (unhonouredTerm(parsed, bySource[src].map(evidenceFor))) {
            notes[src] = [notes[src], "term not indexed; evidence gate applied"]
              .filter(Boolean)
              .join("; ");
            bySource[src] = bySource[src].filter((r) => matchesQuery(parsed, evidenceFor(r)));
          } else {
            bySource[src] = bySource[src].filter((r) => !violatesQuery(parsed, evidenceFor(r)));
          }
        }
        const dropped = before - bySource[src].length;
        // Why a hit survived, when none did: the gate silently passing a whole source is
        // indistinguishable from the gate not running, and that cost an hour of guessing.
        if (before > 0 && dropped === 0 && GATED_SOURCES.includes(src)) {
          const first = bySource[src][0];
          console.log(
            `[gate] ${src}: kept all ${before}; first hit evidence ` +
              JSON.stringify(evidenceFor(first)).slice(0, 300)
          );
        }
        if (dropped > 0) {
          notes[src] = notes[src]
            ? `${notes[src]}; ${dropped} dropped: missing terms`
            : `${dropped} dropped: missing terms`;
        }
      }
      // The Archive's whole description was evidence for the gate. Some are a document's full text,
      // which has no business in the stored search; the snippet stays.
      if (src === "archive") for (const r of bySource[src]) delete r.description;
      runs[src].kept = bySource[src].length;
      status[src] = "ok";
    } catch (e) {
      const until = askAgainAt(e);
      if (until !== null) onebrowserRetryAfter[src] = until;
      status[src] = `error: ${withoutKeys(e instanceof Error ? e.message : String(e))}`.slice(0, 200);
      runs[src].code = errorCode(e);
      console.error(`source ${src} failed`, e);
    }
    if (src === "ia_scholar") releaseIa();
    round.onSourceDone?.(src, bySource[src]);
  };
  await Promise.all(
    params.sources.map(async (src) => {
      runs[src] = { startedAt: Date.now(), endedAt: 0, returned: null, kept: null };
      try {
        await askSource(src);
      } finally {
        runs[src].endedAt = Date.now();
      }
    })
  );

  // One check, not nineteen. A source that produced results without recording what it was asked
  // is the only unambiguous failure of the recorder: every other shape — a source skipped for
  // budget, an `unavailable` one, a source asked and answered with nothing — is a legitimate
  // absence with its own meaning. Stated here rather than beside any call site, because a new
  // source is added by copying a branch and the guard has to be one a copy cannot leave behind.
  //
  // It warns rather than throws: a gap in the record is a reporting fault, and turning it into a
  // failed search would cost the user their results to protect a panel. The display says
  // "not recorded" for the same case, which is the reading nobody has to go to the logs for.
  const unrecorded = unrecordedSources(bySource, askedAs);
  if (unrecorded.length > 0) {
    console.warn("sources returned results without recording what they were asked", unrecorded);
  }

  return {
    bySource,
    status,
    notes,
    exaCost,
    exaResolved,
    serperCalls,
    serperVideoCalls,
    serperScholarCalls,
    onebrowserCalls,
    onebrowserFallbacks,
    onebrowserRetryAfter,
    onebrowserRetryClamped,
    onebrowserEmpty,
    onebrowserSkipped,
    resolvedCount,
    resolvedNewAmongLanded,
    unresolvedDropped,
    askedAs,
    onebrowserMs,
    filmotQuota,
    youtubeUnits,
    marginaliaCalls,
    runs,
    waits,
    onebrowserRefusals,
    exhausted: short.length > 0 && short.every(Boolean),
  };
}

interface Merged extends SourceResult {
  sources: SourceName[];
  /** The identity this result was merged under. Rank lists are keyed on it, not on `url`. */
  mergeKey: string;
  /** Where it sat in each engine that returned it, keyed by that engine's own name. */
  enginePositions?: Record<string, number>;
}

/**
 * Dedupe on the normalized URL (first occurrence wins, all sources recorded), then emit in
 * round-robin rank order: exa#1, google#1, marginalia#1, exa#2, …
 */
function merge(bySource: Record<SourceName, SourceResult[]>): {
  merged: Merged[];
  engineRanks: Map<string, string[]>;
} {
  const byUrl = new Map<string, Merged>();
  const ranks: Record<SourceName, string[]> = {
    exa: [],
    google: [],
    marginalia: [],
    books: [],
    video: [],
    scholar: [],
    ia_scholar: [],
    podcast: [],
    captions: [],
    tv: [],
    film: [],
    archive: [],
    wikipedia: [],
  };

  // Secondary identity: sources return the same article under alias URLs (Wikipedia
  // redirects, AMP, mobile hosts) that normalizeUrl cannot collapse.
  const byTitle = new Map<string, string>();
  const titleKey = (r: SourceResult) => {
    const t = r.title.toLowerCase().replace(/\s+/g, " ").trim();
    // On the Archive a title is not an identity: two nights at one hall differ only in the date the
    // rule below would strip as a site name. Two scans of one edition still agree on all three.
    if (r.source === "archive") return `archive.org|${t}|${(r.author ?? "").toLowerCase()}|${r.publishedDate ?? ""}`;
    // Drop a trailing site name ("Semicolon - Wikipedia" vs "Semicolon"), which is the
    // usual reason two records of one article do not match exactly.
    const stripped = t.replace(/\s*[-–—|·]\s*[^-–—|·]{1,40}$/, "");
    return `${domainOf(r.url)}|${stripped.length >= 4 ? stripped : t}`;
  };

  // A Scholar hit and a web hit are one result under two URLs: the landing page and the
  // open-access PDF. Registering both makes whichever arrives second merge rather than
  // duplicate, in either order.
  const aliasOf = new Map<string, string>();
  const engineRanks = new Map<string, string[]>();

  for (const src of SOURCE_ORDER) {
    for (const r of bySource[src]) {
      const urls = [
        normalizeUrl(r.url),
        ...(r.pdfUrl ? [normalizeUrl(r.pdfUrl)] : []),
        // A DOI is the strongest identity a paper has: Scholar's landing page and Internet
        // Archive Scholar's work page share nothing else.
        ...(r.doi ? [`doi:${r.doi.toLowerCase()}`] : []),
      ];
      const tk = titleKey(r);
      const key = byTitle.get(tk) ?? urls.map((u) => aliasOf.get(u)).find(Boolean) ?? urls[0];
      for (const u of urls) if (!aliasOf.has(u)) aliasOf.set(u, key);
      if (!byTitle.has(tk)) byTitle.set(tk, key);
      const existing = byUrl.get(key);
      if (existing) {
        if (!existing.sources.includes(src)) existing.sources.push(src);
        // A later source may carry a snippet where the first had none.
        if (!existing.snippet && r.snippet) existing.snippet = r.snippet;
        if (!existing.publishedDate && r.publishedDate) existing.publishedDate = r.publishedDate;
        // Scholar knows what a web hit does not: the venue, the citation count, the PDF. The
        // surviving card keeps them whichever source got there first.
        if (!existing.pdfUrl && r.pdfUrl) existing.pdfUrl = r.pdfUrl;
        if (!existing.venue && r.venue) existing.venue = r.venue;
        if (existing.year === undefined && r.year !== undefined) existing.year = r.year;
        if (existing.citedBy === undefined && r.citedBy !== undefined) existing.citedBy = r.citedBy;
        if (!existing.author && r.author) existing.author = r.author;
        if (!existing.kind && r.kind) existing.kind = r.kind;
        if (!existing.doi && r.doi) existing.doi = r.doi;
        // A Google video hit and a Filmot hit are one video; the caption timings are the part
        // only one of them has.
        if (!existing.captionHits && r.captionHits) existing.captionHits = r.captionHits;
        if (r.engines?.length) {
          existing.engines = [...new Set([...(existing.engines ?? []), ...r.engines])];
        }
        // A hit two engines found carries both their positions: "#3 google · #5 exa" is the
        // whole story of where it stood, and neither number alone tells it.
        existing.enginePositions = { ...existing.enginePositions, ...positionsOf(r, src) };
        if (!existing.durationSec && r.durationSec) existing.durationSec = r.durationSec;
        if (!existing.fatcatWorkId && r.fatcatWorkId) existing.fatcatWorkId = r.fatcatWorkId;
        if (!existing.pageCount && r.pageCount) {
          existing.pageCount = r.pageCount;
          existing.pagesSource = r.pagesSource;
        }
      } else {
        byUrl.set(key, {
          ...r,
          sources: [src],
          mergeKey: key,
          enginePositions: positionsOf(r, src),
        });
      }
      ranks[src].push(key);
      // Engine-level order too: the video source is three engines in one list, and fusion needs
      // each engine's own ranking. Interleaving preserved their relative order, so filtering by
      // engine recovers it exactly.
      for (const engine of r.engines?.length ? r.engines : [src]) {
        const list = engineRanks.get(engine) ?? [];
        if (!list.includes(key)) list.push(key);
        engineRanks.set(engine, list);
      }
    }
  }

  const emitted = new Set<string>();
  const out: Merged[] = [];
  const depth = Math.max(...SOURCE_ORDER.map((s) => ranks[s].length), 0);
  for (let i = 0; i < depth; i++) {
    for (const src of SOURCE_ORDER) {
      const key = ranks[src][i];
      if (!key || emitted.has(key)) continue;
      emitted.add(key);
      out.push(byUrl.get(key)!);
    }
  }
  return { merged: out, engineRanks };
}

/**
 * A relevance rank for every hit: fuse each modality's engines, then fuse the modalities. The
 * two stages are what stop a modality with many engines outvoting one with a single engine.
 */
function fuse(
  merged: Merged[],
  engineRanks: Map<string, string[]>
): { rankOf: Map<string, number>; counts: Record<string, number> } {
  // Keyed on the merge identity: `url` is one result's address, while the rank lists record
  // the key several addresses were merged under. Comparing the two silently emptied every list.
  const live = new Set(merged.map((m) => m.mergeKey));
  const listFor = (engine: string) => (engineRanks.get(engine) ?? []).filter((k) => live.has(k));

  const modalityLists: string[][] = [];
  const counts: Record<string, number> = {};
  for (const [modality, sources] of Object.entries(MODALITIES)) {
    const engines = new Set<string>();
    for (const src of sources) {
      const named = SOURCE_ENGINES[src] ?? [];
      for (const key of engineRanks.keys()) {
        // A source's engines are recorded under their own names; everything else under its own.
        if (key === src || named.includes(key)) engines.add(key);
      }
    }
    const lists = [...engines].map(listFor).filter((l) => l.length > 0);
    if (lists.length === 0) continue;
    const fused = rrf(lists);
    counts[modality] = fused.length;
    modalityLists.push(fused);
  }

  const final = rrf(modalityLists);
  const rankOf = new Map<string, number>();
  final.forEach((key, i) => rankOf.set(key, i + 1));
  // Anything fusion did not see keeps its interleave position, after everything it did.
  let next = final.length;
  for (const m of merged) if (!rankOf.has(m.mergeKey)) rankOf.set(m.mergeKey, ++next);
  return { rankOf, counts };
}

/**
 * The per-source lists, made small enough to store. Exa returns the page text with its results
 * — up to a million characters each — and a single one of those would blow past Firestore's
 * 1 MiB document limit on its own. The text is already kept in `pages/` by `storePage`, so
 * dropping it here loses nothing: a refreshed search re-reads it from there rather than buying
 * it again. `truncated` stays, because it describes the text we no longer carry.
 */
/**
 * Drop the keys whose value is `undefined`, because naming one in `mergeFields` **deletes**.
 *
 * `db.settings({ ignoreUndefinedProperties: true })` strips the value while `Object.keys()` keeps
 * the key, so the field is named for merging with nothing behind it and Firestore reads that as
 * *remove this field*. Probed against real Firestore rather than reasoned about — a mock cannot
 * show it, since the setting is the client's and the deletion is the server's:
 *
 * ```
 * seeded                      {"keep":"A","cseVideoCount":7}
 * set({keep:"B", cseVideoCount:undefined}, {mergeFields:["keep","cseVideoCount"]})
 * after                       {"keep":"B"}          no error, no warning
 * ```
 *
 * **`?? null` is not the fix**, which the same probe showed: it writes `null` over the stored 7, so
 * the value is lost either way, merely visibly. Only omitting the key preserves it.
 *
 * So the rule this picks, and it is a choice rather than an obvious default: **absent means keep
 * what is there.** That is what a partial refresh means — a run that did not compute a field has
 * nothing to say about it, and the earlier full search did. A field that genuinely needs clearing
 * must write `null` deliberately, which now reads as the decision it is.
 */
/**
 * A per-source provenance map that survives a partial refresh.
 *
 * Writing these fields unconditionally is what makes their absence readable — `{}` says "nothing
 * to report", where an omitted field says nothing at all. But unconditional and *whole-map*
 * together would be a regression: `mergeFields` replaces a named field entirely, so a refresh that
 * re-ran one source would overwrite the map with that source's answer alone and wipe the record
 * for the ten sources whose results the entry still serves.
 *
 * So: keys for sources this run did not touch are kept, keys for sources it did are replaced by
 * this run's answer — including being dropped when the answer is "nothing to say", since a stale
 * `skipped: cse` must not outlive the run that skipped. On a full search `attempted` is every
 * source and nothing is kept, which is right: this run produced every result in the entry.
 *
 * Same rule as `attemptedAt`, `onebrowserRetryAfter` and `exaResolved` — each already solved this
 * separately. A record describes the results under it.
 */
export function mergeBySource<T>(
  seeded: Record<string, T> | undefined,
  fresh: Record<string, T>,
  attempted: readonly string[]
): Record<string, T> {
  const kept = Object.entries(seeded ?? {}).filter(([src]) => !attempted.includes(src));
  return { ...Object.fromEntries(kept), ...fresh };
}

export function writableFields(payload: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
}

/**
 * Write the search half of a cache entry without touching the graded half.
 *
 * The entry is written by two callables. `search` owns the results; `grade` merges `grades` and
 * `interpretation` onto the same document. A plain `.set()` here destroyed both — and because a
 * reliably-failing source made every page load a partial refresh, that happened constantly.
 *
 * `mergeFields` rather than `{ merge: true }`, deliberately. A plain merge **unions nested map
 * keys**, so `bySource` and `sourceStatus` would accumulate sources that a later, narrower search
 * did not ask for. Naming the top-level fields replaces each of them whole and leaves every field
 * we did not name, which is exactly the boundary between the two writers.
 *
 * **And an optional field in this payload is destructive unless it is dropped first**, which the
 * caller cannot see: it hands over a plain object literal with an `x?.y` in it and nothing about
 * that reads as *delete*. The helper is what makes it invisible, so the helper is where it is
 * handled — see `writableFields`.
 */
function writeCacheEntry(
  ref: FirebaseFirestore.DocumentReference,
  payload: Record<string, unknown>
): Promise<unknown> {
  const fields = writableFields(payload);
  return ref.set(fields, { mergeFields: Object.keys(fields) });
}

function cacheableSources(
  acc: Record<SourceName, SourceResult[]>
): Record<string, SourceResult[]> {
  const out: Record<string, SourceResult[]> = {};
  for (const src of SOURCE_ORDER) {
    out[src] = acc[src].map((r) => (r.text ? { ...r, text: null } : r));
  }
  return out;
}

/**
 * One merged result as the client sees it. Shared by the streamed chunks and the final
 * response so a partial can never describe a result differently from the whole.
 */
function toResultItem(
  m: Merged,
  rankByUrl?: Map<string, number>,
  relevanceRank?: number,
  matchByUrl?: Map<string, NonNullable<SearchResultItem["cseMatch"]>>
): SearchResultItem {
  return {
    title: m.title,
    url: m.url,
    domain: domainOf(m.url),
    publishedDate: m.publishedDate,
    author: m.author,
    // A book is measured from its page count; there is no page to fetch or measure.
    // A video's length is watch time, not words, so it carries no word count at all.
    words:
      m.kind === "video"
        ? null
        : m.kind === "book"
          ? m.pageCount
            ? m.pageCount * wordsPerPage(m.categories)
            : null
          : m.text
            ? countWords(m.text)
            : (m.words ?? null),
    ...(m.truncated ? { truncated: true } : {}),
    snippet: m.text ? snippetOf(m.text) : m.snippet,
    source: m.sources[0],
    sources: m.sources,
    // Books, videos and podcasts carry their own length; a paper still has to be measured.
    // A film transcript page is measured like any page when Wikidata gave no runtime; books,
    // videos and podcasts carry their own length.
    needsText:
      m.kind === "book" || m.kind === "video" || m.kind === "podcast" || m.kind === "audio"
        ? false
        : m.kind === "film"
          ? !m.durationSec && !m.text
          : !m.text && m.words === undefined,
    format: m.format,
    cseRank: rankByUrl?.get(m.url),
    cseMatch: matchByUrl?.get(m.url),
    relevanceRank,
    kind: m.kind,
    captionHits: m.captionHits,
    engines: m.engines,
    enginePositions: m.enginePositions,
    runtimeSource: m.runtimeSource,
    film: m.film,
    doi: m.doi,
    fatcatWorkId: m.fatcatWorkId,
    pdfUrl: m.pdfUrl,
    oaUrls: m.oaUrls,
    venue: m.venue,
    year: m.year,
    citedBy: m.citedBy,
    durationSec: m.durationSec,
    show: m.show,
    episodeId: m.episodeId,
    matchTimestampSec: m.matchTimestampSec,
    channel: m.channel,
    platform: m.platform,
    thumbnail: m.thumbnail,
    pageCount: m.pageCount,
    viewability: m.viewability,
    epub: m.epub,
    restricted: m.restricted,
    pageCountSuspect: m.pageCountSuspect,
    workKey: m.workKey,
    workMatch: m.workMatch,
    editionCount: m.editionCount,
    pagesSource: m.pagesSource,
    publisher: m.publisher,
    categories: m.categories,
  };
}

/** Hits asked of the Internet Archive; "fetch more" raises it with the rest, to 50. */
const ARCHIVE_N = 20;

/** Asked of an engine that matches loosely, so that enough is left after the evidence gate. */
const KEYLESS_LOOSE_N = 40;

/** Its hold after a refusal is one document, so every instance obeys it. */
const archiveDeps: ArchiveDeps = {
  fetch,
  now: Date.now,
  lengths: firestoreLengths,
  readHold: async () => {
    const until = (await wholeDb.collection("usage").doc("archive").get()).data()?.holdUntil;
    return typeof until === "number" ? until : null;
  },
  writeHold: async (holdUntil) => {
    await wholeDb.collection("usage").doc("archive").set({ holdUntil }, { merge: true });
  },
};

/**
 * How long a failed source is left alone before it is worth attempting again.
 *
 * A source that fails reliably used to make its entry permanently unclean — `stale.length === 0`
 * is the only path to a free cache hit, `ia_scholar` rate-limits routinely, so **every page load
 * partial-refreshed**. Measured over the cache: 49 of 386 entries re-ran on every load, mostly
 * `ia_scholar`, and the streamed full response is why a reload looked to the user like a whole
 * new search. Some of it was not free — `scholar` is Serper credits, `captions` is Filmot quota.
 *
 * The intervals are **the onebrowser contract's own published cadence**, not a number invented
 * here: §5 gives each route an hourly allowance, and one period of that allowance is the soonest
 * a retry could possibly succeed. A rate-limited route is still rate-limited a second later.
 *
 * The failure is **not** cached and the source is never promoted to `ok`: the entry keeps its
 * error status and the header goes on saying the source failed. What changes is only how often we
 * ask again.
 */
const RETRY_AFTER_MS: Partial<Record<SourceName, number>> = {
  // Contract §5: ia_scholar 20/h, tapesearch 30/h, google and videos 40/h, quodb 12/h.
  ia_scholar: (3600 / 20) * 1000,
  podcast: (3600 / 30) * 1000,
  google: (3600 / 40) * 1000,
  video: (3600 / 40) * 1000,
  film: (3600 / 12) * 1000,
};

/**
 * Everything else — Serper, GDELT, Filmot, Books, Marginalia, Exa — publishes no cadence we can
 * read, so five minutes, chosen for the reason rather than the number: those sources fail on
 * quota, timeout or an upstream fault, and none of those resolve in the seconds between two page
 * loads.
 */
const RETRY_DEFAULT_MS = 5 * 60 * 1000;

function retryAfterMs(source: SourceName): number {
  return RETRY_AFTER_MS[source] ?? RETRY_DEFAULT_MS;
}

/**
 * When a source that failed said it may be asked again, or `null` if it did not say. For every
 * source: until 2026-12-25 only Google's and video's hints were kept, so `ia_scholar`'s `challenge`
 * was asked again on the table's three minutes whatever wait it had named.
 */
export function askAgainAt(e: unknown, now = Date.now()): number | null {
  return e instanceof ArchiveHeld ? e.until : (retryAfterFrom(e, now)?.at ?? null);
}

/**
 * Whether a cache entry's results are still fresh enough to serve.
 *
 * Exported with `staleSources` because the defect lived in the **composition** of the two, not in
 * either one. This expression was correct throughout; what broke it was a partial refresh writing
 * `requestedAt: Date.now()`, so a source retrying on its own cadence bumped the entry's age and
 * the 24-hour test could never fail. `ia_scholar` retries roughly every three minutes, so fifty
 * entries were frozen — this morning's results would still have been served in a month, by the
 * very freshness check that exists to prevent it.
 *
 * `requestedAt` is when the search was made. Not when we last poked one of its broken sources.
 */
export function isFresh(requestedAt: number, now: number): boolean {
  return now - requestedAt < SEARCH_TTL_MS;
}

/**
 * Which of the requested sources are worth asking again on this load.
 *
 * Exported for its own test: this one expression decides whether a page reload is free or a
 * partial search, and it got that wrong for every entry with a reliably-failing source.
 */
export function staleSources(
  requested: SourceName[],
  status: Record<string, SourceStatus> | undefined,
  attemptedAt: Record<string, number> | undefined,
  now: number,
  retryAfter: Record<string, number> | undefined = undefined
): SourceName[] {
  return requested.filter((x) => {
    if ((status?.[x] ?? "ok") === "ok") return false;
    // **A number the other side gave about its own state beats one we derived.** The mini answers
    // `challenge` with `retryAfterSec: 900` because its wall probe runs every fifteen minutes; the
    // table would ask again in three, four times for nothing. When it says, we listen; the table
    // is the fallback for the sources that say nothing, and stays right for those.
    const until = retryAfter?.[x];
    if (typeof until === "number" && now < until) return false;
    return now - (attemptedAt?.[x] ?? 0) >= retryAfterMs(x);
  });
}

/** The search's sources, and the opt-in ones when the request asks for them. */
export function withOptIn(sources: SourceName[], archive: boolean): SourceName[] {
  return archive ? [...sources, "archive"] : sources;
}

/**
 * Opt-in sources wanted now that a stored search has no word of. `staleSources` reads a missing
 * status as "ok", which is right for the sources every search asks and wrong for one it may not have.
 */
export function neverAsked(requested: SourceName[], status: Record<string, SourceStatus> | undefined): SourceName[] {
  return requested.filter((s) => OPT_IN_SOURCES.includes(s) && status?.[s] === undefined);
}

export const search = onCall<SearchRequest, Promise<SearchResponse>, SearchChunk>(
  {
    region: REGION,
    secrets: [EXA_API_KEY, SERPER_API_KEY, MARGINALIA_API_KEY, BOOKS_API_KEY, FILMOT_RAPIDAPI_KEY, YOUTUBE_API_KEY, VIMEO_ACCESS_TOKEN, OPENALEX_API_KEY],
    // The framework writes its own SSE heartbeats and resets the timer after every successful
    // chunk, which is what keeps a slow source from letting the connection go idle. Ours re-sent
    // the whole result list to do the same job.
    heartbeatSeconds: 4,
    timeoutSeconds: 60,
    memory: "512MiB",
  },
  // `stream`, not `response`: the handler already builds a local `const response` at the end,
  // and a parameter of that name would shadow it into the temporal dead zone.
  async (request, stream) => {
    /** "Go": every event in this search's trace is timed from here. */
    const goAt = Date.now();
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);

    const ownParams = normalize(request.data);
    /** The page's own events from before this call; filed first in this visit's trace. */
    const preEvents = sanitizeClientEvents(request.data?.trace?.events, BEFORE_STAGES);
    // The duo query that used to be derived here, byte-verbatim from the raw request, is gone with
    // the duo request itself (2026-11-17): a search no longer sends anything to an AI panel. The
    // brief now travels only when the reader presses the right panel's button (`seatAsk`), which
    // takes it raw from that request under the same no-trim rule.

    // cse mode: resolve the rank window against the corpus before anything is cached, so the
    // cache key reflects the clamped window rather than whatever the client asked for.
    /**
     * The chosen sets. A modality set to "none" simply has no filter, which is what lets the
     * web slider narrow while video stays open, or the other way round.
     */
    const uid = request.auth?.uid;
    const pick = async (modality: CseModality, id: string): Promise<CseSet | null> =>
      id === "none"
        ? null
        : id === "custom"
          ? uid
            ? await loadCustomSet(uid, modality).catch(() => null)
            : null
          : await loadCseSet(id).catch(() => null);

    /**
     * Everything from params to the cache key, as one step, because a replay runs it twice: once
     * over the stored search's params to see whether they still hash to its id, and — only when they
     * do not, or the replay is refused — again over the request's own. Mutates `params` (the clamped
     * windows, the curated sources), exactly as the inline code it replaced did.
     */
    const resolveParams = async (params: ReturnType<typeof normalize>) => {
      if (params.sources.length === 0) throw new HttpsError("failed-precondition", "No sources available");
      let webSet: CseSet | null = null;
      let videoSet: CseSet | null = null;
      let filmSet: CseSet | null = null;
      let paperSet: CseSet | null = null;
      let cseCtx: { domains: string[]; page: number } | null = null;
      if (params.cse) {
        [webSet, videoSet, filmSet, paperSet] = await Promise.all([
          pick("web", params.cseSets.web),
          pick("video", params.cseSets.video),
          pick("film", params.cseSets.film),
          pick("paper", params.cseSets.paper),
        ]);
        // A web set is no longer required. cse mode began as a domain corpus and grew a set per
        // modality, so "web: none, paper: laureate authors" is a coherent thing to ask for — and
        // it is what an explicit `cw=none` in a shared link means. Without one, web results are
        // simply not narrowed; the other windows still apply. An id that names a set which is
        // genuinely missing is still an error, because that is a mistake rather than a choice.
        if (params.cseSets.web !== "none" && (!webSet || webSet.count === 0)) {
          throw new HttpsError("failed-precondition", `cse set "${params.cseSets.web}" is not loaded`);
        }
        if (webSet) params.cse = clampWindow(params.cse, webSet.count);
        if (params.cseVideo && videoSet) params.cseVideo = clampWindow(params.cseVideo, videoSet.count);
        if (params.cseFilm && filmSet) params.cseFilm = clampWindow(params.cseFilm, filmSet.count);
        if (params.csePaper && paperSet) params.csePaper = clampWindow(params.csePaper, paperSet.count);

        if (webSet) {
          const entries = webSet.entries.filter(
            (e) => e.rank >= params.cse!.min && e.rank <= params.cse!.max
          );
          if (entries.length === 0) throw new HttpsError("invalid-argument", "Empty cse window");
          // numResults doubles as the page cursor here: 10 -> page 1, 20 -> page 2, …
          const page = Math.max(1, Math.round((params.numResults - 10) / 10) + 1);
          cseCtx = { domains: entries.map((e) => e.key), page };
        }
      }

      /**
       * cse mode means curated results, so a source no list can narrow is not searched at all.
       * Books, podcasts and TV news have no list; a modality set to "none" has chosen not to use
       * one, which in this mode means off rather than unwindowed.
       *
       * Narrowed here, before the cache key, so the key distinguishes on its own: a curated search
       * that skipped books can never be answered from an entry that searched them.
       */
      let notCurated: SourceName[] = [];
      if (params.cse) {
        const plan = cseSourcePlan(params.sources, params.cseSets);
        notCurated = plan.skipped;
        params.sources = plan.searched;
        if (params.sources.length === 0) {
          throw new HttpsError("failed-precondition", "No curated lists chosen; nothing to search");
        }
      }

      // Every chosen set's id and version belongs in the key: swapping a list re-points every
      // rank, so a cached window from the old one would answer with the wrong members.
      const setStamp = [webSet, videoSet, filmSet, paperSet]
        .map((x) => (x ? `${x.id}@${x.version}` : "none"))
        .join(",");
      const key = sha1(`${CACHE_VERSION}\n${setStamp}\n${JSON.stringify(params)}`);
      return { params, webSet, videoSet, filmSet, paperSet, cseCtx, notCurated, key };
    };

    /**
     * A revisit from the history rail names the search it showed (`replay`). Served as stored only
     * when the document is the caller's and its own params, run through the same steps under the
     * current `CACHE_VERSION` and set versions, still hash to its id — anything else means the answer
     * was made under rules that no longer hold, and the request's own params run as an ordinary
     * search. A refused or unreadable replay is never an error: the reader asked for these words.
     */
    let replaySnap: DocumentSnapshot | null = null;
    let resolved: Awaited<ReturnType<typeof resolveParams>> | null = null;
    if (isSearchKey(request.data?.replay) && uid) {
      try {
        const snap = await db.collection("searches").doc(request.data.replay).get();
        const stored = replayParams(snap.exists ? snap.data() : null, uid);
        if (stored) {
          const r = await resolveParams(normalize(stored as unknown as SearchRequest));
          if (r.key === snap.id) {
            resolved = r;
            replaySnap = snap;
          } else console.log(`replay ${snap.id}: its params now hash to ${r.key}; searching afresh`);
        } else console.log(`replay ${snap.id}: not a stored search of this caller's; searching afresh`);
      } catch (e) {
        console.warn("replay could not be resolved; searching afresh", e instanceof Error ? e.message : e);
      }
    }
    const replaying = resolved !== null;
    const { params, webSet, videoSet, filmSet, paperSet, cseCtx, notCurated, key } = resolved ?? (await resolveParams(ownParams));
    /** What this request asks for: the search's own sources, and the Archive when it is ticked. */
    const requested = withOptIn(params.sources, request.data?.archive === true && !params.cse);
    /**
     * Read outside `params` on purpose: it must not reach the cache key. See `SearchRequest`.
     * Empty, or equal to the query, means this search ran what the searcher typed.
     */
    const asTypedRaw = (request.data?.asTyped ?? "").trim().slice(0, 1000);
    const asTyped = asTypedRaw && asTypedRaw !== params.query ? asTypedRaw : "";
    const cacheRef = db.collection("searches").doc(key);
    /**
     * A cache entry now carries the per-source result lists as well as the finished response,
     * so an entry whose sources did not all succeed is still worth keeping: the next search
     * re-runs only what failed and reuses the rest. Before this, one failing source out of
     * eleven threw the whole search away, and `tv` fails on any query over five words while
     * `ia_scholar` rate-limits routinely — so most searches were never cached at all.
     */
    const cachedSnap = replaySnap ?? (await cacheRef.get());
    /** Sources to re-run on a partial hit, and the lists and statuses to keep from the entry. */
    let seed: {
      bySource: Record<string, SourceResult[]>;
      status: Record<string, SourceStatus>;
      notes: Record<string, string>;
      /** The mode that produced the Exa results being kept, when the entry recorded one. */
      exaResolved: string | null;
      /** When each source was last actually attempted, so the backoff survives a partial write. */
      attemptedAt: Record<string, number>;
      /** When the mini said a refused source would be ready. Survives a partial write like the above. */
      onebrowserRetryAfter: Record<string, number>;
      /** When the SEARCH was made. Not when we last poked one of its broken sources. */
      requestedAt: number;
      /**
       * The per-source provenance the kept results came with. Read back so a refresh can leave
       * the untouched sources' records alone — see `mergeBySource`. These were write-only before,
       * which is exactly why writing them unconditionally would have wiped them.
       */
      onebrowserEmpty: Record<string, boolean>;
      onebrowserSkipped: Record<string, string>;
      onebrowserRetryClamped: Record<string, number>;
      askedAs: Record<string, AskedEngine[]>;
      resolvedCount: Record<string, number>;
      resolvedNewAmongLanded: Record<string, number>;
      unresolvedDropped: Record<string, number>;
      /** Earlier visits' traces, carried forward so a refresh appends rather than replaces. */
      traces: unknown;
      /** Stage events already on the entry, so the response can show them; never rewritten. */
      traceStages: unknown;
    } | null = null;
    let refreshed: SourceName[] = [];
    if (cachedSnap.exists) {
      const data = cachedSnap.data() as SearchResponse & {
        bySource?: Record<string, SourceResult[]>;
        attemptedAt?: Record<string, number>;
        onebrowserRetryAfter?: Record<string, number>;
      };
      // A replay is served whatever its age: it is the answer the reader saw and asked to see again,
      // and "run again" on the page is how they ask for a fresh one.
      if (replaying || isFresh(data.requestedAt, Date.now())) {
        // Only the sources this search actually asked for matter. A source that failed but was
        // not requested is no reason to re-run anything.
        //
        // And a source that failed recently is no reason either. Without the second clause a
        // reliably-failing source makes the entry permanently unclean, so every page load
        // re-runs it — which is what made a reload look like a whole new search.
        //
        // A replay refreshes nothing, failed sources included: it spends nothing by promise.
        //
        // The one exception, for both: an opt-in source this entry has never been asked for. It is
        // free, and the reader has just ticked it. An entry with no per-source lists cannot take it
        // without a full search, so a replay of one goes without.
        const never = data.bySource || !replaying ? neverAsked(requested, data.sourceStatus) : [];
        const stale = replaying
          ? never
          : staleSources(
              requested,
              data.sourceStatus,
              data.attemptedAt,
              Date.now(),
              data.onebrowserRetryAfter
            ).concat(never);
        if (stale.length === 0) {
          // A cache hit is a visit too: it asked no source, and the trace says so on the entry, with
          // whatever the page did before it (the picker, the derivation). One write, the visit list.
          // A replay is the same visit with a reason saying how it got here.
          const traces = appendVisit(data.traces, {
            goAt,
            kind: "cache",
            ...(request.auth?.uid ? { uid: request.auth.uid } : {}),
            events: [
              ...preEvents,
              { stage: "cache", t: Date.now() - goAt, outcome: "hit", ...(replaying ? { reason: "stored: reopened from the history by its key" } : {}) },
            ],
          });
          await cacheRef.update({ traces }).catch((e) => console.warn("cache-hit trace write failed", e));
          const hit = { ...data, traces, key, cached: true, ...(replaying ? { stored: true } : {}) };
          // A cached search is one chunk that is already the whole answer.
          await stream?.sendChunk({ ...hit, complete: true, pending: [] });
          return hit;
        }
        // An entry written before this change has no per-source lists, so there is nothing to
        // keep and it falls through to a full search.
        if (data.bySource) {
          refreshed = stale;
          seed = {
            bySource: data.bySource,
            status: data.sourceStatus ?? {},
            notes: data.sourceNotes ?? {},
            exaResolved: typeof data.exaResolved === "string" ? data.exaResolved : null,
            attemptedAt: data.attemptedAt ?? {},
            onebrowserRetryAfter: data.onebrowserRetryAfter ?? {},
            requestedAt: data.requestedAt,
            onebrowserEmpty: data.onebrowserEmpty ?? {},
            onebrowserSkipped: data.onebrowserSkipped ?? {},
            onebrowserRetryClamped: data.onebrowserRetryClamped ?? {},
            askedAs: data.askedAs ?? {},
            resolvedCount: data.resolvedCount ?? {},
            resolvedNewAmongLanded: data.resolvedNewAmongLanded ?? {},
            unresolvedDropped: data.unresolvedDropped ?? {},
            traces: (data as { traces?: unknown }).traces,
            traceStages: (data as { traceStages?: unknown }).traceStages,
          };
          console.log(
            `partial cache hit: refreshing ${stale.join(", ")}; keeping ` +
              `${requested.filter((x) => !stale.includes(x)).join(", ") || "nothing"}`
          );
        }
      }
    }

    /**
     * What this run actually asks an engine about: every requested source on a full search, or
     * only the ones being refreshed on a partial hit. This is what stamps the backoff, so it has
     * to be what we really tried — stamping a source we skipped would defer a retry we never made.
     */
    const attemptedNow: SourceName[] = seed ? refreshed : requested;

    /**
     * When the search was made — **not** when we last retried one of its failed sources.
     *
     * A partial refresh rewrote this to `Date.now()`, and the TTL test is
     * `Date.now() - requestedAt < SEARCH_TTL_MS`. So an entry with a reliably-failing source
     * refreshed its own age on every load and **could never expire**: the churn re-satisfied the
     * only condition that would have ended it. Keeping the original age makes the entry mortal
     * again, and makes "requested at" mean what it says on a card.
     */
    const requestedAt = seed?.requestedAt ?? Date.now();

    const keys = {
      exa: EXA_API_KEY.value(),
      serper: SERPER_API_KEY.value(),
      marginalia: MARGINALIA_API_KEY.value() || (visitor() ? MARGINALIA_PUBLIC : ""),
      books: BOOKS_API_KEY.value(),
      filmot: FILMOT_RAPIDAPI_KEY.value(),
      youtube: YOUTUBE_API_KEY.value(),
      vimeo: VIMEO_ACCESS_TOKEN.value(),
    };
    const allowed = cseCtx ? new Set(cseCtx.domains) : null;
    const rankByUrl = new Map<string, number>();
    /** What placed a paper in the paper set, kept alongside its rank for the card's meta line. */
    const matchByUrl = new Map<string, NonNullable<SearchResultItem["cseMatch"]>>();

    // OpenAlex fills in what Scholar leaves out: a properly cased venue, a citation count, the
    // page range that becomes a length estimate, any open-access copy worth measuring, and who
    // wrote it. Cached 30 days, so this is a Firestore read on all but the first search for a
    // paper; the seen set keeps the expansion rounds from re-asking about the same one.
    // Keyed by url and holding the work itself, not merely "already asked". `merge` rebuilds
    // the Merged objects on every expansion round, so anything written onto them in round one
    // is gone by round two; a seen-set would then skip the refetch and leave every paper
    // authorless, which is exactly what it did.
    const paperWork = new Map<string, OaWork | null>();
    const enrichPapers = async (list: Merged[]) => {
      await Promise.all(
        list
          .filter((m) => m.kind === "paper")
          .map(async (m) => {
            const work = paperWork.has(m.url)
              ? paperWork.get(m.url)!
              : await loadWork(m.url, m.pdfUrl, m.title, m.doi)
                  .catch(() => null)
                  .then((w) => {
                    paperWork.set(m.url, w);
                    return w;
                  });
            if (!work) return;
            if (!m.venue && work.venue) m.venue = work.venue;
            if (m.citedBy === undefined && work.citedBy !== undefined) m.citedBy = work.citedBy;
            if (work.authors?.length) m.authors = work.authors;
            if (!m.doi && work.doi) m.doi = work.doi.replace(/^https?:\/\/doi\.org\//, "");
            const oa = [work.pdfUrl, work.oaUrl].filter((u): u is string => !!u && u !== m.pdfUrl);
            if (oa.length) m.oaUrls = [...new Set(oa)];
            // A page count the recipe already supplied is not overwritten.
            if (work.pages && !m.pageCount) {
              m.pageCount = work.pages;
              m.pagesSource = "openalex";
            }
          })
      );
    };

    /** Cut the merged list to in-window entries, one hit each, newest merge order. */
    const applyCseFilter = (list: Merged[]) => {
      // Only `params.cse` gates the whole filter now. Requiring a web set here meant that
      // choosing "web: none" silently switched off the video, film and paper windows too.
      if (!params.cse) return { kept: list, dropped: 0 };
      const seenRank = new Set<number>();
      // One hit per channel and one per film, the top one, exactly as one per domain.
      const seenChannel = new Set<number>();
      const seenFilm = new Set<number>();
      const seenPaper = new Set<number>();
      const kept: Merged[] = [];
      let dropped = 0;
      rankByUrl.clear();
      for (const m of list) {
        // A video or a Filmot caption hit is ranked by its channel, not its domain, so it goes
        // through the roster window instead. Vimeo has no YouTube channel and cannot be placed.
        if (m.kind === "video") {
          if (!videoSet || !params.cseVideo) {
            kept.push(m);
            continue;
          }
          // A channel id is proof; a title is all the Google video tab gives, so an exact
          // case-insensitive match against the set's label stands in for it.
          const byTitle = m.channel
            ? videoSet.entries.find((e) => e.label?.toLowerCase() === m.channel!.toLowerCase())
            : undefined;
          const rank = m.channelId
            ? rankInSet(videoSet, params.cseVideo, m.channelId)
            : byTitle && byTitle.rank >= params.cseVideo.min && byTitle.rank <= params.cseVideo.max
              ? byTitle.rank
              : null;
          if (rank === null || seenChannel.has(rank)) {
            dropped++;
            continue;
          }
          seenChannel.add(rank);
          rankByUrl.set(m.url, rank);
          kept.push(m);
          continue;
        }
        if (m.kind === "film") {
          if (!filmSet || !params.cseFilm) {
            kept.push(m);
            continue;
          }
          // Identifiers first, names last. A set built from Wikidata names films by their
          // official label — "Dr. Seuss' How the Grinch Stole Christmas" — while the archives
          // use the common one, so title matching alone dropped every Grinch hit from an
          // Oscars window even though the film is in it. Since 31b a hit carries the IMDb id
          // and the Wikidata item, which either match or do not.
          const rank = rankInSetAny(filmSet, params.cseFilm, [
            ...(m.film?.imdbId ? [{ alt: altKey("imdb", m.film.imdbId) }] : []),
            ...(m.film?.wikidata ? [{ alt: altKey("wd", m.film.wikidata) }] : []),
            // "title|year", falling back to the title alone when the page named no year.
            ...(m.film ? [{ key: filmKey(m.film.title, m.film.year) }] : []),
            ...(m.film ? [{ key: filmKey(m.film.title, null) }] : []),
          ]);
          if (rank === null || seenFilm.has(rank)) {
            dropped++;
            continue;
          }
          seenFilm.add(rank);
          rankByUrl.set(m.url, rank);
          kept.push(m);
          continue;
        }
        if (m.kind === "paper") {
          if (!paperSet || !params.csePaper) {
            kept.push(m);
            continue;
          }
          const match = rankPaperInSet(paperSet, params.csePaper, {
            doi: m.doi,
            title: m.title,
            year: m.year ?? null,
            authors: m.authors,
          });
          // One paper per entry, as one hit per domain: two papers by the same laureate would
          // otherwise both sit at that laureate's rank.
          if (match === null || seenPaper.has(match.rank)) {
            dropped++;
            continue;
          }
          seenPaper.add(match.rank);
          rankByUrl.set(m.url, match.rank);
          matchByUrl.set(m.url, { label: match.label, via: match.via });
          kept.push(m);
          continue;
        }
        // Books, podcasts and broadcasts have no list that could rank them, and this is where
        // they used to be waved through — 48 of 85 hits in one curated search came from sources
        // the lists never touched. They are no longer searched in this mode at all, so nothing
        // should reach here; if something does (a merged duplicate carrying a kind), it is
        // uncurated by definition and curated results are what this mode is for.
        if (m.kind) {
          dropped++;
          continue;
        }
        // No web set means web results are not narrowed at all.
        if (!webSet || !allowed) {
          kept.push(m);
          continue;
        }
        // The web set ranks by root domain, which is what `allowed` already narrowed to.
        const domain = domainOf(m.url);
        const entry = webSet.byKey.get(domain) ?? webSet.byKey.get(domain.replace(/^www\./, ""));
        const rank = entry && allowed.has(entry.key) ? entry.rank : null;
        if (rank === null || seenRank.has(rank)) {
          dropped++;
          continue;
        }
        seenRank.add(rank);
        rankByUrl.set(m.url, rank);
        kept.push(m);
      }
      return { kept, dropped };
    };

    const acc: Record<SourceName, SourceResult[]> = {
      exa: [],
      google: [],
      marginalia: [],
      books: [],
      video: [],
      scholar: [],
      ia_scholar: [],
      podcast: [],
      captions: [],
      tv: [],
      film: [],
      archive: [],
    wikipedia: [],
    };
    let status: Record<string, SourceStatus> = Object.fromEntries(
      notCurated.map((s) => [s, "skipped"])
    );
    let notes: Record<string, string> = Object.fromEntries(
      notCurated.map((s) => [s, "not curated, not searched"])
    );
    if (seed) {
      // The kept sources arrive already landed: their lists go straight into the accumulator
      // and their statuses into the status map, so merge, fusion and the closing response see
      // exactly what a full search would have seen.
      for (const src of SOURCE_ORDER) {
        if (refreshed.includes(src)) continue;
        acc[src].push(...(seed.bySource[src] ?? []));
        if (seed.status[src]) status[src] = seed.status[src];
        // The note belongs to the source, not to the run that produced it. Without this a
        // kept source arrived with its results and its status but no note, so tv's "searched
        // …" vanished the moment tv succeeded — and worse, the entry was then rewritten
        // without it, so the note was lost until tv next failed and got refreshed.
        if (seed.notes[src]) notes[src] = seed.notes[src];
      }
    }
    // On a partial hit only the failed sources are asked again; everything else is already in
    // `acc`. Declared here, above `emit`, so `pending` names what is actually still in flight
    // rather than every source the search nominally covers.
    const runParams = { ...params, sources: attemptedNow };
    /**
     * This visit's trace. Sources not asked on this visit say why before any round runs: a cse
     * search's uncurated sources, and on a partial refresh the sources kept from the entry.
     */
    const traceEvents: TraceEvent[] = [
      ...preEvents,
      ...notCurated.map((src): TraceEvent => ({ stage: "fanout", source: src, t: 0, outcome: "not-asked", reason: "not curated: no list narrows it in cse mode" })),
      ...(seed
        ? requested
            .filter((src) => !refreshed.includes(src))
            .map((src): TraceEvent => {
              // What the entry said about it, not an assumption: a kept source is either one that
              // answered, or one that failed recently enough that its backoff has not elapsed.
              const was = seed.status[src];
              const reason = was === "ok" ? "kept from the cache entry, where it had answered" : `kept from the cache entry; not retried yet (status there: ${was ?? "unrecorded"})`;
              return { stage: "fanout", source: src, t: 0, outcome: "not-asked", reason };
            })
        : []),
    ];
    let exaCost = 0;
    /** What Exa says it actually ran, which is the only claim worth putting on the page. */
    let exaResolvedMode: string | null = null;
    let serperCalls = 0;
    let serperVideoCalls = 0;
    let serperScholarCalls = 0;
    let marginaliaCalls = 0;
    let onebrowserCalls = 0;
    let onebrowserMs: number | null = null;
    let onebrowserFallbacks: Record<string, string> = {};
    let onebrowserRetryAfter: Record<string, number> = {};
    let onebrowserRetryClamped: Record<string, number> = {};
    let onebrowserEmpty: Record<string, boolean> = {};
    let onebrowserSkipped: Record<string, string> = {};
    let askedAs: Record<string, AskedEngine[]> = {};
    let resolvedCount: Record<string, number> = {};
    let resolvedNewAmongLanded: Record<string, number> = {};
    let unresolvedDropped: Record<string, number> = {};
    let filmotQuota: FilmotQuota | null = null;
    let youtubeUnits = 0;
    let engineRanks = new Map<string, string[]>();
    let exhausted = false;
    let merged: Merged[] = [];
    let cseDropped = 0;
    let cseRounds = 0;
    const basePage = cseCtx?.page ?? 1;
    // Started here so the Open Library lookup overlaps the Google Books call; every round of a
    // cse expansion reuses the same promise, so one search never asks OL twice.
    const works: Promise<OlDoc[] | null> = params.sources.includes("books")
      ? loadWorks(params.query)
      : Promise.resolve(null);

    /**
     * Partial results, streamed as sources land. The first chunk waits a short grace period
     * after the first source so the opening paint is one interleave rather than a flicker of
     * one source at a time; every source after that gets its own chunk.
     *
     * Order is append-only: results already sent keep their positions and a late source's
     * results go on the end. Reordering them into the interleave would renumber cards the
     * reader is already looking at, and the client sorts by reading time anyway, so the
     * server's order is only a tiebreak.
     */
    // cse mode streams too, but not the same way. Its rounds filter to the rank window after
    // every merge, so a per-source chunk would paint hits from outside the window and then take
    // them away again; instead the cse path emits once per expansion round, after the filter,
    // so a chunk only ever holds hits that belong. Turning streaming off for cse entirely — as
    // this did — meant the client got zero chunks, fell back to a second single-response call,
    // and ran the whole search twice.
    const streaming = stream !== undefined;
    const perSourceStreaming = streaming && !params.cse;
    /** Set when a round chunk is refused: stop emitting, but let the search finish normally. */
    let roundStreamOff = false;
    if (streaming) {
      /**
       * firebase-functions writes SSE frames but never sets the content type: it calls
       * `res.status(200)` and `res.write()`, so Express's default `text/html` stands. The
       * client SDK parses SSE only when it sees `text/event-stream`, and on anything else
       * reads the body once and stops — which is why every browser search died at ~3.4 s,
       * exactly when the first chunk arrived, with the page stuck on "searching…".
       *
       * Express hangs the ServerResponse off the request as `res`, so the header can be set
       * before the first write. Remove this when the framework sets it itself.
       */
      const raw = request.rawRequest as unknown as {
        res?: { headersSent?: boolean; setHeader?: (k: string, v: string) => void };
      };
      try {
        if (raw.res && !raw.res.headersSent) {
          raw.res.setHeader?.("content-type", "text/event-stream");
          raw.res.setHeader?.("cache-control", "no-cache, no-transform");
        }
      } catch (e) {
        console.warn("could not set the SSE content type", e instanceof Error ? e.message : e);
      }
    }
    const landed = new Set<SourceName>();
    const sentUrls: string[] = [];
    let firstLandedAt = 0;
    let openingSent = false;
    let finished = false;
    /**
     * The response proxy carries an AbortSignal, which is a proper notice that the client has
     * gone — better than inferring it from a failed write. An abandoned search that keeps
     * running still spends Serper credits, Exa dollars and Filmot quota, and would still write
     * a cache entry nobody asked for.
     */
    const gone = () => stream?.signal?.aborted === true;
    let clientGone = false;
    let emitChain: Promise<void> = Promise.resolve();
    /**
     * Every source that had already landed queued its own emit behind the opening chunk, so the
     * opening payload went out five times in forty milliseconds. A chunk that says exactly what
     * the last one said is not worth sending.
     */
    let lastSignature = "";

    const emit = async (complete: boolean) => {
      // Nothing may be sent after the closing chunk: a late emit on a finished stream is an
      // error the client sees as `functions/internal`.
      if (!streaming || clientGone || gone() || (finished && !complete)) return;
      const { merged: partial, engineRanks: partialRanks } = merge(acc);
      // Recomputed per chunk, so a hit's relevance rank reflects every engine landed so far.
      const partialRank = fuse(partial, partialRanks).rankOf;
      const bySentOrder = new Map(partial.map((m) => [m.url, m]));
      const ordered = [
        ...sentUrls.map((u) => bySentOrder.get(u)).filter((m): m is Merged => m !== undefined),
        ...partial.filter((m) => !sentUrls.includes(m.url)),
      ];
      for (const m of ordered) if (!sentUrls.includes(m.url)) sentUrls.push(m.url);
      const signature = `${ordered.length}:${runParams.sources.filter((x) => !landed.has(x)).join(",")}:${complete}`;
      if (!complete && signature === lastSignature) return;
      lastSignature = signature;
      const delivered = await stream?.sendChunk({
        results: ordered.map((m) => toResultItem(m, undefined, partialRank.get(m.mergeKey))),
        cached: false,
        costDollars: exaCost,
        requestedAt,
        sourceStatus: status,
        sourceNotes: notes,
        counts: Object.fromEntries(SOURCE_ORDER.map((s) => [s, acc[s].length])),
        complete,
        pending: runParams.sources.filter((s) => !landed.has(s)),
      });
      // `false` here does NOT mean the client left. firebase-functions 6.6.0 resolves
      // `sendChunk` with the return value of Node's `res.write`, which is `false` whenever the
      // socket's write buffer is over its high-water mark — the data is still queued and still
      // delivered, and the write callback rejects only on a real error. A large chunk (our
      // first full paint) reports it on a perfectly live connection. The other two `false`
      // cases are a client that never accepted SSE, where writes are harmless no-ops, and a
      // genuine abort, which `gone()` reports directly and unambiguously.
      //
      // Treating backpressure as departure cost us twice over: emitting stopped after the
      // first big chunk, so the page sat on "pending…" until the closing response, and the
      // cache write was suppressed — 76 of 219 searches in a day, each re-running in full on
      // the next identical query.
      if (gone()) {
        clientGone = true;
        console.warn("client gone; stopping the stream", params.query.slice(0, 60));
      } else if (delivered === false) {
        console.debug("chunk backpressured; still delivered", params.query.slice(0, 60));
      }
    };

    const onSourceDone = (src: SourceName, results: SourceResult[]) => {
      if (!streaming) return;
      acc[src].push(...results);
      landed.add(src);
      if (!firstLandedAt) firstLandedAt = Date.now();
      // cse mode accumulates the same way but paints per round, not per source.
      if (!perSourceStreaming) return;
      // Chained and awaited before the closing chunk: fire-and-forget would let a delayed
      // opening chunk arrive after `complete: true`, or vanish when the handler returns.
      emitChain = emitChain.then(async () => {
        if (finished) return;
        if (!openingSent) {
          // Hold the opening chunk briefly so fast sources paint together.
          const wait = Math.max(0, FIRST_CHUNK_GRACE_MS - (Date.now() - firstLandedAt));
          await new Promise((r) => setTimeout(r, wait));
          if (openingSent) return;
          openingSent = true;
        }
        await emit(false).catch((e) => console.warn("sendChunk failed", e));
      });
    };

    // Non-cse searches run exactly one round; cse mode expands until it has enough matches.
    const maxRounds = params.cse ? CSE_MAX_ROUNDS : 1;
    /** Sources whose one cadence retry is spent: per search, so a cse round cannot spend it again. */
    const cadenceSpent = new Set<string>();
    /**
     * The mini's health, read once for the whole search, and only when a source in it would ask
     * the mini. Started now and awaited by each source at the moment it would ask, so it costs
     * the search no time a source was not already spending on its own stagger.
     */
    const MINI_SOURCES: SourceName[] = ["google", "video", "ia_scholar", "podcast", "film"];
    const health =
      params.via !== "serper" && runParams.sources.some((s) => MINI_SOURCES.includes(s)) ? obHealth() : null;
    for (let round = 0; round < maxRounds; round++) {
      const r = await runSources(
        runParams,
        keys,
        cseCtx ? { domains: cseCtx.domains } : null,
        {
          page: basePage + round,
          skipExa: round > 0,
          cadenceSpent,
          health,
          serperBudget: params.cse ? CSE_SERPER_CREDIT_CAP - serperCalls : Number.MAX_SAFE_INTEGER,
          onSourceDone,
        },
        works
      );
      traceEvents.push(
        ...fanoutEvents(goAt, {
          round: params.cse ? round : undefined,
          sources: runParams.sources,
          runs: r.runs,
          status: r.status,
          askedAs: r.askedAs,
          onebrowserFallbacks: r.onebrowserFallbacks,
          onebrowserEmpty: r.onebrowserEmpty,
          engineStatus: r.status,
          exaCost: r.exaCost,
          waits: r.waits,
          onebrowserRefusals: r.onebrowserRefusals,
        })
      );
      // When streaming, onSourceDone has already accumulated each source as it landed.
      if (!streaming) for (const src of SOURCE_ORDER) acc[src].push(...r.bySource[src]);
      status = { ...status, ...r.status };
      notes = { ...notes, ...r.notes };
      exaCost += r.exaCost;
      exaResolvedMode = r.exaResolved ?? exaResolvedMode;
      serperCalls += r.serperCalls;
      serperVideoCalls += r.serperVideoCalls;
      serperScholarCalls += r.serperScholarCalls;
      onebrowserCalls += r.onebrowserCalls;
      onebrowserMs = r.onebrowserMs ?? onebrowserMs;
      onebrowserFallbacks = { ...onebrowserFallbacks, ...r.onebrowserFallbacks };
      onebrowserRetryAfter = { ...onebrowserRetryAfter, ...r.onebrowserRetryAfter };
      onebrowserRetryClamped = { ...onebrowserRetryClamped, ...r.onebrowserRetryClamped };
      onebrowserEmpty = { ...onebrowserEmpty, ...r.onebrowserEmpty };
      onebrowserSkipped = { ...onebrowserSkipped, ...r.onebrowserSkipped };
      // Per source, replaced not merged: a partial refresh re-asks some sources and leaves the
      // rest with the results they already had, so each source's line must describe the run that
      // produced the results under it. Merging the lists would stack this run's question onto the
      // previous run's answer.
      askedAs = { ...askedAs, ...r.askedAs };
      resolvedCount = { ...resolvedCount, ...r.resolvedCount };
      resolvedNewAmongLanded = { ...resolvedNewAmongLanded, ...r.resolvedNewAmongLanded };
      unresolvedDropped = { ...unresolvedDropped, ...r.unresolvedDropped };
      filmotQuota = r.filmotQuota ?? filmotQuota;
      youtubeUnits += r.youtubeUnits;
      marginaliaCalls += r.marginaliaCalls;
      exhausted = r.exhausted;

      const mergeResult = merge(acc);
      merged = mergeResult.merged;
      engineRanks = mergeResult.engineRanks;
      // Before the filter, not after: a paper set places a paper by its authors, and its
      // authors come from OpenAlex. Enriching afterwards would mean filtering on data the
      // filter had not been given yet, and every paper would fall out of the window.
      await enrichPapers(merged);
      // Captured before the filter runs: what it drops is gone from `merged` afterwards, and
      // "hidden" is exactly the number worth seeing when judging whether a window is too tight
      // or the identification upstream of it is too weak.
      const filmBefore = merged.filter((m) => m.kind === "film");
      if (paperSet && params.csePaper) {
        const papers = merged.filter((m) => m.kind === "paper");
        const withAuthors = papers.filter((m) => m.authors?.length).length;
        console.log(
          `[cse paper] ${papers.length} papers, ${withAuthors} with authors from OpenAlex` +
            (papers.length && !withAuthors
              ? " — nothing to match on; the set cannot place any of them"
              : "")
        );
      }
      const filtered = applyCseFilter(merged);
      if (filmSet && params.cseFilm && filmBefore.length) {
        const kept = new Set(filtered.kept.map((m) => m.url));
        const byHost = new Map<string, { matched: number; hidden: number }>();
        for (const f of filmBefore) {
          const host = f.film?.host ?? "?";
          const e = byHost.get(host) ?? { matched: 0, hidden: 0 };
          if (kept.has(f.url)) e.matched++;
          else e.hidden++;
          byHost.set(host, e);
        }
        console.log(
          `[cse film] ${filmSet.id} ` +
            [...byHost]
              .map(([h, e]) => `${h} ${e.matched} matched / ${e.hidden} hidden`)
              .join(" · ")
        );
      }
      merged = filtered.kept;
      cseDropped = filtered.dropped;

      if (!params.cse) break;
      // One chunk per expansion round, after the filter, so the page paints in-window matches
      // as they are found instead of sitting on "searching…" for the whole run. Awaited inline:
      // the rounds are sequential, so there is no chain to keep order for.
      if (streaming && !roundStreamOff && !clientGone && !gone()) {
        const roundRank = fuse(merged, engineRanks).rankOf;
        await stream
          ?.sendChunk({
            results: merged.map((m) =>
              toResultItem(m, rankByUrl, roundRank.get(m.mergeKey), matchByUrl)
            ),
            cached: false,
            costDollars: exaCost,
            requestedAt,
            sourceStatus: status,
            sourceNotes: notes,
            counts: Object.fromEntries(SOURCE_ORDER.map((x) => [x, acc[x].length])),
            complete: false,
            pending: runParams.sources.filter((x) => !landed.has(x)),
          })
          .catch((e) => {
            console.warn("cse round sendChunk failed", e);
            return undefined;
          });
        // Only a real abort stops anything. The return value of `sendChunk` is not consulted
        // at all: a `false` there is usually backpressure on a live socket, and acting on it
        // once cut cse mode from three rounds to one.
        if (gone()) {
          clientGone = true;
          roundStreamOff = true;
          console.warn("client gone; stopping the cse round chunks");
        }
      }
      cseRounds = round + 1;
      // A window of N domains can yield at most N hits, so do not chase 10 in a window of 5.
      const target = Math.min(CSE_TARGET_MATCHES, cseCtx?.domains.length ?? CSE_TARGET_MATCHES);
      if (merged.length >= target || exhausted) break;
    }
    const bySource = acc;

    // Exa hands us the text with the results; store it so measure and enrich never re-buy it.
    await Promise.all(
      merged
        .filter((m) => m.text)
        .map((m) => storePage(m.url, m.title, m.text as string, "exa-search"))
    );

    // Fusion runs over the post-window results, so a cse search fuses what survived the filter.
    const fusion = fuse(merged, engineRanks);
    const results: SearchResultItem[] = merged.map((m) =>
      toResultItem(m, rankByUrl, fusion.rankOf.get(m.mergeKey), matchByUrl)
    );

    const counts: Record<string, number> = {};
    for (const s of SOURCE_ORDER) counts[s] = bySource[s].length;

    if (health) {
      const h = await health;
      const now = Date.now();
      traceEvents.push(healthEvent(goAt, h, (id) => (h.ok ? brokenIsFresh(h.engines[id], now) : false)));
    }
    traceEvents.push(...pageEvents(goAt, Date.now(), [...requested, ...notCurated], results));
    const traces = appendVisit(seed?.traces, {
      goAt,
      kind: seed ? "refresh" : "search",
      ...(request.auth?.uid ? { uid: request.auth.uid } : {}),
      events: traceEvents,
    });

    const response: SearchResponse = {
      // On the response as well as the entry: the panel renders from either, and a cached search
      // reloaded tomorrow must still be able to say whose words it ran.
      ...(asTyped ? { asTyped } : {}),
      results,
      cached: false,
      key,
      costDollars: exaCost,
      requestedAt,
      sourceStatus: status,
      sourceNotes: notes,
      ...(refreshed.length ? { refreshed } : {}),
      counts,
      fusion: { k: RRF_K, modalities: fusion.counts },
      // Every visit's events, this one last. Retained with the entry for ever; the narrative is
      // rendered from them in the browser, never stored.
      traces,
      /**
       * The mode that produced the Exa results this entry actually serves.
       *
       * On a partial refresh that keeps Exa, no Exa call was made — so the fresh value is null,
       * and the right answer is the one the kept results came with. Without this, a search whose
       * mode had been verified lost that the next time any *other* source needed re-running: a
       * verified label quietly degrading to unverified, which is the same class of untruth as
       * the one this whole line of work removed, just pointing the other way.
       *
       * When Exa did run, its answer stands even if it is null — the old entry described
       * results that are no longer being served.
       */
      ...(() => {
        const exaRan = refreshed.length === 0 || refreshed.includes("exa");
        const resolved = exaRan ? exaResolvedMode : (seed?.exaResolved ?? null);
        return resolved ? { exaResolved: resolved } : {};
      })(),
      // **Each field carried on its own terms.** These were nested under
      // `onebrowserCalls > 0 || fallbacks`, which is true of neither a curated search nor a
      // `via: "serper"` one — so the very field recording *we never asked the mini* would have been
      // dropped in exactly the cases it exists to describe. A guard inherited from the fields it
      // used to wrap, quietly making its own successor unreachable.
      ...(onebrowserCalls > 0 || Object.keys(onebrowserFallbacks).length > 0
        ? { onebrowserCalls, onebrowserFallbacks, onebrowserMs }
        : {}),
      // **Written even when empty, and merged per source.** These four exist to make an absence
      // readable, and omitting them when they had nothing to say made their own absence unreadable
      // — "nothing happened" and "this field did not exist" became the same record, permanently.
      // `{}` is the statement; `mergeBySource` is what stops the statement erasing a refresh's
      // untouched sources.
      onebrowserEmpty: mergeBySource(seed?.onebrowserEmpty, onebrowserEmpty, attemptedNow),
      onebrowserSkipped: mergeBySource(seed?.onebrowserSkipped, onebrowserSkipped, attemptedNow),
      // Unconditional, unlike the fields above it. `{}` is a statement — no source was asked —
      // and one a reader can act on; an omitted field is not.
      askedAs: mergeBySource(seed?.askedAs, askedAs, attemptedNow),
      // Written only when the search ran something other than what was typed. Its ABSENCE is the
      // statement "this is the query the searcher wrote", which is the ordinary case and has to
      // stay distinguishable from "derived, and we lost the original".
      ...(asTyped ? { asTyped } : {}),
      // Written every time, like the four above: `{}` says "no token was exchanged", which is a
      // fact about the run rather than a gap in the record. `unresolvedDropped` is the counter
      // meant to stay empty — a row we could reach and could not place.
      resolvedCount: mergeBySource(seed?.resolvedCount, resolvedCount, attemptedNow),
      resolvedNewAmongLanded: mergeBySource(seed?.resolvedNewAmongLanded, resolvedNewAmongLanded, attemptedNow),
      unresolvedDropped: mergeBySource(seed?.unresolvedDropped, unresolvedDropped, attemptedNow),
      onebrowserRetryClamped: mergeBySource(
        seed?.onebrowserRetryClamped,
        onebrowserRetryClamped,
        attemptedNow
      ),
      ...(params.cse
        ? {
            cseWindow: params.cse,
            cseVideoWindow: params.cseVideo,
            cseVideoCount: videoSet?.count,
            cseFilmWindow: params.cseFilm,
            csePaperWindow: params.csePaper,
            cseChosen: {
              web: webSet ? { id: webSet.id, label: webSet.label, count: webSet.count } : null,
              video: videoSet ? { id: videoSet.id, label: videoSet.label, count: videoSet.count } : null,
              film: filmSet ? { id: filmSet.id, label: filmSet.label, count: filmSet.count } : null,
              paper: paperSet
                ? { id: paperSet.id, label: paperSet.label, count: paperSet.count }
                : null,
            },
            cseMatched: results.length,
            cseDropped,
            cseExhausted: exhausted,
            cseRounds,
            serperCredits: serperCalls,
          }
        : {}),
    };

    // Any source not "ok" keeps the response out of the cache. It was only `error:` before,
    // which let "unavailable" through — and an unavailable source is exactly the transient
    // kind: a secret not yet bound to the function, a quota reserve that resets. A 24 h
    // cached hole then hides the fix. Re-querying costs little; a masked outage costs a day.
    const failedNow = Object.entries(status)
      .filter(([, v]) => v !== "ok")
      .map(([k]) => k);
    if (failedNow.length) {
      console.log(
        `caching with ${failedNow.join(", ")} non-ok; the next search will refresh just those`
      );
    }

    // The ledger is written whenever a call refreshed it, cached response or not.
    if (youtubeUnits > 0) {
      const day = new Date().toISOString().slice(0, 10);
      await db
        .collection("usage")
        .doc(monthKey())
        .set({ youtubeUnits: { [day]: FieldValue.increment(youtubeUnits) } }, { merge: true })
        .catch((e) => console.warn("youtube units write failed", e instanceof Error ? e.message : e));
    }

    if (filmotQuota) {
      await db
        .collection("usage")
        .doc("filmot")
        .set({ quota: filmotQuota }, { merge: true })
        .catch((e) => console.warn("filmot quota write failed", e instanceof Error ? e.message : e));
    }

    // **No duo request is written by a search any more** (2026-11-17, the operator's ruling with the
    // move to onebrowser's seats): the right panel asks only when the reader presses its button.
    // Old searches' duo documents are still read by `duoStatus`, read-only.

    await Promise.all([
      // Spend is always recorded — the calls were made and the money is gone either way — but
      // a search nobody is waiting for is not remembered as an answer.
      // Written even when a source failed — that is the point. The entry carries the
      // per-source lists so the next search re-runs only what did not work, and a real abort
      // (and only a real abort) still skips the write.
      clientGone
        ? Promise.resolve()
        : writeCacheEntry(cacheRef, {
            ...response,
            params,
            bySource: cacheableSources(acc),
            // Only the sources this run actually asked an engine about. On a partial refresh the
            // rest keep the time they were last tried, or the backoff would reset every load.
            attemptedAt: {
              ...(seed?.attemptedAt ?? {}),
              ...Object.fromEntries(attemptedNow.map((x) => [x, Date.now()])),
            },
            // Merged, not replaced, and cleared for anything that has just succeeded — a standing
            // "not before" from an earlier refusal must not outlive the refusal. `attemptedAt` and
            // this answer different questions: when we last asked, and when we may ask again.
            onebrowserRetryAfter: {
              ...Object.fromEntries(
                Object.entries(seed?.onebrowserRetryAfter ?? {}).filter(
                  ([src]) => status[src as SourceName] !== "ok"
                )
              ),
              ...onebrowserRetryAfter,
            },
          }),
      addUsage({
        searches: 1,
        cseSearches: params.cse ? 1 : 0,
        costDollars: exaCost,
        serperCalls: status.google === "ok" ? serperCalls : 0,
        serperVideoCalls: status.video === "ok" ? serperVideoCalls : 0,
        serperScholarCalls: status.scholar === "ok" ? serperScholarCalls : 0,
        onebrowserCalls,
        onebrowserFallbacks: Object.keys(onebrowserFallbacks).length,
        marginaliaCalls: status.marginalia === "ok" ? marginaliaCalls : 0,
        booksCalls: status.books === "ok" ? cseRounds || 1 : 0,
      }),
    ]);

    // A stored search that has just gained the Archive is still that search, of its own date. Said to
    // the page and not written: on the entry it would make every later cache hit claim it.
    const answer = replaying ? { ...response, stored: true } : response;
    // The closing chunk carries the finished list and the status map. The client's own promise
    // resolves with the same object, but a stream that never says it is done is a stream a
    // reader has to guess about.
    if (clientGone) console.warn("client gone; not caching this response");
    if (streaming) {
      // Everything already queued goes out first, so chunks are ordered as they were produced.
      await emitChain.catch(() => {});
      finished = true;
      await stream
        ?.sendChunk({ ...answer, complete: true, pending: [] })
        .catch((e) => console.warn("final sendChunk failed", e));
    }
    return answer;
  }
);

// ---------- measure ----------

/**
 * Below this, a "paper" is a publisher's stub. Measured 2026-09-06 on one Scholar page of ten:
 * ProQuest answered with an 88-word "short preview", Project MUSE with a 38-word verification
 * wall, Chicago with a 47-word rate-limit notice, HAL with a 52-word abstract card. None is a
 * paper, and every one would otherwise have shown a confident sub-minute reading time.
 */
const PAPER_MIN_WORDS = 200;

// ---------- every hit gets a length ----------

/**
 * The catalogues, per instance: paced per host with the one honest User-Agent, Apple's search single
 * file, and a 429 or 503 answered at once with null and not cached (`lengths.ts`).
 */
const lengthNet = singleFile(pacedNet(fetch, realClock, { waitOnLimit: false }), ["itunes.apple.com"]);
/** How long one `estimateLength` request may spend on catalogues: well inside its 60 s limit. */
const LENGTH_DEADLINE_MS = 45_000;

/**
 * A hit's length from the public catalogues when it arrived with none (PLAN, "Every hit gets a
 * length"): the best estimate with its evidence and tier, or null. The same gate and region as
 * `measure`. Reads `lengths/` first, so a stated duration or a cached answer costs no catalogue call.
 */
export const estimateLength = onCall<HitFields, Promise<LengthAnswer | null>>(
  { region: REGION, timeoutSeconds: 60, memory: "256MiB", concurrency: 40, secrets: [OPENALEX_API_KEY] },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const h = request.data ?? {};
    const str = (x: unknown, max: number) => (typeof x === "string" ? x.slice(0, max) : null);
    // Title and show cut where `enrich` cuts them (200), so a stated duration it wrote under a long
    // title is found under the same key here.
    const hit: HitFields = {
      kind: str(h.kind, 20), source: str(h.source, 20), title: str(h.title, 200), url: str(h.url, 2048), show: str(h.show, 200), author: str(h.author, 300),
      venue: str(h.venue, 300), year: typeof h.year === "number" ? h.year : null, publishedDate: str(h.publishedDate, 40), doi: str(h.doi, 200), snippet: null,
      film: h.film && typeof h.film === "object"
        ? { title: str(h.film.title, 300), year: typeof h.film.year === "number" ? h.film.year : null, season: typeof h.film.season === "number" ? h.film.season : null, episode: typeof h.film.episode === "number" ? h.film.episode : null, wikidata: str(h.film.wikidata, 20) }
        : null,
    };
    if (!hit.title || !hit.url) throw new HttpsError("invalid-argument", "title and url required");
    // Answer inside the 60 s limit: past 45 s the remaining catalogue calls answer null, uncached.
    return estimateLengthFor(hit, { store: firestoreLengths, net: withDeadline(lengthNet, Date.now() + LENGTH_DEADLINE_MS), now: Date.now });
  }
);

/**
 * Where a paper might actually be readable: Scholar's own PDF, then OpenAlex's best open-access
 * copy, then its `oa_url`. The lookup is cached for 30 days, so this is a Firestore read on all
 * but the first measurement of a paper.
 */
async function paperCandidates(
  url: string,
  pdfUrl: string,
  title: string,
  doi?: string
): Promise<string[]> {
  const first = /^https?:\/\//.test(pdfUrl) ? [pdfUrl] : [];
  const work = await loadWork(url, first[0], title, doi).catch(() => null);
  return [...new Set([...first, work?.pdfUrl, work?.oaUrl].filter((u): u is string => !!u))];
}

interface MeasureRequest {
  url: string;
  title?: string;
  /** A paper's open-access PDF, read in preference to the publisher's landing page. */
  pdfUrl?: string;
  kind?: "book" | "video" | "paper";
  /** A DOI the source stated, used to find open-access copies. */
  doi?: string;
}

export const measure = onCall<
  MeasureRequest,
  Promise<{ words: number | null; source: MeasureSource; truncated?: boolean }>
>(
  {
    region: REGION,
    secrets: [EXA_API_KEY, BOOKS_API_KEY, OPENALEX_API_KEY],
    timeoutSeconds: 60,
    memory: "512MiB",
    concurrency: 40,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const url = (request.data.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) throw new HttpsError("invalid-argument", "url required");
    const title = (request.data.title ?? "").slice(0, 200);

    // Scholar returns Google Books volumes as ordinary results, and their landing pages carry
    // no readable text — so they sat unmeasured, with no length on a card whose whole purpose
    // is length. The catalogue has the page count, which is how the books source measures
    // every book it returns; this asks the same question about a volume that arrived by
    // another road. One HTTP call, no extraction, no Exa spend.
    const volumeId = googleBooksVolumeId(url);
    if (volumeId) {
      const vol = await volumeLength(volumeId, BOOKS_API_KEY.value()).catch(() => null);
      if (vol) {
        return { words: vol.pageCount * wordsPerPage(vol.categories), source: "books" as const };
      }
    }
    const pdfUrl = (request.data.pdfUrl ?? "").trim();
    return measureUrl(
      url,
      title,
      EXA_API_KEY.value(),
      request.data.kind === "paper"
        ? await paperCandidates(url, pdfUrl, title, request.data.doi)
        : [],
      request.data.kind === "paper" ? PAPER_MIN_WORDS : 0
    );
  }
);

// ---------- enrich ----------

interface EnrichRequest {
  url: string;
  query: string;
  /** BCP-47 tag the reader wants every generated line written in. */
  language?: string;
  /** The source's own snippet, used only when the page itself yields no text. */
  snippet?: string;
  /**
   * Summarise the snippet and stop: no page fetch, no episode call, no backstory. Sent for
   * results the client has deliberately decided not to fetch — a podcast past the per-search
   * cap — so the card gets a summary instead of the source's raw description.
   */
  snippetOnly?: boolean;
  title?: string;
  /** Books send catalogue metadata, videos their listing metadata, papers their venue. */
  kind?: "book" | "video" | "paper" | "podcast" | "broadcast" | "film" | "audio";
  station?: string;
  snippets?: string[];
  show?: string;
  matchTimestampSec?: number | null;
  venue?: string;
  year?: number;
  pdfUrl?: string;
  oaUrls?: string[];
  pages?: number;
  channel?: string;
  platform?: string;
  durationSec?: number | null;
  /** Client setting: buy a transcript from Exa when we have none stored. */
  transcripts?: boolean;
  author?: string;
  publisher?: string;
  description?: string;
  viewability?: BookMeta["viewability"];
  pageCount?: number;
  pageCountSuspect?: boolean;
  categories?: string[];
  publishedDate?: string;
}

interface EnrichResponse {
  domainSummary: string | null;
  page: PageSummary | null;
  /** Videos with a transcript: its word count, which stands in for a missing duration. */
  transcriptWords?: number;
  /** The opening words, for the card's hover preview; the body comes from `pageText`. */
  transcriptPreview?: string;
  /** Podcasts: learned from the episode, which is the only place §4.4 carries it. */
  durationSec?: number | null;
  /** Podcasts: real caption timings, or null when the page offered none. */
  segments?: { startSec: number; text: string }[] | null;
  segmentsOmitted?: boolean;
  audioUrl?: string | null;
  costDollars: number;
}

export const enrich = onCall<EnrichRequest, Promise<EnrichResponse>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY, EXA_API_KEY],
    timeoutSeconds: 180,
    memory: "512MiB",
    concurrency: 80,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const url = (request.data.url ?? "").trim();
    const query = (request.data.query ?? "").trim();
    if (!/^https?:\/\//.test(url) || !query) {
      throw new HttpsError("invalid-argument", "url and query required");
    }
    const ai = textAi(SUMMARY_MS, true);
    const title = (request.data.title ?? "").slice(0, 200);

    const d = request.data;
    // The reader's language, not the source's. Defaults to English rather than to whatever the
    // page happens to be in: a summary exists to be read.
    const lang =
      typeof d.language === "string" && d.language.trim() ? d.language.trim().slice(0, 35) : "en";
    const snippet = typeof d.snippet === "string" ? d.snippet.slice(0, 2_000) : "";
    const r =
      d.snippetOnly === true
        ? await enrichFromSnippet(url, query, title, snippet, ai, lang)
        : d.kind === "broadcast"
        ? await enrichBroadcast(
            url,
            query,
            title,
            { station: d.station?.slice(0, 80), snippets: d.snippets?.slice(0, 12) },
            ai,
            lang
          )
        : d.kind === "podcast"
        ? await enrichPodcast(
            url,
            query,
            title,
            { show: d.show?.slice(0, 200), matchTimestampSec: d.matchTimestampSec ?? null },
            ai,
            lang
          )
        : d.kind === "paper"
        ? await enrichPaper(
            url,
            query,
            title,
            {
              venue: d.venue?.slice(0, 160),
              authors: d.author?.slice(0, 300) ?? undefined,
              year: d.year,
              pdfUrl: /^https?:\/\//.test(d.pdfUrl ?? "") ? d.pdfUrl : undefined,
              oaUrls: Array.isArray(d.oaUrls) ? d.oaUrls.slice(0, 3) : undefined,
              pages: d.pages,
            },
            ai,
            EXA_API_KEY.value(),
            lang,
            snippet
          )
        : d.kind === "video"
        ? await enrichVideo(
            url,
            query,
            title,
            {
              channel: d.channel?.slice(0, 120),
              platform: d.platform?.slice(0, 60),
              snippet: d.description?.slice(0, 1_000),
              durationSec: d.durationSec ?? null,
              transcripts: d.transcripts !== false,
            },
            ai,
            EXA_API_KEY.value(),
            lang
          )
        : d.kind === "book"
        ? await enrichBook(
            url,
            query,
            title,
            {
              author: (d.author ?? "").slice(0, 200),
              year: (d.publishedDate ?? "").slice(0, 4),
              publisher: d.publisher?.slice(0, 200),
              description: d.description?.slice(0, 4_000),
              viewability: d.viewability,
              pageCount: d.pageCount,
              pageCountSuspect: d.pageCountSuspect,
              categories: d.categories?.slice(0, 12),
            },
            ai,
            lang
          )
        : await enrichOne(
            url,
            query,
            title,
            ai,
            EXA_API_KEY.value(),
            lang,
            snippet
          );
    if (r.costDollars > 0) await addUsage({ geminiCalls: r.calls, geminiCostDollars: r.costDollars });
    return {
      domainSummary: r.domainSummary,
      page: r.page,
      transcriptWords: r.transcriptWords,
      transcriptPreview: r.transcriptPreview,
      // Podcast-only fields; every other enrich path leaves them undefined.
      durationSec: (r as { durationSec?: number | null }).durationSec,
      segments: (r as { segments?: { startSec: number; text: string }[] | null }).segments,
      segmentsOmitted: (r as { segmentsOmitted?: boolean }).segmentsOmitted,
      audioUrl: (r as { audioUrl?: string | null }).audioUrl,
      costDollars: r.costDollars,
    };
  }
);

// ---------- grade ----------

interface GradeRequest {
  /** The `key` the search response carried: which list to grade. */
  key: string;
  /** The reader's language, as everywhere else. The rationales are written in it. */
  language?: string;
}

interface GradeResponse {
  grades: Record<string, { grade: string; why: string }>;
  interpretation: string;
  distribution: Record<string, number>;
  costDollars: number;
  calls: number;
  ms: number;
  /** This stage's trace event, as written to the entry, so the page can show it without a reload. */
  traceEvent?: TraceEvent;
}

/**
 * A letter grade and a reason for every hit in one finished search.
 *
 * Called once, after the search completes, and never during it: grading is a judgement about
 * the list, and a list that is still growing is not one yet. It reads the search's own cache
 * entry rather than taking a list of results from the client, because the entry is what the
 * verdicts are written back to — a second reader of the same search gets the grades without
 * paying for them again.
 *
 * The verdicts reorder the SERP and nothing else. Nothing is added and nothing is removed.
 */
export const grade = onCall<GradeRequest, Promise<GradeResponse>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY],
    timeoutSeconds: 260,
    memory: "512MiB",
    concurrency: 40,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const key = (request.data.key ?? "").trim();
    if (!/^[0-9a-f]{40}$/.test(key)) throw new HttpsError("invalid-argument", "key required");
    const lang =
      typeof request.data.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";

    const ref = db.collection("searches").doc(key);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "no such search");
    const data = snap.data() as SearchResponse & {
      params?: { query?: string };
      /** Written by a previous grading of this same search. */
      interpretation?: string;
      traceStages?: unknown;
    };
    const stageAt = Date.now();
    const query = (data.params?.query ?? "").trim();
    if (!query) throw new HttpsError("failed-precondition", "cached search has no query");

    // Everything the card would show about what this thing IS. The grader was reading a title
    // and some prose with no way to tell a three-minute clip from a twelve-hour live stream.
    const candidates = (data.results ?? []).map((r) => ({
      url: r.url,
      title: r.title,
      snippet: r.snippet,
      kind: r.kind,
      durationSec: r.durationSec,
      words: r.words,
      platform: r.platform,
      show: r.show,
      channel: r.channel,
      captionHits: r.captionHits,
    }));
    if (candidates.length === 0) {
      const ev = stageEvent(data, stageAt, Date.now(), { stage: "grade", outcome: "empty", returned: 0 });
      if (ev) await ref.update({ traceStages: FieldValue.arrayUnion(ev) }).catch((e) => console.warn("grade trace write failed", e));
      return { grades: {}, interpretation: "", distribution: {}, costDollars: 0, calls: 0, ms: 0, ...(ev ? { traceEvent: ev } : {}) };
    }

    // Shards are decorrelated from fused rank, seeded by the search key so the same search shards
    // the same way twice. Measured before adopting: with grading at temperature 0 the run-to-run
    // noise floor is exactly zero, and against that floor shuffling moves **37% of the top grade
    // group** on two separate searches. Composition really does determine a third of the group the
    // sort's first move consumes, so leaving it correlated with fusion rank would make the grade
    // partly a restatement of the retrieval rank it is supposed to be independent of.
    let run: Awaited<ReturnType<typeof gradeAll>>;
    try {
      const own = visitor() ? GEMINI_API_KEY.value() : "";
      if (own) run = await gradeAll(query, lang, candidates, own, { shuffle: key });
      else {
        // A binder that fails is a binder without grades, so why it did is kept here: when none came back, that is the answer.
        let why: unknown = null;
        const noting = (ask: PlanAsk): PlanAsk => async (prompt) => {
          try {
            return await ask(prompt);
          } catch (e) {
            why = e;
            throw e;
          }
        };
        if (!visitor()) {
          const { plan } = textAi(GRADING_MS) as { plan: PlanAsk };
          // One pass: a second one, for what the first left out, could outlast the page's patience.
          run = await gradeAll(query, lang, candidates, { plan: noting(plan) }, { shuffle: key, once: true });
        } else {
          if (!freeModelsReady()) throw new HttpsError("failed-precondition", "This needs a Gemini key.");
          const free = noting(async (prompt) => {
            await countFreeGrading();
            return askFree(prompt, (text) => {
              if (!parseReply(text)?.verdicts.length) throw new Error("no verdicts in the answer");
              return text;
            });
          });
          run = await gradeAll(query, lang, candidates.slice(0, FREE_AT_ONCE), { free }, { shuffle: key, brief: true });
        }
        if (why && Object.keys(run.grades).length === 0)
          throw why instanceof HttpsError ? why : new HttpsError("unavailable", (why as object).constructor?.name === "UsedUp" ? FREE_USED_UP : "No free AI answered just now, so these results are not graded.");
      }
    } catch (e) {
      // A failed stage is a fact about the search: written, then rethrown unchanged.
      const msg = withoutKeys(e instanceof Error ? e.message : String(e));
      const code = errorCode(e);
      const ev = stageEvent(data, stageAt, Date.now(), { stage: "grade", outcome: "failed", returned: candidates.length, reason: msg.slice(0, 160), ...(code ? { status: code } : {}) });
      if (ev) await ref.update({ traceStages: FieldValue.arrayUnion(ev) }).catch((w) => console.warn("grade trace write failed", w));
      throw e;
    }
    if (run.costDollars > 0) {
      await addUsage({ geminiCalls: run.calls, geminiCostDollars: run.costDollars });
    }
    // The restatement is only produced by a model call, so a search whose hits are all already
    // graded returns none — and the second reader of a search would lose the line that says how
    // their request was read. It is kept on the entry for exactly that, and an empty one must
    // never be written back over a real one.
    const interpretation = run.interpretation || (typeof data.interpretation === "string" ? data.interpretation : "");
    // Merged onto the entry rather than written over it: the search response is the valuable
    // part and a grading failure must not be able to damage it.
    // One event for the stage. "cached" when every hit already carried a grade and no call was made.
    const traceEvent = stageEvent(data, stageAt, Date.now(), {
      stage: "grade",
      outcome: run.calls > 0 ? "ok" : "cached",
      returned: candidates.length,
      kept: Object.keys(run.grades).length,
      calls: run.calls,
      ...(run.costDollars > 0 ? { costDollars: run.costDollars } : {}),
    });
    await ref
      .set(
        {
          grades: run.grades,
          ...(interpretation ? { interpretation } : {}),
          ...(traceEvent ? { traceStages: FieldValue.arrayUnion(traceEvent) } : {}),
        },
        { merge: true }
      )
      .catch((e) => console.warn("grade write-back failed", e instanceof Error ? e.message : e));

    console.log(
      `grade: ${candidates.length} hits, ${run.calls} calls, ` +
        `$${run.costDollars.toFixed(5)}, ${run.ms}ms, ` +
        Object.entries(run.distribution).map(([g, n]) => `${g}:${n}`).join(" ")
    );
    return { ...run, interpretation, ...(traceEvent ? { traceEvent } : {}) };
  }
);

// ---------- derive (transparency only) ----------

interface DeriveRequest {
  /** Exactly what the person typed, or a past search's query read back from the cache. */
  input: string;
  language?: string;
  /** Opt in to the cross-script leg. Off unless asked: it spends on an input that is free. */
  crossScript?: boolean;
}

interface DeriveResponse {
  input: string;
  /**
   * Search terms in the input. One per segmented word, but a whole quoted phrase counts once,
   * because that is what it costs the index.
   *
   * **Reported, not acted on.** It used to decide whether the input was derived at all; nothing
   * branches on it now. It is here because it is the same arithmetic handed to the model as
   * context, and a reader should be able to see what the model was told.
   */
  terms: number;
  queries: string[];
  /**
   * The exact-phrase form as it would actually be searched — quoted, and carrying the input's own
   * operators. The finished query rather than the bare span, so the surface cannot show a
   * restriction-free version of something that would run with restrictions.
   */
  phrase: string;
  prompt: string;
  /**
   * A Latin-script form of the same search, for the indexes that cannot tokenise the input's
   * script. Empty when the query does not mix scripts, or when the caller did not ask for it —
   * `mixedScript` says which, so the surface can report a trigger it declined to spend on.
   */
  crossScript: string[];
  mixedScript: boolean;
  unchanged: boolean;
  cached: boolean;
  costDollars: number;
  version: string;
}

/**
 * What a derivation *would* be, for an input nobody is searching.
 *
 * This endpoint exists so the two open decisions — whether derived queries fan out at all, and
 * whether derivations should be visible by default — can be made against real examples instead
 * of in the abstract. It therefore **searches nothing**: no engine is called, no search cache is
 * read or written, and the reply cannot change what a search would return. The only spend it can
 * cause is the single derivation call, which caches per (version, language, input) and is skipped
 * entirely for an index-shaped input.
 *
 * **Every input is processed and identity is a legitimate result.** Nothing branches on length
 * any more; the term count travels with the reply because it is what the model was told, and a
 * reader should be able to see that rather than infer it.
 *
 * **A newly created callable answers 401 for about a minute after its first deploy.** The HTML
 * 401 comes from the Google front end, not from here, while the `allUsers` invoker binding
 * propagates — and `gcloud run services get-iam-policy` shows the binding already correct the
 * whole time, so it reads as a broken endpoint rather than a slow one. Wait and retry before
 * debugging anything. Noted here because the next endpoint added to this file is the one that
 * will look broken.
 */
export const derive = onCall<DeriveRequest, Promise<DeriveResponse>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY],
    timeoutSeconds: 60,
    memory: "256MiB",
    concurrency: 40,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const input = (request.data?.input ?? "").trim().slice(0, 1000);
    if (!input) throw new HttpsError("invalid-argument", "input required");
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";

    const d = await deriveQueries(input, lang, textAi(BRIEFLY_MS, true), {
      crossScript: request.data?.crossScript === true,
    });
    if (d.costDollars > 0) {
      // One call, or two when a mixed-script query needed both legs; the cost is the honest total.
      await addUsage({ geminiCalls: 1, geminiCostDollars: d.costDollars });
    }
    console.log(
      `derive: ${queryUnits(input)} terms${mixesScripts(input) ? " mixed-script" : ""}, ` +
        `${d.queries.length} queries${d.unchanged ? " (unchanged)" : ""}, ` +
        `${d.phrase ? "phrase, " : ""}${d.crossScript.length} cross-script, ` +
        `${d.cached ? "cached" : `$${d.costDollars.toFixed(6)}`}`
    );
    return {
      input,
      terms: queryUnits(input),
      queries: d.queries,
      phrase: d.phrase,
      prompt: d.prompt,
      crossScript: d.crossScript,
      mixedScript: mixesScripts(input),
      unchanged: d.unchanged,
      cached: d.cached,
      costDollars: d.costDollars,
      version: DERIVE_VERSION,
    };
  }
);

// ---------- round 2 ----------

/** Bumped when the round-2 instruction or payload changes, so old runs retire lazily. */
const R2_VERSION = "1";

interface Round2Request {
  /** The search this pool came from. */
  key: string;
  /**
   * Every graded candidate with its grade and its measured length — **inputs, not the answer.**
   *
   * The client supplies these because only it has them: 45% of graded candidates have no stored
   * length and 42.5% are `needsText`, measured in the browser and never written back, so a server
   * reading the stored entry would order the boundary group as if half of it were zero minutes.
   *
   * But the **selection rule stays here**, run by `selectForRound2` over what the client sends. A
   * client that selected its own forty would be a second implementation of a rule that already
   * exists — and a second implementation of one contract is exactly how round 2 nearly shipped
   * asking for `id`/`why` against a parser reading `candidate_id`/`rationale`. `minutes` is
   * `null` for a length that never arrived, which is not the same as zero.
   */
  items: { url: string; grade: Grade; minutes: number | null }[];
  language?: string;
}

interface Round2Response {
  /** url → verdict, for the pool. Empty only if the model returned nothing usable twice. */
  grades: Record<string, Verdict>;
  cached: boolean;
  costDollars: number;
  calls: number;
  /** How many of the pool reached the grader with no generated summary. */
  thin: number;
  /** The same, per kind — an aggregate is meaningless once the pre-pass has filled in two kinds. */
  thinByKind: Record<string, number>;
  /** This stage's trace event, as written to the search entry. */
  traceEvent?: TraceEvent;
}

/** Pool identity: membership, not order, and not `www.` twice. */
function poolHash(urls: string[]): string {
  return sha1([...new Set(urls.map(normalizeUrl))].sort().join("\n"));
}

/**
 * Grade the finalists against each other.
 *
 * **Cached per run, not per hit.** A round-1 verdict is about one candidate, so it caches per
 * candidate; a round-2 verdict is about a candidate *in a pool*, so every member shares one
 * invalidation — a pool change invalidates all forty or none. One document, one read, one write,
 * and no way to half-invalidate the way forty per-hit keys could.
 */
export const round2 = onCall<Round2Request, Promise<Round2Response>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY],
    timeoutSeconds: 540,
    memory: "512MiB",
    concurrency: 20,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const key = (request.data?.key ?? "").trim();
    if (!/^[0-9a-f]{40}$/.test(key)) throw new HttpsError("invalid-argument", "key required");
    const items = (request.data?.items ?? [])
      .filter((i) => i && typeof i.url === "string" && typeof i.grade === "string")
      .slice(0, 500)
      .map((i) => ({
        url: i.url,
        grade: i.grade,
        minutes: typeof i.minutes === "number" && Number.isFinite(i.minutes) ? i.minutes : null,
      }));
    if (items.length === 0) throw new HttpsError("invalid-argument", "items required");
    const urls = selectForRound2(items).map((i) => i.url);
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";

    const searchRef = db.collection("searches").doc(key);
    const snap = await searchRef.get();
    if (!snap.exists) throw new HttpsError("not-found", "no such search");
    const data = snap.data() as SearchResponse & {
      params?: { query?: string };
      grades?: Record<string, Verdict>;
      traceStages?: unknown;
    };
    const stageAt = Date.now();
    /**
     * Round 2's one trace event, appended to the search entry. Its verdicts live in their own
     * collection so the search write cannot reach them; this touches only `traceStages`, by
     * `arrayUnion`, so it cannot reach anything else of the entry's either.
     */
    const recordStage = async (e: Omit<TraceEvent, "t" | "ms" | "visit">): Promise<TraceEvent | null> => {
      const ev = stageEvent(data, stageAt, Date.now(), e);
      if (ev) await searchRef.update({ traceStages: FieldValue.arrayUnion(ev) }).catch((w) => console.warn("round2 trace write failed", w));
      return ev;
    };
    const query = (data.params?.query ?? "").trim();
    if (!query) throw new HttpsError("failed-precondition", "cached search has no query");

    const ref = db.collection("round2").doc(sha1(`${R2_VERSION}\n${lang}\n${query}\n${poolHash(urls)}`));
    const hit = await ref.get().catch(() => null);
    if (hit?.exists) {
      const d = hit.data()!;
      const grades = (d.grades as Record<string, Verdict>) ?? {};
      const traceEvent = await recordStage({ stage: "round2", outcome: "cached", returned: urls.length, kept: Object.keys(grades).length, calls: 0 });
      return {
        grades,
        cached: true,
        costDollars: 0,
        calls: 0,
        thin: (d.thin as number) ?? 0,
        thinByKind: (d.thinByKind as Record<string, number>) ?? {},
        ...(traceEvent ? { traceEvent } : {}),
      };
    }

    const byUrl = new Map((data.results ?? []).map((r) => [r.url, r]));
    // **By document key, which is how the client reads them.** This was a `where("query","==")`
    // query filtered in memory — a different instrument from the one production uses, and it gave a
    // different answer: two writers stored a wrong `url` field or none, so 880 summaries that every
    // card had been displaying read as absent. Nothing was broken except the measurement, and the
    // measurement was this lookup.
    const summaries = new Map<string, { text: string; fromListing: boolean }>();
    await Promise.all(
      urls.map(async (u) => {
        const found = await findSummary(u, query, lang);
        if (!found) return;
        summaries.set(u, {
          text: typeof found.page === "string" ? found.page : JSON.stringify(found.page),
          // The kind decides it, never a failed read — see `fromListing`. A possible downgrade at
          // a full-text kind is logged rather than labelled: the summary in hand came from the
          // page, and saying otherwise would be false about material the model can see.
          fromListing: fromListing(found),
        });
      })
    );

    // **The presentation order is pinned to the search key, not dealt fresh.** Order alone moves
    // round 2's top group by a third on one search and two thirds on another, so a pool that is
    // order-independent in the cache key but dealt afresh on every miss would mean the cached
    // verdict describes one deal while a re-run produces a different one — and which the reader
    // sees would depend on whether they hit cache. Seeded, the cache returns what a re-run would
    // have returned, which is what makes it a cache rather than a coin already flipped.
    const cards: Round2Card[] = seededShuffle(urls, key)
      .map((u): Round2Card | null => {
        const r = byUrl.get(u);
        if (!r) return null;
        return {
          url: u,
          title: r.title,
          kind: r.kind,
          who: r.show ?? r.channel ?? r.platform ?? null,
          minutes:
            r.durationSec && r.durationSec > 0
              ? Math.max(1, Math.round(r.durationSec / 60))
              : r.words && r.words > 0
                ? Math.max(1, Math.round(r.words / 238))
                : 0,

          what: summaries.get(u)?.text ?? null,
          whatFromListing: summaries.get(u)?.fromListing ?? false,
          snippet: r.snippet ?? null,
        };
      })
      .filter((c): c is Round2Card => c !== null);
    if (cards.length === 0) throw new HttpsError("failed-precondition", "none of those urls are in this search");

    // **The pre-pass: fill in the summaries we can, before anything is judged.**
    //
    // A candidate reaching the grader as a bare snippet beside forty full cards is judged on less
    // material, in a round whose whole premise is comparability within a narrow pool. That is the
    // argument, and it is a smaller one than the rank story it replaced: it holds whether or not
    // thinness tracks rank, which it does not.
    //
    // `page` and `paper` only, via the snippet path — one model call each, no fetch, cached where
    // the client's own enrichment would find it. See `PREPASS_KINDS` for why podcast and broadcast
    // are excluded, and why excluding them is deliberate rather than an omission.
    let prepassCost = 0;
    let prepassCalls = 0;
    const toFill = cards.filter(prepassable);
    if (toFill.length > 0) {
      const filled = await Promise.all(
        toFill.map(async (c) => {
          const r = await enrichFromSnippet(
            c.url,
            query,
            c.title,
            c.snippet ?? "",
            textAi(90_000, true),
            lang
          ).catch(() => null);
          return { url: c.url, page: r?.page ?? null, cost: r?.costDollars ?? 0, calls: r?.calls ?? 0 };
        })
      );
      for (const f of filled) {
        prepassCost += f.cost;
        prepassCalls += f.calls;
        if (!f.page) continue;
        const card = cards.find((c) => c.url === f.url);
        if (card) card.what = typeof f.page === "string" ? f.page : JSON.stringify(f.page);
      }
    }

    // Reported per kind, because after the pre-pass an aggregate is meaningless: what remains is a
    // clean split along kind rather than noise spread through every kind.
    const thinByKind: Record<string, number> = {};
    for (const c of cards) if (!c.what) thinByKind[c.kind || "page"] = (thinByKind[c.kind || "page"] ?? 0) + 1;
    const thin = cards.filter((c) => !c.what).length;

    let run: Awaited<ReturnType<typeof gradeRound2>>;
    try {
      run = await gradeRound2(query, lang, cards, textAi(GRADING_MS));
    } catch (e) {
      const msg = withoutKeys(e instanceof Error ? e.message : String(e));
      const code = errorCode(e);
      await recordStage({ stage: "round2", outcome: "failed", returned: cards.length, calls: prepassCalls, reason: msg.slice(0, 160), ...(code ? { status: code } : {}) });
      throw e;
    }
    if (run.cost + prepassCost > 0) {
      await addUsage({
        geminiCalls: run.calls + prepassCalls,
        geminiCostDollars: run.cost + prepassCost,
      });
    }

    const grades: Record<string, Verdict> = {};
    for (const [url, v] of run.verdicts) grades[url] = v;
    console.log(
      `round2: ${cards.length} cards, pre-pass ${prepassCalls} ($${prepassCost.toFixed(6)}), ` +
        `${thin} still thin [${Object.entries(thinByKind).map(([k, n]) => `${k}:${n}`).join(" ") || "none"}], ` +
        `${run.calls} calls $${run.cost.toFixed(6)}, ${Object.keys(grades).length} verdicts`
    );
    // Its own document, so it cannot be reached by the search entry's write at all — the stronger
    // version of "mergeFields should protect it".
    await ref
      .set({ grades, thin, thinByKind, query, pool: urls, createdAt: Date.now() })
      .catch((e) => console.warn("round2 cache write failed", e));
    const traceEvent = await recordStage({
      stage: "round2",
      outcome: "ok",
      returned: cards.length,
      kept: Object.keys(grades).length,
      calls: run.calls + prepassCalls,
      ...(run.cost + prepassCost > 0 ? { costDollars: run.cost + prepassCost } : {}),
      ...(thin > 0 ? { reason: `${thin} card(s) reached the grader with no summary` } : {}),
    });
    return {
      grades,
      cached: false,
      costDollars: run.cost + prepassCost,
      calls: run.calls + prepassCalls,
      thin,
      thinByKind,
      ...(traceEvent ? { traceEvent } : {}),
    };
  }
);

// ---------- seats (onebrowser; the seam is functions/src/seats.ts) ----------

/**
 * The switch for asking a seat. **Off by default and off until onebrowser says the `seat` route is
 * up** (contract §5.12, agreed and not built on 2026-11-17): while off, nothing is written to the
 * queue and the catalog is not read. A status read is not gated — it only reads what this project
 * already holds — so answers stored before a switch-off stay readable.
 */
const SEATS_ENABLED = defineBoolean("SEATS_ENABLED", { default: false });

/**
 * The transport switch (the operator's direction, 2026-11-18): on, the panel asks through the
 * bloomwinnow API (`bloomwinnow.ts`, `seatflow.ts`) and writes NO seat queue document — two clients
 * of the one mini would collide; off, the direct onebrowser route exactly as before. Read only
 * inside a handler. `SEATS_ENABLED` still gates both.
 */
const BLOOMWINNOW_ENABLED = defineBoolean("BLOOMWINNOW_ENABLED", { default: false });
/** While true, chatgpt.com is offered and asked in `chat`, never `work` (seatflow.ts `heldModeFor`). */
const CHATGPT_WORK_HOLD = defineBoolean("CHATGPT_WORK_HOLD", { default: false });
/** The bloomwinnow client for this call, or null while the switch is off (then no key is read). */
const bloomwinnow = () => (BLOOMWINNOW_ENABLED.value() ? bwClient({ fetch: (url, init) => fetch(url, init), key: () => BLOOMWINNOW_API_KEY.value() }) : null);

/** `DELETE` → Firestore's delete sentinel, at any depth of a patch. */
function firestorePatch(p: unknown): unknown {
  if (p === DELETE) return FieldValue.delete();
  if (!p || typeof p !== "object" || Array.isArray(p)) return p;
  return Object.fromEntries(Object.entries(p as Record<string, unknown>).map(([k, v]) => [k, firestorePatch(v)]));
}

/** seatflow's events as trace stage events, timed against the search's latest visit. */
function flowTrace(doc: SearchDoc, evs: FlowEvent[] = []): TraceEvent[] {
  const out: TraceEvent[] = [];
  for (const t of evs) {
    const ev = stageEvent(doc, t.at, t.at + (t.ms ?? 0), { stage: t.stage, source: t.source, outcome: t.outcome, ...(t.status ? { status: t.status } : {}), ...(t.reason ? { reason: t.reason } : {}) });
    if (ev) out.push(t.ms !== undefined ? { ...ev, t: Math.max(0, ev.t - t.ms), ms: t.ms } : ev);
  }
  return out;
}

/** The search document as seatflow's `Store`: a transaction is a Firestore transaction. */
function searchStore(ref: FirebaseFirestore.DocumentReference, seen?: SearchDoc): Store {
  let last: SearchDoc = seen ?? {};
  const write = (patch: Patch | undefined, evs: TraceEvent[]) => ({ ...(firestorePatch(patch ?? {}) as Record<string, unknown>), ...(evs.length ? { traceStages: FieldValue.arrayUnion(...evs) } : {}) });
  return {
    transact: (fn) =>
      db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const doc = snap.exists ? (snap.data() as SearchDoc) : undefined;
        if (doc) last = doc;
        const r = fn(doc);
        const evs = doc ? flowTrace(doc, r.events) : [];
        if (r.patch || evs.length) tx.set(ref, write(r.patch, evs), { merge: true });
        return r.result;
      }),
    merge: async (patch, events) => {
      await ref.set(write(patch, flowTrace(last, events)), { merge: true });
    },
  };
}

interface SeatCatalogResponse {
  /** "ok" | "off" | "unavailable" — the last when the catalog could not be read. */
  status: string;
  sites: SeatSiteView[];
  health: SeatHealth | null;
  reason?: string;
  /** Which transport an ask goes through now. */
  transport?: "onebrowser" | "bloomwinnow";
  /** Through bloomwinnow: this key's daily run ceiling and the runs started today; null when it could not be read. */
  bwKey?: { dailyLimit: number; usedToday: number } | null;
}

// ---------- domain corpora (phase 2: the cloner) ----------

/**
 * Start a clone of a domain (or an update, when a corpus exists), resume one that is running, or ask
 * one to stop. Not held open: it writes the run and enqueues the worker, which does the work in
 * batches (`clone.ts`). The cap is clamped to `CLONE_CAP_MAX` (2,000) whatever is asked.
 */
export const domainClone = onCall<{ domain: string; action?: "start" | "cancel"; cap?: number; scope?: unknown }, Promise<{ ok: boolean; runId?: string; resumed?: boolean; clone?: CloneField }>>(
  { region: REGION, concurrency: 10, timeoutSeconds: 60 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = domainArg(request.data?.domain);
    if (request.data?.action === "cancel") return { ok: await cancelClone(domain) };
    // Only pages inside the scope are listed and fetched (scope.ts, the one definition); a malformed
    // scope is refused with its sentence, never widened to the whole domain.
    const scope = parseScope(request.data?.scope);
    if (typeof scope === "string") throw new HttpsError("invalid-argument", scope);
    const crawls = await newestCrawls().catch((e) => {
      throw new HttpsError("unavailable", `Common Crawl's crawl list could not be read: ${e instanceof Error ? e.message : String(e)}`);
    });
    const cap = typeof request.data?.cap === "number" ? request.data.cap : undefined;
    const r = await startClone(domain, { cap, by: request.auth?.uid ?? "unknown", newestCrawls: crawls, scope });
    return { ok: true, ...r };
  }
);

/**
 * The denominator: start a listing of every page the archives hold for a domain (Common Crawl's
 * crawls, then the Wayback Machine's index), or ask the running one to stop. Polled through
 * `domainInfo` (`listing` while it runs, `archive` when whole). The work is done by the cloner's
 * worker, on its queue, so the two never run at once against the archives (`listing.ts`).
 */
export const domainList = onCall<{ domain: string; action?: "start" | "cancel" | "resume"; cap?: number }, Promise<{ ok: boolean; runId?: string; resumed?: boolean; listing?: ListingField; refused?: string }>>(
  { region: REGION, concurrency: 10, timeoutSeconds: 60 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = domainArg(request.data?.domain);
    if (request.data?.action === "cancel") return { ok: await cancelList(domain) };
    const resume = request.data?.action === "resume";
    // Every crawl Common Crawl names (the cloner plans from the newest 16 week-numbered ones).
    const crawls = resume ? [] : await newestCrawls({ every: true }).catch((e) => {
      throw new HttpsError("unavailable", `Common Crawl's crawl list could not be read: ${e instanceof Error ? e.message : String(e)}`);
    });
    const cap = typeof request.data?.cap === "number" ? request.data.cap : undefined;
    // "resume": rerun only the stages of the current listing that did not complete (crawls cut short, Wayback, sitemaps).
    const r = await startList(domain, { cap, by: request.auth?.uid ?? "unknown", newestCrawls: crawls, resume });
    if ("refused" in r) return { ok: false, refused: r.refused };
    return { ok: true, ...r };
  }
);

/**
 * The map as a file explorer (PLAN, "The map as a file explorer: facet paths and measures"): the
 * domain's files grouped by a facet path, sized by a measure, inside `within`, folded to a tile
 * budget; or, in mode "urls", the URLs inside `within`. The rows stay on the server (`facets.ts`,
 * over the map's page chunks, cached per instance). Reads only. 2 GiB: a deep facet path over a
 * synthetic 350,000-page domain peaked near 1 GB of process memory (PLAN).
 */
export const domainFacets = onCall<unknown, Promise<FacetsResponse | FacetUrlsResponse>>(
  { region: REGION, concurrency: 20, timeoutSeconds: 120, memory: "2GiB" },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = domainArg((request.data as { domain?: unknown } | null)?.domain);
    const rec = ((await db.collection("domains").doc(domain).get()).data() ?? {}) as MapRecord;
    const r = await domainFacetsAnswer(gcsStore(CORPUS_BUCKET), domain, rec, request.data);
    if ("refused" in r) throw new HttpsError("invalid-argument", r.refused);
    return r;
  }
);

/** After a listing or a publish: build the map's aggregate for the record now, so the first read is quick. Best effort. */
async function refreshDomainMap(domain: string) {
  try {
    const rec = ((await db.collection("domains").doc(domain).get()).data() ?? {}) as MapRecord;
    await refreshMap(domain, rec);
  } catch (e) {
    console.warn("map refresh failed", domain, e instanceof Error ? e.message : e);
  }
}

/**
 * The cloner's worker: one batch of about a minute, then it enqueues the next. One dispatch at a
 * time across every domain, so the pacer in `domains.ts` is the whole of googlong's rate against
 * Common Crawl. A batch that throws is retried by the queue from the run's saved cursor; after the
 * last attempt the run is marked failed and its working files removed.
 */
// 2 GiB since 2026-12-27: Common Crawl's 2014 crawls give fda.gov about 300,000 rows a batch, and one instance passed 1 GiB after 30 batches.
export const domainCloneWorker = onTaskDispatched<{ domain: string; runId: string; kind?: "list" }>(
  {
    region: REGION,
    retryConfig: { maxAttempts: CLONE_MAX_ATTEMPTS, minBackoffSeconds: 30, maxBackoffSeconds: 300 },
    rateLimits: { maxConcurrentDispatches: 1 },
    // 900 s: one Wayback CDX answer may take up to 600 s (wwwtopdf's timeout). The dispatch deadline
    // (DISPATCH_DEADLINE_S) is above it, and the run's lease is renewed while a batch is alive.
    timeoutSeconds: WORKER_TIMEOUT_S,
    memory: "2GiB",
    maxInstances: 1,
  },
  async (req) => {
    const domain = typeof req.data?.domain === "string" ? normaliseDomain(req.data.domain) : null;
    const runId = typeof req.data?.runId === "string" && /^[\w-]{1,64}$/.test(req.data.runId) ? req.data.runId : null;
    if (!domain || !runId) return;
    // The same queue carries the archive listing's batches (listing.ts): one worker for both.
    const list = req.data?.kind === "list";
    try {
      const r = list ? await runListBatch(domain, runId, req.retryCount) : await runBatch(domain, runId, req.retryCount);
      if (r === "continue") await enqueueClone(domain, runId, 0, list ? "list" : "clone");
      // After a transient failure or a 429 (the listing's Wayback stage, the cloner's Wayback tier): the next batch after a wait.
      if (typeof r === "object") await enqueueClone(domain, runId, r.waitSeconds, list ? "list" : "clone");
      if (r === "done") await refreshDomainMap(domain);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.warn(list ? "listing batch failed" : "clone batch failed", domain, runId, req.retryCount, message);
      if (req.retryCount >= CLONE_MAX_ATTEMPTS - 1) {
        if (list) await failList(domain, runId, `gave up after ${CLONE_MAX_ATTEMPTS} attempts: ${message}`);
        else await failRun(domain, runId, `gave up after ${CLONE_MAX_ATTEMPTS} attempts: ${message}`);
        return;
      }
      throw e;
    }
  }
);

// ---------- domain corpora (phase 1: the inventory) ----------

/**
 * `domains/{domain}`: one record a domain. Client access is denied by the rules (as for every
 * collection); these callables are the only way in, each with the allowlist first.
 *
 * - `state`: "unknown" (no record), "inventoried"; later "cloning", "cloned" (phase 2).
 * - `inventory`: what `domainInventory` read, with `inventoriedAt` and `inventoriedBy` (a uid).
 * - Room for clone runs later: phase 2 adds `clone` and `corpus` beside these, never in them.
 *
 * No index and no TTL: it is read by id only and kept.
 */
interface DomainRecord {
  domain: string;
  state: "unknown" | "inventoried" | (string & {});
  inventory?: Inventory;
  inventoriedAt?: number;
  inventoriedBy?: string;
  inventoryError?: { message: string; at: number };
}

function domainArg(raw: unknown): string {
  const d = typeof raw === "string" ? normaliseDomain(raw) : null;
  if (!d) throw new HttpsError("invalid-argument", "not a domain name");
  return d;
}

/** The record for a domain page, or `state: "unknown"` when there is none. Reads only. */
export const domainInfo = onCall<{ domain: string }, Promise<DomainRecord>>(
  { region: REGION, concurrency: 40, timeoutSeconds: 15 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = domainArg(request.data?.domain);
    const snap = await db.collection("domains").doc(domain).get();
    return snap.exists ? ({ ...(snap.data() as DomainRecord), domain } as DomainRecord) : { domain, state: "unknown" };
  }
);

/**
 * Count a domain's pages in the archives' indexes (Common Crawl's newest crawls, the Wayback CDX
 * API) and store it. Never the live site. One instance, one request at a time, so the per-host pacer
 * in `domains.ts` is the whole of googlong's rate against the archives. Up to about two minutes; a
 * failed read is an error with the archive's words and never a zero.
 */
export const domainInventory = onCall<{ domain: string }, Promise<DomainRecord>>(
  { region: REGION, concurrency: 1, maxInstances: 1, timeoutSeconds: 300, memory: "1GiB" },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = domainArg(request.data?.domain);
    const ref = db.collection("domains").doc(domain);
    let inventory: Inventory;
    try {
      inventory = await readDomainInventory(domain, { ccBudgetMs: 120_000, waybackBudgetMs: 90_000 });
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await ref.set({ domain, inventoryError: { message, at: Date.now() } }, { merge: true });
      throw new HttpsError("unavailable", `The archives could not be read: ${message}`);
    }
    const prev = (await ref.get()).data() as DomainRecord | undefined;
    const record: DomainRecord = {
      domain,
      // A later state (cloning, cloned) is never walked back by a recount.
      state: prev?.state && prev.state !== "unknown" ? prev.state : "inventoried",
      inventory,
      inventoriedAt: Date.now(),
      ...(request.auth?.uid ? { inventoriedBy: request.auth.uid } : {}),
    };
    await ref.set({ ...record, inventoryError: FieldValue.delete() }, { merge: true });
    return record;
  }
);

/** The three sites' catalogs (`seat_catalog`) and `health.seats`, read once per panel view. */
export const seatCatalog = onCall<void, Promise<SeatCatalogResponse>>(
  // The key secret: through bloomwinnow this also reads `GET /v1/key` (the key's runs left today).
  { region: REGION, concurrency: 20, timeoutSeconds: 30, secrets: [BLOOMWINNOW_API_KEY] },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    if (!SEATS_ENABLED.value()) return { status: "off", sites: [], health: null };
    const client = bloomwinnow();
    const [cat, health, keyInfo] = await Promise.all([
      onebrowserRequest<unknown>("seat_catalog", {}, 10_000).then(
        (r) => ({ ok: true as const, envelope: r.envelope }),
        (e) => ({ ok: false as const, message: e instanceof Error ? e.message : String(e) })
      ),
      onebrowserRequest<unknown>("health", {}, 4_000).then((r) => r.envelope, () => null),
      client ? client.keyInfo().catch(() => null) : Promise.resolve(null),
    ]);
    const transport = client ? ("bloomwinnow" as const) : ("onebrowser" as const);
    const bwKey = client ? { bwKey: keyInfo } : {};
    if (!cat.ok) return { status: "unavailable", sites: [], health: seatHealth(health), reason: cat.message.slice(0, 200), transport, ...bwKey };
    // Through bloomwinnow a site's models are those of the mode it is asked in (chatgpt.com `work`).
    return { status: "ok", sites: client ? bwLevels(cat.envelope, catalogView(cat.envelope, heldModeFor(CHATGPT_WORK_HOLD.value()), heldNotes(CHATGPT_WORK_HOLD.value()), bwFallbackFor), CHATGPT_WORK_HOLD.value()) : catalogView(cat.envelope), health: seatHealth(health), transport, ...bwKey };
  }
);

interface SeatAskRequest {
  key: string;
  /** The sites the reader ticked. */
  sites: unknown;
  /** The brief, byte-verbatim: the picker's choice, else the words typed, else the query. */
  brief: unknown;
  /**
   * Per site, exactly one of `{modelLabel}` (the catalog's chat-mode label, what the panel sends) or
   * `{level}` (only where the site's catalog has a level table). A ticked site with no valid choice
   * is refused, never given a default.
   */
  choices?: unknown;
  /** Sites the reader pressed retry for — honoured only where the stored error carries `retry: true`. */
  retry?: unknown;
  /** Sites the reader pressed "ask again" for — honoured only where the stored state is a finished error. */
  again?: unknown;
  /** chatgpt.com's search tool label from the catalog; a label that is not search is refused by onebrowser. */
  searchTools?: unknown;
  /**
   * Ignored. A page loaded before 2026-11-24 still sends per-site judge labels for chatgpt.com
   * `work`; bloomwinnow drops a judge on a subscription seat, and googlong no longer names one.
   */
  judges?: unknown;
  /** bloomwinnow only: per site, the modes its catalog marks `temporary: false` (a seat in one is asked alone). */
  noTemporary?: unknown;
  /** bloomwinnow only: per site, the mode its catalog view named (taken only if the site may be asked in it). */
  routes?: unknown;
}

/**
 * Ask the ticked sites, once each, for this search. **Not held open**: it writes one queue document
 * per site and records each on the search, in one transaction, and returns. The transaction is the
 * double-press guard: a second press sees the first's record and is refused for that site.
 */
export const seatAsk = onCall<SeatAskRequest, Promise<{ status: string; asked: string[]; refused: { site: string; reason: string }[] }>>(
  // 90 s: through bloomwinnow the POSTs follow the transaction, each answered within 50 s (§15.3).
  { region: REGION, concurrency: 10, timeoutSeconds: 90, secrets: [BLOOMWINNOW_API_KEY] },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    if (!SEATS_ENABLED.value()) return { status: "off", asked: [], refused: [] };
    const key = typeof request.data?.key === "string" ? request.data.key.trim() : "";
    if (!/^[0-9a-f]{40}$/.test(key)) throw new HttpsError("invalid-argument", "key required");
    // The brief exactly as sent: no trim, no truncation. Emptiness and length are judged on the raw
    // value, and a brief over the cap is refused whole with a sentence (`briefRefusal`).
    const brief = typeof request.data?.brief === "string" ? request.data.brief : "";
    const refusal = briefRefusal(brief);
    if (refusal) throw new HttpsError("invalid-argument", refusal);
    const sites = Array.isArray(request.data?.sites) ? (request.data.sites as unknown[]) : [];
    const retry = Array.isArray(request.data?.retry) ? (request.data.retry as unknown[]) : [];
    const again = Array.isArray(request.data?.again) ? (request.data.again as unknown[]) : [];
    const rawChoices = (request.data?.choices && typeof request.data.choices === "object" && !Array.isArray(request.data.choices) ? request.data.choices : {}) as Record<string, unknown>;
    const tools = (request.data?.searchTools && typeof request.data.searchTools === "object" ? request.data.searchTools : {}) as Record<string, unknown>;
    const ref = db.collection("searches").doc(key);
    // Through bloomwinnow: no queue document; the records in one transaction, then one run a site.
    const client = bloomwinnow();
    if (client) {
      const noTemporary = (request.data?.noTemporary && typeof request.data.noTemporary === "object" && !Array.isArray(request.data.noTemporary) ? request.data.noTemporary : {}) as Record<string, unknown>;
      const pageRoutes = (request.data?.routes && typeof request.data.routes === "object" ? request.data.routes : {}) as Record<string, unknown>;
      const routes = heldRoutes(CHATGPT_WORK_HOLD.value(), pageRoutes);
      return askViaBloomwinnow({ store: searchStore(ref), client, now: Date.now }, { uid: request.auth?.uid, brief, sites, retry, again, choices: rawChoices, searchTools: tools, noTemporary, routes, pageRoutes, heldSites: heldSites(CHATGPT_WORK_HOLD.value()) }).catch((e) => {
        if (e instanceof FlowRefusal) throw new HttpsError(e.code, e.message);
        throw e;
      });
    }
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) throw new HttpsError("not-found", "no such search");
      const data = snap.data() as { seats?: Record<string, SeatRecord>; traces?: unknown; traceStages?: unknown };
      if (!visitedBy(data.traces, request.auth?.uid)) throw new HttpsError("permission-denied", "This search has no visit of yours, so its seats are not yours to ask.");
      const planned = planSeatAsk(data.seats, sites, retry, again);
      // A site with no valid choice is refused by name; the others still go.
      const choices: Partial<Record<string, SeatChoice>> = {};
      const plan = { ask: [] as typeof planned.ask, how: planned.how, refused: [...planned.refused] };
      for (const site of planned.ask) {
        const c = parseChoice(rawChoices[site]);
        if (typeof c === "string") plan.refused.push({ site, reason: c });
        else {
          choices[site] = c;
          plan.ask.push(site);
        }
      }
      const now = Date.now();
      const records: Record<string, SeatRecord | Record<string, unknown>> = {};
      const events: TraceEvent[] = [];
      for (const site of plan.ask) {
        const choice = choices[site]!;
        const tool = typeof tools[site] === "string" ? (tools[site] as string).slice(0, 60) : null;
        const q = queueRequestDoc("seat", {}, now + SEAT_DEADLINE_MS, now);
        const body = seatBody({ site, brief, choice, searchTool: tool, now, requestId: q.id });
        tx.set(q.ref, { ...q.doc, body });
        const prev = data.seats?.[site];
        const attempt = (prev?.attempt ?? 0) + 1;
        // A re-ask replaces the record, and the merge below would otherwise keep the last turn's
        // error, answer and times beside the new request — and a status read would show the old
        // failure for ever without reading the new one. They are deleted by name.
        records[site] = {
          requestId: q.id, askedAt: now, attempt, template: SEAT_TEMPLATE, choice, seen: "queued",
          startedAt: null, finishedAt: null, error: FieldValue.delete(), answer: FieldValue.delete(),
        };
        const ev = stageEvent(data, now, now, { stage: "seat", source: site, outcome: "asked", reason: askedReason(choice, attempt, plan.how[site] ?? "first", prev?.error) });
        if (ev) events.push(ev);
      }
      if (plan.ask.length > 0) {
        tx.set(ref, { seats: records, seatBrief: brief, ...(events.length ? { traceStages: FieldValue.arrayUnion(...events) } : {}) }, { merge: true });
      }
      return { status: "ok", asked: plan.ask, refused: plan.refused };
    });
  }
);

export interface SeatSiteStatus extends SeatRead {
  site: string;
  askedAt: number;
  attempt: number;
  choice: SeatChoice;
  transport?: "onebrowser" | "bloomwinnow";
  route?: string;
  /** bloomwinnow: the run this site is a seat of, its place in that run's ranking, and whether it was asked alone. */
  runKey?: string;
  rank?: number;
  of?: number;
  majorityGrade?: string | null;
  alone?: boolean;
}

/**
 * Read this search's seat asks back, polled by the page as `duoStatus` was. Each request document is
 * read until its answer or error has been copied onto the search; after that the copy answers, and
 * the request document's 24-hour TTL can take it. A transition is written once (claimed, running,
 * finished or failed) into the search's trace; a read with no change writes nothing.
 */
export const seatStatus = onCall<{ key: string }, Promise<{ status: string; sites: SeatSiteStatus[]; runs?: RunView[] }>>(
  // 60 s: each unfinished run is read once, every read answered within 20 s (our timeout).
  { region: REGION, concurrency: 40, timeoutSeconds: 60, secrets: [BLOOMWINNOW_API_KEY] },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const key = typeof request.data?.key === "string" ? request.data.key.trim() : "";
    if (!/^[0-9a-f]{40}$/.test(key)) throw new HttpsError("invalid-argument", "key required");
    const ref = db.collection("searches").doc(key);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "no such search");
    const data = snap.data() as { seats?: Record<string, SeatRecord>; traces?: unknown; traceStages?: unknown };
    if (!visitedBy(data.traces, request.auth?.uid)) throw new HttpsError("permission-denied", "This search has no visit of yours.");
    const seats = data.seats ?? {};
    const now = Date.now();
    const updates: Record<string, Partial<SeatRecord>> = {};
    const events: TraceEvent[] = [];
    const out: SeatSiteStatus[] = [];
    // bloomwinnow's records and runs are read by seatflow; with the switch off nothing is read from
    // bloomwinnow and the key is not needed: what is stored is reported as stored.
    const viaBw = Object.values(seats).some((r) => r.transport === "bloomwinnow") || !!(data as SearchDoc).seatRuns;
    const bw = viaBw ? await bwStatus({ store: searchStore(ref, data as SearchDoc), client: bloomwinnow(), now: Date.now }, data as SearchDoc) : null;
    for (const [site, rec] of Object.entries(seats)) {
      let read: SeatRead;
      if (rec.transport === "bloomwinnow") {
        read = bw?.sites[site] ?? { state: rec.seen ?? "starting", startedAt: rec.startedAt ?? null, finishedAt: rec.finishedAt ?? null };
        out.push({ site, askedAt: rec.askedAt, attempt: rec.attempt, choice: rec.choice, transport: "bloomwinnow", ...(rec.route ? { route: rec.route } : {}), ...read });
        continue;
      }
      if (rec.answer || rec.error) {
        read = { state: rec.answer ? "done" : "failed", startedAt: rec.startedAt ?? null, finishedAt: rec.finishedAt ?? null, ...(rec.answer ? { answer: rec.answer } : {}), ...(rec.error ? { error: rec.error } : {}) };
      } else {
        read = readSeatDoc(await readRequest(rec.requestId));
        if (read.state !== rec.seen) {
          updates[site] = {
            seen: read.state,
            startedAt: read.startedAt,
            finishedAt: read.finishedAt,
            ...(isFinal(read.state) && read.answer ? { answer: read.answer } : {}),
            ...(isFinal(read.state) && read.error ? { error: read.error } : {}),
          };
          for (const t of seatTransitions(site, rec.seen, read, now)) {
            const ev = stageEvent(data, t.at, t.at + (t.ms ?? 0), { stage: t.stage, source: t.source, outcome: t.outcome, ...(t.status ? { status: t.status } : {}), ...(t.reason ? { reason: t.reason } : {}) });
            if (ev) events.push(t.ms !== undefined ? { ...ev, t: Math.max(0, ev.t - t.ms), ms: t.ms } : ev);
          }
        }
      }
      out.push({ site, askedAt: rec.askedAt, attempt: rec.attempt, choice: rec.choice, ...read });
    }
    if (Object.keys(updates).length > 0) {
      await ref
        .set({ seats: updates, ...(events.length ? { traceStages: FieldValue.arrayUnion(...events) } : {}) }, { merge: true })
        .catch((e) => console.warn("seat status write failed", e instanceof Error ? e.message : e));
    }
    return { status: "ok", sites: out, ...(bw ? { runs: bw.runs } : {}) };
  }
);

// ---------- trace append ----------

/**
 * The one way the page adds to a search's trace after the search: the measurement pass, the
 * summaries, and the duo panel's status as the poll sees it change.
 *
 * **Server-side, because the app has no client Firestore write and is not getting one for this.**
 * Every decision about what is accepted is `planAppend` (trace.ts), tested apart: the caller must
 * own the entry's latest visit, the events must match the schema exactly (a closed list of stages,
 * typed and bounded fields, nothing else), a call holds at most 100, the entry at most 600, and a
 * replayed batch appends nothing. Appended with `arrayUnion` to `traceStages`, the same field and the
 * same no-read-modify-write rule as the server's own stages.
 */
interface TraceAppendRequest {
  key: string;
  /** Fresh per batch; a retry of the same batch sends the same id. */
  batchId: string;
  events: unknown;
}

export const traceAppend = onCall<TraceAppendRequest, Promise<{ appended: number; dropped: number; duplicate: boolean }>>(
  { region: REGION, timeoutSeconds: 15, memory: "256MiB", concurrency: 40 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const key = typeof request.data?.key === "string" ? request.data.key.trim() : "";
    if (!/^[0-9a-f]{40}$/.test(key)) throw new HttpsError("invalid-argument", "key required");
    const ref = db.collection("searches").doc(key);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "no such search");
    const plan = planAppend({
      uid: request.auth?.uid,
      doc: snap.data() as { traces?: unknown; traceStages?: unknown; traceBatches?: unknown },
      batchId: request.data?.batchId,
      events: request.data?.events,
    });
    if (plan.kind === "reject") throw new HttpsError(plan.code, plan.message);
    if (plan.kind === "duplicate") return { appended: 0, dropped: 0, duplicate: true };
    if (plan.dropped > 0) console.warn(`traceAppend: stage events at their ceiling; ${plan.dropped} not recorded`);
    if (plan.events.length === 0) return { appended: 0, dropped: plan.dropped, duplicate: false };
    await ref.update({
      traceStages: FieldValue.arrayUnion(...plan.events),
      traceBatches: FieldValue.arrayUnion(request.data.batchId),
    });
    return { appended: plan.events.length, dropped: plan.dropped, duplicate: false };
  }
);

// ---------- ambiguity ----------

interface AmbiguityRequest {
  input: string;
  language?: string;
}

interface AmbiguityResponse {
  /** Empty for the great majority of searches, which is the expected answer. */
  readings: Reading[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

/**
 * Whether this input could mean several different things.
 *
 * **Blocking, and deliberately so.** The tempting design dispatches the as-typed search immediately
 * and shows the picker beside it, so nothing waits — but a search is a **paid Exa call**, and
 * speculatively running the interpretation the reader is about to reject spends real money on a
 * SERP nobody wanted. Exa is the largest per-search line. The two-click shape is right for cost
 * before it is right for clarity, and at a measured median of 525 ms it costs the reader nothing
 * they will feel.
 *
 * Empty is the answer for ~96% of inputs, measured over every query the app has ever run.
 */
export const ambiguity = onCall<AmbiguityRequest, Promise<AmbiguityResponse>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY],
    timeoutSeconds: 60,
    memory: "256MiB",
    concurrency: 40,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const input = (request.data?.input ?? "").trim().slice(0, 1000);
    if (!input) throw new HttpsError("invalid-argument", "input required");
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";
    const r = await readingsFor(input, lang, textAi(BRIEFLY_MS, true));
    if (r.costDollars > 0) await addUsage({ geminiCalls: 1, geminiCostDollars: r.costDollars });
    console.log(
      `ambiguity: "${input.slice(0, 60)}" → ${r.readings.length} readings, ` +
        `${r.cached ? "cached" : `$${r.costDollars.toFixed(6)}`}, ${r.ms}ms`
    );
    return { readings: r.readings, cached: r.cached, costDollars: r.costDollars, ms: r.ms };
  }
);

// ---------- columns ----------

interface ColumnsRequest {
  input: string;
  language?: string;
}

interface ColumnsResponse {
  /** Ways to run this as a keyword query. Readings first, then phrasing variants. */
  queries: ColumnItem[];
  /** Ways to run this as a brief for the panel. */
  briefs: ColumnItem[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

/**
 * Both menus for one input, in one round trip.
 *
 * **Everything returned here is already runnable.** Each query has passed `siblingOf`, so it carries
 * the operators the searcher wrote and does not contradict them; each brief has passed
 * `inheritIntoPrompt`. Rejection happens before display and never after selection, because a picker
 * that offers a query which then fails is worse than no picker — the reader has spent a decision on
 * nothing, and cannot tell our gate from a bad day at the index.
 *
 * **What it replaces, and what it adds.** On prose input this stands in for the `derive` call, so
 * spend is unchanged. On terse input — which `shouldDeriveFor` declines, and which gets the popup
 * too — it is one flash-lite call that did not happen before. The ambiguity call is unchanged and
 * still separate: its readings are folded into the left column here rather than raising a second
 * popup, because two dialogs on one search is the nag that trains people to dismiss both.
 *
 * The two calls run together rather than in sequence: the popup blocks the search, so their latency
 * is the reader's, and paying for it twice buys nothing.
 */
export const columns = onCall<ColumnsRequest, Promise<ColumnsResponse>>(
  {
    region: REGION,
    secrets: [BLOOMWINNOW_API_KEY],
    timeoutSeconds: 60,
    memory: "256MiB",
    concurrency: 40,
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const input = (request.data?.input ?? "").trim().slice(0, 1000);
    if (!input) throw new HttpsError("invalid-argument", "input required");
    const lang =
      typeof request.data?.language === "string" && request.data.language.trim()
        ? request.data.language.trim().slice(0, 35)
        : "en";

    const key = textAi(BRIEFLY_MS, true);
    const [cols, amb] = await Promise.all([
      columnsFor(input, lang, key),
      readingsFor(input, lang, key),
    ]);

    const costDollars = cols.costDollars + amb.costDollars;
    const calls = (cols.costDollars > 0 ? 1 : 0) + (amb.costDollars > 0 ? 1 : 0);
    if (calls > 0) await addUsage({ geminiCalls: calls, geminiCostDollars: costDollars });

    const queries = mergeQueryColumn(input, amb.readings, cols.queries);
    console.log(
      `columns: "${input.slice(0, 60)}" → ${queries.length} queries ` +
        `(${amb.readings.length} readings) · ${cols.briefs.length} briefs, ` +
        `${costDollars > 0 ? `$${costDollars.toFixed(6)}` : "cached"}, ${cols.ms}ms`
    );
    return {
      queries,
      briefs: cols.briefs,
      cached: cols.cached && amb.cached,
      costDollars,
      ms: Math.max(cols.ms, amb.ms),
    };
  }
);

// ---------- custom cse sets ----------

interface SaveCseSetRequest {
  modality: "web" | "video" | "film";
  /** One key per line, in the user's own order: the order is the ranking. */
  text: string;
}

/**
 * The user's own list for one modality, stored under their uid rather than beside the shared
 * sets. Ranks come from the order they wrote, because that is the only ordering a hand-written
 * list has, and the version bumps on every save so the search cache cannot serve the old one.
 */
export const saveCseSet = onCall<SaveCseSetRequest, Promise<{ count: number; version: string }>>(
  { region: REGION, timeoutSeconds: 30, memory: "256MiB" },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "sign in first");
    const modality = request.data.modality as CseModality;
    if (!CSE_MODALITIES.includes(modality)) {
      throw new HttpsError("invalid-argument", `modality must be one of ${CSE_MODALITIES.join(", ")}`);
    }
    // A line has to be turned into the same shape the filter looks up, per modality. Lowercasing
    // alone is right only for a domain or a channel id: a film is keyed "title|year" and an
    // author by a flattened name, so a custom list of either matched nothing at all.
    const entries = (request.data.text ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 5_000)
      .map((line, i) => {
        const rank = i + 1;
        if (modality === "paper") {
          // An ORCID is exact and is worth matching on directly; anything else is a name.
          const orcid = /^(?:https?:\/\/orcid\.org\/)?(\d{4}-\d{4}-\d{4}-\d{3}[\dXx])$/.exec(line);
          return orcid
            ? { rank, key: orcid[1].toUpperCase(), label: line, extra: { orcid: orcid[1].toUpperCase() } }
            : { rank, key: personKey(line), label: line };
        }
        if (modality === "film") {
          // "Casablanca (1942)" and a bare title both work; the year is used when given.
          const m = /^(.*?)\s*\((\d{4})\)\s*$/.exec(line);
          return m
            ? { rank, key: filmKey(m[1], Number(m[2])), label: line }
            : { rank, key: filmKey(line, null), label: line };
        }
        return { rank, key: line.toLowerCase(), label: line };
      });
    const version = String(Date.now());
    await db
      .collection("users")
      .doc(uid)
      .collection("cseSets")
      .doc(modality)
      .set({ modality, version, count: entries.length, entries });
    return { count: entries.length, version };
  }
);

// ---------- search history ----------

/**
 * The left rail under the account: `users/{uid}/visits/{sha1(lower-cased q)}`, one callable for
 * listing, saving and clearing. What is stored and when an entry is replaced is `history.ts`; this
 * only binds it to the caller's own subcollection, which is the whole of the access rule — the uid
 * comes from the token, never from the request, so no caller can name another's history.
 */
export const history = onCall<HistoryRequest, Promise<HistoryResponse>>(
  { region: REGION, timeoutSeconds: 60, memory: "256MiB" },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const uid = request.auth?.uid;
    if (!uid) throw new HttpsError("unauthenticated", "sign in first");
    const col = db.collection("users").doc(uid).collection("visits");
    const store: HistoryStore = {
      // A transaction, because the page saves one visit twice in quick succession (without and then
      // with its result's key) and the merge rule is only a rule if each save reads what the other wrote.
      update: (id, fn) =>
        db.runTransaction(async (tx) => {
          const ref = col.doc(id);
          const snap = await tx.get(ref);
          const next = fn(snap.exists ? (snap.data() as StoredVisit) : null);
          if (next) tx.set(ref, next);
          return next !== null;
        }),
      list: async (limit) => (await col.orderBy("at", "desc").limit(limit).get()).docs.map((d) => d.data()),
      clear: async () => {
        let n = 0;
        for (;;) {
          const snap = await col.limit(400).get();
          if (snap.empty) return n;
          const batch = db.batch();
          for (const d of snap.docs) batch.delete(d.ref);
          await batch.commit();
          n += snap.size;
        }
      },
    };
    try {
      return await historyOp(store, request.data, Date.now());
    } catch (e) {
      if (e instanceof HistoryRefusal) throw new HttpsError("invalid-argument", e.message);
      throw e;
    }
  }
);

// ---------- page text ----------

interface PageTextRequest {
  url: string;
}

interface PageTextResponse {
  text: string | null;
  /** Word count as stored, taken before the storage cap. */
  words: number;
  /** The stored text was cut at MAX_TEXT_CHARS, so `text` is not the whole of it. */
  truncated: boolean;
}

/**
 * The stored text of one page, for the transcript panel. Reads `pages/` and nothing else: it
 * never fetches and never buys, so opening a panel cannot cost anything. A page we have not
 * already stored simply comes back empty.
 */
export const pageText = onCall<PageTextRequest, Promise<PageTextResponse>>(
  { region: REGION, timeoutSeconds: 30, memory: "256MiB", concurrency: 80 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const url = (request.data.url ?? "").trim();
    if (!/^https?:\/\//.test(url)) throw new HttpsError("invalid-argument", "url required");
    const stored = await loadStoredPage(url);
    if (!stored) return { text: null, words: 0, truncated: false };
    // Link text unwrapped and runs of blank lines collapsed; otherwise as stored.
    const text = stripMarkdownLinks(stored.text).replace(/\n{3,}/g, "\n\n").trim();
    return { text, words: stored.words, truncated: countWords(stored.text) < stored.words };
  }
);

// ---------- usage ----------

interface UsageResponse {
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
  /** Curated corpus the cse rank slider spans. count 0 means nothing is loaded. */
  cse: { version: string; count: number };
  /** The Nebula channel roster the video slider ranges over. */
  cseVideo: { version: string; count: number };
  /** Every curated set the settings dropdowns can choose from. */
  cseSets: { id: string; modality: string; label: string; version: string; count: number }[];
  filmot: {
    requestsRemaining: number | null;
    subtitleSearchesRemaining: number | null;
    resultRowsRemaining: number | null;
    observedAt: number | null;
  } | null;
}

export const usage = onCall<void, Promise<UsageResponse>>(
  {
    region: REGION,
    secrets: [EXA_API_KEY, SERPER_API_KEY, MARGINALIA_API_KEY, BOOKS_API_KEY, FILMOT_RAPIDAPI_KEY, YOUTUBE_API_KEY, VIMEO_ACCESS_TOKEN],
  },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const month = monthKey();
    const [snap, filmot, cseSets] = await Promise.all([
      db.collection("usage").doc(month).get(),
      loadFilmotQuota(),
      loadCseIndex().catch(() => []),
    ]);
    // `cse` and `cseVideo` used to come from the legacy `cse/current` and `cse/videoCurrent`
    // documents. They now come from the set index, so nothing reads those documents any more
    // and they can be dropped. The two fields are kept, pointed at the sets that were the old
    // corpora, because a browser tab still running the previous bundle reads `cse.count` to
    // decide the corpus is loaded — and would sit silently on "searching…" for ever without it.
    const infoFor = (id: string) => cseSets.find((x) => x.id === id);
    const web = infoFor("web-curated");
    const vid = infoFor("video-nebula");
    const d = snap.data() ?? {};
    return {
      month,
      searches: d.searches ?? 0,
      costDollars: d.costDollars ?? 0,
      geminiCalls: d.geminiCalls ?? 0,
      geminiCostDollars: d.geminiCostDollars ?? 0,
      serperCalls: d.serperCalls ?? 0,
      serperVideoCalls: d.serperVideoCalls ?? 0,
      serperScholarCalls: d.serperScholarCalls ?? 0,
      onebrowserCalls: d.onebrowserCalls ?? 0,
      onebrowserFallbacks: d.onebrowserFallbacks ?? 0,
      marginaliaCalls: d.marginaliaCalls ?? 0,
      booksCalls: d.booksCalls ?? 0,
      measureFetch: d.measureFetch ?? 0,
      measureExa: d.measureExa ?? 0,
      cseSearches: d.cseSearches ?? 0,
      sourcesAvailable: availableSources(),
      cse: { version: web?.version ?? "", count: web?.count ?? 0 },
      cseVideo: { version: vid?.version ?? "", count: vid?.count ?? 0 },
      cseSets,
      filmot: filmot
        ? {
            requestsRemaining: filmot.requestsRemaining,
            subtitleSearchesRemaining: filmot.subtitleSearchesRemaining,
            resultRowsRemaining: filmot.resultRowsRemaining,
            observedAt: filmot.observedAt ?? null,
          }
        : null,
    };
  }
);


interface DuoStatusRequest {
  query?: string;
  language?: string;
}

/**
 * Read one duo document back.
 *
 * **Keyed by the question, not by a document id the client supplies**, so a client cannot address
 * an arbitrary document in the collection by guessing ids. Firestore rules close this collection to
 * clients entirely; this callable is the only way in, and it answers only for a question the caller
 * can already state.
 */
export const duoStatus = onCall<DuoStatusRequest, Promise<DuoView | { status: string }>>(
  { region: REGION, concurrency: 40 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    // **Before the read, and before the argument check.** Off means there is nothing to look for,
    // so a malformed request while off is still just off — and no Firestore read is billed for a
    // feature nobody has turned on.
    if (!DUO_ENABLED.value()) return DUO_OFF;
    const query = typeof request.data?.query === "string" ? request.data.query : "";
    const language = typeof request.data?.language === "string" ? request.data.language : "";
    if (!query.trim()) throw new HttpsError("invalid-argument", "query required");
    const snap = await db.collection(DUO_COLLECTION).doc(duoDocId(query, language)).get();
    // Absent is a real answer, not an error: the search that would have written it may have been
    // abandoned before it committed, and the client must be able to stop rather than retry.
    return duoView(snap.data()) ?? { status: "absent" };
  }
);

/**
 * Put a failed document back in the queue. **The only write a reader can cause.**
 *
 * Refused unless the document is `failed` with a code §4 marks retryable — and that decision is
 * `retryableFor`, computed from the code, because the contract defines no `retryable` field. §3.1 is
 * the reason this is not more permissive: a `deferred` document, `resumable` either way, must never
 * be resubmitted. The first real job through the transport reached `resumable: false` holding a
 * complete answer on the vendor's side; resubmitting there pays twice for work already done.
 *
 * The client calls this at most once per page view. That is a client-side bound and it is not the
 * one that matters — this gate is, because it is the one an impatient reload cannot get past.
 */
export const duoRetry = onCall<DuoStatusRequest, Promise<{ requeued: boolean; reason: string }>>(
  { region: REGION, concurrency: 10 },
  async (request) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    // Gated too. A retry is a write to the queue, and the switch's whole purpose is that the queue
    // stays empty while nothing is claiming it — a path that could still add to it would be a hole
    // in the guard rather than an exception to it.
    if (!DUO_ENABLED.value()) return { requeued: false, reason: "off" };
    const query = typeof request.data?.query === "string" ? request.data.query : "";
    const language = typeof request.data?.language === "string" ? request.data.language : "";
    if (!query.trim()) throw new HttpsError("invalid-argument", "query required");
    const ref = db.collection(DUO_COLLECTION).doc(duoDocId(query, language));
    return await db.runTransaction(async (tx) => {
      // Re-read inside the transaction. The interesting case is not a reader clicking twice — it is
      // a document that was `failed` when their poll saw it and has since been re-claimed, where
      // requeuing would reset a run already in flight: §2.2's claim race, from our side.
      const snap = await tx.get(ref);
      const decision = retryDecision(snap.data());
      if (!decision.allowed) return { requeued: false, reason: decision.reason };
      // **`status` and nothing else.** The stale `response` is deliberately left in place: clearing
      // it is a second field on a write that is meant to be one, and a poll landing between this
      // and the claim reads `status: "queued"` and keeps polling — `nextDuoAction` branches on the
      // status before it looks at anything else, which is what makes a one-field write safe.
      tx.update(ref, { status: "queued" });
      return { requeued: true, reason: "" };
    });
  }
);

// ---------- everybody's own keys ----------

/** Results one free grading takes, the most relevant first: what `packBinders` puts in one call. */
const FREE_AT_ONCE = 40;

/** What a visitor may ask for, by the name the page knows it by. Not here: the panel, whole domains and the home machine (PLAN says why). */
const FOR_VISITORS = { search, estimateLength, measure, enrich, grade, derive, round2, ambiguity, columns, saveCseSet, history, pageText, traceAppend, usage };
type VisitorOp = keyof typeof FOR_VISITORS;

interface VisitorRequest {
  op: string;
  /** Not signed in: the random number this browser is known by (`guestUid`, lane.ts). Ignored beside an account. */
  guest?: unknown;
  data?: unknown;
  /** The visitor's own keys, from their browser. Held for this call only (lane.ts). */
  keys?: unknown;
}

/** Calls today by person, in this instance's memory: a page makes dozens at once, too many for one document to count. */
const callsToday = { day: "", by: new Map<string, number>() };

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
const today = () => new Date().toISOString().slice(0, 10);

/** The day's salt for guests' addresses: random, the same for all instances, and gone with the day's count (`expireAt`). */
let salt = { day: "", value: "" };
async function saltToday(): Promise<string> {
  const day = today();
  if (salt.day !== day) {
    const ref = wholeDb.collection("limits").doc(day);
    const value = await wholeDb.runTransaction(async (tx) => {
      const known = (await tx.get(ref)).data()?.salt as string | undefined;
      if (known) return known;
      const made = randomBytes(32).toString("hex");
      tx.set(ref, { salt: made, expireAt: inDays(3) }, { merge: true });
      return made;
    });
    salt = { day, value };
  }
  return salt.value;
}

/** Counts this call against the day (`DAILY`, lane.ts): searches in the database, for the person and for everybody. */
async function countCall(who: string, isSearch: boolean) {
  const guest = who.startsWith("guest_");
  const day = today();
  if (callsToday.day !== day) {
    callsToday.day = day;
    callsToday.by.clear();
  }
  const calls = callsToday.by.get(who) ?? 0;
  callsToday.by.set(who, calls + 1);
  const refuse = (why: string | null) => {
    if (why) throw new HttpsError("resource-exhausted", why);
  };
  if (!isSearch) return refuse(overLimit({ call: calls }, {}, guest));
  const limits = wholeDb.collection("limits");
  const refs = [limits.doc(`${day}_${who}`), limits.doc(day)];
  refuse(
    await wholeDb.runTransaction(async (tx) => {
      const [mine, all] = (await tx.getAll(...refs)).map((s) => (s.data()?.search as number) ?? 0);
      const why = overLimit({ call: calls, search: mine }, { search: all }, guest);
      if (!why) for (const r of refs) tx.set(r, { search: FieldValue.increment(1), expireAt: inDays(3) }, { merge: true });
      return why;
    })
  );
}

/** One free grading of the day's (`FREE_GRADINGS`), or a refusal in words. */
async function countFreeGrading() {
  const ref = wholeDb.collection("limits").doc(today());
  const spent = await wholeDb.runTransaction(async (tx) => {
    if ((((await tx.get(ref)).data()?.graded as number) ?? 0) >= FREE_GRADINGS) return true;
    tx.set(ref, { graded: FieldValue.increment(1), expireAt: inDays(3) }, { merge: true });
    return false;
  });
  if (spent) throw new HttpsError("resource-exhausted", FREE_USED_UP);
}

/** Guests whose last search is `GUEST_DAYS` old are forgotten, some of them with each search somebody makes. */
async function sweepGuests() {
  const old = await wholeDb.collection("guests").where("until", "<", new Date()).limit(3).get();
  for (const d of old.docs) {
    if (!isGuest(d.id)) continue;
    await wholeDb.recursiveDelete(wholeDb.collection("visitors").doc(d.id));
    await d.ref.delete();
  }
}

/** What all the instances have worked today, counted in the visitors' database. */
const atWork = busyMeter(async (seconds) => {
  const ref = wholeDb.collection("limits").doc(today());
  await ref.set({ seconds: FieldValue.increment(seconds), expireAt: inDays(3) }, { merge: true });
  return ((await ref.get()).data()?.seconds as number) ?? 0;
});

const visitorDoor = onCall<VisitorRequest, Promise<unknown>, SearchChunk>(
  { region: REGION, timeoutSeconds: 120, heartbeatSeconds: 4, memory: "1GiB", cpu: 1, concurrency: 20, maxInstances: 2 },
  async (request, stream) => {
    const { email, email_verified: verified } = request.auth?.token ?? {};
    const account = request.auth?.uid && email && verified ? request.auth.uid : null;
    // A sign-in this door does not take is refused, and never turned into a guest.
    const guest = request.auth ? null : guestUid(request.data?.guest);
    const uid = account ?? guest;
    if (!uid) throw new HttpsError("unauthenticated", "Sign in with Google first.");
    const op = typeof request.data?.op === "string" ? request.data.op : "";
    if (op === "who") {
      try {
        requireOwner(email, verified);
        return { owner: true };
      } catch {
        return { owner: false };
      }
    }
    if (!isVisitorLane()) throw new HttpsError("failed-precondition", "This function runs under the name visitor only.");
    if (op === "forget") {
      if (guest) await wholeDb.collection("guests").doc(uid).delete();
      await wholeDb.recursiveDelete(wholeDb.collection("visitors").doc(uid));
      return { forgotten: true };
    }
    if (!Object.hasOwn(FOR_VISITORS, op)) throw new HttpsError("permission-denied", "Only the owner of this copy can use that. In your own copy it is yours.");
    const handler = FOR_VISITORS[op as VisitorOp] as unknown as { run(r: unknown, s?: unknown): Promise<unknown> };
    // The handler is given the call it would have had, without the keys.
    const { keys, data } = request.data;
    return atWork.run(
      () => new HttpsError("resource-exhausted", ALL_SPENT),
      async () => {
        await countCall(guest ? guestCount(request.rawRequest?.headers?.["x-forwarded-for"], await saltToday()) : uid, op === "search");
        if (op === "search") {
          if (guest) await wholeDb.collection("guests").doc(uid).set({ until: inDays(GUEST_DAYS) });
          await sweepGuests().catch((e) => console.warn("guests: not swept", e));
        }
        // The handlers go by `auth`; a guest's is their own part and nobody's account.
        const auth = guest ? { uid, token: {} } : request.auth;
        return asVisitor({ uid, keys: readKeys(keys) }, () => handler.run({ ...request, auth, data: data ?? {} }, stream));
      },
      guest ? DAILY.all.guestSeconds : DAILY.all.seconds
    );
  }
);
export { visitorDoor as visitor };
