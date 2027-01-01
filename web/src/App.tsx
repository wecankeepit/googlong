import { Fragment, Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { adoptServerList, parseVisits, withKey, type Visit } from "./visits";
import { onAuthStateChanged } from "firebase/auth";
import { blankOther, buildPicker, chosenFrom, otherIn, panelPickOf, pickIn, skipPanel, type Chosen, type Picker } from "./columns";
import {
  auth,
  customTokenSignIn,
  deriveFn,
  round2Fn,
  traceAppendFn,
  ambiguityFn,
  columnsFn,
  enrichFn,
  gradeFn,
  historyFn,
  logOut,
  measureFn,
  estimateLengthFn,
  searchFn,
  saveCseSetFn,
  searchStreamFn,
  seatAskFn,
  seatCatalogFn,
  signIn,
  usageFn,
} from "./firebase";
import { KeyGate, backstoryKey } from "./backstory";
import { clampSnippet } from "./snippet";
import { usableThumbnail } from "./thumbnail";
import { isJunkTitle, titleView } from "./title";
import { curatedPlan, neverCurated, notCuratedLine } from "./curated";
import { exaTypeFor } from "./exa";
import { compareGraded, gradeSpread } from "./order";
import { EstimateTime } from "./LengthTime";
import { fmtMinutes, fmtNotch } from "./minutes";
import { hitFields, lengthOutside, lengthRows, type EstimateState, type LengthRow, type MinutesEstimate } from "./lengthEstimate";
import { identify, lengthKey } from "../../functions/src/lengthLookup.ts";
import { pagesFor, ROUND2_MIN_GRADED, shouldRunRound2, showsRefinedNotice } from "./serp";
import { duoStatusFn } from "./firebase";
import { AlsoFound, History, type AgenticView } from "./Rails";
import {
  costLine,
  groupLinks,
  mergeProseCitations,
  nextDuoAction,
  seatLine,
  splitAgainstHits,
  type DuoDecision,
  type DuoState,
} from "./duo";
import { AskedPanel } from "./AskedPanel";
import { EmptyState, MapIntro, Welcome, Wordmark } from "./ShellParts";
import { SEARCH_HINT } from "./searchHint";
import { SeatsPanel } from "./SeatsPanel";
import { DomainPage } from "./DomainPage";
import { KeysPanel } from "./KeysPanel";
import { GUEST, loadKeys, takeGuestKeys, whichLane, type Lane } from "./lane";
import { domainFromPath } from "./domains";
import type { DomainRecord } from "./domains";
import { DomainHistory } from "./DomainSearch";
import DomainResults from "./DomainResults";
import { warmWanted } from "./domainFlow.ts";
import { warmDomainSearch } from "./domainKeyword.ts";
import { rememberDomainQuery } from "./domainHistory.ts";
import { DomainMap } from "./DomainMap.tsx";
import { autoMapHeight, scopeFromSearch, scopeLabel, scopeParams } from "./domainMap.ts";
import { keptViewParams } from "./facetView.ts";
import type { Scope } from "./scope.ts";
import { SeatPicks } from "./SeatPicks";
import { useSeatPicks } from "./useSeatPicks";
import { TAKES_MINUTES, bwBudgetLine, bwRunsLeftLine, panelDecision, turnsLeftLine, type CatalogState, type PanelDecision } from "./seats";
import { FourPanelShell, MeasuredPanel, useTheme, type MainInfo, type Side } from "./shell";
import { Cross, Moon, Sun } from "./shell/icons";
import { TracePanel } from "./TracePanel";
import type { TraceEvent } from "./trace.ts";
import { createTraceLog, memberTally, traceToken } from "./traceLog.ts";
import { PAGE_SIZE } from "./pages";
import { derivationLines, derivationState, shouldDerive, shouldFetchDerivation } from "./derivation";
import { derivedQueryFrom, shouldDeriveFor } from "./derived";
import { statusText } from "./status";
import RangeSlider from "./RangeSlider";
import Transcript from "./Transcript";
import ResultBoundary from "./ResultBoundary";
import { readTabSearch, tabReplayKey, writeTabSearch } from "./tabSearch";
import {
  CATEGORIES,
  DEFAULT_SETTINGS,
  OPT_IN_SOURCES,
  VISITORS_SOURCES,
  SOURCE_LABELS,
  type EnrichState,
  type MeasureState,
  type SearchRequest,
  type SearchResponse,
  type SearchResultItem,
  type Settings,
  type CseSetChoice,
  type Reading,
  type DeriveResponse,
  type SourceName,
  type UsageResponse,
  type Verdict,
} from "./types";
import { startPromptBox } from "./promptBox.ts";

/** What index.html says, before a search takes the title over. */
const TITLE = document.title || "googlong";

/** The example for visitors, with its listing: loaded only by who isn't signed in. */
/** Whose page this is. Somebody who isn't signed in is a person here like any other (`GUEST`, lane.ts). */
type Person = { uid: string; email: string | null };
const guest: Person = { uid: GUEST, email: null };
/** The example over paulgraham.com, which asks nothing of any server. */
const showsExample = () => new URLSearchParams(location.search).has("example");
const VISITORS_SOURCES_KEY = "googlong.visitorsSources";

const SignedOut = lazy(() => import("./example/SignedOut.tsx"));

const SETTINGS_KEY = "googlong.settings";
const HISTORY_KEY = "googlong.history";
/**
 * What the account's list returns, and so what the rail shows. It was 25 while the rail lived only
 * in this browser; the server keeps everything and lists the newest hundred.
 */
const HISTORY_MAX = 100;
/**
 * Set once this browser's own history has been uploaded to the account, so the upload happens once
 * per browser. Absent on every browser that had the rail before the history moved to the server.
 */
const HISTORY_UPLOADED_KEY = "googlong.historyUploaded";
/** A replayed answer older than this is offered a fresh run; the server's cache TTL is the same day. */
const STORED_STALE_MS = 24 * 60 * 60 * 1000;
const PIPELINE_CONCURRENCY = 6;
// Exa has no result offset, so "more" means re-running the query with a bigger n.
const RESULTS_STEP = 10;
const RESULTS_CAP = 50;

function loadSettings(): Settings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const stored = JSON.parse(raw) as Partial<Settings>;
    // Pick only keys we still use, so retired settings do not linger in storage.
    const merged = { ...DEFAULT_SETTINGS };
    for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
      if (stored[k] !== undefined) (merged as Record<string, unknown>)[k] = stored[k];
    }
    // A source added since these settings were written is absent from the stored array, which
    // would silently leave it unchecked — and its results dimmed and off the slider.
    // Test the STORED marker: `merged` already carries the default, so it never differs.
    if (stored.schema !== DEFAULT_SETTINGS.schema) {
      const seen = new Set(merged.sources);
      merged.sources = [...merged.sources, ...DEFAULT_SETTINGS.sources.filter((s) => !seen.has(s))];
      // A modality that has no set yet takes the new default. Stored settings win over
      // defaults everywhere else, so without this a default added after these settings were
      // written would never reach anyone who had already used the app. "none" is the only
      // value this touches: a chosen set is a choice and is left alone.
      for (const m of ["web", "video", "film", "paper"] as const) {
        if (merged.cseSets[m] === "none") merged.cseSets[m] = DEFAULT_SETTINGS.cseSets[m];
      }
      // A new default ORDER is different from a new default set: a stored "longest" is what
      // every earlier version wrote for everyone, chosen by nobody, so keeping it would mean
      // the grading order shipped to no one who had ever used the app. The two orders it
      // replaces stay in the menu, so anyone who did choose one can choose it again.
      if (merged.order === "longest") merged.order = DEFAULT_SETTINGS.order;
      // A stored routing mode becomes keyword. "neural" is left alone: that is an explicit
      // choice of a named retrieval mode, which is exactly what this migration protects.
      merged.type = exaTypeFor(merged.type);
      merged.schema = DEFAULT_SETTINGS.schema;
    }
    return merged;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export type { Visit };

function loadHistory(): Visit[] {
  try {
    return parseVisits(localStorage.getItem(HISTORY_KEY), HISTORY_MAX);
  } catch {
    return [];
  }
}

/** This browser's copy of the rail: the boot cache, shown before the account's list arrives. */
function storeHistory(list: Visit[]) {
  try {
    if (list.length) localStorage.setItem(HISTORY_KEY, JSON.stringify(list));
    else localStorage.removeItem(HISTORY_KEY);
  } catch {
    // private browsing / quota: the copy is a convenience; the account holds the record
  }
}

/**
 * Save visits to the account, fire-and-forget. **A failure never reaches the search**: the rail is a
 * convenience, the local copy already has the entry, and the next save or list puts things right.
 */
function saveVisits(entries: Visit[]) {
  if (!auth.currentUser || entries.length === 0) return;
  historyFn({ op: "save", entries }).catch((e) => console.warn("history: could not save to the account", e));
}

interface CseUrl {
  enabled: boolean;
  min: number;
  max: number | null; // null = to the end of the corpus
}

function readUrl() {
  const p = new URLSearchParams(location.search);
  const num = (k: string): number | null => {
    const v = p.get(k);
    if (v === null) return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  // An old ?min= link still reads as the floor.
  return {
    q: p.get("q") ?? "",
    floor: num("min"),
    ceiling: num("max"),
    cse: { enabled: p.get("cse") === "1", min: num("cmin") ?? 1, max: num("cmax") } as CseUrl,
    // The video window rides alongside the domain one, and only means anything with cse on.
    vid: { min: num("vmin") ?? 1, max: num("vmax") },
    film: { min: num("fmin") ?? 1, max: num("fmax") },
    paper: { min: num("pmin") ?? 1, max: num("pmax") },
    // Set ids ride in the URL too, so a shared link narrows the same lists, not just the
    // same ranks: a window means nothing without the list it indexes into.
    sets: { web: p.get("cw"), video: p.get("cv"), film: p.get("cf"), paper: p.get("cp") },
  };
}

/** The three rank windows that ride alongside the domain one. */
interface CseWindows {
  vid?: { min: number; max: number | null } | null;
  film?: { min: number; max: number | null } | null;
  paper?: { min: number; max: number | null } | null;
}

function writeUrl(
  q: string,
  floor: number | null,
  ceiling: number | null,
  cse: CseUrl,
  replace = false,
  windows?: CseWindows | null,
  sets?: CseSetChoice | null
) {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  // Carried over rather than passed in. This function rebuilds the query from nothing and has
  // six call sites; an eighth positional argument would be, in the words of the note below,
  // easier to repeat than to notice.
  const page = typeof location !== "undefined" ? new URLSearchParams(location.search).get("page") : null;
  if (page) p.set("page", page);
  if (floor !== null) p.set("min", String(floor));
  if (ceiling !== null) p.set("max", String(ceiling));
  if (cse.enabled) {
    p.set("cse", "1");
    if (cse.min > 1) p.set("cmin", String(cse.min));
    if (cse.max !== null) p.set("cmax", String(cse.max));
    // One object rather than one argument per modality: the film window was read from the URL
    // but never written back, because only the video window was ever passed in, and a fourth
    // positional argument would have made that easier to repeat than to notice.
    for (const [w, lo, hi] of [
      [windows?.vid, "vmin", "vmax"],
      [windows?.film, "fmin", "fmax"],
      [windows?.paper, "pmin", "pmax"],
    ] as const) {
      if (!w) continue;
      if (w.min > 1) p.set(lo, String(w.min));
      if (w.max !== null) p.set(hi, String(w.max));
    }
    if (sets) {
      if (sets.web !== DEFAULT_SETTINGS.cseSets.web) p.set("cw", sets.web);
      if (sets.video !== DEFAULT_SETTINGS.cseSets.video) p.set("cv", sets.video);
      if (sets.film !== DEFAULT_SETTINGS.cseSets.film) p.set("cf", sets.film);
      if (sets.paper !== DEFAULT_SETTINGS.cseSets.paper) p.set("cp", sets.paper);
    }
  }
  const qs = p.toString();
  // Searches live at "/". A domain page's path is its own (`/fda.gov`); a search started from one
  // leaves it rather than writing `/fda.gov?q=…`.
  const path = domainFromPath(location.pathname) ? "/" : location.pathname;
  const url = qs ? `${path}?${qs}` : path;
  if (replace) history.replaceState(null, "", url);
  else history.pushState(null, "", url);
}

/**
 * What one line of a custom list should look like, for whichever modality is set to custom.
 * A domain, a channel id, a film and its year, and a person are four different things, and a
 * list written in the wrong shape matches nothing without saying why.
 */
function customPlaceholder(sets: CseSetChoice): string {
  const which = (["web", "video", "film", "paper"] as const).filter((m) => sets[m] === "custom");
  const example: Record<string, string> = {
    web: "example.org\nanother.org",
    video: "UCX6OQ3DkcsbYNE6H8uQQuVA",
    film: "Casablanca (1942)\nThe Godfather (1972)",
    paper: "0000-0002-1825-0097\nJennifer Doudna",
  };
  return `one per line, in your own order\n${which.map((m) => example[m]).join("\n")}`;
}

/**
 * A shared link's set ids win over what this browser has stored, exactly as `cmin`/`cmax` do.
 * They were being read out of the URL and then dropped, so a link naming a different list —
 * or naming `none` — quietly searched whatever the last visit had chosen instead.
 *
 * `none` is a value here, not an absence: the stored-settings migration adopts a new default
 * for a modality left at "none", and that must never overwrite a none the link asked for.
 */
function withUrlSets(s: Settings, urlSets: Record<string, string | null>): Settings {
  const cseSets = { ...s.cseSets };
  let changed = false;
  for (const m of ["web", "video", "film", "paper"] as const) {
    const v = urlSets[m];
    if (v) {
      cseSets[m] = v;
      changed = true;
    }
  }
  return changed ? { ...s, cseSets } : s;
}

/**
 * Engine names as a reader would know them. These are internal keys — `film_serper` is a
 * `site:` search on Google, `captions` is Filmot — and a rank is only meaningful next to the
 * name of the thing that ranked it.
 */
const ENGINE_LABELS: Record<string, string> = {
  google: "google",
  books: "google books",
  scholar: "google scholar",
  google_videos: "google video",
  film_serper: "google",
  film_exa: "exa",
  exa: "exa",
  marginalia: "marginalia",
  youtube: "youtube",
  vimeo: "vimeo",
  quodb: "quodb",
  captions: "filmot",
  podcast: "tapesearch",
  ia_scholar: "ia scholar",
  tv: "gdelt",
  archive: "internet archive",
  wikipedia: "wikipedia",
  open_library: "open library",
  crossref: "crossref",
  apple_podcasts: "apple podcasts",
  peertube: "peertube",
  film: "film archives",
  video: "video",
};

function engineLabel(engine: string): string {
  return ENGINE_LABELS[engine] ?? engine.replace(/_/g, " ");
}

/** Past two hours, minutes stop meaning anything; "3 h 40 min" reads faster than "220 min". */

function fmtDate(iso: string | null) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // A day without an hour is read as midnight UTC, which is still the day before in America.
  const wholeDay = d.getTime() % 86_400_000 === 0;
  return d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", ...(wholeDay ? { timeZone: "UTC" } : {}) });
}

/**
 * Words used for filtering: measure() fills in sources that ship no text, and the model's
 * full-length estimate wins for incomplete pages.
 */
function effectiveWords(
  r: SearchResultItem,
  e: EnrichState | undefined,
  m: MeasureState | undefined
): number | null {
  const base = r.words ?? (m?.status === "done" ? m.words : null);
  const page = e?.status === "done" ? e.data.page : null;
  if (page && page.access !== "full" && page.estimatedFullWords > 0) {
    return Math.max(base ?? 0, page.estimatedFullWords);
  }
  // Publisher walls mean most papers never measure. OpenAlex's page range is the length that
  // is actually known about them, and it belongs on the slider rather than leaving the paper with
  // no length — marked as an estimate on the card.
  if (base === null && r.kind === "paper") {
    const pages = paperPageCount(r);
    if (pages !== null) return pages * PAPER_WORDS_PER_PAGE;
  }
  return base;
}

/**
 * A number that is actually there. Optional numerics arrive as `undefined` from a fresh search
 * and could arrive as `null` from anywhere that serializes an absent value, and `x !== undefined`
 * lets null straight through to `.toLocaleString()`. One such call unmounted the entire app.
 */
function num(v: number | null | undefined): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Whole minutes; this is both the notch identity and what the range is compared against. */
function toMinutes(words: number, wpm: number): number {
  return Math.max(0, Math.round(words / wpm));
}

/**
 * The name a reader sees. Source ids are wire values — `ia_scholar` has an underscore because
 * it is the contract's engine id — and none of them should reach the screen.
 */
const SOURCE_LABEL = new Map(SOURCE_LABELS.map(({ value, label }) => [value, label]));
function sourceLabel(value: SourceName): string {
  return SOURCE_LABEL.get(value) ?? value;
}

/** "1 clip", "3 clips". A count that reads as a typo undermines the number next to it. */
function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A page count good enough to estimate from, wherever it came from. */
function paperPageCount(r: SearchResultItem): number | null {
  return r.pagesSource === "openalex" || r.pagesSource === "ia" ? num(r.pageCount) : null;
}

/**
 * A printed page of a journal article. Checked against the one paper on this query that could
 * be measured: OpenAlex gave 20 pages, 20 x 450 = 9,000 words, and the PDF measured 8,717.
 */
const PAPER_WORDS_PER_PAGE = 450;

/** Speech is slower than reading, so a transcript's length is not a reading time. */
const TRANSCRIPT_WORDS_PER_MINUTE = 150;

/**
 * Podcast episodes fetched per search. Each is one Tapesearch call on the mini against an 8 s
 * gap and 30 an hour, so ten would spend a third of the hourly budget on one search.
 *
 * **Corrected 2026-09-13: the old sentence ended "and take longer than a callable is allowed to
 * live", which was not true of this code.** Enrichment runs here, in the client — each episode is
 * its own callable invocation, and `PODCAST_PACE_MS` is a gap *between* invocations, not time
 * spent inside one. Nothing here approaches a callable's budget.
 *
 * What the pair actually costs, written down because it is a product of two constants and nobody
 * chose the product: five episodes with four intervening gaps is **36 seconds of client wall
 * clock** before the fifth podcast card is annotated, plus five round trips. Ten would be 81 s.
 * That wait is the real reason for the cap, alongside the hourly budget.
 */
const PODCAST_PER_SEARCH = 5;
/** Catalogue lookups in flight at once outside Apple's single file: OpenAlex, Crossref, Open Library, Wikidata. */
const ESTIMATE_CONCURRENCY = 3;
/** The token exists and is bound to the search function as of 2026-09-06. */
const VIMEO_READY = true;
/** Slightly more than the mini's 8 s gap, so a request is never refused for arriving early. */
const PODCAST_PACE_MS = 9_000;

const VIDEO_PLATFORMS = [
  "youtube.com",
  "youtu.be",
  "vimeo.com",
  "dailymotion.com",
  "tiktok.com",
  "instagram.com",
  "facebook.com",
  "khanacademy.org",
  "ted.com",
  "twitch.tv",
];

/**
 * Serper files things under /videos that are not videos — a Google Play Books audiobook
 * listing came back as "17 minutes" over 445 words of page text, which at 150 wpm would have
 * claimed three minutes with a straight face. Off a known platform, a transcript is page text
 * and says nothing about runtime.
 */
function isVideoPlatform(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return false;
  }
  return VIDEO_PLATFORMS.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * What a result costs you: watch time for a video, reading time for everything else. A video
 * with no duration in the listing falls back to its transcript, and is unmeasured until one
 * arrives — wpm does not enter into either.
 */
function effectiveMinutes(
  r: SearchResultItem,
  e: EnrichState | undefined,
  m: MeasureState | undefined,
  wpm: number
): number | null {
  if (r.kind === "film") {
    // A film's runtime when Wikidata knew it; otherwise the transcript page is read like any
    // page and falls through to the word count below.
    const secs = num(r.durationSec);
    if (secs !== null && secs > 0) return Math.max(0, Math.round(secs / 60));
  }
  if (r.kind === "broadcast") {
    // A broadcast's minutes come with the search: GDELT gives the programme, archive.org the
    // runtime, and nothing is measured afterwards.
    const secs = num(r.durationSec);
    return secs !== null && secs > 0 ? Math.max(0, Math.round(secs / 60)) : null;
  }
  if (r.kind === "audio") {
    const secs = num(r.durationSec);
    return secs !== null && secs > 0 ? Math.max(0, Math.round(secs / 60)) : null;
  }
  if (r.kind === "podcast") {
    // The duration arrives with enrichment, not with the search: §4.4 carries none.
    const enriched = e?.status === "done" ? e.data : null;
    const secs = num(enriched?.durationSec) ?? num(r.durationSec);
    if (secs !== null && secs > 0) return Math.max(0, Math.round(secs / 60));
    const words = enriched?.transcriptWords ?? 0;
    return words > 0 ? Math.max(0, Math.round(words / TRANSCRIPT_WORDS_PER_MINUTE)) : null;
  }
  if (r.kind === "video") {
    // A stated duration is trusted wherever it comes from; an inferred one is not.
    if (r.durationSec) return Math.max(0, Math.round(r.durationSec / 60));
    if (!isVideoPlatform(r.url)) return null;
    const words = e?.status === "done" ? (e.data.transcriptWords ?? 0) : 0;
    return words > 0 ? Math.max(0, Math.round(words / TRANSCRIPT_WORDS_PER_MINUTE)) : null;
  }
  const w = effectiveWords(r, e, m);
  return w === null ? null : toMinutes(w, wpm);
}

