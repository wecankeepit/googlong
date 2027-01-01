import { initializeApp } from "firebase/app";
import { getAuth, GoogleAuthProvider, signInWithCustomToken, signInWithPopup, signOut } from "firebase/auth";
import { getFunctions, httpsCallable as callableOf } from "firebase/functions";
import { visitorCalls } from "./lane.ts";
import type { TraceEvent } from "./trace.ts";
import type { SeatCatalog, SeatChoice, SeatRun, SeatSiteStatus } from "./seats.ts";
import type { DomainRecord } from "./domains.ts";
import type { DomainListRequest, DomainListResponse } from "./domainMap.ts";
import type { Scope } from "./scope.ts";
import type { CloneEstimate, CloneSelection } from "./cloneEstimate.ts";
import type { FacetUrlsResponse, FacetsRequest, FacetsResponse } from "./facetView.ts";
import type { LengthAnswer, hitFields } from "./lengthEstimate.ts";
import type {
  AmbiguityResponse,
  ColumnsResponse,
  DeriveResponse,
  DuoStatusResponse,
  Round2Item,
  Round2Response,
  EnrichRequest,
  EnrichResponse,
  GradeResponse,
  MeasureRequest,
  MeasureResponse,
  PageTextRequest,
  PageTextResponse,
  SearchRequest,
  SearchChunk,
  SearchResponse,
  UsageResponse,
} from "./types";

const app = initializeApp({
  projectId: "your-project-id",
  appId: "your-firebase-app-id",
  apiKey: "your-firebase-web-api-key",
  authDomain: "your-project-id.firebaseapp.com",
  storageBucket: "your-project-id.firebasestorage.app",
  messagingSenderId: "000000000000",
});

export const auth = getAuth(app);

// Automated-test sign-in hook: a `#token=<custom token>` fragment signs in and is
// stripped from the URL immediately. Only a project admin can mint a Firebase custom
// token, so honouring one here grants nothing an admin could not already do.
export const customTokenSignIn: Promise<unknown> | null = (() => {
  const m = /^#token=(.+)$/.exec(location.hash);
  if (!m) return null;
  history.replaceState(null, "", location.pathname + location.search);
  return signInWithCustomToken(auth, decodeURIComponent(m[1]));
})();

const functions = getFunctions(app, "us-central1");

const httpsCallable = visitorCalls(callableOf, () => auth.currentUser?.uid ?? null);

export const searchFn = httpsCallable<SearchRequest, SearchResponse>(functions, "search");
/**
 * The same callable, typed for its streamed chunks. `.stream()` yields partial results while
 * the promise still resolves with the finished one, so the fallback path is the promise.
 */
export const searchStreamFn = httpsCallable<SearchRequest, SearchResponse, SearchChunk>(
  functions,
  "search"
);
export const usageFn = httpsCallable<void, UsageResponse>(functions, "usage");
export const gradeFn = httpsCallable<{ key: string; language?: string }, GradeResponse>(
  functions,
  "grade",
  // A subscription's program answers in seconds to minutes, not the second a paid call took.
  { timeout: 270_000 }
);
export const enrichFn = httpsCallable<EnrichRequest, EnrichResponse>(functions, "enrich", { timeout: 190_000 });
/**
 * The second round. Called only when the graded order is displayed — see `shouldRunRound2`, which
 * is the gate rather than a filter on the result.
 */
export const round2Fn = httpsCallable<
  { key: string; language?: string; items: Round2Item[] },
  Round2Response
>(functions, "round2", { timeout: 550_000 });
/**
 * Whether an input could mean several different things. **Blocks the search**, because a search is
 * a paid Exa call and speculatively running an interpretation the reader is about to reject spends
 * money on a SERP nobody wanted. Median 525 ms measured.
 */
export const ambiguityFn = httpsCallable<{ input: string; language?: string }, AmbiguityResponse>(
  functions,
  "ambiguity"
);
/**
 * Both menus for one input, in one round trip. **Blocks the search**, for the same reason
 * `ambiguityFn` does: a search is a paid Exa call, and running the reading the searcher is about to
 * replace spends real money on a SERP nobody wanted. Everything it returns is already runnable.
 */
export const columnsFn = httpsCallable<{ input: string; language?: string }, ColumnsResponse>(
  functions,
  "columns"
);
/** Transparency only: asks what a derivation would be. Searches nothing. */
export const deriveFn = httpsCallable<
  { input: string; language?: string; crossScript?: boolean },
  DeriveResponse
>(
  functions,
  "derive"
);
export const measureFn = httpsCallable<MeasureRequest, MeasureResponse>(functions, "measure");
/** A hit's length from the public catalogues, or a duration its source stated (PLAN, "Every hit gets a length"). */
export const estimateLengthFn = httpsCallable<ReturnType<typeof hitFields>, LengthAnswer | null>(functions, "estimateLength");
export const pageTextFn = httpsCallable<PageTextRequest, PageTextResponse>(functions, "pageText");
export const saveCseSetFn = httpsCallable<
  { modality: "web" | "video" | "film" | "paper"; text: string },
  { count: number; version: string }