/** Largest notch at or below `floor`, clamped to the track. */
function floorIndexOf(notches: number[], floor: number | null): number {
  if (floor === null) return 0;
  let i = 0;
  for (let k = 0; k < notches.length; k++) if (notches[k] <= floor) i = k;
  return i;
}

/** Smallest notch at or above `ceiling`, clamped to the track. */
function ceilIndexOf(notches: number[], ceiling: number | null): number {
  const last = Math.max(0, notches.length - 1);
  if (ceiling === null) return last;
  for (let k = 0; k < notches.length; k++) if (notches[k] >= ceiling) return k;
  return last;
}

export default function App() {
  const [user, setUser] = useState<Person | undefined>(undefined);
  /** Whether this page has been shown to someone who isn't signed in. */
  const signedOut = useRef(false);
  // `initial` first: the settings initializer runs during this render and reads it, so
  // declaring it after would be a use-before-declaration that only fails at runtime.
  const initial = useMemo(() => readUrl(), []);
  /**
   * The domain page on screen, from the path (`/fda.gov`), or null for the search view. A domain
   * page is not a search and is not an entry in L's search history; back and forward move between
   * the two, and any search leaves it.
   */
  const [domainView, setDomainView] = useState<string | null>(() => (typeof location === "undefined" ? null : domainFromPath(location.pathname)));
  /**
   * The domain page's record as DomainPage read it, and the query searched in that domain's own
   * corpus (`/fda.gov?dq=…`). A domain with a corpus makes the top panel's box search its pages; the
   * web search stays at `/`. `dq` and not `q`, because a `q` on load starts a web search.
   */
  const [domainRec, setDomainRec] = useState<DomainRecord | null>(null);
  const [domainQuery, setDomainQuery] = useState<string>(() => (typeof location === "undefined" ? "" : new URLSearchParams(location.search).get("dq") ?? ""));
  const domainSearchable = !!domainView && domainRec?.domain === domainView && !!domainRec.corpus;
  /**
   * The scope of the domain page (PLAN, "The domain map"): `domainScope` is the chip beside the box,
   * which the map's "search only these" sets and every next query sends; `domainQueryScope` is the
   * scope the query on screen was searched in. Two, so changing the chip never re-runs (and pays
   * for) the search already shown. Both ride in the URL as `ds`, one a prefix.
   */
  const [domainQueryScope, setDomainQueryScope] = useState<Scope | null>(() => (typeof location === "undefined" ? null : scopeFromSearch(location.search)));
  const [domainScope, setDomainScope] = useState<Scope | null>(domainQueryScope);
  /** Bumped when the map starts a clone or a listing, so the page reads its record again at once. */
  const [domainBump, setDomainBump] = useState(0);
  // Once per opening of a domain's page, when its record arrives: the index a first search would wait for is asked for.
  const warmedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!domainView) warmedFor.current = null;
    if (!domainView || !domainSearchable || warmedFor.current === domainView) return;
    warmedFor.current = domainView;
    if (warmWanted(domainRec?.corpus?.docs, domainQuery)) warmDomainSearch(domainView);
  }, [domainView, domainSearchable, domainRec, domainQuery]);
  const searchDomain = (q: string, scope: Scope | null = domainScope) => {
    if (!domainView) return;
    setDomainQuery(q);
    setDomainQueryScope(scope);
    setDomainScope(scope);
    setInput(q);
    rememberDomainQuery(domainView, q, scope);
    window.history.pushState(null, "", `/${domainView}?dq=${encodeURIComponent(q)}${scopeParams(scope)}${keptViewParams(location.search)}`);
  };
  const [settings, setSettings] = useState<Settings>(() => withUrlSets(loadSettings(), initial.sets));
  const [input, setInput] = useState(initial.q);
  // On a domain's page the box shows that domain's search, however it came to be on screen: a load, the back button, a
  // pick from the history. A web search's box is `adoptUrlQuery`'s and `runSearch`'s, and this leaves it alone.
  useEffect(() => {
    if (domainView) setInput(domainQuery);
  }, [domainView, domainQuery]);
  /**
   * **Empty at mount, even when the URL carries a query.** Seeding this from `initial.q` searched
   * the raw string before anything could derive it; the mount effect below adopts it properly.
   */
  const [query, setQuery] = useState("");
  /**
   * The words the searcher typed, when `query` is a derived form instead.
   *
   * `query` is the search's identity — the engines, the keyword gate, the grades and the cache key
   * all key on it — so the input has to be carried separately or it is lost. It is what the
   * history, the URL and the panel show: nobody typed the derived form and the left rail must not
   * claim they did.
   */
  const [asTyped, setAsTyped] = useState<string | null>(null);
  const [floor, setFloor] = useState<number | null>(initial.floor);
  const [ceiling, setCeiling] = useState<number | null>(initial.ceiling);
  const [numResults, setNumResults] = useState(RESULTS_STEP);
  const [resp, setResp] = useState<SearchResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [history, setHistory] = useState<Visit[]>(loadHistory);
  const [cseDraft, setCseDraft] = useState<{ min: number; max: number | null }>({
    min: initial.cse.min,
    max: initial.cse.max,
  });
  const [cseApplied, setCseApplied] = useState<{ min: number; max: number | null }>({
    min: initial.cse.min,
    max: initial.cse.max,
  });
  const [vidDraft, setVidDraft] = useState<{ min: number; max: number | null }>({
    min: initial.vid.min,
    max: initial.vid.max,
  });
  const [vidApplied, setVidApplied] = useState<{ min: number; max: number | null }>({
    min: initial.vid.min,
    max: initial.vid.max,
  });
  const [filmDraft, setFilmDraft] = useState<{ min: number; max: number | null }>({
    min: initial.film.min,
    max: initial.film.max,
  });
  const [paperDraft, setPaperDraft] = useState<{ min: number; max: number | null }>({
    min: initial.paper.min,
    max: initial.paper.max,
  });
  const [paperApplied, setPaperApplied] = useState<{ min: number; max: number | null }>({
    min: initial.paper.min,
    max: initial.paper.max,
  });
  const [filmApplied, setFilmApplied] = useState<{ min: number; max: number | null }>({
    min: initial.film.min,
    max: initial.film.max,
  });
  const [customText, setCustomText] = useState("");
  const [customSaving, setCustomSaving] = useState<string | null>(null);
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  /**
   * The grader's verdicts, keyed by url. Empty until the search finishes and the call returns,
   * and empty for ever if it fails — every hit then sorts as ungraded, which is the same list
   * in a different order rather than a broken page.
   */
  const [grades, setGrades] = useState<Record<string, Verdict>>({});
  const [interpretation, setInterpretation] = useState("");
  const [round2, setRound2] = useState<Record<string, Verdict>>({});
  const [duo, setDuo] = useState<DuoState | null>(null);
  /**
   * What the rail says, and whether it says the panel is still working — **one object, from one
   * function.** These were two independent readings of the same state (`pending` computed at the
   * rail from the status, the note from `nextDuoAction`) and they diverged: past the thirty-minute
   * ceiling polling stopped with an empty note while the last status was still `queued`, so the rail
   * said "the panel is still looking…" for ever.
   */
  const [duoDecision, setDuoDecision] = useState<DuoDecision>({
    action: "poll",
    note: "",
    pending: true,
    approvals: [],
  });
  /**
   * One resubmit per page view, and it is the **courtesy** bound rather than the guard. `duoRetry`
   * refuses server-side unless the document is `failed` with a code §4 marks retryable, which is the
   * bound an impatient reload cannot get past.
   */
  const duoRetried = useRef(false);
  /**
   * The last good state, for the tick whose own read threw. Reading `duo` from the closure would
   * pin whatever it was when the effect ran, which for a thirty-minute loop is the initial `null`.
   */
  const duoRef = useRef<DuoState | null>(null);
  /**
   * What the last round-2 call was for. The order is **in the stamp**, so switching away and back
   * cannot re-buy a round, and a reply that lands after the reader has switched order is dropped
   * by comparing the stamp rather than by cancelling a promise — a cancelled request still landed
   * somewhere, while a stamp mismatch is a fact about what the reader is looking at now.
   *
   * The stamp digests **the items themselves**, not their count. Two different grade sets of the
   * same size would share a count, so a re-grade that changed letters without changing the total
   * would never be re-requested — and the server's `poolHash` could not catch it, because there
   * would be no next call for it to catch.
   */
  const round2Stamp = useRef<string | null>(null);
  /**
   * Failed attempts per stamp, so a failing round cannot retry once per dependency churn.
   *
   * Clearing the stamp on failure is right — a transient deserves another go — but it is only safe
   * while the effect's dependencies are still. They are not: enrichments land one at a time, each
   * re-running the effect, so an unbounded clear would buy a paid call per enrichment. Cheap per
   * call is not the same as bounded.
   */
  const round2Tries = useRef<Map<string, number>>(new Map());
  /**
   * Readings offered for an input that could mean several things, and the input that raised them.
   *
   * Held rather than searched: the picker **blocks**, because a search is a paid Exa call and
   * speculatively running the interpretation the reader is about to reject buys a SERP nobody
   * wanted. Empty for ~96% of inputs, measured over every query the app has run.
   */
  const [picker, setPicker] = useState<Picker | null>(null);
  /**
   * The ambiguity picker, which only appears with the two-column picker switched off.
   *
   * Kept whole rather than adapted: "the setting restores the old path exactly" is a promise that a
   * shared code path would quietly stop keeping. With the setting on, readings are rows in the left
   * column and this is never set.
   */
  const [legacyPicker, setLegacyPicker] = useState<{ input: string; readings: Reading[] } | null>(
    null
  );
  /**
   * The brief the reader chose for the panel, for the search on screen.
   *
   * Sent with the search because the search callable is what writes the duo request, and read again
   * when polling so the panel is asked about the document this brief keys. Null means "whatever the
   * server would have used", which is the input — the behaviour before the picker existed.
   */
  const [brief, setBrief] = useState<string | null>(null);
  /**
   * The panel's catalog as the picker read it, in parallel with the suggestions, and the picks its
   * panel box shows (the same remembered picks as the right panel's "add panel search").
   */
  const [pickerCatalog, setPickerCatalog] = useState<CatalogState | null>(null);
  const catalogToken = useRef(0);
  const pickerPicks = useSeatPicks();
  const { adopt: adoptPickerCatalog } = pickerPicks;
  /**
   * **The one automatic panel ask**, armed only by a picker submission in this page session and
   * taken once when that search completes. Every other way a search starts clears it (`runSearch`,
   * `adoptUrlQuery`), and a reload starts with it empty. The server's one-ask-per-search-per-site is
   * the backstop, not this guard.
   */
  const autoAsk = useRef<{ query: string; brief: string; ask: NonNullable<Extract<PanelDecision, { ask: object }>["ask"]> } | null>(null);
  const [autoArmed, setAutoArmed] = useState(0);
  /** Bumped after the automatic ask so the right panel reads it back; and what that ask was refused. */
  const [seatRefresh, setSeatRefresh] = useState(0);
  const [autoNote, setAutoNote] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  /**
   * What a derivation *would* be for the query on screen. Display only: it is never sent to an
   * engine and never touches the search. Off by default; the setting exists so the derived
   * queries can be looked at before deciding whether they should drive anything.
   */
  const [derivation, setDerivation] = useState<DeriveResponse | null>(null);
  /** The input the last derivation was asked for, so a re-render cannot buy the same one twice. */
  const derivedStamp = useRef<string | null>(null);
  /** Set when the last derivation attempt failed, so "failed" stops looking like "still working". */
  const [deriveFailed, setDeriveFailed] = useState(false);
  /** A request is out. Kept in a ref: it gates a fetch, and re-rendering on it would cause one. */
  const deriveInFlight = useRef(false);
  const [distribution, setDistribution] = useState<Record<string, number>>({});
  const [grading, setGrading] = useState(false);
  /** What has already been graded, so a re-render does not buy the same verdicts twice. */
  const gradedStamp = useRef<string | null>(null);
  /**
   * Lets the first hit of a domain, channel, show, author or venue fetch its backstory before
   * any sibling asks for the same one. Without it six parallel workers all miss a cold cache
   * together and the same station gets described three different ways on one page.
   */
  const backstoryGate = useRef(new KeyGate());
  const [enrichments, setEnrichments] = useState<Record<string, EnrichState>>({});
  const [measures, setMeasures] = useState<Record<string, MeasureState>>({});
  /** Catalogue answers for hits that settled with no length (`estimateLength`), by URL. */
  const [estimates, setEstimates] = useState<Record<string, EstimateState>>({});
  const inputRef = useRef<HTMLInputElement>(null);

  // ---- the four-panel shell: presentation only ------------------------------------------------
  const { theme, toggleTheme } = useTheme();
  /** The shell's main-area handle, refreshed every render, so code outside its render props can open T. */
  const shellMain = useRef<MainInfo | null>(null);
  const onShellMain = useCallback((info: MainInfo) => {
    shellMain.current = info;
  }, []);
  /** T follows its content's height until the reader drags it; then their size stands (bloomwinnow). */
  const tMode = useRef<"auto" | "manual">("auto");
  const onTopHeight = useCallback((px: number) => {
    const m = shellMain.current;
    if (m && tMode.current === "auto" && m.sizes.T > 0 && Math.abs(m.sizes.T - px) > 1) m.setSize("T", px);
  }, []);
  /** T is never shorter than its search row while it is open, whatever B asks for or a drag leaves. */
  const [topRow, setTopRow] = useState(0);
  const minSizes = useMemo(() => ({ T: topRow }), [topRow]);
  /** B likewise: its box is short, and a quarter of the screen for it would be mostly empty. */
  const bMode = useRef<"auto" | "manual">("auto");
  /** The same fact as state, for the map: once B has a size of the reader's, the map fills it. */
  const [bDragged, setBDragged] = useState(false);
  const onBottomHeight = useCallback((px: number) => {
    const m = shellMain.current;
    if (m && bMode.current === "auto" && m.sizes.B > 0 && Math.abs(m.sizes.B - px) > 1) m.setSize("B", px);
  }, []);
  const onUserResize = useCallback((side: Side) => {
    if (side === "T") tMode.current = "manual";
    if (side === "B") {
      bMode.current = "manual";
      setBDragged(true);
    }
  }, []);
  /** The first layout: the search row always; on a desktop the history and the agentic panel too. */
  const initialPanels = useCallback(({ isMobile }: { isMobile: boolean }): Side[] => (isMobile ? ["T"] : user?.uid !== GUEST ? ["L", "T", "R"] : history.length ? ["L", "T"] : ["T"]), [user?.uid, history.length]);
  /**
   * B holds the domain map. On a domain page with something to draw (a corpus or a listing) it opens
   * by itself on a desktop, once per domain, when the record arrives — after the first layout, which
   * cannot know the record. On the ordinary page, and on a phone, it stays closed until asked for.
   */
  const mapWorthOpening = !!domainView && domainRec?.domain === domainView && !!(domainRec.corpus || domainRec.listing || domainRec.archive);
  const bOpenedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!mapWorthOpening || !domainView || bOpenedFor.current === domainView) return;
    const m = shellMain.current;
    if (!m || m.isMobile) return;
    bOpenedFor.current = domainView;
    m.open("B");
  }, [mapWorthOpening, domainView]);
  /**
   * Focus the search box, opening T first when it is closed. T renders nothing while closed, so the
   * focus is carried by `focusSearch` and taken by the box's ref the moment it mounts.
   */
  const focusSearch = useRef<null | "select" | "end">(null);
  const searchBoxRef = useCallback((el: HTMLInputElement | null) => {
    inputRef.current = el;
    if (el && focusSearch.current) {
      const how = focusSearch.current;
      focusSearch.current = null;
      el.focus();
      if (how === "select") el.select();
      else el.setSelectionRange(el.value.length, el.value.length);
    }
  }, []);
  const openSearch = useCallback((how: "select" | "end") => {
    if (inputRef.current) {
      inputRef.current.focus();
      if (how === "select") inputRef.current.select();
      return;
    }
    tMode.current = "auto";
    focusSearch.current = how;
    shellMain.current?.open("T");
  }, []);
  const pipelineRun = useRef(0);
  // Streaming means `resp` arrives several times for one search. The pipeline has to extend
  // across chunks rather than restart, or every chunk would throw away the measurements and
  // summaries the previous one had already paid for.
  const processed = useRef(new Set<string>());
  // Podcast episode calls are paced against the mini's cadence, so they share one chain across
  // every chunk rather than one lane per chunk.
  const podcastChain = useRef<Promise<void>>(Promise.resolve());
  /**
   * The request currently in flight, by value. This is a guard of last resort: the effect's
   * dependencies should already make a duplicate impossible. It is cleared when the request
   * ends, so it can never do what its first version did — block the only search there was.
   */
  const liveKey = useRef<string | null>(null);
  /**
   * The request whose results are on screen: set when a search that put results there finishes, and
   * never by a cancelled or failed run, so the results shown are known to answer it. `liveKey` cannot
   * say this — it is cleared when its search ends.
   */
  const shownKey = useRef<string | null>(null);
  /**
   * The stored search a history click asked to reopen, for the query it was set with.
   *
   * **A ref read at send time, not part of the request.** In `requestBody` it would be in the request
   * key, so dropping it after use would change the key and buy the search the replay just avoided;
   * left in, every later change on the page (more results, a range, a setting) would be answered with
   * the stored search instead. Taken once by the search effect, and only for its own query; every
   * other way a search starts clears it.
   */
  const replayRef = useRef<{ key: string; query: string } | null>(null);
  /**
   * The search this tab showed before it was set aside, read once at load (`tabSearch.ts`). A
   * reopened tab's first search asks for it stored, if it is exactly this request; any later search,
   * and any first search that differs, runs as before. `tabReplayTaken` makes it the first search's only.
   */
  const [tabSaved] = useState(() => readTabSearch());
  const tabReplayTaken = useRef(false);
  /**
   * Bumped by "run again", the one way to ask for the same request twice: the effect runs on a
   * changed request key, and a fresh run of the words on screen changes nothing else in it.
   */
  const [rerun, setRerun] = useState(0);
  const podcastCount = useRef(0);
  /**
   * The length estimates' bookkeeping, per search: hits already considered, podcasts past
   * `PODCAST_PER_SEARCH` (which ask at once — no episode call will give them a duration), Apple's
   * single-file chain, and the ordinary pool's queue and workers in flight.
   */
  const estAsked = useRef(new Set<string>());
  const cappedPodcasts = useRef(new Set<string>());
  const appleChain = useRef<Promise<void>>(Promise.resolve());
  const estQueue = useRef<SearchResultItem[]>([]);
  const estActive = useRef(0);
  // Mirrors floor/ceiling synchronously: a keyboard step changes and commits in one
  // handler, before setState has flushed, so the URL write cannot read component state.
  const rangeRef = useRef<{ floor: number | null; ceiling: number | null }>({
    floor: initial.floor,
    ceiling: initial.ceiling,
  });
  const snappedInitialRange = useRef(false);
  // The rank slider updates live while dragging but must only re-search on commit, so the
  // draft window and the applied one are separate; the ref carries the value into the
  // same handler that commits it.
  const cseRef = useRef<CseUrl>({ ...initial.cse, enabled: DEFAULT_SETTINGS.cse.enabled });

  useEffect(() => {
    // Wait for any `#token=` sign-in to settle first, so the sign-in screen never
    // flashes for the automated harness.
    let active = true;
    let unsub = () => {};
    void (customTokenSignIn ?? Promise.resolve()).catch(() => {}).then(() => {
      if (active)
        unsub = onAuthStateChanged(auth, (u) => {
          // Signing in gets the page anew, because the prompt box was told that it holds nobody's own things.
          if (u) takeGuestKeys(u.uid);
          if (u && signedOut.current) return location.reload();
          signedOut.current = !u;
          startPromptBox(!!u || !showsExample(), !!u);
          // Firebase emits a fresh User object on every token refresh. Replacing state with an
          // equal-but-new object is what re-ran the search effect and doubled every query.
          //
          // `undefined` is "still resolving", and never "signed out": that is `guest`.
          const next = u ? { uid: u.uid, email: u.email } : guest;
          setUser((prev) => (prev?.uid === next.uid ? prev : next));
        });
    });
    return () => {
      active = false;
      unsub();
    };
  }, []);

  /**
   * The rail from the account, once signed in. This browser's copy is already on screen (the
   * `history` state starts from it), so the account's list replaces it when it lands and becomes the
   * new copy. The first time a browser gets here it uploads what it had first, with its dates, so a
   * history kept only on this machine is not lost to the switch. A failure leaves the local rail.
   */
  useEffect(() => {
    if (!user || user.uid === GUEST) return;
    let gone = false;
    const since = Date.now();
    void (async () => {
      try {
        let uploaded = false;
        try {
          uploaded = localStorage.getItem(HISTORY_UPLOADED_KEY) === "1";
        } catch {
          // unreadable storage: upload again, which the server's merge rule makes harmless
        }
        if (!uploaded) {
          const local = loadHistory();
          if (local.length) await historyFn({ op: "save", entries: local });
          try {
            localStorage.setItem(HISTORY_UPLOADED_KEY, "1");
          } catch {
            // as above
          }
        }
        const { data } = await historyFn({ op: "list" });
        if (gone) return;
        const server = parseVisits(data.visits ?? [], HISTORY_MAX);
        setHistory((shown) => {
          const next = adoptServerList(server, shown, since, HISTORY_MAX);
          storeHistory(next);
          return next;
        });
      } catch (e) {
        console.warn("history: the account's list could not be read; showing this browser's", e);
      }
    })();
    return () => {
      gone = true;
    };
    // The uid, not the User: a token refresh hands over a new object for the same account.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);

  useEffect(() => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  }, [settings]);

  // PrintFriendly names its PDF "<hostname>-<document title>", so the query is the filename.
  useEffect(() => {
    document.title = query || TITLE;
  }, [query]);

  // A ?cse=1 link turns the mode on regardless of what the last session left in settings.
  useEffect(() => {
    if (initial.cse.enabled && !settings.cse.enabled) {
      setSettings((prev) => ({ ...prev, cse: { enabled: true } }));
    }
    // Only ever on first load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    rangeRef.current = { floor, ceiling };
  }, [floor, ceiling]);

  useEffect(() => {
    cseRef.current = { enabled: settings.cse.enabled, ...cseApplied };
  }, [settings.cse.enabled, cseApplied]);

  /**
   * Adopt the URL's query once, at mount, through the same derivation `submit` uses.
   *
   * A ref rather than an empty dependency list doing double duty: this must run exactly once even
   * under StrictMode's double-invoke, and a second run would re-search the same words.
   */
  const adoptedUrl = useRef(false);
  /**
   * The latest `adoptUrlQuery`, so the two effects below can call it without depending on it.
   *
   * It is rebuilt every render — it closes over the language and cross-script settings — and the
   * popstate listener must not be torn down and re-added that often. A ref refreshed after each
   * commit gives both effects the current settings with a stable identity, which is the thing the
   * dependency rule is actually asking for.
   */
  const adoptRef = useRef(adoptUrlQuery);
  useEffect(() => {
    adoptRef.current = adoptUrlQuery;
  });
  useEffect(() => {
    if (adoptedUrl.current) return;
    adoptedUrl.current = true;
    void adoptRef.current(initial.q);
  }, [initial.q]);

  useEffect(() => {
    const onPop = () => {
      setDomainView(domainFromPath(location.pathname));
      setDomainQuery(new URLSearchParams(location.search).get("dq") ?? "");
      setDomainQueryScope(scopeFromSearch(location.search));
      setDomainScope(scopeFromSearch(location.search));
      const u = readUrl();
      // The box is set inside `adoptUrlQuery`, so it is not set again here: one place that owns it.
      void adoptRef.current(u.q);
      setFloor(u.floor);
      setCeiling(u.ceiling);
      setCseDraft({ min: u.cse.min, max: u.cse.max });
      setCseApplied({ min: u.cse.min, max: u.cse.max });
      setSettings((prev) => ({ ...prev, cse: { enabled: u.cse.enabled } }));
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && document.activeElement !== inputRef.current) {
        e.preventDefault();
        openSearch("select");
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [openSearch]);

  const [lane, setLane] = useState<Lane | null>(null);
  const [showKeys, setShowKeys] = useState(false);
  useEffect(() => {
    if (!user) return;
    let gone = false;
    void whichLane(user.uid).then((l) => {
      if (gone) return;
      // With the lane, in one go: ticking a source afterwards would be another search.
      if (l === "visitor" && !localStorage.getItem(VISITORS_SOURCES_KEY)) {
        localStorage.setItem(VISITORS_SOURCES_KEY, "1");
        setSettings((s) => ({ ...s, sources: [...new Set([...s.sources, ...VISITORS_SOURCES])] }));
      }
      setLane(l);
    });
    return () => {
      gone = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid]);
  const visiting = lane === "visitor";
  const visitingRef = useRef(visiting);
  visitingRef.current = visiting;
  /** Why these results have no grades, for a visitor. */
  const [gradeNote, setGradeNote] = useState<string | null>(null);

  const refreshUsage = useCallback(() => {
    usageFn().then((r) => setUsage(r.data)).catch(() => {});
  }, []);

  useEffect(() => {
    if (!user) return;
    refreshUsage();
  }, [user, refreshUsage]);

  // Every count now comes from the set index, for the set actually chosen. It used to come
  // from `usage.cse.count`, which was the legacy 496-domain corpus whatever set was selected —
  // so choosing the 871-domain Webby list still showed "#1-496" and windowed to 496.
  const setsFor = (modality: string) =>
    (usage?.cseSets ?? []).filter((x) => x.modality === modality);
  const countOf = (modality: "web" | "video" | "film" | "paper") =>
    setsFor(modality).find((x) => x.id === settings.cseSets[modality])?.count ?? 0;
  const corpusCount = countOf("web");
  const cseNotches = useMemo(
    () => Array.from({ length: corpusCount }, (_, i) => i + 1),
    [corpusCount]
  );
  const cseOn = settings.cse.enabled;
  /**
   * What a curated search leaves out. Books, podcasts and TV news have no list at all; a
   * modality set to "none" has chosen not to use one, which in this mode is off rather than
   * unwindowed. Computed from the settings rather than read off the response, because the
   * controls have to say this before a search runs.
   */
  const skippedSources = useMemo(
    () => (cseOn ? curatedPlan(settings.sources, settings.cseSets).skipped : []),
    [cseOn, settings.sources, settings.cseSets]
  );
  // A window kept from another set, or written into a link by hand, can run past the end of
  // this one. Clamping is what "#1-871" rather than "#1-496" depends on.
  const clampMax = (max: number | null, count: number) => Math.min(max ?? count, count) || count;
  const cseAppliedMax = clampMax(cseApplied.max, corpusCount);
  const channelCount = countOf("video");
  const channelNotches = useMemo(
    () => Array.from({ length: channelCount }, (_, i) => i + 1),
    [channelCount]
  );
  const vidAppliedMax = clampMax(vidApplied.max, channelCount);
  const filmCount = countOf("film");
  const filmNotches = useMemo(
    () => Array.from({ length: filmCount }, (_, i) => i + 1),
    [filmCount]
  );
  const filmAppliedMax = clampMax(filmApplied.max, filmCount);
  const paperCount = countOf("paper");
  const paperNotches = useMemo(
    () => Array.from({ length: paperCount }, (_, i) => i + 1),
    [paperCount]
  );
  const paperAppliedMax = clampMax(paperApplied.max, paperCount);
  // Read at write time rather than passed down through every handler, exactly as `cseRef` is.
  const windowsRef = useRef<CseWindows>({});
  windowsRef.current = { vid: vidApplied, film: filmApplied, paper: paperApplied };

  // ---- search ----
  /**
   * The request, rebuilt every render but compared by value. The effect below depends on this
   * string and nothing else that can change identity without changing meaning: a settings
   * object rebuilt with the same contents, or a fresh User from a token refresh, used to re-run
   * the effect, and its cleanup cancelled the stream that was already running. With the
   * in-flight guard added afterwards that left no search running at all and the page on
   * "searching…" for ever.
   */
  const requestBody: SearchRequest = {
    query,
    // Outside `params` on the server, deliberately: two different questions that derive alike
    // share one cache entry, and that is the point rather than an accident.
    ...(asTyped ? { asTyped } : {}),
    /**
     * **In the key on purpose**, unlike on the server where it is kept out of `params`.
     *
     * The SERP does not depend on it, so the server serves the same cached results — but the duo
     * request does, and `duoDocId` keys on this string. Leaving it out of the key would mean that
     * searching the same words a second time with a different brief silently never asked the panel
     * the second question: same key, effect does not re-run, no dispatch. The cost of including it
     * is a cache-served search; the cost of omitting it is a panel run that never happens.
     */
    ...(brief ? { brief } : {}),
    numResults,
    type: settings.type,
    category: settings.category || undefined,
    // No `sources`: the backend searches every source that has a key. The checkboxes
    // filter what is displayed, so toggling one must never cost a paid fetch. The Internet Archive
    // is the one that is asked only when ticked, and it is free: the server adds its hits to the
    // search already stored and re-asks nothing else.
    ...(settings.sources.includes("archive") && !cseOn ? { archive: true } : {}),
    ...(cseOn
      ? {
          cse: { min: cseApplied.min, max: cseAppliedMax },
          cseSets: settings.cseSets,
          ...(channelCount > 0 ? { cseVideo: { min: vidApplied.min, max: vidAppliedMax } } : {}),
          ...(filmCount > 0 ? { cseFilm: { min: filmApplied.min, max: filmAppliedMax } } : {}),
          ...(paperCount > 0 ? { csePaper: { min: paperApplied.min, max: paperAppliedMax } } : {}),
        }
      : {}),
    books: settings.books,
    videoEngines: settings.videoEngines,
    tv: settings.tv,
    // Search needs it too: a caption track in a language this query could not have been asked
    // in is word-salad, whatever terms it happens to contain.
    language: settings.language,
  };
  const requestKey = JSON.stringify(requestBody) + (rerun ? `#${rerun}` : "");
  const bodyRef = useRef(requestBody);
  bodyRef.current = requestBody;

  /**
   * Whether the corpus size is known, which only cse mode waits for. As a dependency in its own
   * right `corpusCount` went 0 → 496 when `usage()` returned, about 600 ms after the first
   * search, re-running the effect and starting a second identical request — while the first ran
   * on to completion because the server was never told. As a boolean it changes once, and only
   * in the mode that cares; with cse off it is true from the start and cannot churn.
   */
  // Ready means the set index has arrived, not that any particular set is non-empty. Gating on
  // a count meant that choosing "web: none" — now a legal choice — would hold the search for
  // ever with nothing on screen to say why.
  const corpusReady = !cseOn || usage !== null;

  /**
   * The automatic panel ask, when the search the picker sent completes.
   *
   * Taken only when the results on screen are known to answer the request the picker sent
   * (`shownKey`, set when a search that showed results finishes). On the render right after a
   * submission, `shownKey` still names the previous search, so this waits; a failed or cancelled run
   * never sets it, so an error cannot leave the previous results to be asked about. A submission
   * that changes nothing in the request (the same words and brief again) re-runs no search, and the
   * results on screen are that search's, so the ask goes at once.
   */
  useEffect(() => {
    const a = autoAsk.current;
    if (!a || loading || !resp?.key || resp.complete === false) return;
    if (shownKey.current !== requestKey || a.query !== query || a.brief !== brief) return;
    autoAsk.current = null;
    const key = resp.key;
    shellMain.current?.open("R");
    void (async () => {
      try {
        const { data } = await seatAskFn({ key, sites: a.ask.sites, brief: a.ask.brief, choices: a.ask.choices, searchTools: a.ask.searchTools, noTemporary: a.ask.noTemporary, routes: a.ask.routes });
        if (data.status === "off") setAutoNote("Panel search is not switched on yet, so the panel was not asked.");
        else if (data.refused.length) setAutoNote(data.refused.map((r) => `${r.site}: ${r.reason}`).join("; "));
      } catch (e) {
        setAutoNote(`The panel could not be asked: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        setSeatRefresh((n) => n + 1);
      }
    })();
  }, [resp, loading, requestKey, query, brief, autoArmed]);

  /**
   * The history entry for the search on screen learns which stored search it showed, so a revisit
   * from any device can reopen it instead of buying it again.
   *
   * Gated exactly as the automatic ask above is, on `shownKey`: right after a new search starts,
   * `resp` is still the previous search's, and attaching its key to the new entry would make a
   * revisit open the wrong answer. The entry was saved when the search started; this saves it again
   * with the same `at` and the key, and the server merges the two in whichever order they land.
   */
  /** The search on screen, remembered by this tab for when it is reopened (`tabSearch.ts`). */
  useEffect(() => {
    if (loading || !resp?.key || resp.complete === false || shownKey.current !== requestKey) return;
    writeTabSearch({ body: JSON.stringify(bodyRef.current), key: resp.key });
  }, [resp?.key, resp?.complete, loading, requestKey]);

  useEffect(() => {
    if (loading || !resp?.key || resp.complete === false || shownKey.current !== requestKey) return;
    const change = withKey(history, asTyped ?? query, resp.key);
    if (!change) return;
    setHistory(change.list);
    storeHistory(change.list);
    saveVisits([change.entry]);
  }, [resp, loading, requestKey, query, asTyped, history]);

  useEffect(() => {
    if (!user || !lane || !query || !corpusReady) return;
    let cancelled = false;
    // A re-run must tell the server, or the abandoned search runs to completion and bills for
    // every source twice. The framework hands the handler this signal as `stream.signal`.
    const abort = new AbortController();
    setError(null);
    if (liveKey.current === requestKey) return;
    liveKey.current = requestKey;
    // The page's own events since "go" ride with the request and are filed in the same write.
    // A history click's stored search rides once, and only with the query it was chosen for.
    const replay = replayRef.current;
    replayRef.current = null;
    // A reopened tab's first search: the stored answer it showed, when this is the same request.
    const fromTab = tabReplayTaken.current ? null : tabReplayKey(tabSaved, JSON.stringify(bodyRef.current));
    tabReplayTaken.current = true;
    const body: SearchRequest = {
      ...bodyRef.current,
      ...(replay && replay.query === bodyRef.current.query ? { replay: replay.key } : fromTab ? { replay: fromTab } : {}),
      trace: { events: traceLog.take() },
    };
    setLoading(true);

    const markIncomplete = () =>
      setResp((prev) =>
        prev
          ? {
              ...prev,
              complete: true,
              sourceStatus: Object.fromEntries([
                ...Object.entries(prev.sourceStatus ?? {}),
                ...(prev.pending ?? []).map((s) => [s, "incomplete"] as const),
              ]),
              pending: [],
            }
          : prev
      );

    void (async () => {
      // Whether anything has been painted. Once it has, a broken stream must never trigger the
      // single-response path: that re-runs the whole search, pays for every source twice and
      // replaces a part-drawn page with a spinner. Falling back is only for a stream that never
      // produced anything.
      let painted = false;
      // Whether this run put results on screen; only then are they this request's (`shownKey`).
      let answered = false;
      const show = (r: SearchResponse) => {
        answered = true;
        setResp(r);
      };
      try {
        const res = await searchStreamFn.stream(body, { signal: abort.signal });
        // Attached now, not after the loop. If the stream throws mid-iteration the loop exits
        // and `res.data` is never awaited, and an unowned rejected promise is precisely the
        // "Uncaught (in promise) FirebaseError" the console reported.
        const settled = res.data.then(
          (d) => ({ ok: true as const, d }),
          (e) => ({ ok: false as const, e })
        );
        let sawComplete = false;
        let chunks = 0;
        for await (const chunk of res.stream) {
          chunks++;
          if (cancelled) return;
          painted = true;
          sawComplete = chunk.complete === true;
          show(chunk);
          setLoading(false);
        }
        console.info(
          `search stream ended: ${chunks} chunk(s), complete=${sawComplete}, painted=${painted}`
        );
        if (!painted) {
          // No chunks. The same request's final value is already on its way, so wait for that
          // before considering a new one: `searchFn(body)` is a second HTTP request and a
          // second full server-side search, which is how one cse-mode search became two
          // sequential 22-second invocations. Only a stream that produced nothing *and* whose
          // own result failed is worth re-running.
          console.warn(`stream delivered no chunks; using this request's final result`);
          const first = await settled;
          if (cancelled) return;
          if (first.ok) {
            show(first.d);
            if (!first.d.cached) refreshUsage();
            return;
          }
          console.warn("that result failed too; falling back to one response", first.e);
          const r = await searchFn(body);
          if (cancelled) return;
          show(r.data);
          if (!r.data.cached) refreshUsage();
          return;
        }
        const outcome = await settled;
        if (cancelled) return;
        if (outcome.ok) {
          show(outcome.d);
          if (!outcome.d.cached) refreshUsage();
          return;
        }
        if (!painted) throw outcome.e;
        // The stream stopped without saying it was done. Whatever never reported is named as
        // incomplete rather than left on "pending…" for good.
        if (!sawComplete) markIncomplete();
        refreshUsage();
      } catch (e) {
        if (cancelled) return;
        if (painted) {
          console.warn("search stream ended early; keeping what arrived", e);
          markIncomplete();
          refreshUsage();
          return;
        }
        console.warn("search stream failed before any results; using one response", e);
        try {
          const r = await searchFn(body);
          if (cancelled) return;
          show(r.data);
          if (!r.data.cached) refreshUsage();
        } catch (e2) {
          if (!cancelled) setError(e2 instanceof Error ? e2.message : String(e2));
        }
      } finally {
        if (liveKey.current === requestKey) liveKey.current = null;
        if (!cancelled && answered) shownKey.current = requestKey;
        if (!cancelled) setLoading(false);
      }
    })();

    return () => {
      cancelled = true;
      // Closes the SSE connection, so the handler's signal fires and it stops spending.
      abort.abort();
    };
    // Deliberately narrow: the request's own value, who is asking, and whether cse has what it
    // needs. Nothing here can change without the request itself changing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.uid, lane, requestKey, corpusReady, query, refreshUsage]);

  /**
   * A replay lives for one commit. Declared after the search effect, so it runs after it: the search
   * has taken the replay by now if this commit started one, and if it did not — the history click
   * was the search already on screen, so the request did not change — a replay left armed would
   * answer the next change to this query ("more results", a range) with the stored page instead.
   */
  useEffect(() => {
    replayRef.current = null;
  });

  // ---- per-result pipeline. Measure (when the source ships no text), then enrich. Work is
  // enqueued per streamed chunk and never repeated: `processed` is the memory that makes a
  // chunk an addition rather than a restart.
  const searchKey = `${query}|${numResults}|${cseOn}|${cseApplied.min}|${cseAppliedMax}`;
  useEffect(() => {
    pipelineRun.current++;
    processed.current = new Set();
    podcastChain.current = Promise.resolve();
    podcastCount.current = 0;
    estAsked.current = new Set();
    cappedPodcasts.current = new Set();
    appleChain.current = Promise.resolve();
    estQueue.current = [];
    backstoryGate.current = new KeyGate();
    setEnrichments({});
    setMeasures({});
    setEstimates({});
    setGrades({});
    setInterpretation("");
    setDistribution({});
    setDerivation(null);
    // The stamp moves with the value it guards. Leaving it set here was what stranded the
    // surface: a repeat of a query this session had already derived cleared the derivation,
    // returned early on the stamp, and never fetched again — the line gone for good with the
    // setting still on. A repeat costs nothing anyway; the derivation is cached server-side.
    derivedStamp.current = null;
    deriveInFlight.current = false;
    setDeriveFailed(false);
    setRound2({});
    setDuo(null);
    duoRef.current = null;
    setDuoDecision({ action: "poll", note: "", pending: true, approvals: [] });
    duoRetried.current = false;
    duoTraced.current = null;
    round2Tries.current.clear();
    // A new search starts on page 1. Without this a reader who had paged to 4 would land on
    // page 4 of the next search, which is a page they never chose for this list.
    setPage(0);
  }, [searchKey]);

  /**
   * Grade the finished list, once.
   *
   * Once, and at the end, because a grade is a judgement about a list: the same page is the
   * best of five results and the ninth-best of fifty, and grading each chunk as it arrived
   * would ask the question of a list that does not exist yet. The language is in the stamp
   * because the rationales are written in it, so switching language regrades rather than
   * leaving German verdicts under an English request.
   */
  /**
   * Stage events for the trace panel: what the entry already held, plus each stage this page runs
   * (grade, round 2), added as its call returns so the panel need not wait for a reload. Reset with
   * every response, because a new response is a new account of the search.
   */
  const [traceStages, setTraceStages] = useState<TraceEvent[]>([]);
  /** What the page observes before a search, handed to the search call (`traceLog.ts`). */
  const traceLog = useRef(createTraceLog()).current;
  /**
   * What the page observes after a search — the measurement pass, the summaries, the duo panel's
   * status — buffered apart from `traceLog`, because these must never ride in a later search
   * request, and flushed to `traceAppend` once the search's entry exists (a complete response with
   * a key). The panel shows them as they are flushed.
   */
  const postLog = useRef(createTraceLog()).current;
  const traceKey = useRef<string | null>(null);
  traceKey.current = resp && resp.complete !== false && resp.key ? resp.key : null;
  const flushTrace = useCallback(() => {
    const key = traceKey.current;
    if (!key) return;
    const events = postLog.take();
    if (events.length === 0) return;
    setTraceStages((x) => [...x, ...events]);
    // At most 100 a call, as the server requires, each batch with its own id. A dropped response is
    // retried once with the same id, which the server records, so the retry cannot double anything.
    for (let i = 0; i < events.length; i += 100) {
      const batch = { key, batchId: crypto.randomUUID(), events: events.slice(i, i + 100) };
      traceAppendFn(batch)
        .catch(() => new Promise((res) => setTimeout(res, 2000)).then(() => traceAppendFn(batch)))
        .catch((e) => console.warn("trace append failed", e));
    }
  }, [postLog]);
  useEffect(() => {
    if (resp?.key && resp.complete !== false) flushTrace();
  }, [resp?.key, resp?.complete, flushTrace]);
  /** A new "go" for both logs: what the previous search observed belongs to it, not to this one. */
  const goTrace = () => {
    traceLog.go();
    postLog.go();
  };
  /** The duo status last recorded, so only a change is an event. */
  const duoTraced = useRef<string | null>(null);
  /** When the picker opened, so the choice's event can say how long the reader took. */
  const pickerOpenedAt = useRef<number | null>(null);
  useEffect(() => {
    setTraceStages(resp?.traceStages ?? []);
  }, [resp?.key, resp?.traceStages]);

  useEffect(() => {
    const key = resp?.key;
    if (!key || resp?.complete === false || (resp?.results.length ?? 0) === 0) return;
    // The Archive's hits can join a search already graded, under the same key.
    const stamp = `${key}|${settings.language}|${resp?.counts?.archive ?? 0}`;
    if (gradedStamp.current === stamp) return;
    gradedStamp.current = stamp;
    setGrading(true);
    setGradeNote(null);
    gradeFn({ key, language: settings.language })
      .then(({ data }) => {
        if (data.traceEvent) setTraceStages((x) => [...x, data.traceEvent!]);
        setGrades(data.grades ?? {});
        setInterpretation(data.interpretation ?? "");
        setDistribution(data.distribution ?? {});
      })
      // A grading failure costs the order, not the results: the list they asked for is on the screen
      // either way. Free AI has its daily end, though, and that is said.
      .catch((e) => {
        console.warn("grade failed", e);
        if (visitingRef.current) setGradeNote(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setGrading(false));
  }, [resp, settings.language]);

  /**
   * Ask what a derivation would be for this query. **Transparency only.**
   *
   * Nothing here reaches an engine: the reply is displayed beside the list and the list was
   * retrieved from the query as typed, exactly as it would have been with the setting off. It
   * runs on the submitted query rather than the box, so typing costs nothing, and it is stamped
   * per (query, language) so a re-render cannot buy the same derivation twice. An index-shaped
   * query is answered by measurement alone and costs nothing at all.
   */
  useEffect(() => {
    if (!settings.showDerivations || !shouldDerive(asTyped ?? query)) {
      setDerivation(null);
      return;
    }
    // **The subject is what the searcher wrote, not what we ran.** With a derived search `query`
    // IS a derivation, and deriving it again would buy a derivation of a derivation — a second
    // call, and an answer about the wrong string. `submit` has already set the real one and the
    // stamp below matches it, so this effect finds nothing to do.
    const subject = asTyped ?? query;
    const stamp = `${subject}|${settings.language}|${settings.crossScript}`;
    const fetchIt = shouldFetchDerivation({
      stamp,
      lastStamp: derivedStamp.current,
      held: derivation,
      failed: deriveFailed,
      inFlight: deriveInFlight.current,
    });
    if (!fetchIt) return;
    derivedStamp.current = stamp;
    deriveInFlight.current = true;
    deriveFn({ input: subject, language: settings.language, crossScript: settings.crossScript })
      .then(({ data }) => {
        setDerivation(data);
        setDeriveFailed(false);
        if (data.costDollars > 0) refreshUsage();
      })
      .catch((e) => {
        // **A failure that says so.** This used to clear the stamp and log to the console, which
        // rendered exactly like a request still in flight and like the setting being off. The
        // results are unaffected either way — that part was always true — but "nothing appeared"
        // was not a thing the reader could interpret.
        setDeriveFailed(true);
        console.warn("derive failed", e);
      })
      .finally(() => {
        deriveInFlight.current = false;
      });
    // **`derivation` and `deriveFailed` are dependencies, and leaving them out stranded the
    // surface.** Both are read above, by `shouldFetchDerivation`, and both are cleared from OUTSIDE
    // this effect: the `searchKey` reset sets `setDerivation(null)` and `derivedStamp.current = null`
    // together, exactly so a refetch can happen. But `searchKey` is
    // `query|numResults|cseOn|cse.min|cse.max`, and this effect depends on none of the last four —
    // so changing the result count or a cse window cleared the derivation and then did not re-run
    // the only thing that would fetch it again. `shouldFetchDerivation` would have said yes; nobody
    // asked it. The footer then read "derivation: working…" for ever, with no request in flight.
    //
    // `oxlint` had been naming this line for weeks as a missing-dependency WARNING. It was right.
  }, [
    query,
    asTyped,
    settings.showDerivations,
    settings.crossScript,
    settings.language,
    derivation,
    deriveFailed,
    refreshUsage,
  ]);

  /**
   * The second round, once and only for the order that reads it.
   *
   * **The gate is `shouldRunRound2`, and it is a gate rather than a filter on the result.** Round 2
   * is a paid call producing a grouping `relevance` and `longest` never consult — neither
   * comparator carries a grade term — so they must not reach it, not reach it and discard.
   *
   * `measured` is *nothing still in flight*, not *everything succeeded*: a failed measurement is
   * settled, and requiring success would let one permanently failing source block the round for
   * ever on that search with no sign anything was withheld. `gradedCount` is the whole graded set
   * and never the slider's view, so dragging a control cannot buy a round.
   *
   * The reply is applied only if the stamp still matches, so a round that lands after the reader
   * switched order is dropped rather than rendered under an order that did not ask for it.
   */
  useEffect(() => {
    const key = resp?.key;
    const graded = Object.keys(grades).length;
    // Lengths settle twice: the measure pass, and enrichment, which can change a word count and so
    // a candidate's minutes. Both must be still before the pool is chosen, or the selection's
    // boundary ordering shifts under it and the same search buys a second round.
    const pending =
      Object.values(measures).some((m) => m.status === "pending") ||
      Object.values(enrichments).some((e) => e.status === "pending");
    // One guard, not two. An outer `resp?.complete === false` alongside `complete:` in the gate
    // narrowed the type so the gate's own check could never be false — a duplicated condition that
    // silently disables the copy inside the thing whose job it is.
    if (
      !key ||
      !shouldRunRound2({
        order: settings.order,
        complete: resp?.complete !== false,
        measured: !pending,
        gradedCount: graded,
        minGraded: ROUND2_MIN_GRADED,
      })
    ) {
      return;
    }
    const items = (resp?.results ?? [])
      .filter((r) => grades[r.url])
      .map((r) => ({
        url: r.url,
        grade: grades[r.url].grade,
        // `null`, not zero: an unmeasured item is not the shortest thing in the pool.
        minutes: effectiveMinutes(r, enrichments[r.url], measures[r.url], settings.wpm),
      }));
    // Digest of what is actually sent, so any change of grade or length is a new question and no
    // change is a repeat. A count would collide across different grade sets of the same size.
    const digest = items.map((i) => `${i.url}:${i.grade}:${i.minutes ?? "?"}`).join("|");
    const stamp = `${key}|${settings.language}|${settings.order}|${digest}`;
    if (round2Stamp.current === stamp) return;
    // Two attempts, then stop: a third identical request to a model that has failed twice is
    // spending money to learn the same thing.
    if ((round2Tries.current.get(stamp) ?? 0) >= 2) return;
    round2Stamp.current = stamp;
    round2Fn({ key, language: settings.language, items })
      .then(({ data }) => {
        if (round2Stamp.current !== stamp) return;
        if (data.traceEvent) setTraceStages((x) => [...x, data.traceEvent!]);
        setRound2(data.grades ?? {});
      })
      .catch((e) => {
        // A failed second round costs the finer ordering, not the page: every hit keeps its
        // round-1 grade and the groups degrade to what shipped before this existed.
        round2Tries.current.set(stamp, (round2Tries.current.get(stamp) ?? 0) + 1);
        round2Stamp.current = null;
        console.warn("round2 failed", e);
      });
  }, [resp, grades, measures, enrichments, settings.order, settings.language, settings.wpm]);

  /**
   * Poll the duo document while this search is on screen.
   *
   * A run is about five minutes and the runner works serially, so the cadence is half a minute and
   * the ceiling thirty. Every decision about what to do next is `nextDuoAction`, which is a pure
   * function over the document — the expensive one being `deferred`, where §3 of the contract is
   * explicit that resubmitting starts a second task and pays twice for work already in flight.
   *
   * The query sent is the **natural-language input**, matching what the search callable keyed the
   * document on: `asTyped` when derivation replaced the query, the query itself when it did not.
   */
  useEffect(() => {
    if (!resp || !query) return;
    // **The brief the reader picked, when they picked one.** The search callable keyed the duo
    // document on exactly this string, so polling anything else asks about a document nobody wrote.
    const subject = brief ?? asTyped ?? query;
    if (!subject.trim()) return;
    let live = true;
    const startedAt = Date.now();

    const tick = async () => {
      if (!live) return;
      let state: DuoState | null = null;
      try {
        const { data } = await duoStatusFn({ query: subject, language: settings.language });
        state = {
          schemaVersion: data.schemaVersion ?? 1,
          // Cast at the edge, once: the wire type is loose because a future outcome must not make
          // the whole response unreadable, and `seatLine` only counts `answered`.
          members: (data.members ?? []) as DuoState["members"],
          needsHuman: data.needsHuman === true,
          deferredMembers: (data.deferredMembers ?? []) as DuoState["deferredMembers"],
          status: data.status ?? "unknown",
          links: data.links ?? [],
          unattributed: data.unattributed ?? 0,
          attributed: data.attributed ?? [],
          costKind: data.costKind ?? "unknown",
          costClass: data.costClass ?? "unknown",
          template: data.template ?? null,
          errorCode: data.errorCode ?? null,
          retryable: data.retryable === true,
          resumable: data.resumable === true,
        };
      } catch (e) {
        // A failed read is not a failed run. Keep the last good state and try again next tick;
        // the ceiling below is what stops this, not an error count.
        console.warn("duoStatus failed", e);
      }
      if (!live) return;
      if (state) {
        duoRef.current = state;
        setDuo(state);
        // A step the trace has not seen is one event, flushed now: there are only a handful. The
        // step is the status *with* what the document says about it — its error code and its
        // members' outcomes — because "queued → failed" without `respond-failed` said less than
        // the document knew. The rail keeps its neutral sentence; this is the diagnostic surface.
        const code = state.errorCode ? traceToken(state.errorCode) : null;
        const members = memberTally(state.members);
        const step = `${state.status}|${code ?? ""}|${members}`;
        if (step !== duoTraced.current) {
          duoTraced.current = step;
          // The server takes an outcome as a short lowercase token; the runner's status is folded to one.
          postLog.record(
            { stage: "duo.status", outcome: traceToken(state.status), ...(code ? { status: code } : {}), ...(members ? { reason: members } : {}) },
            Date.now()
          );
          flushTrace();
        }
      }
      const decision = nextDuoAction(state ?? duoRef.current, {
        elapsedMs: Date.now() - startedAt,
        retriedThisView: duoRetried.current,
        // A search served whole from the cache wrote no duo request, so an absent document means
        // the panel was never asked rather than not asked yet.
        cached: resp?.cached === true,
      });
      setDuoDecision(decision);
      // **Read once, read-only, since 2026-11-17.** A search no longer writes a duo request — the
      // right panel's AI asks moved to onebrowser's seats, sent on a press — so there is nothing new
      // to wait for, and an old search's stored duo result is shown as it stands: no polling, and
      // no retry, which would put a request back on a queue nobody is meant to drain.
    };

    void tick();
    return () => {
      live = false;
    };
  }, [resp, query, asTyped, brief, settings.language, flushTrace, postLog]);

  // ---- per-result pipeline, in list order: measure (when the source ships no text),
  // then enrich. One pool of workers so a result's text always lands before its summary.
  useEffect(() => {
    const run = pipelineRun.current;
    if (!resp || !query) return;
    // Only what this chunk added; everything else is already measured, pending or done.
    const ordered = resp.results.filter((r) => !processed.current.has(r.url));
    if (ordered.length === 0) return;
    for (const r of ordered) processed.current.add(r.url);

    const pendingMeasures: Record<string, MeasureState> = {};
    for (const r of ordered) if (r.needsText) pendingMeasures[r.url] = { status: "pending" };
    setMeasures((prev) => ({ ...prev, ...pendingMeasures }));

    // Podcasts go down a separate, single-file lane. Every one costs the mini a Tapesearch
    // episode call, which has an 8 s gap and is refused outright rather than queued when the
    // next slot is further off than that, so firing six in parallel would rate-limit five of
    // them. Only the first few are fetched per search; the rest wait for "fetch more".
    // The cap is per search, not per chunk, so it counts across everything streamed so far.
    const allPodcasts = ordered.filter((r) => r.kind === "podcast");
    const room = Math.max(0, PODCAST_PER_SEARCH - podcastCount.current);
    const podcasts = allPodcasts.slice(0, room);
    podcastCount.current += podcasts.length;
    // Past the cap no episode is fetched, but the card is not left with nothing: a summary
    // written from the listing's own description costs one flash-lite call and no mini call at
    // all. Without it these cards printed the raw Tapesearch description — a couple of hundred
    // words of sponsor reads and Patreon boilerplate, with no "The what:" above it. They join
    // the ordinary pool, since nothing about them is rate-limited any more.
    const snippetOnly = new Set(allPodcasts.slice(room).map((r) => r.url));
    for (const u of snippetOnly) cappedPodcasts.current.add(u);
    // The Archive's recordings are summarised from its own description: there is no transcript to
    // buy for them, and the item page is a player.
    for (const r of ordered) if (r.source === "archive" && (r.kind === "audio" || r.kind === "video")) snippetOnly.add(r.url);
    const rest = [...ordered.filter((r) => r.kind !== "podcast"), ...allPodcasts.slice(room)];

    if (settings.enrich) {
      const pending: Record<string, EnrichState> = {};
      for (const r of ordered) pending[r.url] = { status: "pending" };
      setEnrichments((prev) => ({ ...prev, ...pending }));
    }
    let next = 0;
    const worker = async (queue: SearchResultItem[] = rest, paceMs = 0) => {
      for (;;) {
        if (pipelineRun.current !== run) return;
        const r = queue === rest ? (next < rest.length ? rest[next++] : null) : (queue.shift() ?? null);
        if (!r) return;
        if (r.needsText) {
          let state: MeasureState;
          const tm = Date.now();
          let measureEvent: Omit<TraceEvent, "t" | "ms" | "from">;
          try {
            const res = await measureFn({ url: r.url, title: r.title, pdfUrl: r.pdfUrl, kind: r.kind, doi: r.doi });
            state = { status: "done", words: res.data.words, truncated: res.data.truncated };
            measureEvent = {
              stage: "measure",
              outcome: res.data.words === null ? "none" : "ok",
              askedAs: r.url.slice(0, 2048),
              reason: res.data.source,
              ...(res.data.words !== null ? { returned: res.data.words } : {}),
            };
          } catch (e) {
            state = { status: "error" };
            measureEvent = { stage: "measure", outcome: "failed", askedAs: r.url.slice(0, 2048), reason: (e instanceof Error ? e.message : String(e)).slice(0, 160) };
          }
          if (pipelineRun.current !== run) return;
          postLog.record(measureEvent, tm);
          setMeasures((prev) => ({ ...prev, [r.url]: state }));
        }
        if (!settings.enrich) continue;
        let state: EnrichState;
        const te = Date.now();
        try {
          // Gated on the backstory this hit would ask for, so siblings sharing one arrive after
          // it is cached rather than each buying their own copy of the same sentence.
          const res = await backstoryGate.current.run(backstoryKey(r), () =>
            enrichFn({
              url: r.url,
              query,
              // A capped podcast: summarise the description and make no other call. The server
              // branches on this before it looks at `kind`.
              ...(snippetOnly.has(r.url) ? { snippetOnly: true } : {}),
              title: r.title,
              // Every generated line comes back in the reader's language, whatever the page is in.
              language: settings.language,
              // Only used when the page yields no text of its own; better a thin summary in the
              // reader's language than the source's excerpt in the source's.
              snippet: r.snippet,
              ...(r.kind === "paper"
                ? { kind: "paper" as const, venue: r.venue, author: r.author, year: r.year, pdfUrl: r.pdfUrl, oaUrls: r.oaUrls, doi: r.doi, pages: paperPageCount(r) }
                : {}),
              ...(r.kind === "video"
                ? {
                    kind: "video" as const,
                    channel: r.channel,
                    platform: r.platform,
                    durationSec: r.durationSec,
                    description: r.snippet,
                    transcripts: settings.videoTranscripts,
                  }
                : {}),
              ...(r.kind === "broadcast"
                ? {
                    kind: "broadcast" as const,
                    station: r.channel,
                    snippets: (r.captionHits ?? []).map((h) => h.text).slice(0, 12),
                  }
                : {}),
              ...(r.kind === "podcast"
                ? {
                    kind: "podcast" as const,
                    show: r.show,
                    matchTimestampSec: r.matchTimestampSec,
                  }
                : {}),
              ...(r.kind === "book"
                ? {
                    kind: "book" as const,
                    author: r.author,
                    publisher: r.publisher,
                    description: r.snippet,
                    viewability: r.viewability,
                    pageCount: r.pageCount,
                    pageCountSuspect: r.pageCountSuspect,
                    categories: r.categories,
                    publishedDate: r.publishedDate,
                  }
                : {}),
            })
          );
          state = { status: "done", data: res.data };
        } catch (e) {
          state = { status: "error", message: e instanceof Error ? e.message : String(e) };
        }
        if (pipelineRun.current !== run) return;
        postLog.record(
          state.status === "done"
            ? { stage: "enrich", outcome: "ok", askedAs: r.url.slice(0, 2048), ...(state.data.costDollars > 0 ? { costDollars: state.data.costDollars, calls: 1 } : {}) }
            : { stage: "enrich", outcome: "failed", askedAs: r.url.slice(0, 2048), reason: state.message.slice(0, 160) },
          te
        );
        setEnrichments((prev) => ({ ...prev, [r.url]: state }));
        // Space the next request out rather than letting the mini refuse it.
        if (paceMs > 0) await new Promise((res) => setTimeout(res, paceMs));
      }
    };
    // Podcasts join one chain shared by every chunk; the rest get their own pool per chunk.
    if (podcasts.length) {
      const queue = [...podcasts];
      podcastChain.current = podcastChain.current.then(() => worker(queue, PODCAST_PACE_MS));
    }
    const workers = Array.from({ length: Math.min(PIPELINE_CONCURRENCY, rest.length) }, () =>
      worker()
    );
    Promise.all(workers).then(() => {
      if (pipelineRun.current !== run) return;
      refreshUsage();
      // One append per chunk's pass, not per call.
      flushTrace();
    });
    // No teardown here: a chunk is an addition, and cancelling on every chunk would abandon
    // the work the previous chunk started. A new search resets the pipeline above.
    // **`settings.language` is left out on purpose.** It is read inside, to ask for each summary in
    // the reader's language, but adding it would re-enrich every card the moment the language
    // changed — a full pass of paid calls the reader did not ask for, triggered by a settings
    // toggle. The alternative is the one that already happens: the next search enriches in the new
    // language, so the setting takes effect without buying a second pass over a page already read.
    // Suppressed rather than left as a warning, so the next warning to appear is news.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [resp, settings.enrich, settings.videoTranscripts, query, refreshUsage]);

  /**
   * **Length estimates** (PLAN, "Every hit gets a length"). A hit that settled — measured and
   * annotated, or never needing either — with no length asks `estimateLength` once. Two kinds ask at
   * once, because nothing on the way will give them a length: a podcast past `PODCAST_PER_SEARCH`
   * (no episode call) and a Scholar hit that is a book. A hit no catalogue can answer for (a web
   * page, a talk) never asks; it takes a class figure or "length unknown" instead (`lengthRows`).
   *
   * Apple-bound hits (podcast episodes) go single file — its public search refuses bursts — and
   * everything else through a small pool. The server reads `lengths/` first, so a repeat costs no
   * catalogue call.
   *
   * **Round 2 does not wait for these and is not sent them**: its pool is chosen on `effectiveMinutes`
   * as before, so an estimate landing late cannot change the digest and buy a second round.
   */
  useEffect(() => {
    if (!resp) return;
    const run = pipelineRun.current;
    const asks: SearchResultItem[] = [];
    for (const r of resp.results) {
      if (estAsked.current.has(r.url) || !processed.current.has(r.url)) continue;
      const identity = identify(hitFields(r));
      if (lengthKey(identity) === null) {
        estAsked.current.add(r.url);
        continue;
      }
      const atOnce = cappedPodcasts.current.has(r.url) || (r.kind === "paper" && identity.type === "book");
      // Settled: the state the pipeline set has landed and is no longer pending. An absent state on a
      // hit the pipeline will touch is not settled — it is this commit, before the pending marks.
      const measureSettled = !r.needsText || (measures[r.url] !== undefined && measures[r.url].status !== "pending");
      const enrichSettled = !settings.enrich || (enrichments[r.url] !== undefined && enrichments[r.url].status !== "pending");
      if (!atOnce && !(measureSettled && enrichSettled)) continue;
      estAsked.current.add(r.url);
      if (!atOnce && effectiveMinutes(r, enrichments[r.url], measures[r.url], settings.wpm) !== null) continue;
      asks.push(r);
    }
    if (asks.length === 0) return;
    setEstimates((prev) => ({ ...prev, ...Object.fromEntries(asks.map((r) => [r.url, { status: "pending" } as EstimateState])) }));
    const ask = async (r: SearchResultItem) => {
      let state: EstimateState;
      try {
        const res = await estimateLengthFn(hitFields(r));
        state = { status: "done", answer: res.data ?? null };
      } catch {
        state = { status: "error" };
      }
      if (pipelineRun.current !== run) return;
      setEstimates((prev) => ({ ...prev, [r.url]: state }));
    };
    const apple = asks.filter((r) => identify(hitFields(r)).type === "podcast-episode");
    for (const r of apple) {
      appleChain.current = appleChain.current.then(() => (pipelineRun.current === run ? ask(r) : undefined));
    }
    estQueue.current.push(...asks.filter((r) => !apple.includes(r)));
    const pump = () => {
      while (estActive.current < ESTIMATE_CONCURRENCY && estQueue.current.length > 0) {
        const r = estQueue.current.shift()!;
        estActive.current++;
        void ask(r).finally(() => {
          estActive.current--;
          if (pipelineRun.current === run) pump();
        });
      }
    };
    pump();
  }, [resp, measures, enrichments, settings.enrich, settings.wpm]);

  /** Run a query for real. Every path to a search goes through here, including the picker's. */
  /**
   * Start a search.
   *
   * `q` is what the engines are asked. `typed` is what the searcher wrote, when those differ —
   * and **the history and the URL take the typed form, never the derived one.** Nobody typed
   * `erdogan turkey fascism putin`; a left rail claiming they did would be a record of a search
   * that never happened, and a shared link carrying it would lose the question it came from.
   * A reload re-derives, which is a cached call and costs nothing.
   */
  /**
   * **The question actually searched, given what the reader wrote.** One step, one caller shape.
   *
   * This lived inside `submit` and nowhere else, which made derivation a property of *pressing the
   * button* rather than of the input. Loading `?q=<prose>`, going back to it, or picking it out of
   * history all set `query` straight from the URL — so the same words reached the engines as a
   * 36-word keyword query, bought a second paid search, cached under a different key, and returned a
   * worse list. Measured: the derived run gave 5 results graded A 3; the URL run gave 9 graded
   * B 1 · C 7 · D 1, with every source asked the full prose.
   *
   * Terse input never calls out: `shouldDeriveFor` is false and this returns immediately, so nothing
   * changes for the case that already worked. A prose reload is free — the derivation is cached
   * server-side under (version, language, input), which is the same key `submit` would hit.
   *
   * A failure searches as typed, as it always did: the derivation is a better question, not a
   * precondition, and losing it must cost the ordering rather than the search.
   */
  async function derivedFor(q: string): Promise<{ query: string; typed: string | null }> {
    if (!shouldDeriveFor(q)) return { query: q, typed: null };
    const t0 = Date.now();
    try {
      const { data } = await deriveFn({
        input: q,
        language: settings.language,
        crossScript: settings.crossScript,
      });
      setDerivation(data);
      setDeriveFailed(false);
      if (data.costDollars > 0) refreshUsage();
      const derived = derivedQueryFrom(data);
      traceLog.record(
        {
          stage: "derive",
          outcome: derived ? "derived" : "unchanged",
          ...(derived ? { askedAs: derived } : {}),
          ...(data.cached ? { reason: "from its cache" } : {}),
          ...(data.costDollars > 0 ? { costDollars: data.costDollars, calls: 1 } : {}),
        },
        t0
      );
      if (derived) return { query: derived, typed: q };
    } catch (err) {
      traceLog.record({ stage: "derive", outcome: "failed", reason: "searched as typed" }, t0);
      setDeriveFailed(true);
      console.warn("derive failed; searching as typed", err);
    }
    return { query: q, typed: null };
  }

  /**
   * Adopt a query that arrived with the page rather than through the box: a load, a back button.
   *
   * **Not `runSearch`**, which resets the range and rewrites the URL — both wrong here, because the
   * URL is where this query came from and it carries its own range.
   */
  async function adoptUrlQuery(q: string) {
    if (!q.trim()) return;
    goTrace();
    autoAsk.current = null;
    replayRef.current = null;
    // **The box, before the await.** It shows what the reader can see in the URL, immediately —
    // waiting for the derivation would leave the previous search's words in it while this one loads.
    setInput(q);
    setAsking(true);
    try {
      const r = await derivedFor(q);
      setAsTyped(r.typed);
      setQuery(r.query);
    } finally {
      setAsking(false);
    }
  }

  function runSearch(q: string, typed?: string, chosenBrief?: string | null) {
    // Every search starts small and unfiltered.
    setNumResults(RESULTS_STEP);
    rangeRef.current = { floor: null, ceiling: null };
    setFloor(null);
    setCeiling(null);
    setPicker(null);
    setLegacyPicker(null);
    setDomainView(null);
    // No path through here asks the panel by itself; `runChosen` arms its one ask after this.
    autoAsk.current = null;
    // Nor reopens a stored search: `replayVisit` sets that after this, for its own query only.
    replayRef.current = null;
    setAutoNote(null);
    // Always set, never merged: a brief left over from the previous search would poll a document
    // this one did not write, and the panel would show another question's answer.
    setBrief(chosenBrief ?? null);
    const shown = typed && typed !== q ? typed : null;
    setAsTyped(shown);
    setQuery(q);
    // **The box shows the words that were searched, on every path that reaches here.** It was set
    // only by `submit` — where it was already right because the reader had just typed in it — so a
    // history click left the previous search's text sitting above results for a different query.
    // The user's screenshot had the box reading one search and the results, the URL and the summary
    // line reading another.
    //
    // `shown ?? q` is the *typed* form, which is the same string that goes to the history rail and
    // the URL: three places that must agree, now fed from one expression.
    setInput(shown ?? q);
    rememberQuery(shown ?? q, q, chosenBrief ?? null);
    writeUrl(shown ?? q, rangeRef.current.floor, rangeRef.current.ceiling, cseRef.current, false, windowsRef.current);
    inputRef.current?.blur();
  }

  /**
   * Run what the reader chose in the two columns.
   *
   * The left pick is the query the engines are asked; the right pick is the brief the panel is
   * given. `typed` carries the words they wrote whenever the query is not them, so the history rail
   * and the URL keep the question rather than the keywords — nobody typed
   * `erdogan turkey fascism putin`, and a rail claiming they did is a record of a search that never
   * happened.
   */
  /**
   * The panel's catalog for the picker, read beside the suggestions rather than before them: the
   * picker opens when the suggestions do, and its panel box says "still being read" until this lands.
   * A later submit's read wins; an earlier one landing late is dropped.
   */
  function readPickerCatalog() {
    const token = ++catalogToken.current;
    setPickerCatalog({ status: "loading" });
    void seatCatalogFn().then(
      ({ data }) => {
        if (catalogToken.current !== token) return;
        setPickerCatalog(data);
        adoptPickerCatalog(data.sites ?? []);
      },
      () => {
        if (catalogToken.current === token) setPickerCatalog({ status: "unavailable", sites: [], health: null, reason: "the catalog could not be read" });
      }
    );
  }

  function runChosen(c: Chosen, p: Picker) {
    const decision = panelDecision({
      reached: "picker",
      panel: panelPickOf(p),
      catalog: pickerCatalog,
      ticked: pickerPicks.ticked,
      models: pickerPicks.models,
      level: pickerPicks.level,
    });
    const index = c.from.left === "other" ? "words edited in the picker" : c.typed ? "a suggested query" : "the words as typed";
    const panel = decision.ask ? `the panel asked: ${decision.ask.sites.join(", ")}` : `the panel not asked: ${decision.why}`;
    traceLog.record({ stage: "picker", outcome: "chose", askedAs: c.query, reason: `${index}; ${panel}`.slice(0, 200) }, pickerOpenedAt.current ?? Date.now());
    runSearch(c.query, c.typed ?? undefined, c.brief);
    if (decision.ask) {
      autoAsk.current = { query: c.query, brief: c.brief ?? "", ask: decision.ask };
      setAutoArmed((n) => n + 1);
    }
  }

  /**
   * Replay a search from the left rail: the pair that was chosen for these words, not a new menu.
   *
   * **No popup.** The choice was already made for this input; asking again on every revisit is the
   * nag that trains people to dismiss it. An entry with no stored pair — written before the picker
   * existed, or by a URL load — derives as the app always did, which is why `derivedFor` is still
   * the fallback rather than a second `columnsFn` call.
   */
  /*
   * **An entry with a key reopens that stored search** (`replay`), from whichever device made it:
   * the server serves it as stored when it is this account's and still current, spending nothing,
   * and otherwise runs these words as an ordinary search. Entries without a key behave as before.
   */
  function replayVisit(v: Visit) {
    goTrace();
    const reopen = (query: string) => {
      if (v.key) replayRef.current = { key: v.key, query };
    };
    if (v.ran || v.brief) {
      runSearch(v.ran ?? v.q, v.ran ? v.q : undefined, v.brief ?? null);
      reopen(v.ran ?? v.q);
      return;
    }
    void derivedFor(v.q).then((r) => {
      runSearch(r.query, r.typed ?? undefined);
      reopen(r.query);
    });
  }

  /**
   * "run again" under a stored answer: the same words, searched as any search is, with this
   * device's settings. The bump is what makes the effect run, since nothing else in the request
   * changes; the server then serves its own fresh cache entry if there is one, or buys the search.
   */
  function runAgain() {
    runSearch(query, asTyped ?? undefined, brief);
    setRerun((n) => n + 1);
  }

  /**
   * Ask whether the input is ambiguous, then search — or offer the readings.
   *
   * **The classifier blocks and the search does not start speculatively.** A search is a paid Exa
   * call; dispatching the as-typed reading while showing a picker would buy a SERP the reader is
   * about to reject. At a measured median of 525 ms the wait is not felt, and it only ever happens
   * once per input because the readings cache.
   *
   * A classifier failure searches as typed. The picker is an offer, and an offer that cannot be
   * made is not a reason to withhold the search.
   */
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const q = input.trim();
    if (!q) return;
    // On a domain page with a corpus, the box searches that domain's pages and nothing else.
    if (domainSearchable) {
      searchDomain(q);
      return;
    }
    goTrace();

    /**
     * **The picker, on every search, before anything is bought.**
     *
     * One call returns both columns already gated — every query has passed `siblingOf` and every
     * brief `inheritIntoPrompt` — so nothing on screen can fail when it is chosen. Rejection
     * happens before display and never after selection: a picker offering a query that then fails
     * is worse than no picker, because the reader has spent a decision on nothing and cannot tell
     * our gate from a bad day at the index.
     *
     * A failure here searches as typed, down the old path. The menu is an offer, and an offer that
     * cannot be made is not a reason to withhold the search.
     */
    if (settings.interactive !== false) {
      setAsking(true);
      const t0 = Date.now();
      readPickerCatalog();
      try {
        const { data } = await columnsFn({ input: q, language: settings.language });
        if (data.costDollars > 0) refreshUsage();
        traceLog.record(
          {
            stage: "columns",
            outcome: data.cached ? "cached" : "ok",
            returned: (data.queries ?? []).length,
            kept: (data.briefs ?? []).length,
            ...(data.costDollars > 0 ? { costDollars: data.costDollars, calls: 1 } : {}),
          },
          t0
        );
        pickerOpenedAt.current = Date.now();
        setPicker(
          buildPicker(
            q,
            (data.queries ?? []).map((c) => ({ ...c, verbatim: false })),
            (data.briefs ?? []).map((c) => ({ ...c, verbatim: false }))
          )
        );
        return;
      } catch (err) {
        traceLog.record({ stage: "columns", outcome: "failed", reason: "searched without the picker" }, t0);
        console.warn("columns failed; searching as typed", err);
      } finally {
        setAsking(false);
      }
    }

    setAsking(true);
    const tAmb = Date.now();
    try {
      const { data } = await ambiguityFn({ input: q, language: settings.language });
      traceLog.record(
        {
          stage: "ambiguity",
          outcome: data.readings?.length >= 2 ? "ambiguous" : "clear",
          returned: data.readings?.length ?? 0,
          ...(data.costDollars > 0 ? { costDollars: data.costDollars, calls: 1 } : {}),
        },
        tAmb
      );
      if (data.readings?.length >= 2) {
        setLegacyPicker({ input: q, readings: data.readings });
        return;
      }
    } catch (err) {
      traceLog.record({ stage: "ambiguity", outcome: "failed", reason: "searched without asking" }, tAmb);
      console.warn("ambiguity check failed", err);
    } finally {
      setAsking(false);
    }

    /**
     * **Prompt-shaped input is searched as its derived form, and this blocks.**
     *
     * The eleven engines are keyword engines; 36 words of prose reaches all of them verbatim and
     * ten return nothing. The derivation was already being computed for display and simply never
     * sent. Blocking is the same trade `ambiguityFn` above already makes: roughly three seconds on
     * an input that currently returns nothing is worth it. **Terse input never reaches here** — no
     * call, no wait, nothing changed for the case that already works.
     *
     * A failure searches as typed. The derivation is a better question, not a precondition, and
     * losing it must cost the ordering rather than the search.
     */
    setAsking(true);
    let r: { query: string; typed: string | null };
    try {
      r = await derivedFor(q);
    } finally {
      setAsking(false);
    }
    runSearch(r.query, r.typed ?? undefined);
  }

  /**
   * Search history is kept under the account (`history` callable, `users/{uid}/visits`), with this
   * browser's copy as the boot cache. The entry goes to the server as the search starts, without
   * its result's key, which follows when the response is known (the effect after the automatic ask).
   */
  function rememberQuery(q: string, ran?: string, chosenBrief?: string | null) {
    // `ran` only when it is not `q`: storing the same string twice makes the entry look like a
    // choice was made when the reader simply searched their own words.
    const entry: Visit = { q, at: Date.now(), ...(ran && ran !== q ? { ran } : {}), ...(chosenBrief ? { brief: chosenBrief } : {}) };
    setHistory((prev) => {
      const next = [entry, ...prev.filter((h) => h.q.toLowerCase() !== q.toLowerCase())].slice(0, HISTORY_MAX);
      storeHistory(next);
      return next;
    });
    saveVisits([entry]);
  }

  /** Clears the rail everywhere: this browser's copy and the account's list, so every device. */
  function clearHistory() {
    setHistory([]);
    storeHistory([]);
    if (auth.currentUser) historyFn({ op: "clear" }).catch((e) => console.warn("history: could not clear the account's list", e));
  }

  function fetchMore() {
    setNumResults((n) => Math.min(RESULTS_CAP, n + RESULTS_STEP));
    commitRange();
  }

  const results = useMemo(() => resp?.results ?? [], [resp]);

  /**
   * One page per grade. The tabs are the pages, so their widths are uneven on purpose: ten A
   * results and twenty-four F results is a short first page and a long last one, and that shape
   * is itself the answer to how the search went.
   *
   * No tabs until something is graded — while the search streams there is one page in the
   * ordinary order, and the tabs appear when the verdicts land.
   */
  const [page, setPage] = useState(0);

  /** A result survives the source filter while any source that returned it is checked. */
  const passesSource = useCallback(
    (r: SearchResultItem) => (r.sources ?? []).some((s) => settings.sources.includes(s)),
    [settings.sources]
  );

  const { notches, rows } = useMemo(() => {
    // The whole result set on one length axis (PLAN, "Every hit gets a length"): a measured hit by
    // its minutes, one without by its stated, catalogue or class estimate, and the rest as "length
    // unknown" at `UNKNOWN_MINUTES`, which sorts them last by length in every order that reads it.
    // There is no separate unmeasured group any more. `rank` is the merged relevance position, kept
    // as the tiebreak. The notches, the slider and the dimmed count are per *search*, not per tier:
    // the slider is a view over results rather than a redefinition of them.
    const rows: LengthRow[] = lengthRows(results, {
      minutesOf: (r) => effectiveMinutes(r, enrichments[r.url], measures[r.url], settings.wpm),
      // `w` orders pages within a minute bucket; a video has no word count to order by.
      wordsOf: (r) => effectiveWords(r, enrichments[r.url], measures[r.url]),
      estimates,
      pending: (r) =>
        measures[r.url]?.status === "pending" || enrichments[r.url]?.status === "pending" || estimates[r.url]?.status === "pending",
      wpm: settings.wpm,
    });
    // Books the query does not name sink below everything else once some book IS the named
    // work — the same rule in both length orders, because it is about what a book is rather
    // than about how the list is sorted.
    const named = results.some((r) => r.kind === "book" && r.workMatch);
    const bookTier = (r: SearchResultItem) => (named && r.kind === "book" && !r.workMatch ? 1 : 0);
    if (settings.order === "graded") {
      // **One list, one key.** The two rounds are a couplet on the majority-judgment table rather
      // than two sorts stacked on each other; `gradedKey` carries the tier and the couplet, so a
      // search where round 2 never returned — or was offered and not taken — sorts by the round-1
      // letter exactly as it did before any of this existed.
      rows.sort((a, b) => compareGraded(a, b, grades, named, round2));
    } else if (settings.order === "longest") {
      // Secondary literature about a named work is still a book about it, so it sinks as a
      // block; pages and named books stay interleaved by length.
      rows.sort(
        (a, b) => bookTier(a.r) - bookTier(b.r) || b.m - a.m || b.w - a.w || a.rank - b.rank
      );
    } else {
      // Relevance: the server's fused rank, which merges every engine's ordering rather than
      // taking one engine's word for it. Anything unfused keeps its arrival position, last.
      const rankOf = (r: SearchResultItem) => num(r.relevanceRank) ?? Number.MAX_SAFE_INTEGER;
      rows.sort((a, b) => rankOf(a.r) - rankOf(b.r) || a.rank - b.rank);
    }
    // Filtered-out sources leave the track entirely, so their reading times are not notches. An
    // estimate is a notch at its point value; a hit of unknown length is not one.
    const notches = [...new Set(rows.filter((x) => x.m >= 0 && passesSource(x.r)).map((x) => x.m))].sort(
      (a, b) => a - b
    );
    return { notches, rows };
  }, [results, enrichments, measures, estimates, grades, round2, settings.wpm, settings.order, passesSource]);

  // A ?min=/&max= link may name minutes that are not notches for this result set. Snap them
  // onto the track once, when the first results land, so handles and filtering agree.
  useEffect(() => {
    if (snappedInitialRange.current || notches.length === 0) return;
    snappedInitialRange.current = true;
    const f = floor === null ? null : notches[floorIndexOf(notches, floor)];
    const c = ceiling === null ? null : notches[ceilIndexOf(notches, ceiling)];
    if (f === floor && c === ceiling) return;
    rangeRef.current = { floor: f, ceiling: c };
    setFloor(f);
    setCeiling(c);
    if (query) writeUrl(query, f, c, cseRef.current, true, windowsRef.current);
  }, [notches, floor, ceiling, query]);

  /**
   * The page is a window, so switching it keeps the minutes range.
   *
   * Under tier tabs the range had to be cleared: each tier had its own notches, and a range chosen
   * among tier A's hour-long reads could exclude every hit in tier F, so clicking a tab showing
   * "24" landed on an empty page. That was a consequence of the tier being a *different list*.
   * Pages are windows onto one list with one set of notches, so the range means the same thing on
   * every page and clearing it would be the surprising behaviour.
   *
   * The URL keeps the page, so a reload returns to it.
   */
  useEffect(() => {
    if (typeof location === "undefined") return;
    const p = new URLSearchParams(location.search);
    if (page === 0) p.delete("page");
    else p.set("page", String(page + 1));
    // `window.` because `history` here is the search history, not the browser's.
    window.history.replaceState(null, "", `${location.pathname}?${p.toString()}`);
  }, [page]);

  /**
   * Both filters share one dim state: out of the slider range, or from an unchecked source.
   *
   * **Memoised because `visible` depends on it.** As a plain arrow it was rebuilt every render, so
   * the `useMemo` below re-ran on every render and memoised nothing — the list was re-filtered, and
   * `pages` re-chunked, for every keystroke and every arriving enrichment. Not a correctness bug,
   * which is why it sat as a warning; it is still the whole value of the memo it feeds.
   */
  /**
   * The length half is `lengthOutside`: a measured hit by its minutes, as before; an estimate only
   * when its whole range lies outside the window (one straddling an edge may be inside, so it
   * stays); a hit of unknown length never.
   */
  const isDimmed = useCallback(
    (x: LengthRow) => !passesSource(x.r) || lengthOutside(x, floor, ceiling),
    [passesSource, floor, ceiling]
  );
  const dimmedCount = rows.filter((x) => isDimmed(x)).length;
  /**
   * The pages: ten at a time, over what the reader can actually see.
   *
   * Derived after the slider, source and dimmed filters rather than before them, so page 1 is the
   * first ten of the visible list rather than the first ten of the list with gaps in it. Every
   * order is a plain chunk of the sorted list; `graded` alone then re-sorts each page by length,
   * which is why `pagesFor` still needs `minutesOf` when `rows` is already sorted.
   */
  const visible = useMemo(
    () => rows.filter((x) => !settings.hideDimmed || !isDimmed(x)),
    [rows, settings.hideDimmed, isDimmed]
  );
  const pages = useMemo(
    () =>
      pagesFor(visible, {
        order: settings.order,
        minutesOf: (x) => x.m,
        pageSize: PAGE_SIZE,
      }),
    [visible, settings.order]
  );
  // A page the list no longer reaches — after "hide dimmed", or a narrowed slider — puts the
  // reader on the last one rather than on nothing.
  /**
   * The duo's links, split against the search's own hits.
   *
   * **The overlap is marked on the hit rather than repeated in the rail.** A page two independent
   * panels and eleven engines all surfaced is a stronger answer than either gave alone, and printing
   * it twice on one screen turns that into noise. Matching is on the normalized URL — every
   * synthesis-only address in the captured run ends `?utm_source=chatgpt.com`, so a raw-string
   * comparison would score zero overlap on exactly the links most worth checking.
   *
   * **Here, above the `user` guards, and not beside the rail it feeds.** These two sat next to
   * `card` — which is past `if (user === undefined) return` and `if (!user) return` — so a signed-in
   * render called two more hooks than the loading render before it, which is React error #310 and a
   * blank page. `oxlint`'s `react-hooks(rules-of-hooks)` names both lines; see PLAN for why nobody
   * read it.
   */
  const { rail: duoRail, alsoFound } = useMemo(
    // **Merge first, then dedupe against the hits.** A prose-cited address that the search also
    // found should be marked on that hit like any other overlap, not added to the rail — which only
    // happens if it is in the list before `splitAgainstHits` sees it.
    () =>
      splitAgainstHits(
        mergeProseCitations(duo?.links ?? [], duo?.attributed ?? []),
        results.map((r) => r.url)
      ),
    [duo, results]
  );
  const duoGroups = useMemo(() => groupLinks(duoRail), [duoRail]);

  const current = Math.min(page, Math.max(0, pages.length - 1));
  const shownCount = results.length - dimmedCount;

  const floorIndex = floorIndexOf(notches, floor);
  // A hand-written ?min=71&max=2 would otherwise render the handles crossed.
  const ceilIndex = Math.max(floorIndex, ceilIndexOf(notches, ceiling));

  /**
   * Sources the search finished without: a hard error, an "incomplete" from a stream that
   * stopped early, or an unavailable key. Naming them beats a chip that says "pending…" for
   * ever, and beats a reader assuming the source simply had nothing.
   */
  const notReported = Object.entries(resp?.sourceStatus ?? {})
    .filter(([value, st]) => st !== "ok" && settings.sources.includes(value as SourceName))
    .map(([value, st]) => `${sourceLabel(value as SourceName)} ${statusText(st)}`);

  /**
   * Which of the four states the derivation surface is in. Computed here rather than inline so
   * the rule is one function with tests, not a chain of `&&` in the middle of a footer.
   */
  const derivState = derivationState({
    // A derived search always has something to say, whatever the display toggle: the panel is how
    // the reader learns their words were replaced, and that is not an optional flourish.
    enabled: settings.showDerivations || asTyped !== null,
    input: asTyped ?? query,
    derivation,
    failed: deriveFailed,
  });

  /**
   * One plain-text line describing what produced this page, for print and for PrintFriendly:
   * a PDF of the results is otherwise a list with no record of the query or the filters.
   */
  const printHeader = [
    query,
    `sources ${settings.sources.filter((v) => !visiting || !resp || v in (resp.sourceStatus ?? {})).map(sourceLabel).join(", ") || "none"}${
      (resp?.pending?.length ?? 0) > 0
        ? ` (${resp!.pending!.map(sourceLabel).join(", ")} pending…)`
        : ""
    }${notReported.length > 0 ? ` (no results: ${notReported.join(", ")})` : ""}`,
    notches.length > 0
      ? `${fmtNotch(notches[floorIndex])} to ${fmtNotch(notches[ceilIndex])}`
      : "any length",
    // Name the list, not just the range: "#1–496" means nothing without knowing of what. A
    // modality set to "none" is not narrowing anything, so it gets no segment at all rather
    // than an empty one — "web: none #1–0" described a window that does not exist.
    ...(cseOn
      ? corpusCount > 0 && settings.cseSets.web !== "none"
        ? [`web: ${resp?.cseChosen?.web?.label ?? settings.cseSets.web} #${cseApplied.min}–${cseAppliedMax}`]
        : []
      : ["all domains"]),
    ...(cseOn && channelCount > 0 && settings.cseSets.video !== "none"
      ? [`video: ${resp?.cseChosen?.video?.label ?? settings.cseSets.video} ${vidApplied.min}–${vidAppliedMax}`]
      : []),
    ...(cseOn && filmCount > 0 && settings.cseSets.film !== "none"
      ? [`film: ${resp?.cseChosen?.film?.label ?? settings.cseSets.film} #${filmApplied.min}–${filmAppliedMax}`]
      : []),
    // Which ranking is active matters as much as which list: "laureate authors" ranked by award
    // count and the same people ranked by prize value are different windows over one set of
    // names, and a narrow count-ranked window is mostly MacArthur fellows.
    ...(cseOn && paperCount > 0 && settings.cseSets.paper !== "none"
      ? [
          `paper: ${resp?.cseChosen?.paper?.label ?? settings.cseSets.paper} ` +
            `#${paperApplied.min}–${paperAppliedMax}`,
        ]
      : []),
    settings.order,
    // The retrieval mode belongs on the printed copy for the same reason it belongs on screen:
    // two SERPs for one query are not comparable without it.
    ...(settings.sources.includes("exa") && (!visiting || !resp || "exa" in (resp.sourceStatus ?? {}))
      ? [resp?.exaResolved ? `exa ${resp.exaResolved}` : `exa ${settings.type} (unverified)`]
      : []),
    // Printing captures what is on screen, so the printed copy has to say which page it was: ten
    // results on paper mean something different as page 3 of sixty-one than as the whole answer.
    ...(pages.length > 1 ? [`page ${page + 1} of ${pages.length} · ${results.length} results in all`] : []),
    // What a curated page does NOT cover belongs on the printed copy: without it the reader
    // cannot tell a search that found no books from one that never looked for any.
    ...(notCuratedLine(skippedSources, sourceLabel) ? [notCuratedLine(skippedSources, sourceLabel)] : []),
    // A printed page carries a letter on every card. Without the restatement and the spread,
    // those letters are unreadable on paper: no way to see what the grader thought it was
    // asked, and no way to see whether it graded at all.
    ...(interpretation ? [`read your request as: "${interpretation}"`] : []),
    ...(gradeSpread(distribution) ? [gradeSpread(distribution)] : []),
    `${settings.wpm} wpm`,
    // A reopened answer is dated when it was searched, not today: a page from last month printed
    // with today's date would claim the engines said this today.
    new Date(resp?.stored ? resp.requestedAt : Date.now()).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }),
  ].join(" · ");
  /** A reopened answer more than a day old, which is when the line offers a fresh run of it. */
  const storedOld = resp?.stored === true && Date.now() - resp.requestedAt > STORED_STALE_MS;

  const enrichPending = Object.values(enrichments).filter((e) => e.status === "pending").length;
  const measuring = Object.values(measures).filter((m) => m.status === "pending").length;
  const estimating = Object.values(estimates).filter((e) => e.status === "pending").length;

  type Range = { floor: number | null; ceiling: number | null };

  /** The one place the range changes: ref, then state, then URL — all from `next`. */
  function moveHandle(which: "floor" | "ceil", index: number, commit: boolean) {
    const v = notches[index];
    if (v === undefined) return;
    const next: Range =
      which === "floor"
        ? { floor: v, ceiling: rangeRef.current.ceiling }
        : { floor: rangeRef.current.floor, ceiling: v };
    rangeRef.current = next;
    setFloor(next.floor);
    setCeiling(next.ceiling);
    if (commit) commitRange(next);
  }

  // Keyboard steps commit inline; a drag commits once on pointer up.
  function commitRange(next: Range = rangeRef.current) {
    if (query) writeUrl(query, next.floor, next.ceiling, cseRef.current, true, windowsRef.current);
  }

  /** Rank-window handles: live while dragging, but a new search only on commit. */
  function moveFilmHandle(which: "floor" | "ceil", index: number, commit: boolean) {
    const v = index + 1;
    const next = which === "floor" ? { ...filmDraft, min: v } : { ...filmDraft, max: v };
    setFilmDraft(next);
    if (commit) {
      setFilmApplied(next);
      rememberWindow("film", next);
    }
  }

  function movePaperHandle(which: "floor" | "ceil", index: number, commit: boolean) {
    const v = index + 1;
    const next = which === "floor" ? { ...paperDraft, min: v } : { ...paperDraft, max: v };
    setPaperDraft(next);
    if (commit) {
      setPaperApplied(next);
      rememberWindow("paper", next);
    }
  }

  /** The window last applied to a set, remembered under that set's own id. */
  function rememberWindow(
    modality: "web" | "video" | "film" | "paper",
    w: { min: number; max: number | null }
  ) {
    const id = settings.cseSets[modality];
    if (!id || id === "none") return;
    setSettings((prev) => ({ ...prev, cseWindows: { ...prev.cseWindows, [id]: w } }));
  }

  /**
   * Switch one modality to another set. The window goes with the set, not with the modality:
   * whatever narrowing was applied to this set before comes back, and a set never seen before
   * opens at its full range rather than inheriting the last set's numbers.
   */
  function chooseSet(modality: "web" | "video" | "film" | "paper", id: string) {
    const w = settings.cseWindows[id] ?? { min: 1, max: null };
    if (modality === "web") {
      setCseDraft(w);
      setCseApplied(w);
      cseRef.current = { enabled: settings.cse.enabled, ...w };
    } else if (modality === "video") {
      setVidDraft(w);
      setVidApplied(w);
    } else if (modality === "film") {
      setFilmDraft(w);
      setFilmApplied(w);
    } else {
      setPaperDraft(w);
      setPaperApplied(w);
    }
    setSettings((prev) => ({ ...prev, cseSets: { ...prev.cseSets, [modality]: id } }));
  }

  async function saveCustomSet(modality: "web" | "video" | "film" | "paper") {
    setCustomSaving(modality);
    try {
      const r = await saveCseSetFn({ modality, text: customText });
      // A saved set only takes effect once it is the chosen one for that modality.
      chooseSet(modality, "custom");
      setError(`custom ${modality} set saved: ${r.data.count} entries`);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCustomSaving(null);
    }
  }

  function moveVidHandle(which: "floor" | "ceil", index: number, commit: boolean) {
    const v = index + 1;
    const next = which === "floor" ? { ...vidDraft, min: v } : { ...vidDraft, max: v };
    setVidDraft(next);
    if (commit) commitVid(next);
  }

  function commitVid(next: { min: number; max: number | null } = vidDraft) {
    setVidApplied(next);
    rememberWindow("video", next);
    writeUrl(query, rangeRef.current.floor, rangeRef.current.ceiling, cseRef.current, false, {
      ...windowsRef.current,
      vid: next,
    });
  }

  function moveCseHandle(which: "floor" | "ceil", index: number, commit: boolean) {
    const v = index + 1; // notches are 1..count
    const next = which === "floor" ? { ...cseDraft, min: v } : { ...cseDraft, max: v };
    setCseDraft(next);
    if (commit) commitCse(next);
  }

  function commitCse(next: { min: number; max: number | null } = cseDraft) {
    setCseApplied(next);
    rememberWindow("web", next);
    cseRef.current = { enabled: settings.cse.enabled, ...next };
    if (query) writeUrl(query, rangeRef.current.floor, rangeRef.current.ceiling, cseRef.current, true, windowsRef.current);
  }

  function toggleCse(enabled: boolean) {
    setSettings({ ...settings, cse: { enabled } });
    cseRef.current = { ...cseRef.current, enabled };
    if (query) writeUrl(query, rangeRef.current.floor, rangeRef.current.ceiling, cseRef.current, true, windowsRef.current);
  }

  if (user === undefined) return <div className="center muted">…</div>;

  const signInNow = () => void signIn().catch((e) => setError(String(e)));
  if (user.uid === GUEST && showsExample()) {
    return (
      <Suspense fallback={<div className="center muted">…</div>}>
        <SignedOut onSignIn={signInNow} error={error} />
      </Suspense>
    );
  }

  const card = ({ r, m, est }: LengthRow, dimmed = false) => (
    <ResultBoundary key={r.url} url={r.url} title={r.title}>
      <Result
        r={r}
        estimate={est}
        lengthUnknown={m < 0}
        estimating={estimates[r.url]?.status === "pending"}
        wpm={settings.wpm}
        query={query}
        enrich={enrichments[r.url]}
        measure={measures[r.url]}
        verdict={grades[r.url]}
        uiLang={settings.language}
        dimmed={dimmed}
        alsoFoundByPanel={alsoFound.has(r.url)}
      />
    </ResultBoundary>
  );

  const agentic: AgenticView | null = resp
    ? {
        panel: duoGroups.panel,
        synthesis: duoGroups.synthesis,
        unattributed: duo?.unattributed ?? 0,
        seats: seatLine(duo?.members ?? []),
        // The decision whole, so this call site has nothing to re-derive. Computing `pending`
        // here from the status is what let it contradict the note.
        decision: duoDecision,
        cost: duo?.status === "done" ? costLine(duo.costKind, duo.costClass, 1) : null,
      }
    : null;

  /**
   * The picker's panel box, under the panel's rows: the sites to ask and the model for each (the same
   * component and remembered picks as the right panel), what it will spend, and — when the panel will
   * not be asked — which of the reasons holds. Then the search goes ahead as a skip.
   */
  function pickerPanelBox(p: Picker) {
    const c = pickerCatalog;
    const decision = panelDecision({ reached: "picker", panel: panelPickOf(p), catalog: c, ticked: pickerPicks.ticked, models: pickerPicks.models, level: pickerPicks.level });
    const views = c && c.status === "ok" ? ("sites" in c ? c.sites : []) : [];
    const health = c && "health" in c ? c.health : null;
    return (
      <div className="pickerPanel">
        {views.length > 0 && <SeatPicks views={views} asked={new Set()} picks={pickerPicks} />}
        {decision.ask ? (
          <p className="muted">
            {[turnsLeftLine(health), c && "bwKey" in c ? bwRunsLeftLine(c.bwKey) : null, `asks ${decision.ask.sites.length === 1 ? "1 site" : `${decision.ask.sites.length} sites`} when the results are in`].filter(Boolean).join(" · ")}.{" "}
            {c && "transport" in c && c.transport === "bloomwinnow" ? bwBudgetLine(decision.ask.sites) : TAKES_MINUTES}
          </p>
        ) : (
          <p className="muted">The panel will not be asked with this search: {decision.why}. “add panel search” stays beside the results.</p>
        )}
      </div>
    );
  }

  return (
    <FourPanelShell
      initialOpen={initialPanels}
      onMain={onShellMain}
      onUserResize={onUserResize}
      minSizes={minSizes}
      topLeftExtra={(info) => (
        <>
          <button type="button" className="shellCircle" onClick={toggleTheme} aria-label={theme === "dark" ? "light theme" : "dark theme"}>
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button type="button" className="shellCircle" onClick={info.closeAll} aria-label="close all panels">
            <Cross size={18} />
          </button>
        </>
      )}
      left={() => (
        <div className="leftBody">
          <a
            className="wordmarkLink" aria-label="googlong — start over"
            href="/"
            onClick={(e) => {
              e.preventDefault();
              setInput("");
              setQuery("");
              setResp(null);
              setDomainView(null);
              setDomainQuery("");
              setDomainQueryScope(null);
              setDomainScope(null);
              rangeRef.current = { floor: null, ceiling: null };
              setFloor(null);
              setCeiling(null);
              writeUrl("", null, null, cseRef.current);
            }}
          >
            <Wordmark />
          </a>
          {domainSearchable && domainView && <DomainHistory domain={domainView} current={domainQuery} currentScope={domainQueryScope} onPick={(q, scope) => searchDomain(q, scope)} />}
          <History visits={history} current={query} onPick={(v) => replayVisit(v)} onClear={clearHistory} />
        </div>
      )}
      top={() => (
        <MeasuredPanel onHeight={onTopHeight} onFirstRow={setTopRow} className="topBody">
        <form onSubmit={submit} className="searchbar">
          <input
            ref={searchBoxRef}
            type="search"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={domainSearchable ? `search every page of ${domainView}…` : SEARCH_HINT}
            autoFocus
            autoComplete="off"
            list="history"
          />
          <datalist id="history">
            {history.map((h) => (
              <option key={h.q} value={h.q} />
            ))}
          </datalist>
          {domainSearchable && domainScope && domainScope.prefixes.length > 0 && (
            <span className="scopeChip" title="every search of this domain is limited to these branches until cleared">
              in: {scopeLabel(domainScope)}
              <button type="button" className="scopeClear" aria-label={`search all of ${domainView}, not only ${scopeLabel(domainScope)}`} onClick={() => setDomainScope(null)}>
                ×
              </button>
            </span>
          )}
          {!domainSearchable && (
          <label className="csetoggle" title="restrict to the curated domain corpus">
            <input
              type="checkbox"
              checked={cseOn}
              onChange={(e) => toggleCse(e.target.checked)}
            />
            cse
          </label>
          )}
          <button type="submit" className="primary" disabled={loading}>Search</button>
          <button type="button" className="ghost" onClick={() => setShowSettings((s) => !s)} aria-label="settings">⚙</button>
        </form>

        {cseOn && corpusCount > 0 && (
          <div className="rangerow">
            <RangeSlider
              notches={cseNotches}
              floorIndex={Math.max(0, Math.min(corpusCount - 1, cseDraft.min - 1))}
              ceilIndex={Math.max(0, Math.min(corpusCount - 1, (cseDraft.max ?? corpusCount) - 1))}
              onChange={moveCseHandle}
              onCommit={commitCse}
              format={(n) => `#${n}`}
            />
            <span className="rangelabel muted">
              domains {cseDraft.min} to {cseDraft.max ?? corpusCount}
              {num(resp?.cseMatched) !== null && <> · {resp?.cseMatched} matched</>}
            </span>
          </div>
        )}

        {/* The video roster is a second rank window: a video or a caption hit is placed by its
            YouTube channel, not by a domain, so it needs a slider of its own. */}
        {cseOn && channelCount > 0 && (
          <div className="rangerow">
            <RangeSlider
              notches={channelNotches}
              floorIndex={Math.max(0, Math.min(channelCount - 1, vidDraft.min - 1))}
              ceilIndex={Math.max(0, Math.min(channelCount - 1, (vidDraft.max ?? channelCount) - 1))}
              onChange={moveVidHandle}
              onCommit={commitVid}
              format={(n) => `#${n}`}
            />
            <span className="rangelabel muted">
              channels {vidDraft.min} to {vidDraft.max ?? channelCount}
            </span>
          </div>
        )}

        {cseOn && filmCount > 0 && (
          <div className="rangerow">
            <RangeSlider
              notches={filmNotches}
              floorIndex={Math.max(0, Math.min(filmCount - 1, filmDraft.min - 1))}
              ceilIndex={Math.max(0, Math.min(filmCount - 1, (filmDraft.max ?? filmCount) - 1))}
              onChange={moveFilmHandle}
              onCommit={() => {
                setFilmApplied(filmDraft);
                rememberWindow("film", filmDraft);
              }}
              format={(n) => `#${n}`}
            />
            <span className="rangelabel muted">
              films {filmDraft.min} to {filmDraft.max ?? filmCount}
            </span>
          </div>
        )}

        {cseOn && paperCount > 0 && (
          <div className="rangerow">
            <RangeSlider
              notches={paperNotches}
              floorIndex={Math.max(0, Math.min(paperCount - 1, paperDraft.min - 1))}
              ceilIndex={Math.max(0, Math.min(paperCount - 1, (paperDraft.max ?? paperCount) - 1))}
              onChange={movePaperHandle}
              onCommit={() => {
                setPaperApplied(paperDraft);
                rememberWindow("paper", paperDraft);
              }}
              format={(n) => `#${n}`}
            />
            <span className="rangelabel muted">
              papers {paperDraft.min} to {paperDraft.max ?? paperCount}
            </span>
          </div>
        )}

        {results.length > 0 && (
          <div className="rangerow">
            {notches.length > 0 && (
              <RangeSlider
                notches={notches}
                floorIndex={floorIndex}
                ceilIndex={ceilIndex}
                onChange={moveHandle}
                onCommit={commitRange}
                format={fmtNotch}
              />
            )}
            <span className="rangelabel muted">
              {notches.length > 0 && (
                <>
                  {fmtNotch(notches[floorIndex])} to {fmtNotch(notches[ceilIndex])} ·{" "}
                </>
              )}
              {shownCount} of {results.length} shown
            </span>
            {dimmedCount > 0 && (
              <button
                type="button"
                className="ghost small"
                onClick={() => setSettings({ ...settings, hideDimmed: !settings.hideDimmed })}
              >
                {settings.hideDimmed ? "show dimmed" : "hide dimmed"}
              </button>
            )}
          </div>
        )}

        {showSettings && (
          <div className="settings">
            <label>
              words / minute
              <input type="number" min={50} max={1000} value={settings.wpm}
                onChange={(e) => setSettings({ ...settings, wpm: Number(e.target.value) || DEFAULT_SETTINGS.wpm })} />
            </label>
            <label title="Summaries and backstories are written in this language, whatever language the source is in. Titles are never translated.">
              summary language
              <input
                type="text"
                size={8}
                value={settings.language}
                placeholder="en"
                onChange={(e) =>
                  setSettings({ ...settings, language: e.target.value.slice(0, 35) })
                }
              />
            </label>
            <fieldset className="sources">
              <legend>sources</legend>
              {SOURCE_LABELS.filter(({ value }) => visiting || value !== "wikipedia").map(({ value, label }) => {
                const available = usage?.sourcesAvailable?.[value] !== false;
                // In cse mode a source no list can narrow is not searched. The box keeps the
                // user's non-cse choice and goes inert, rather than being silently unticked:
                // turning cse off must give them back the search they had.
                const uncurated = cseOn && skippedSources.includes(value);
                return (
                  <label
                    key={value}
                    className={`srcopt${uncurated ? " inert" : ""}`}
                    title={
                      uncurated
                        ? neverCurated(value)
                          ? "no curated list yet"
                          : "this modality's list is set to none"
                        : OPT_IN_SOURCES.includes(value)
                          ? "books, audio and video by title, subject and description; asked only when ticked"
                          : undefined
                    }
                  >
                    <input
                      type="checkbox"
                      checked={settings.sources.includes(value)}
                      disabled={!available || uncurated}
                      onChange={(e) =>
                        setSettings({
                          ...settings,
                          sources: e.target.checked
                            ? [...settings.sources, value]
                            : settings.sources.filter((v) => v !== value),
                        })
                      }
                    />
                    {label}
                    {!available && <span className="nokey"> no key</span>}
                    {available && uncurated && (
                      <span className="nokey">
                        {" "}
                        {neverCurated(value) ? "no list" : "off"}
                      </span>
                    )}
                  </label>
                );
              })}
            </fieldset>
            {/* On by default. Off restores the previous path exactly — ambiguity check, derive,
                search — rather than a stripped-down version of the new one, which is why the old
                picker is still its own component and its own state. */}
            <label className="srcopt" title="choose how each search is asked before it runs">
              <input
                type="checkbox"
                checked={settings.interactive !== false}
                onChange={(e) => setSettings({ ...settings, interactive: e.target.checked })}
              />
              pick how to search
            </label>
            <label className="srcopt">
              <input
                type="checkbox"
                checked={settings.videoTranscripts}
                onChange={(e) => setSettings({ ...settings, videoTranscripts: e.target.checked })}
              />
              video transcripts
            </label>
            {cseOn && (
              <fieldset className="sources">
                <legend>curated sets</legend>
                {(["web", "video", "film", "paper"] as const).map((modality) => (
                  <label
                    key={modality}
                    className={`srcopt${settings.cseSets[modality] === "none" ? " inert" : ""}`}
                    title={
                      settings.cseSets[modality] === "none"
                        ? "no list chosen, so this modality is not searched in curated mode"
                        : undefined
                    }
                  >
                    {modality}
                    <select
                      value={settings.cseSets[modality]}
                      onChange={(e) => chooseSet(modality, e.target.value)}
                    >
                      {/* "none" used to mean "do not narrow this modality", which in a mode
                          whose purpose is curation meant showing it uncurated. It now means
                          off, and says so. */}
                      <option value="none">none — not searched</option>
                      {setsFor(modality).map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.label} ({x.count})
                        </option>
                      ))}
                      <option value="custom">custom…</option>
                    </select>
                  </label>
                ))}
                {(["web", "video", "film", "paper"] as const).some((m) => settings.cseSets[m] === "custom") && (
                  <div className="customset">
                    <textarea
                      value={customText}
                      onChange={(e) => setCustomText(e.target.value)}
                      placeholder={customPlaceholder(settings.cseSets)}
                      rows={5}
                    />
                    {(["web", "video", "film", "paper"] as const)
                      .filter((m) => settings.cseSets[m] === "custom")
                      .map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="ghost small"
                          disabled={customSaving !== null || customText.trim() === ""}
                          onClick={() => void saveCustomSet(m)}
                        >
                          {customSaving === m ? "saving…" : `save as ${m} set`}
                        </button>
                      ))}
                  </div>
                )}
              </fieldset>
            )}
            <fieldset className="sources">
              <legend>video engines</legend>
              {(["google", "youtube", "vimeo"] as const).map((e) => {
                // Vimeo needs a token the project does not have yet; the box says so rather
                // than offering a switch that does nothing.
                const noToken = e === "vimeo" && usage?.sourcesAvailable?.video !== false && !VIMEO_READY;
                return (
                  <label key={e} className="srcopt">
                    <input
                      type="checkbox"
                      checked={settings.videoEngines[e]}
                      disabled={noToken}
                      onChange={(ev) =>
                        setSettings({
                          ...settings,
                          videoEngines: { ...settings.videoEngines, [e]: ev.target.checked },
                        })
                      }
                    />
                    {e}
                    {noToken && <span className="nokey"> no token</span>}
                  </label>
                );
              })}
            </fieldset>
            <fieldset className="sources">
              <legend>books</legend>
              <label className="srcopt">
                view
                <select
                  value={settings.books.filter}
                  onChange={(e) =>
                    setSettings({ ...settings, books: { ...settings.books, filter: e.target.value } })
                  }
                >
                  <option value="">any</option>
                  <option value="full">full view</option>
                  <option value="partial">preview</option>
                  <option value="ebooks">ebooks</option>
                </select>
              </label>
              <label className="srcopt">
                content
                <select
                  value={settings.books.printType}
                  onChange={(e) =>
                    setSettings({ ...settings, books: { ...settings.books, printType: e.target.value } })
                  }
                >
                  <option value="all">all</option>
                  <option value="books">books</option>
                  <option value="magazines">magazines</option>
                </select>
              </label>
              <label className="srcopt">
                lang
                <input
                  className="lang"
                  value={settings.books.lang}
                  maxLength={2}
                  onChange={(e) =>
                    setSettings({
                      ...settings,
                      books: { ...settings.books, lang: e.target.value.toLowerCase() },
                    })
                  }
                />
              </label>
            </fieldset>
            <label>
              order
              <select
                value={settings.order}
                onChange={(e) => setSettings({ ...settings, order: e.target.value as Settings["order"] })}
              >
                <option value="graded">graded</option>
                <option value="longest">longest first</option>
                <option value="relevance">relevance</option>
              </select>
              {/* The grades are the pages, so there is no tab-less graded mode: this chooses the
                  order WITHIN a page, not whether the page break exists. */}
              <span className="hint">orders results within each grade tab</span>
            </label>
            <label>
              exa mode
              <select value={settings.type}
                onChange={(e) => setSettings({ ...settings, type: e.target.value as Settings["type"] })}>
                {(["keyword", "neural"] as const).map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <label>
              category
              <select value={settings.category}
                onChange={(e) => setSettings({ ...settings, category: e.target.value })}>
                {CATEGORIES.map((c) => <option key={c.value} value={c.value}>{c.label}</option>)}
              </select>
            </label>
            <label>
              enrich
              <select value={settings.enrich ? "on" : "off"}
                onChange={(e) => setSettings({ ...settings, enrich: e.target.value === "on" })}>
                <option value="on">on</option>
                <option value="off">off</option>
              </select>
            </label>
            {/* Default off. A derivation rewrites what was asked, so whether it belongs on the
                page by default is a decision to make after looking at some — and while this is
                only a display, turning it on changes nothing about what is searched. */}
            <label>
              show derivation
              <select value={settings.showDerivations ? "on" : "off"}
                onChange={(e) => setSettings({ ...settings, showDerivations: e.target.value === "on" })}>
                <option value="off">off</option>
                <option value="on">on</option>
              </select>
            </label>
            {/* Separately off, because this is the one trigger that spends on an input that is
                otherwise free. With it off the line still says a query mixes scripts, so the
                signal costs nothing and only the remedy does. */}
            {settings.showDerivations && (
              <label>
                cross-script
                <select value={settings.crossScript ? "on" : "off"}
                  onChange={(e) => setSettings({ ...settings, crossScript: e.target.value === "on" })}>
                  <option value="off">off</option>
                  <option value="on">on</option>
                </select>
              </label>
            )}
            <span className="muted grow">
              {usage && (
                <>
                  this month: {usage.searches} searches · exa ${usage.costDollars.toFixed(2)} · gemini $
                  {usage.geminiCostDollars.toFixed(2)} ({usage.geminiCalls} calls)
                </>
              )}
            </span>
            <span className="muted">{user.email ?? "not signed in"}</span>
            <button type="button" className="ghost" onClick={clearHistory} disabled={history.length === 0}>
              clear history{history.length ? ` (${history.length})` : ""}
            </button>
            {visiting && (
              <button type="button" onClick={() => setShowKeys(true)}>your keys</button>
            )}
            {user.uid === GUEST ? (
              <button type="button" onClick={signInNow}>sign in with Google</button>
            ) : (
              <button type="button" className="ghost" onClick={() => logOut()}>sign out</button>
            )}
          </div>
        )}
        {asking && <p className="muted">checking what you meant…</p>}
        {/* The picker. Nothing has been searched yet — a search is a paid call, so the reading the
            reader is about to reject is not bought speculatively.

            The words they typed are ALWAYS the first option and are added here rather than by the
            model, the same structural guarantee A10 makes: a picker offering four interpretations
            and not the words someone typed is a worse failure than no picker. It is also the
            default-focused control, so a wrong ambiguity judgment costs one keypress rather than a
            decision — the reader can press Enter without reading four explanations.

            Each option shows the query it will run beside its explanation, so the choice is
            checkable against the thing rather than against our prose about the thing. */}
        {legacyPicker && (
          <section className="picker" aria-label="which did you mean">
            <p className="muted">
              “{legacyPicker.input}” could mean different things. Search it as typed, or pick one:
            </p>
            <ol className="readings">
              <li>
                <button
                  type="button"
                  className="reading asTyped"
                  autoFocus
                  onClick={() => runSearch(legacyPicker.input)}
                >
                  <code>{legacyPicker.input}</code>
                  <span className="muted"> — search exactly what I typed</span>
                </button>
              </li>
              {legacyPicker.readings.map((r) => (
                <li key={r.query}>
                  <button type="button" className="reading" onClick={() => runSearch(r.query)}>
                    <code>{r.query}</code>
                    <span className="muted"> — {r.why}</span>
                  </button>
                </li>
              ))}
            </ol>
          </section>
        )}
        {/* Two menus for one input: what the index would be asked on the left, what the panel would
            be asked on the right. Nothing has been searched — a search is a paid Exa call, so the
            reading the reader is about to replace is not bought speculatively.

            The words they typed are ALWAYS on screen, inserted by code in `buildPicker` and never
            asked of the model — the same structural guarantee A10 makes. They appear in exactly one
            column, the one their shape suits: `mercury` is not a brief for a research panel, and 36
            words of prose is not a query for a keyword index.

            Radio, not buttons: the previous picker searched on click, so every row was a commitment
            and a second column could not exist. One choice a side, and Enter — which is the form's
            own submit, so a reader who wants what they typed presses one key without reading a line
            of it. */}
        {picker && (
          <form
            className="columns"
            aria-label="how should this be searched"
            onSubmit={(e) => {
              e.preventDefault();
              if (blankOther(picker)) return;
              runChosen(chosenFrom(picker), picker);
            }}
          >
            <p className="muted">
              “{picker.input}” — {visiting ? "pick what to search for, or press Enter to accept." : "pick how to ask the index and what to ask the panel, or press Enter to accept both."}
            </p>
            <div className="columnsGrid">
              {(visiting ? (["left"] as const) : (["left", "right"] as const)).map((side: "left" | "right") => {
                const items = side === "left" ? picker.left : picker.right;
                const chosen = side === "left" ? picker.leftPick : picker.rightPick;
                const on = side === "left" ? picker.leftOn : picker.rightOn;
                return (
                  <fieldset key={side} className="column">
                    <legend>{side === "left" ? "search the index for" : "ask the panel for"}</legend>
                    {items.length === 0 ? (
                      // Not an error, and not silence either: the reader should be told which half
                      // of the choice was not offered rather than wonder what the empty box means.
                      <p className="muted">
                        {side === "left"
                          ? "nothing else to offer — your words go to the index as they are"
                          : "nothing to offer — the panel gets your words"}
                      </p>
                    ) : (
                      items.map((it) => (
                        <label key={it.text} className={it.verbatim ? "pick verbatim" : "pick"}>
                          <input
                            type="radio"
                            name={`column-${side}`}
                            checked={on === "pick" && chosen === it.text}
                            onChange={() => setPicker(pickIn(picker, side, it.text))}
                          />
                          <code>{it.text}</code>
                          <span className="muted"> — {it.why}</span>
                        </label>
                      ))
                    )}
                    {/* "other": the words typed, in a box, for line edits. Focusing or typing in it
                        selects it; the index side then takes exactly the path a picked row takes,
                        and the panel side sends the text byte for byte. */}
                    <label className="pick other">
                      <input
                        type="radio"
                        name={`column-${side}`}
                        checked={on === "other"}
                        onChange={() => setPicker(otherIn(picker, side))}
                      />
                      <span className="muted">other</span>
                      <textarea
                        className="otherText"
                        rows={2}
                        aria-label={side === "left" ? "other words to search the index for" : "other words to ask the panel for"}
                        value={side === "left" ? picker.leftOther : picker.rightOther}
                        onFocus={() => setPicker((p) => (p ? otherIn(p, side) : p))}
                        onChange={(e) => {
                          const text = e.target.value;
                          setPicker((p) => (p ? otherIn(p, side, text) : p));
                        }}
                      />
                    </label>
                    {side === "right" && (
                      <>
                        <label className="pick skip">
                          <input type="radio" name="column-right" checked={on === "skip"} onChange={() => setPicker(skipPanel(picker))} />
                          <span>skip panel search</span>
                          <span className="muted"> — nothing is asked now; “add panel search” is offered beside the results</span>
                        </label>
                        {on !== "skip" && !visiting && pickerPanelBox(picker)}
                      </>
                    )}
                  </fieldset>
                );
              })}
            </div>
            <div className="columnsActions">
              <button type="submit" autoFocus disabled={!!blankOther(picker)}>
                search
              </button>
              {blankOther(picker) && <span className="muted">{blankOther(picker)}</span>}
              <button type="button" className="ghost" onClick={() => setPicker(null)}>
                cancel
              </button>
            </div>
          </form>
        )}
        </MeasuredPanel>
      )}
      right={() => (
        <div className="rightBody">
          {visiting ? (
            <p className="muted railNote">
              The panel asks ChatGPT, Claude and Gemini on somebody's own subscriptions, through a computer at their home. Here that is the owner's, so it is
              theirs alone. In your own copy of googlong it is yours.
            </p>
          ) : resp?.key && resp.complete !== false ? (
            <SeatsPanel key={resp.key} searchKey={resp.key} brief={brief ?? asTyped ?? query} resultUrls={results.map((r) => r.url)} refresh={seatRefresh} autoNote={autoNote} />
          ) : (
            <p className="muted railNote">After a search, the panel can be asked about it here.</p>
          )}
          {/* An old search's duo result, from before the seats: shown as stored, read-only. */}
          {agentic && duo && duo.status !== "absent" && duo.status !== "off" && (
            <div className="legacyDuo">
              <p className="muted railNote">From the earlier AI panel, before the sites could be asked directly:</p>
              <AlsoFound {...agentic} />
            </div>
          )}
        </div>
      )}
      bottom={(info) => (
        <MeasuredPanel onHeight={onBottomHeight}>
          {domainView && !visiting ? (
            <DomainMap
              key={domainView}
              domain={domainView}
              rec={domainRec?.domain === domainView ? domainRec : null}
              wpm={settings.wpm}
              height={autoMapHeight(info.viewport.height)}
              panel={info.open ? { dragged: bDragged, size: info.size, room: info.room } : null}
              onSearchScope={(scope) => {
                // The chip, not a search: the reader's next query is the one that spends.
                setDomainScope(scope.prefixes.length > 0 ? scope : null);
                openSearch("select");
              }}
              onChanged={() => setDomainBump((b) => b + 1)}
            />
          ) : (
            <MapIntro example={visiting} />
          )}
        </MeasuredPanel>
      )}
      main={() => showKeys && user ? (
        <div className="mainBody">
          <KeysPanel uid={user.uid} onClose={() => setShowKeys(false)} onSaved={refreshUsage} onForgotten={() => { setHistory([]); storeHistory([]); setResp(null); }} />
        </div>
      ) : domainView && visiting ? (
        <div className="mainBody">
          <p className="muted">
            A page for a whole site lists and stores that site's text, in storage somebody pays for. Here that is the owner's, so it is theirs alone. In your own
            copy of googlong it is yours. <a href="/">Search the web instead</a>, or <a href="/?example">see such a map of paulgraham.com</a>.
          </p>
        </div>
      ) : domainView ? (
        <div className="mainBody">
          {domainSearchable && domainQuery && (
            <DomainResults domain={domainView} query={domainQuery} language={settings.language} wpm={settings.wpm} scope={domainQueryScope} />
          )}
          <DomainPage key={domainView} domain={domainView} onRecord={setDomainRec} refresh={domainBump} />
        </div>
      ) : (
        <div className="mainBody">
        {!resp && !loading && !error && <EmptyState onStart={(text) => {
          if (text) setInput(text);
          openSearch("end");
        }} />}
        {!resp && !loading && !error && visiting && (
          <Welcome signedIn={user.uid !== GUEST} onSignIn={signInNow} onKeys={() => setShowKeys(true)} onTry={(words) => runSearch(words)} />
        )}
        {error && <p className="error">{error}</p>}
        {/* **The replacement is visible and reversible in the same view.**
            A derived query that drops something load-bearing searches a different question from
            the one asked, and the searcher's own words are the only evidence of the difference —
            so this cannot be a line in a footer under the results. It sits above them, states what
            actually went to the engines, shows what was typed, and offers the literal search back
            in one click. The risk is the user's to carry; being unable to see it is not. */}
        {asTyped && (
          <section className="replaced" aria-label="what was searched">
            <p>
              searched <strong className="replacedQ">“{query}”</strong>
            </p>
            <p className="muted">
              derived from your words: “{asTyped}”
              {" · "}
              <button type="button" className="linkish" onClick={() => runSearch(asTyped)}>
                search exactly what I typed
              </button>
            </p>
          </section>
        )}
        {loading && <p className="muted">searching…</p>}

        {!loading && resp && (
          <>
            {/* What each source was actually asked, above the results it produced.

                The source list comes from the RUN — `sourceStatus` and `askedAs` are what this
                response carries — and deliberately not from `settings.sources`, which is the
                current state of the toggles and can have moved since the search. A panel built
                from the checkboxes would describe a search nobody ran, and would drift further
                with every toggle, which is the same hazard as a cached value outliving its
                producer. On page 2 and on a partial refresh this is that run's record, because
                the response is. */}
            <AskedPanel
              typed={query}
              input={{
                sources: SOURCE_LABELS.map((s) => s.value).filter(
                  (v) => v in (resp.sourceStatus ?? {}) || v in (resp.askedAs ?? {})
                ),
                askedAs: resp.askedAs,
                sourceStatus: resp.sourceStatus ?? {},
                counts: resp.counts ?? {},
                onebrowserSkipped: resp.onebrowserSkipped,
              }}
            />
            {/* How this search went: every call, from the events the search stored. Beneath the
                asked panel and closed by default; a cached search says it was served from the
                cache before showing the trace of the visit that wrote it. */}
            <TracePanel traces={resp.traces} stages={traceStages} cached={resp.cached} />
            {results.length > 0 && (
              <p className="printhead">
                {printHeader}
                {storedOld && (
                  <>
                    {" · "}
                    <button type="button" className="ghost" onClick={runAgain} title="search these words again now, as a new search">
                      stored result · run again
                    </button>
                  </>
                )}
              </p>
            )}
            {/* Page numbers, the way an ordinary search page works. The grade groups order the
                list; the page is a window onto it rather than a filter nobody chose. */}
            {pages.length > 1 && (
              <nav className="tiers" aria-label="page">
                {pages.map((_, i) => (
                  <button
                    key={i}
                    type="button"
                    className={`tiertab${i === current ? " on" : ""}`}
                    aria-current={i === current ? "page" : undefined}
                    onClick={() => setPage(i)}
                  >
                    {i + 1}
                  </button>
                ))}
                {/* Plain text, never a control: there is nothing to do about it. It sits inside the
                    row that already exists, so it cannot push the results down — see
                    `showsRefinedNotice`, where the same condition is also the reason there is
                    something to announce. */}
                {showsRefinedNotice({
                  order: settings.order,
                  round2Count: Object.keys(round2).length,
                  pageCount: pages.length,
                }) && <span className="refinednote">order refined by a second grading round</span>}
              </nav>
            )}
            {shownCount === 0 && results.length > 0 && (
              <p className="muted">nothing left after the reading-time and source filters.</p>
            )}
            <ol className="results">
              {(pages[current] ?? []).map((x) => card(x, isDimmed(x)))}
            </ol>

            <footer className="status">
              <span>
                {/* What is on this page, then what the filters left, then the whole search —
                    three different numbers that a single "showing N of M" used to blur. */}
                showing {pages[current]?.length ?? 0} of {shownCount}
                {shownCount !== results.length && <> · {results.length} in all</>}
                {pages.length > 1 && <> · page {current + 1} of {pages.length}</>}
                {dimmedCount > 0 && <> · {dimmedCount} dimmed</>}
                {measuring > 0 && <> · measuring {measuring}…</>}
                {estimating > 0 && <> · estimating {estimating}…</>}
                {enrichPending > 0 && <> · annotating {enrichPending}…</>}
                {grading && <> · grading…{visiting && !loadKeys(user.uid).gemini && " (free AI, up to a minute)"}</>}
                {gradeNote && !grading && <> · {gradeNote}</>}
                {resp.cseExhausted && <> · sources exhausted</>}
                {notCuratedLine(skippedSources, sourceLabel) && <> · {notCuratedLine(skippedSources, sourceLabel)}</>}
                {notReported.map((n) => (
                  <span key={n}> · {n}</span>
                ))}
              {Object.entries(resp.onebrowserFallbacks ?? {}).map(([src, code]) => (
                <span key={src}> · {sourceLabel(src as SourceName)} fell back ({code})</span>
              ))}
              </span>
              {/* What the grader thought it was asked, and how it spread the letters. A
                  misread request explains a bad order at a glance, and a list that came back
                  all one letter says the grade did no sorting — both are things the reader
                  should be able to see rather than infer from a list that feels wrong. */}
              {interpretation && (
                <span className="muted interpretation">
                  read your request as: “{interpretation}”
                  {" · "}
                  {gradeSpread(distribution)}
                </span>
              )}
              {/* Every form this input takes. None of them drove this search: the list came from
                  the query as typed, which is also always the first form shown. The term count is
                  reported because it is what the model was handed, not because anything branches
                  on it — the length gate is retired. */}
              {/* **A surface that says which kind of nothing it is.** With the setting on, an
                  absent line used to mean the request was in flight, or had failed, or had been
                  stranded by its own stamp — four causes, one rendering, and a reader with no way
                  to tell a broken feature from a slow one. Only "off" renders nothing now, and
                  that silence is the reader's own choice. */}
              {derivState === "pending" && (
                <span className="muted interpretation">derivation: working…</span>
              )}
              {derivState === "failed" && (
                <span className="muted interpretation">
                  derivation: unavailable — the results are unaffected, nothing here was searched
                </span>
              )}
              {derivState === "ready" &&
                derivation &&
                derivationLines(derivation).map((line, i) => (
                  <span key={line} className="muted interpretation">
                    {i === 0 ? "derivation: " : ""}
                    {line}
                    {i === 0 ? " · not searched, display only" : ""}
                  </span>
                ))}
              {numResults < RESULTS_CAP && (
                <button
                  className="ghost"
                  onClick={fetchMore}
                  // Asking for more before the stream finishes would restart it mid-flight.
                  disabled={resp.complete === false}
                >
                  {resp.complete === false ? "still searching…" : `fetch ${RESULTS_STEP} more`}
                </button>
              )}
              <span className="muted">
                {/*
                  Results *or* a note. A source that found nothing and has nothing to say is
                  noise and stays hidden; one that found nothing and can say why is the
                  opposite. tv is the case that matters: its note explains the zero — only
                  five of the query's words reach GDELT's index — so hiding the chip hid the
                  explanation exactly when it was worth reading.
                */}
                {SOURCE_LABELS.filter(
                  ({ value }) => (resp.counts?.[value] ?? 0) > 0 || !!resp.sourceNotes?.[value]
                ).map(
                  ({ value, label }, i) => {
                    // A note says the source worked but not on quite the question asked — tv
                    // can only send GDELT five words, so it says which five. The source keeps
                    // its ordinary styling: this is not a failure, and dressing it as one would
                    // be worse than saying nothing.
                    const note = resp.sourceNotes?.[value];
                    return (
                      <span key={value} title={note}>
                        {i > 0 && " · "}
                        {label} {resp.counts?.[value] ?? 0}
                        {/* The note goes in the line itself, not only on hover: a count of
                            what a source found says nothing without what it dropped, and "0"
                            beside "25 dropped: missing terms" is the whole story of that
                            source for that query. The line is already `.muted`, so the
                            parenthetical inherits it — no extra class, and none invented. */}
                        {note && ` (${note})`}
                      </span>
                    );
                  }
                )}
                {/* Which retrieval mode Exa ran. On screen because nothing said so before, and
                    every cached search for a week ran the router while the server code carried a
                    comment claiming keyword was the default. A mode nobody can see is a mode
                    nobody notices changing. */}
                {/* What Exa says it billed, not what we asked for. The failure this keeps
                    catching — a `?? "keyword"` that never fired, an `auto` nobody could see — is
                    always a label asserting something nobody checked, so the label is now the
                    vendor's own answer. When Exa does not say, the card says so. */}
                {settings.sources.includes("exa") &&
                  (!visiting || "exa" in (resp.sourceStatus ?? {})) &&
                  (resp.exaResolved ? (
                    <> · exa: {resp.exaResolved}</>
                  ) : (
                    <span title="Exa did not report which retrieval it ran; this is the mode we asked for">
                      {" "}· exa: {settings.type} (unverified)
                    </span>
                  ))}
              </span>
              <span className="muted grow right">
                {resp.cached
                  ? "cached"
                  : resp.refreshed?.length
                    ? // A partial hit: everything else came from the cache entry, so this sits
                      // where "cached" would and says which sources were actually re-run.
                      `refreshed ${resp.refreshed.map((r) => sourceLabel(r)).join(", ")}`
                    : resp.costDollars !== null && !(visiting && resp.costDollars === 0)
                      ? `$${resp.costDollars.toFixed(3)}`
                      : ""}
              </span>
            </footer>

          </>
        )}
        </div>
      )}
    />
  );
}

/** Stable, collision-free element ids per card, for the transcript panel's jump anchors. */
function domIdFor(url: string): string {
  let h = 0;
  for (let i = 0; i < url.length; i++) h = (h * 31 + url.charCodeAt(i)) | 0;
  return `t${(h >>> 0).toString(36)}`;
}


// Many blogs report the site name as the author ("languagehat" on languagehat.com);
// showing it next to the domain is pure repetition.
function showAuthor(author: string | null, domain: string): boolean {
  if (!author) return false;
  return author.trim().toLowerCase() !== domain.split(".")[0].toLowerCase();
}

function Result({
  r,
  wpm,
  query,
  enrich,
  measure,
  verdict,
  uiLang,
  dimmed,
  alsoFoundByPanel,
  estimate = null,
  lengthUnknown = false,
  estimating = false,
}: {
  r: SearchResultItem;
  /**
   * The hit's length when it has none of its own: stated, a catalogue's, or its class's
   * (`lengthEstimate.ts`). Null for a measured hit and for one of unknown length.
   */
  estimate?: MinutesEstimate | null;
  /** No length and no estimate: the card says "length unknown" once nothing is pending. */
  lengthUnknown?: boolean;
  /** A catalogue is being asked: the card says "measuring…" meanwhile. */
  estimating?: boolean;
  wpm: number;
  query: string;
  enrich: EnrichState | undefined;
  measure: MeasureState | undefined;
  /** The grader's verdict, absent until it returns and for ever if it failed. */
  verdict: Verdict | undefined;
  /** The reader's language, for the title and for naming the language it was translated from. */
  uiLang: string;
  dimmed?: boolean;
  alsoFoundByPanel?: boolean;
}) {
  const date = fmtDate(r.publishedDate);
  const done = enrich?.status === "done" ? enrich.data : null;
  const page = done?.page ?? null;
  const title = page && isJunkTitle(r.title, r.url) ? page.title || r.title : r.title;
  // The reader's language for the link text, the published title kept on hover as the citation
  // form. Only when a summary was written: a hit with no summary keeps its raw title rather than
  // buying a call of its own just to translate it.
  const shownTitle = titleView(title, page, uiLang);
  const incomplete = page !== null && page.access !== "full";
  const words = effectiveWords(r, enrich, measure);
  const measuredWords = r.words ?? (measure?.status === "done" ? measure.words : null);

  const isBook = r.kind === "book";
  const isVideo = r.kind === "video";
  // Serper answers with a brand mark when it has no still; that is not a thumbnail of anything.
  const thumb = r.kind === "video" ? usableThumbnail(r) : null;
  const isPaper = r.kind === "paper";
  const isPodcast = r.kind === "podcast";
  const isAudio = r.kind === "audio";
  const isBroadcast = r.kind === "broadcast";
  const isFilm = r.kind === "film";
  const airMinutes = isBroadcast ? effectiveMinutes(r, enrich, measure, wpm) : null;
  const listenMinutes = isPodcast ? effectiveMinutes(r, enrich, measure, wpm) : null;
  // A summary written from the video's page copy instead of its captions says so: the card
  // otherwise reads exactly like one that quotes what was actually said.
  const pageTypeLabel =
    page?.pageType === "video" && page.access === "unknown"
      ? "video · from description"
      : // The page could not be read, so the summary is written from the search snippet. Thin,
        // and it says so, rather than passing for a summary of something we read.
        page?.fromSnippet
        ? `${page.pageType} · from snippet`
        : page?.pageType;
  const watchMinutes = isVideo ? effectiveMinutes(r, enrich, measure, wpm) : null;
  const durationSec = num(r.durationSec);
  // A truncated extraction is a floor, not a total: the page is at least this long.
  const truncated = r.truncated === true || (measure?.status === "done" && measure.truncated === true);

  let time: React.ReactNode;
  if (estimate) {
    time = <EstimateTime est={estimate} />;
  } else if (lengthUnknown && (estimating || measure?.status === "pending" || enrich?.status === "pending")) {
    time = <span className="time unmeasured">measuring…</span>;
  } else if (lengthUnknown) {
    time = <span className="time unmeasured">length unknown</span>;
  } else if (isFilm && r.runtimeSource === "wikidata" && num(r.durationSec)) {
    time = <span className="time">{fmtMinutes(num(r.durationSec)! / 60)} film</span>;
  } else if (isBroadcast) {
    // The archive plays a minute around each moment, not the programme, so the runtime is the
    // programme's and the qualifier says which of the two you are being told.
    time =
      airMinutes === null ? (
        <span className="time unmeasured">length unknown</span>
      ) : (
        <span className="time">
          {fmtMinutes(airMinutes)} {r.runtimeSource === "clips" ? "of clips" : "broadcast"}
        </span>
      );
  } else if (isPodcast) {
    // Listening time is fixed by the recording, like watch time; wpm never touches it.
    time =
      listenMinutes === null ? (
        <span className="time unmeasured">length unknown</span>
      ) : (
        <span className="time">
          {fmtMinutes(listenMinutes)} listen{num(done?.durationSec) === null ? " (est.)" : ""}
        </span>
      );
  } else if (isAudio) {
    // The recording's own length; `estimate` or `lengthUnknown` above took it when there is none.
    time = <span className="time">{fmtMinutes(effectiveMinutes(r, enrich, measure, wpm) ?? 0)} listen</span>;
  } else if (isVideo) {
    // Watch time is fixed by the recording; words per minute has nothing to say about it.
    time =
      watchMinutes === null ? (
        <span className="time unmeasured">length unknown</span>
      ) : (
        <span className="time">
          {fmtMinutes(watchMinutes)} watch{durationSec === null ? " (est.)" : ""}
        </span>
      );
  } else if (isPaper && measuredWords === null && paperPageCount(r) !== null && words !== null) {
    // Estimated from a page range, not read: the card says so rather than implying a measurement.
    time = (
      <span className="time">
        ≈ {fmtMinutes(words / wpm)} · est from {plural(paperPageCount(r) ?? 0, "page")}
      </span>
    );
  } else if (isBook) {
    // A book's length is its page count; there is no "words visible" to report.
    time =
      words === null ? (
        <span className="time unmeasured">length unknown</span>
      ) : (
        <span className="time">
          {fmtMinutes(words / wpm)} · {num(r.pageCount)?.toLocaleString() ?? "?"}
          {r.pageCountSuspect ? "?" : ""} {num(r.pageCount) === 1 ? "page" : "pages"}
        </span>
      );
  } else if (truncated && words !== null) {
    time = (
      <span className="time">
        at least {fmtMinutes(words / wpm)} · {words.toLocaleString()}+ words
      </span>
    );
  } else if (incomplete && page.estimatedFullWords > 0) {
    time = (
      <span className="time">
        <span className={`badge ${page.access}`}>{page.access === "paywalled" ? "paywall" : "partial"}</span>
        ~{fmtMinutes(page.estimatedFullWords / wpm)} est. · {measuredWords?.toLocaleString() ?? 0} words visible
      </span>
    );
  } else if (words !== null) {
    time = (
      <span className="time">
        {fmtMinutes(words / wpm)} · {words.toLocaleString()} words
      </span>
    );
  } else if (measure?.status === "pending") {
    time = <span className="time unmeasured">measuring…</span>;
  } else {
    time = <span className="time unmeasured">length unknown</span>;
  }

  // Built as a list so a literal " · " can go between every pair: the meta row is a flex
  // container, and an extractor that ignores layout would otherwise run the items together.
  const meta: React.ReactNode[] = [];
  const restrictedBadge = (
    <span className="badge view-NO_PAGES" title="not openly available at the Internet Archive; many such items can be borrowed with a free account">
      restricted
    </span>
  );
  if (isBook) {
    meta.push(<span className="domain">{r.author ?? r.publisher ?? "unknown author"}</span>);
    if (r.viewability) {
      meta.push(
        <span className={`badge view-${r.viewability}`}>
          {r.viewability === "ALL_PAGES" ? "full view" : r.viewability === "PARTIAL" ? "preview" : "no preview"}
        </span>
      );
    }
    if (r.restricted) meta.push(restrictedBadge);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    if (r.workMatch) meta.push(<span className="chip work">work</span>);
    const editions = num(r.editionCount);
    if (editions !== null && editions > 1) meta.push(<span>{editions} editions</span>);
    if (r.publisher && r.author) meta.push(<span>{r.publisher}</span>);
    if (r.publishedDate) meta.push(<span>{r.publishedDate.slice(0, 4)}</span>);
  } else if (isFilm) {
    // The work, not the host: which transcript archive it came from is the least of it. But
    // only when the work was actually resolved — an unresolved page is a transcript of
    // something we could not name, and naming it anyway is how "Subs like Script" became a
    // film title. Such a card keeps its reading time and shows its domain, as any page does.
    meta.push(<span className="domain">{r.film?.resolved ? r.film.title : r.domain}</span>);
    if (r.film?.resolved && r.film.season != null && r.film.episode != null) {
      meta.push(
        <span>
          S{r.film.season}E{r.film.episode}
        </span>
      );
    }
    if (r.film?.resolved && r.film.year) meta.push(<span>{r.film.year}</span>);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    meta.push(<span>{r.film?.host ?? r.domain}</span>);
  } else if (isBroadcast) {
    meta.push(<span className="domain">{r.channel ?? r.domain}</span>);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    if (date) meta.push(<span>{date}</span>);
    if ((r.captionHits?.length ?? 0) > 0) meta.push(<span>{plural(r.captionHits!.length, "clip")}</span>);
  } else if (isPodcast) {
    meta.push(<span className="domain">{r.show ?? r.domain}</span>);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    if (date) meta.push(<span>{date}</span>);
  } else if (isPaper) {
    // Authors, venue and year are what place a paper; the host rarely says anything useful.
    meta.push(<span className="domain">{r.author ?? r.domain}</span>);
    if (r.venue) meta.push(<span>{r.venue}</span>);
    const year = num(r.year);
    if (year !== null) meta.push(<span>{year}</span>);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    // Zero is kept in the data and left off the card: "cited by 0" is noise, and OpenAlex
    // reports it for plenty of papers Scholar simply had no count for.
    const cited = num(r.citedBy);
    if (cited !== null && cited > 0) meta.push(<span>cited by {cited.toLocaleString()}</span>);
    const paperPages = paperPageCount(r);
    if (paperPages !== null) meta.push(<span>{plural(paperPages, "page")}</span>);
    // What put this paper in the window. A name plus a date check is the weak case and says so,
    // because it is the one that can be a different person of the same name.
    if (r.cseMatch) {
      meta.push(
        <span
          className="chip"
          title={
            r.cseMatch.via === "name"
              ? "matched on name and publication year alone, not on an identifier"
              : `matched on ${r.cseMatch.via}`
          }
        >
          {r.cseMatch.via === "doi" || r.cseMatch.via === "titleYear" ? "prize paper" : "laureate"}
          : {r.cseMatch.label}
          {r.cseMatch.via === "name" ? " ?" : ""}
        </span>
      );
    }
    if (r.pdfUrl) {
      meta.push(
        <a className="chip pdf" href={r.pdfUrl} target="_blank" rel="noopener noreferrer">
          PDF
        </a>
      );
    }
  } else if (isVideo || isAudio) {
    meta.push(<span className="domain">{r.channel ?? r.domain}</span>);
    if (r.restricted) meta.push(restrictedBadge);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    if (r.platform) meta.push(<span>{r.platform}</span>);
    if (date) meta.push(<span>{date}</span>);
  } else {
    meta.push(<span className="domain">{r.domain}</span>);
    const rank = num(r.cseRank);
    if (rank !== null) meta.push(<span className="chip rank">#{rank}</span>);
    for (const src of r.sources ?? []) meta.push(<span className="chip">{sourceLabel(src)}</span>);
    if (date) meta.push(<span>{date}</span>);
    if (showAuthor(r.author, r.domain)) meta.push(<span>{r.author}</span>);
  }
  meta.push(time);
  // The grade sits next to the engine ranks on purpose: those are what the engines thought of
  // this hit, and this is what reading it says. Seeing "#1 exa · D" in one line is the whole
  // argument for grading at all.
  meta.push(
    <span
      className={`chip grade grade-${verdict?.grade ?? "none"}`}
      title={verdict ? verdict.why : "not graded"}
    >
      {verdict?.grade ?? "—"}
    </span>
  );
  // Where the hit stood in each engine that returned it. Sorting is by length, so a giant can
  // sit at the top on merit; this is how the reader sees it was that engine's seventh result
  // rather than its first, without the ordering itself being second-guessed.
  const positions = Object.entries(r.enginePositions ?? {}).sort((a, b) => a[1] - b[1]);
  if (positions.length > 0) {
    meta.push(
      <span title="where this result stood in each engine's own list">
        {positions.map(([engine, pos], i) => (
          <span key={engine}>
            {i > 0 && " · "}#{pos} {engineLabel(engine)}
          </span>
        ))}
      </span>
    );
  }
  if ((isVideo || isPodcast || isBroadcast) && (done?.transcriptPreview || (r.captionHits?.length ?? 0) > 0)) {
    meta.push(
      <Transcript
        preview={done?.transcriptPreview ?? r.captionHits?.[0]?.text ?? ""}
        words={done?.transcriptWords ?? 0}
        query={query}
        url={r.url}
        durationSec={done?.durationSec ?? r.durationSec}
        segments={done?.segments ?? null}
        firstJumpSec={r.matchTimestampSec ?? null}
        captionHits={r.captionHits}
        domId={domIdFor(r.url)}
      />
    );
  }

  // Last, because it arrives minutes after the card first renders and because it is not a fact about
  // the result — it is a fact about who else named it.
  if (alsoFoundByPanel) {
    meta.push(
      <span className="chip panelAlso" title="this address also appeared in the AI panel's replies">
        also found by the panel
      </span>
    );
  }

  return (
    <li className={`result${dimmed ? " dimmed" : ""}`}>
      {isVideo && thumb && (
        <img
          className="thumb"
          src={thumb}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          // The YouTube fallback is constructed from the video id rather than given to us, so
          // it can 404. A missing frame should leave a gap, not a broken-image icon.
          onError={(e) => {
            e.currentTarget.hidden = true;
          }}
        />
      )}
      <a
        href={r.url}
        target="_blank"
        rel="noopener noreferrer"
        className="title"
        // Whenever the link no longer reads what the card would otherwise have shown — a
        // translated title, or one the model merely tidied — the replaced string stays here.
        title={shownTitle.hover || undefined}
      >
        {shownTitle.text}
      </a>
      {shownTitle.note && <span className="titlelang"> ({shownTitle.note})</span>}
      <div className="meta">
        {meta.map((node, i) => (
          <Fragment key={i}>
            {i > 0 && <span className="sep"> · </span>}
            {node}
          </Fragment>
        ))}
      </div>
      {/* A result with no backstory used to render this div empty, which still contributed its
          margins — so a card that HAD a backstory looked tighter against the meta line than one
          that did not. Papers showed it most, being the kind that reliably has a venue
          sentence. Rendered only when there is something to say, or while one is coming. */}
      {enrich && enrich.status !== "error" && (!done || done.domainSummary) && (
        <div className={`domainsum${done ? "" : " pending"}`}>
          {done ? done.domainSummary : "…"}
        </div>
      )}
      {page ? (
        <p className="snippet">
          {page.pageType && (
            <>
              <span className="pagetype">{pageTypeLabel}</span>
              <span className="sep"> · </span>
            </>
          )}
          {/* Labelled, because the summary now answers one question rather than describing the
              page in general: what this thing is, and what in it bears on the search. */}
          <strong className="whatlabel">The what:</strong>{" "}
          {page.summary}
        </p>
      ) : (
        r.snippet && (
          <p className={`snippet${enrich?.status === "pending" ? " placeholder" : ""}`}>
            {clampSnippet(r.snippet)}
          </p>
        )
      )}
      {/* The reason for the grade, said out loud. A ranking that cannot be argued with is
          indistinguishable from a broken one, and this is what makes it arguable. */}
      {verdict?.why && (
        <p className="snippet why">
          <strong className="whylabel">The why:</strong> {verdict.why}
        </p>
      )}
    </li>
  );
}