>(functions, "saveCseSet");

/**
 * The left rail under the account (`users/{uid}/visits`): list it, save one entry or a device's
 * whole local history, or clear it everywhere. The uid is the token's; nothing here names one.
 */
export const historyFn = httpsCallable<
  | { op: "list" }
  | { op: "save"; entries: { q: string; at?: number; ran?: string; brief?: string; key?: string }[] }
  | { op: "clear" },
  { visits?: unknown[]; saved?: number; cleared?: number }
>(functions, "history");

export function signIn() {
  return signInWithPopup(auth, new GoogleAuthProvider());
}

export function logOut() {
  return signOut(auth);
}

export const duoStatusFn = httpsCallable<{ query: string; language?: string }, DuoStatusResponse>(
  functions,
  "duoStatus"
);
/**
 * Put a failed run back in the queue. **Refused server-side** unless the document is `failed` with a
 * code §4 marks retryable — the client's once-per-page-view bound is a courtesy, not the guard, and
 * an impatient reload gets past it while the server gate stands.
 */
/** Adds the page's own trace events (measurement, summaries, duo status) to a search's entry. */
export const traceAppendFn = httpsCallable<{ key: string; batchId: string; events: TraceEvent[] }, { appended: number; dropped: number; duplicate: boolean }>(functions, "traceAppend");
/** onebrowser's seats (contract §5.12): the catalog, a pressed ask, and the read-back. */
export const seatCatalogFn = httpsCallable<void, SeatCatalog>(functions, "seatCatalog");
export const seatAskFn = httpsCallable<
  { key: string; sites: string[]; brief: string; choices: Record<string, SeatChoice>; retry?: string[]; again?: string[]; searchTools?: Record<string, string>; noTemporary?: Record<string, string[]>; routes?: Record<string, string> },
  { status: string; asked: string[]; refused: { site: string; reason: string }[] }
  // Through bloomwinnow the server posts one run a site after its transaction (up to 90 s).
>(functions, "seatAsk", { timeout: 100_000 });
/** Domain pages (PLAN, "Domain corpora"): the record, and the inventory, which can take two minutes. */
export const domainInfoFn = httpsCallable<{ domain: string }, DomainRecord>(functions, "domainInfo");
/** `scope` limits a clone to the selected branches (PLAN, "The domain map"); absent is the whole domain. */
/** Under the corpus engine a start answers `estimateFirst` and starts nothing: the page asks for the estimate (PLAN, "Step 5d"). */
export const domainCloneFn = httpsCallable<{ domain: string; action?: "start" | "cancel"; cap?: number; scope?: Scope }, { ok: boolean; runId?: string; resumed?: boolean; estimateFirst?: boolean }>(functions, "domainClone");
/** A clone's estimate before anything is fetched (functions-corpus corpusClone.ts); written with its plan under the id it returns. */
export const corpusCloneEstimateFn = httpsCallable<{ domain: string; selection: CloneSelection }, CloneEstimate>(functions, "corpusCloneEstimate", { timeout: 300_000 });
/** Start the plan an estimate wrote: `confirm` is required when its verdict was "ask". */
export const corpusCloneStartFn = httpsCallable<{ domain: string; selection: CloneSelection; estimate: string; confirm: boolean }, { runId: string }>(functions, "corpusCloneStart");
/** The map as a file explorer: the domain's files grouped by a facet path and sized by a measure, or the URLs inside a selection. */
export const domainFacetsFn = httpsCallable<FacetsRequest, FacetsResponse | FacetUrlsResponse>(functions, "domainFacets", { timeout: 120_000 });
/** The same request and answer for a listing with no URL list (`archive.urlsFile === false`): the corpus codebase reads its cubes and files (PLAN, "Step 4b"). */
export const corpusFacetsFn = httpsCallable<FacetsRequest, FacetsResponse | FacetUrlsResponse>(functions, "corpusFacets", { timeout: 300_000 });
/** Start, cancel or resume listing a domain's pages (the archives and the site's sitemaps) — the map's denominator. */
export const domainListFn = httpsCallable<DomainListRequest, DomainListResponse>(functions, "domainList");
export const domainInventoryFn = httpsCallable<{ domain: string }, DomainRecord>(functions, "domainInventory", { timeout: 300_000 });
export const seatStatusFn = httpsCallable<{ key: string }, { status: string; sites: SeatSiteStatus[]; runs?: SeatRun[] }>(functions, "seatStatus", { timeout: 100_000 });
export const duoRetryFn = httpsCallable<{ query: string; language?: string }, { requeued: boolean; reason: string }>(
  functions,
  "duoRetry"
);
