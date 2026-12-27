/**
 * The denominator: every page the archives — and the site's own sitemaps — list for a domain (PLAN,
 * "The domain map", and "The data behind the map, as built").
 *
 * A listing is a task in the cloner's style — short batches on the cloner's own queue (one dispatch
 * at a time across every domain), resumable, idempotent, cancellable — in three stages:
 * 1. **Common Crawl**: the cloner's own walk (`walkListing`, the same `planFromCdx`, the same pacer)
 *    over **every** crawl Common Crawl names, newest first, one key per page (`pageIdentity`), any 2xx
 *    HTML capture. The cloner plans from the newest `CLONE_MAX_CRAWLS` (16) and 200 only, so a page
 *    whose only capture is older, or not a 200, is listed here and not cloned. A crawl whose index
 *    cannot be read is skipped and named (`archive.commonCrawl`), never a failed listing.
 * 2. **The Wayback Machine**: the CDX API with `matchType=domain` and `collapse=urlkey`, successful
 *    captures only, 25,000 rows a request, the `resumeKey` chain walked to the end, one request per
 *    batch and checkpointed after each. Ported from wwwtopdf's `wayback_collapsed.py`, without its
 *    rotated browser User-Agents and its 0.8 requests a second: ours sends the one fixed User-Agent
 *    (`archiveGet`) through the per-host pacer (one Wayback request every 2.5 s), with a 60 s connection
 *    allowance and 600 s for the answer. A 429 is waited out (`Retry-After`, else 60 s) a bounded number
 *    of times, never retried at once; a 403 ends the stage as refused; a network failure, a 5xx or the
 *    "Temporarily Offline" page is retried on later batches with growing waits. A query the Archive
 *    keeps failing structurally, or that answers exactly the row limit in one go, is split into time
 *    windows — years, then months — each walked from its own checkpoint (`waybackStep`); a failure to
 *    connect never splits. Each row keeps what replay needs: the capture's timestamp and original URL.
 * 3. **The site's own sitemaps** — **the one place the listing touches the live site.** It reads
 *    robots.txt on the domain and on `www.`, the sitemaps they name, and always the usual paths
 *    (`SITEMAP_SEEDS`) on both, following sitemap indexes, gzip included: at most `SITEMAP_MAX_FILES`
 *    files and the listing's cap of URLs, one request a second to the site, the same fixed
 *    User-Agent, honouring per host a `Disallow` for our agent or `*` that covers a sitemap's path,
 *    and **never fetching a page of the site** — only robots.txt and sitemap files.
 * A stage that fails or is refused never fails the listing: it completes with what it has and says so.
 *
 * The sources are merged on `pageIdentity`, query variants of a listed page folded into it
 * (`mergeSources`), and written whole to `corpora/{domain}/archive/{runId}/`; only then does the record
 * point at it. A failed or cancelled listing never replaces a good one. A listing whose Wayback or
 * sitemap stage did not complete, or one with crawls cut short part-way through their index, can be
 * resumed for those alone (`action: "resume"`).
 */
import { randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { db } from "./common.js";
import { ArchiveError, archiveGet, ARCHIVE_PACE, withCcLease, type ClusterBlock, type LeaseDb } from "./domains.js";
import { getFunctions } from "firebase-admin/functions";
import { CC_DATA, CORPUS_BUCKET, BATCH_MS, LEASE_MS, ccSource, deadLeaseWait, enqueue, enqueueCubeJoin, heartbeat, walkListing, type ListSource, type PlanEntry, type PlanSink, type SkippedCrawl } from "./clone.js";
import { bareIdentity, canonicalUrl, pageIdentity, redactUrl } from "./pageIdentity.js";
import { contentClass, mimeBase } from "./contentClass.js";
import { gcsStore, readJson, readJsonl, removePrefix, writeJsonl, type ObjectStore } from "./objectStore.js";

/**
 * The most distinct files one listing publishes, applied at the merge by mergeSources' own rule
 * (Common Crawl's files first, then Wayback's, then the sitemap's); `archive.capped` says when it was
 * reached. fda.gov holds about 4.6 million (PLAN, "Domain corpora at scale"). The 500,000 that was
 * here until 2026-11-25 capped the walk, not the listing, and is gone with the walk's memory.
 */
export const LIST_CAP_DEFAULT = 10_000_000;
/**
 * Each walker's own bound, in rows read rather than files: a runaway domain stops there and says so
 * (the stage ends "capped" with a note). fda.gov's measured sizes: 13.45 million Common Crawl capture
 * rows over 122 crawls, 4.25 million Wayback rows, 85,507 sitemap URLs.
 */
export const CC_ROW_BOUND = 100_000_000;
/**
 * The Wayback stage's bound is on `kept`: distinct URLs listed, one row each (S14). Rows read are no
 * longer the measure: a request reads `WAYBACK_LIMIT` captures however many URLs they are of.
 */
export const WB_ROW_BOUND = 50_000_000;
export const SM_ROW_BOUND = 5_000_000;
/** Today's cloner and map read a listing's URL list whole; corpusMerge writes it up to this many files. */
export const URLS_JSONL_MAX = 500_000;
/** The merge's own task queue, in the corpus codebase (functions-corpus/src/corpusMerge.ts). */
export const MERGE_FUNCTION = "corpusMerge";
/**
 * How often a run waiting on its merge looks for the merge's `index.json`, and how long it waits.
 * corpusMerge enqueues the run's next batch itself when it ends; the look is the backstop for a merge
 * that never reports. Its longest life is three attempts of 1,800 s with back-offs up to 600 s, about
 * 1.7 hours, so a run that has seen nothing after 3 hours is held, with its parts, for a resume.
 */
export const MERGE_POLL_S = 600;
export const MERGE_WAIT_MS = 3 * 3_600_000;
/** Rows a Wayback CDX request asks for: wwwtopdf's measured value, under the archive's silent scan cap. */
export const WAYBACK_LIMIT = 25_000;
/** Failed Wayback requests in a row (network, 5xx, "Temporarily Offline") before the shard is given up (split, or failed). */
export const WAYBACK_MAX_ERRORS = 6;
/**
 * How long one CDX answer is waited for: wwwtopdf's one timeout (`INV_XA_TIMEOUT`, 600 s). A
 * whole-domain collapsed query took 68 s for paulgraham.com's 4,501 rows; a large domain takes longer.
 * The worker's own timeout (`WORKER_TIMEOUT_S`) is set above it.
 */
export const WAYBACK_TIMEOUT_MS = 600_000;
/** 429s in a row the stage waits out (`Retry-After`, else `WAYBACK_429_WAIT_S`) before it stops as "rate-limited". */
export const WAYBACK_MAX_429 = 3;
/** EDGI's wait after a 429 with no `Retry-After` (the Archive set none as of 2023-11-27, per EDGI). */
export const WAYBACK_429_WAIT_S = 60;
/** The first year a year-window shard asks for (wwwtopdf's `INV_XA_START_YEAR`). */
export const WAYBACK_FIRST_YEAR = 1996;
/**
 * Shards held on the run's Firestore document at once (queued, and failed for a resume). A shard is
 * about 100 bytes; a full split is at most 31 years and 12 months under each, far under this.
 * Past it, shards are counted as dropped and the stage cannot end "complete".
 */
export const WAYBACK_MAX_QUEUE = 1_500;
/** The wait before retrying after the nth failure in a row: 30 s, doubling, at most 15 min (about 31 min in all). */
export const waybackWaitSeconds = (errors: number) => Math.min(900, 30 * 2 ** Math.max(0, errors - 1));
/**
 * The sitemap stage's bounds (S6, after thebanner.com stopped at the old 1,000 files with 22,169 URLs):
 * - **Files: 20,000.** A news site names a sitemap a day: 20 years is about 7,300, so this fits a
 *   daily site for fifty years, and still stops a runaway that names a new sitemap in every file.
 *   wwwtopdf stopped near 3,000.
 * - **URLs:** the listing's row bound for the stage (`SM_ROW_BOUND`).
 * - **Wall time: 8 hours of the stage.** The stage reads one file a second (the pacer's
 *   `siteGapMs`) plus the file's own time; at about 1.5 s a file, 20,000 files take about 8 hours,
 *   so the time bound and the files bound meet, and a site slow to answer is stopped by time.
 * Whichever stops the stage is named (`cappedBy`, and the note). The queue and the sitemaps already
 * seen are kept in the run's folder, not on its Firestore document (`sitemapForDoc`), so neither
 * bound is limited by the document's 1 MiB.
 */
export const SITEMAP_MAX_FILES = 20_000;
export const SITEMAP_MAX_MS = 8 * 3_600_000;
/** Sitemaps remembered as seen, at most: the files bound and room for what indexes name past it (`over`). */
export const SITEMAP_SEEN_MAX = SITEMAP_MAX_FILES + 5_000;
/** The paths read on the domain and on `www.` whatever robots.txt names (wwwtopdf's seeds). */
export const SITEMAP_SEEDS = ["/sitemap.xml", "/sitemap_index.xml", "/wp-sitemap.xml"] as const;
/** The robots.txt product token this listing obeys (and `*`). The User-Agent itself is `ARCHIVE_UA`. */
export const ROBOTS_AGENT = "googlong-corpus";

const WAYBACK_CDX = "https://web.archive.org/cdx/search/cdx";
const store = () => gcsStore(CORPUS_BUCKET);
const runDir = (domain: string, runId: string) => `runs/${domain}/list-${runId}`;
export const archiveDir = (domain: string, runId: string) => `corpora/${domain}/archive/${runId}`;

/** "20261010123456" → "2026-10". */
export const monthOf = (ts: string) => (/^\d{6}/.test(ts) ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}` : "");

// ---------- stage 1: Common Crawl ----------

/**
 * A Common Crawl row: [identity, canonical URL, month, crawl], then — from 2026-11-25, when the listing
 * keeps every file type — the capture's type (detected, else declared), status, record length and
 * digest, then — from S6 — the WARC file and the record's offset in it: with the record length, where
 * the capture is (what a clone planned from the listing fetches). A row from before carries the first
 * four (an HTML page by the listing's filter then) or the first eight.
 */
export type CcRow =
  | [string, string, string, string]
  | [string, string, string, string, string, string, number | null, string]
  | [string, string, string, string, string, string, number | null, string, string, number];

/** A capture's row as the listing writes it (`SeenSink`, `RowSink`). */
const ccRowOf = (key: string, e: PlanEntry): CcRow =>
  e.mime !== undefined
    ? [key, e.url, monthOf(e.ts), e.crawl, e.mime, e.status ?? "", Number.isFinite(e.length) ? e.length : null, e.digest ?? "", e.file, e.offset]
    : [key, e.url, monthOf(e.ts), e.crawl];

/**
 * Where the walk puts what it finds: identities already listed in earlier batches (so a page is
 * listed once across crawls and batches) and this batch's new rows. Answers `planFromCdx` as a Map would.
 */
export class SeenSink implements PlanSink {
  readonly fresh: CcRow[] = [];
  constructor(readonly seen: Set<string> = new Set()) {}
  has(key: string) {
    return this.seen.has(key);
  }
  set(key: string, e: PlanEntry) {
    this.seen.add(key);
    this.fresh.push(ccRowOf(key, e));
    return this;
  }
  get size() {
    return this.seen.size;
  }
}

/**
 * The listing's sink since 2026-11-25: it remembers nothing. Every capture row the walk reads is
 * written, the same file in many crawls included, and the merge (corpusMerge) keeps each source's
 * newest and counts the rest (`cc_seen`). Its size is the rows read so far, which the walk bounds.
 * `SeenSink` above is what the listing used before: one row a file, kept by re-reading every earlier
 * part at the start of each batch.
 */
export class RowSink implements PlanSink {
  readonly fresh: CcRow[] = [];
  constructor(readonly before = 0) {}
  has() {
    return false;
  }
  set(key: string, e: PlanEntry) {
    this.fresh.push(ccRowOf(key, e));
    return this;
  }
  get size() {
    return this.before + this.fresh.length;
  }
}

/** Codes of a connection that broke or stalled, on the error or on its `cause`; and gunzip's for bytes that end early. */
const BROKEN_CODES = new Set(["ECONNRESET", "EPIPE", "ETIMEDOUT", "UND_ERR_SOCKET", "UND_ERR_CLOSED", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_ABORTED", "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", "Z_BUF_ERROR"]);

/**
 * Whether a read failed because its connection broke off or stalled, which may pass. `archiveGet` says
 * so itself up to the response's headers; past them the body is read outside it, and Node's own error
 * comes: "terminated", with "other side closed" or ECONNRESET on its `cause`. Not an `ArchiveError`,
 * so the walk took it for a broken index and gave the rest of the crawl up: 63 of fda.gov's 130
 * crawls (PLAN, "Why the files were missed", 2026-12-27).
 */
export function brokeOff(e: unknown): boolean {
  let x: unknown = e;
  for (let depth = 0; depth < 5 && x !== null && typeof x === "object"; depth++) {
    if (x instanceof ArchiveError) return x.status === null;
    const { code, name, message, cause } = x as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof code === "string" && BROKEN_CODES.has(code)) return true;
    if (name === "AbortError" || name === "TimeoutError") return true;
    if (typeof message === "string" && /^terminated$|^fetch failed$|other side closed|socket hang up/i.test(message)) return true;
    x = cause;
  }
  return false;
}

/** The waits before a broken read's second and third try, and the time after which it is not tried again. */
export const CC_AGAIN_MS = [2_000, 8_000];
export const CC_AGAIN_WITHIN_MS = 90_000;
/** One index block's whole read, its body included (`archiveGet`'s own timer stops at the headers). */
const CC_BLOCK_MS = 60_000;

/** An index block, whole or not at all: a body that ends early is a broken read, never a shorter block. */
async function readIndexBlock(crawl: string, b: ClusterBlock): Promise<string> {
  const url = `${CC_DATA}cc-index/collections/${crawl}/indexes/${b.file}`;
  const res = await archiveGet(url, { range: [b.offset, b.offset + b.length - 1], timeoutMs: 30_000, signal: AbortSignal.timeout(CC_BLOCK_MS) });
  const body = Buffer.from(await res.arrayBuffer());
  if (body.length < b.length) throw new ArchiveError(`data.commoncrawl.org: the answer broke off (${body.length} of ${b.length} bytes)`, null);
  return gunzipSync(body).toString("utf8");
}

/**
 * The index as the listing reads it: a read whose connection broke off is asked again, `CC_AGAIN_MS`
 * apart, and if it breaks each time it fails as an `ArchiveError` with no status, which `walkListing`
 * knows for a failure that may pass: it asks once more (so six tries at most), then records the crawl
 * as cut short at that block. A block's rows are written only from a block read whole, so none is
 * counted twice. It stands here and not in clone.ts, whose walk is part of the Archive worker's build.
 */
export function steadySource(source: ListSource, pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): ListSource {
  const again = async <T>(read: () => Promise<T>): Promise<T> => {
    const t0 = Date.now();
    for (let n = 0; ; n++) {
      try {
        return await read();
      } catch (e) {
        if (!brokeOff(e)) throw e;
        if (n < CC_AGAIN_MS.length && Date.now() - t0 < CC_AGAIN_WITHIN_MS) {
          await pause(CC_AGAIN_MS[n]);
          continue;
        }
        if (e instanceof ArchiveError) throw e;
        const cause = (e as { cause?: { code?: unknown; message?: unknown } }).cause;
        const why = [cause?.code, cause?.message].filter((x) => typeof x === "string").join(", ").slice(0, 80);
        throw new ArchiveError(`data.commoncrawl.org: the answer broke off (${e instanceof Error ? e.message.slice(0, 80) : String(e)}${why ? `: ${why}` : ""})`, null);
      }
    }
  };
  return { slice: (crawl, range) => again(() => source.slice(crawl, range)), block: (crawl, b) => again(() => source.block(crawl, b)) };
}
const liveIndex: ListSource = { slice: ccSource.slice, block: readIndexBlock };

/**
 * One Common Crawl batch: the walk from a cursor, every capture row it reads written (no seen-set,
 * no re-read of earlier parts). Any 2xx counts (`any2xx`), every file type, and a crawl whose index
 * cannot be read is skipped and returned in `skipped` rather than thrown. `rowsBefore` is the rows
 * the run has read so far; the walk stops at `bound` rows and says so (`capped`).
 */
export async function ccStep(o: { domain: string; crawls: string[]; cursor: { crawlCursor: number; blockCursor: number }; rowsBefore?: number; bound: number; budgetMs: number; source?: ListSource; pause?: (ms: number) => Promise<void> }) {
  const sink = new RowSink(o.rowsBefore ?? 0);
  // Every file type and any size (PLAN, "Step 2a"); the cloner's own walk stays HTML and under 5 MB.
  const w = await walkListing({ domain: o.domain, crawls: o.crawls, cursor: o.cursor, plan: sink, cap: o.bound, budgetMs: o.budgetMs, source: steadySource(o.source ?? liveIndex, o.pause), opts: { any2xx: true, anyType: true }, skipUnreadable: true });
  // A crawl an earlier batch had begun, whose list of blocks could not be read this time: the walk says
  // "from the start", but the blocks before this batch's cursor are written already.
  const begun = o.crawls[o.cursor.crawlCursor];
  const skipped = w.skipped.map((k) => (k.transient && k.crawl === begun && (k.from ?? 0) < o.cursor.blockCursor ? { ...k, from: o.cursor.blockCursor } : k));
  return { ...w, skipped, rows: sink.fresh, read: sink.size };
}

/**
 * The wait before a crawl skipped for a passing reason is walked again: thebanner.com's four skips
 * (2026-11-25) were 503s from data.commoncrawl.org, which asks callers to slow down; ten minutes is
 * longer than any of its slow-downs seen here, and short beside a listing's hour.
 */
export const CC_RETRY_WAIT_S = 600;

/** A crawl to walk once more, from the block it failed at, and why it was skipped. */
export interface CcRetry {
  crawl: string;
  from: number;
  reason: string;
}

/** A resume's walk of the crawls a published listing cut short, each from its own block. */
export const ccResume = (skipped: SkippedCrawl[]): CcRetry[] =>
  skipped.flatMap((k) => {
    const from = cutShortAt(k);
    return from === null ? [] : [{ crawl: k.crawl, from, reason: k.reason }];
  });

/** At the end of the Common Crawl walk: the crawls skipped for a passing reason (walked once more), and the rest (kept as skipped). */
export function retryPlan(skipped: SkippedCrawl[]): { retry: CcRetry[]; keep: SkippedCrawl[] } {
  return {
    retry: skipped.filter((k) => k.transient).map((k) => ({ crawl: k.crawl, from: k.from ?? 0, reason: k.reason })),
    keep: skipped.filter((k) => !k.transient),
  };
}

/**
 * The index block a crawl was cut short at, when a later walk can carry on from there; null for a
 * crawl that cannot be used. A listing from before 2026-12-27 has the place in its reason only
 * ("terminated (after 5 of 20 index blocks)"): the last one named, since a second walk went further.
 */
export function cutShortAt(k: SkippedCrawl): number | null {
  if (k.transient) return k.from ?? 0;
  // Read again after a cut, its index turned out to be of no use: the reason still names the cut, but there is nothing to go on with.
  if (/gives no status or mime type/.test(k.reason)) return null;
  if (!/terminated|other side closed|fetch failed|timed out|ECONNRESET|answered 5\d\d/.test(k.reason)) return null;
  const last = [...k.reason.matchAll(/\(after (\d+) of \d+ index blocks\)/g)].at(-1);
  return last ? Number(last[1]) : 0;
}

/**
 * One batch of the second walk: each crawl to retry from the block it failed at, so the blocks read
 * before the failure are not read again (a block's rows are written only once the whole block has
 * been read, so the failed block was never half written). A crawl read to its end is `recovered`; one
 * that fails again is `failed`, named with both reasons, not read a third time by this run, and kept
 * with the block it stopped at (`from`) for a later resume; one the budget or the row bound stopped
 * stays in `retry` with its new `from`.
 */
export async function ccRetryStep(o: { domain: string; retry: CcRetry[]; rowsBefore: number; bound: number; budgetMs: number; source?: ListSource; pause?: (ms: number) => Promise<void> }): Promise<{ rows: CcRow[]; read: number; retry: CcRetry[]; recovered: string[]; failed: SkippedCrawl[]; capped: boolean }> {
  const t0 = Date.now();
  const sink = new RowSink(o.rowsBefore);
  const left = [...o.retry];
  const source = steadySource(o.source ?? liveIndex, o.pause);
  const recovered: string[] = [];
  const failed: SkippedCrawl[] = [];
  while (left.length && Date.now() - t0 < o.budgetMs && sink.size < o.bound) {
    const r = left[0];
    const w = await walkListing({
      domain: o.domain, crawls: [r.crawl], cursor: { crawlCursor: 0, blockCursor: r.from }, plan: sink, cap: o.bound,
      budgetMs: o.budgetMs - (Date.now() - t0), source, opts: { any2xx: true, anyType: true }, skipUnreadable: true,
    });
    left.shift();
    const k = w.skipped[0];
    // Its list of blocks unread, the walk says "from the start": the blocks before `r.from` are written already.
    if (k) failed.push({ crawl: r.crawl, reason: `${r.reason}; read again after a wait, it failed again: ${k.reason}`.slice(0, 400), ...(k.transient ? { transient: true as const, from: Math.max(r.from, k.from ?? 0) } : {}) });
    else if (w.walked) recovered.push(r.crawl);
    else left.unshift({ ...r, from: w.cursor.blockCursor });
  }
  return { rows: sink.fresh, read: sink.size, retry: left, recovered, failed, capped: sink.size >= o.bound && left.length > 0 };
}

/**
 * `archive.commonCrawl`: how many crawls Common Crawl named, how many the walk read whole, and those
 * it skipped, with why. Fewer read than named and none skipped means the cap stopped the walk.
 */
export interface CommonCrawlSummary {
  crawls: number;
  read: number;
  skipped: SkippedCrawl[];
  /**
   * Crawls whose index slice for the domain stopped at its read limit (`clusterSlice`'s 8 MB of
   * cluster.idx): files in the blocks past it were not listed. Absent before 2026-11-25.
   */
  cut?: string[];
  note: string | null;
}

export function commonCrawlSummary(named: number, walked: number, skipped: SkippedCrawl[], cut: string[] = []): CommonCrawlSummary {
  const k = skipped.length;
  const list = skipped.map((x) => `${x.crawl} (${x.reason})`).join("; ");
  const parts = [
    k ? `${k} of the ${named} crawls Common Crawl names could not be read or used and ${k === 1 ? "was" : "were"} skipped: ${list}` : null,
    cut.length ? `${cut.length} ${cut.length === 1 ? "crawl's" : "crawls'"} index for the domain was larger than one read takes (8 MB of cluster.idx), so its later blocks were not listed: ${cut.join(", ")}` : null,
  ].filter(Boolean);
  const note = parts.length ? parts.join("; ").slice(0, 1_000) : null;
  return { crawls: named, read: Math.max(0, walked - k), skipped, ...(cut.length ? { cut } : {}), note };
}

// ---------- stage 2: the Wayback Machine ----------

/**
 * A Wayback row: [identity, canonical URL, month], then — from 2026-11-24 — what replay needs and the
 * next build will use: the capture's 14-digit timestamp, the original URL as captured (credentials
 * redacted, never the canonical one: the Archive keys the capture by what it captured), the mimetype,
 * and the record length (null when the index gives none). A listing written before carries only the
 * first three.
 */
export type WbRow = [string, string, string] | [string, string, string, string, string, string, number | null] | [string, string, string, string, string, string, number | null, string];

export type StageState = "pending" | "running" | "complete" | "refused" | "rate-limited" | "failed" | "capped";
export type WaybackState = StageState;
export const TERMINAL = new Set<StageState>(["complete", "refused", "rate-limited", "failed", "capped"]);
/** States a later `resume` carries on from. */
const RESUMABLE = new Set<StageState>(["rate-limited", "failed", "pending", "running"]);

/**
 * One slice of the Wayback index (wwwtopdf's shard): the whole domain (`apex`, `matchType=domain`),
 * one year of it (`year`, `from`/`to`), or one month of a year (`month`). Each walks its own resumeKey
 * chain. `host` and `path` (a first path segment, `matchType=prefix`) were wwwtopdf's first splits
 * and are still read from a saved checkpoint; no split makes them any more (PLAN says why).
 */
export interface WaybackShard {
  id: string;
  split: "apex" | "host" | "path" | "year" | "month";
  host: string;
  prefix?: string;
  from?: string;
  to?: string;
}

/** Shard counts, once the whole-domain query has been split (absent until then). */
export interface ShardTally {
  /** Shards whose chain ended: complete, given up, or split. */
  walked: number;
  complete: number;
  failed: number;
  split: number;
  /** Shards not queued past `WAYBACK_MAX_QUEUE`: their pages were not asked for. */
  dropped: number;
  /** From checkpoints saved before 2026-11-25, when splits were by path segment. */
  omittedPrefixes?: number;
  /** Why the whole domain was split. */
  reason?: string;
}

/** The stage's checkpoint, saved after every request. */
export interface WaybackCheckpoint {
  state: WaybackState;
  /** The next request's resumeKey (of the shard being walked); null before the first request and after the last. */
  resume: string | null;
  requests: number;
  /**
   * `rows`: the captures the archive returned (every type, 2xx). `kept`: the distinct URLs listed from
   * them, one the newest capture each (`foldRuns`; since S14, 2026-11-30, before which the Archive
   * collapsed them and the two were nearly the same). **`kept` is what the cap bounds.**
   */
  rows: number;
  kept: number;
  /** The newest capture of the urlkey run that the last answer ended in, held for the next (`foldRuns`). */
  open?: WaybackOpen;
  /**
   * Rows the next request asks for, while it is under `WAYBACK_LIMIT`: a chain that failed twice in a
   * row at one resumeKey asks for a fifth as many (never under `WAYBACK_SMALL_MIN`), and each answer
   * after that doubles it back (2026-12-03). Absent at the full limit.
   */
  limit?: number;
  /**
   * Set only by a repair that gives the chain a resumeKey the Archive did not hand out
   * (scripts/restart-wayback.mjs): the urlkey the next answer's first row must be at or after, and the
   * prefix it must be under. An answer that starts anywhere else was not a continuation; nothing of it
   * is kept and `keyMissed` is set. Removed by the first answer that passes.
   */
  expect?: { from: string; under: string };
  /** The answer to a repaired resumeKey did not start where the key points, or a chain that had begun was refused (a 4xx): the chain asks nothing more until its checkpoint is repaired. */
  keyMissed?: boolean;
  /** Rows whose urlkey sorted before the run before them: the order the fold relies on did not hold there. */
  unordered?: number;
  /** Failures in a row, of any kind; the next batch waits `waybackWaitSeconds(errors)`. */
  errors: number;
  /**
   * Of those, the failures in a row where the Archive was reached and the query failed (5xx, an HTML
   * page, bad JSON, a stalled answer): only these split a shard. And those where no connection was
   * made at all (`ArchiveError.unreachable`): these never split; past the bound the stage fails with
   * its checkpoint kept.
   */
  stalled?: number;
  unreached?: number;
  /** Set when the stage failed because the Archive could not be reached: a resume carries on in the same shard. */
  unreachable?: boolean;
  note?: string;
  /** 429s in a row; each is waited out, and past `WAYBACK_MAX_429` the stage stops as "rate-limited". */
  limited?: number;
  /** Answers of exactly `WAYBACK_LIMIT` captures with no resumeKey: possibly cut by the Archive's silent scan cap. */
  truncated?: number;
  /** The shard being walked; absent or null is the whole domain, as before shards existed. */
  shard?: WaybackShard | null;
  /** Requests and rows of the shard being walked (a single answer at the limit is split, as wwwtopdf). */
  shardRequests?: number;
  shardRows?: number;
  /** Shards still to walk, in order, and those given up (kept whole so a resume can walk them again). */
  queue?: WaybackShard[];
  failed?: WaybackShard[];
  shards?: ShardTally;
}

export const freshWayback = (): WaybackCheckpoint => ({ state: "pending", resume: null, requests: 0, rows: 0, kept: 0, errors: 0 });

/** The whole domain: the shard every listing starts with. */
export const apexShard = (domain: string): WaybackShard => ({ id: `apex:${domain}`, split: "apex", host: domain });

/**
 * The CDX query for one request of a shard's chain (wwwtopdf's `_make_query`). The whole domain and a
 * host use `matchType=domain` (wwwtopdf: `prefix` with `host/*` often returns nothing); a path shard
 * asks `host/segment/*` with `matchType=prefix`; a year shard adds `from` and `to`.
 *
 * **The plain index stream (S14, 2026-11-30): no `collapse`, no `sort`.** A collapsed query makes the
 * Archive scan every capture of the domain before it answers, and from the mini it ran past the
 * gateway's 60 s (paulgraham.com: 504 at 60 s with `sort=reverse`, 129 s without it; a collapsed year
 * shard 504'd too), while the plain stream answered 25,000 rows in 31 s. So the stage asks for the
 * captures as the index holds them and folds them itself (`foldRuns`): rows come in urlkey order, then
 * timestamp ascending, so `urlkey` is asked for (it is what makes two rows one URL). Every shard,
 * year and month splits included, uses this shape plus `from`/`to`.
 */
export function waybackQuery(domain: string, resume: string | null, limit = WAYBACK_LIMIT, shard: WaybackShard | null = null): string {
  const s = shard ?? apexShard(domain);
  const p = new URLSearchParams({
    url: s.prefix ? `${s.host}/${s.prefix}/*` : s.host,
    matchType: s.prefix ? "prefix" : "domain",
    output: "json",
    fl: "urlkey,original,timestamp,statuscode,mimetype,length,digest",
    filter: "statuscode:2[0-9][0-9]",
    limit: String(limit),
    showResumeKey: "true",
  });
  if (s.from) p.set("from", s.from);
  if (s.to) p.set("to", s.to);
  if (resume) p.set("resumeKey", resume);
  return `${WAYBACK_CDX}?${p}`;
}

/**
 * A CDX JSON answer: a header row, rows, and — when more remain — an empty row and `[resumeKey]` at
 * the end (wwwtopdf's `_parse_cdx_json`, both shapes it met).
 */
export function parseWaybackJson(parsed: unknown): { rows: Record<string, string>[]; resume: string | null } {
  if (!Array.isArray(parsed) || parsed.length === 0) return { rows: [], resume: null };
  let body = parsed as unknown[];
  let resume: string | null = null;
  const last = body[body.length - 1];
  const isKey = Array.isArray(last) && last.length === 1 && typeof last[0] === "string";
  if (isKey && body.length >= 3 && Array.isArray(body[body.length - 2]) && (body[body.length - 2] as unknown[]).length === 0) {
    resume = (last as string[])[0];
    body = body.slice(0, -2);
  } else if (isKey && body.length >= 2 && Array.isArray(body[0]) && !(body[0] as unknown[]).includes((last as string[])[0])) {
    resume = (last as string[])[0];
    body = body.slice(0, -1);
  }
  if (!body.length || !Array.isArray(body[0])) return { rows: [], resume };
  const headers = body[0] as string[];
  const rows: Record<string, string>[] = [];
  for (const r of body.slice(1)) {
    if (Array.isArray(r) && r.length === headers.length) rows.push(Object.fromEntries(headers.map((h, i) => [h, String(r[i])])));
  }
  return { rows, resume };
}

/**
 * Every file type since 2026-11-25 (until then HTML only): an http(s) URL; the
 * canonical URL (credentials dropped), its identity and month, then the capture's timestamp, its
 * original URL with any credential redacted, its mimetype (as the Archive gives it, `unk` included),
 * its length and its digest.
 */
export function waybackRows(rows: Record<string, string>[]): WbRow[] {
  const out: WbRow[] = [];
  for (const r of rows) {
    const w = waybackRow(r);
    if (w) out.push(w);
  }
  return out;
}

/** One CDX row as a `WbRow`; null for a row that is not an http(s) URL. */
function waybackRow(r: Record<string, string>): [string, string, string, string, string, string, number | null, string] | null {
  if (!/^https?:\/\//i.test(r.original ?? "")) return null;
  const url = canonicalUrl(r.original);
  const ts = /^\d{14}$/.test(r.timestamp ?? "") ? r.timestamp : "";
  const len = /^\d+$/.test(r.length ?? "") ? Number(r.length) : null;
  // One string where the two addresses are the same text (most rows): a row is held until its part is written.
  const original = redactUrl(r.original);
  return [pageIdentity(url), url, monthOf(r.timestamp ?? ""), ts, original === url ? url : original, (r.mimetype ?? "").trim(), len, (r.digest ?? "").trim()];
}

/**
 * The newest capture of the run of rows that share a urlkey, held while the run may continue on the
 * next answer: kept in the checkpoint (`open`) when an answer ends with a resumeKey.
 */
export interface WaybackOpen {
  key: string;
  row: WbRow;
}

/**
 * One row a URL, the newest, from the plain index stream (S14). The Archive answers in urlkey order,
 * and within one urlkey by timestamp ascending, so a URL's captures arrive together and the newest is
 * the last of the run; **the newest is taken as the greatest timestamp of the run**, not as the last
 * row, so the order inside a run does not matter. A run ends when the urlkey changes. The run at the
 * end of an answer that has a resumeKey may continue in the next answer: it is returned as `open`, not
 * emitted, and the next call is given it back, so a run split across two answers is still one row, and
 * the newest of both. At the chain's end (`last`) it is emitted. `unordered` counts the rows whose
 * urlkey sorts before the run before them: the order the fold depends on did not hold there (the
 * stage says so in its note; none is expected). A row with no `urlkey` (a fixture, an answer that
 * ignored `fl`) is keyed by its page identity.
 */
export function foldRuns(rows: Record<string, string>[], open: WaybackOpen | null, last: boolean): { out: WbRow[]; open: WaybackOpen | null; unordered: number } {
  const out: WbRow[] = [];
  let cur: WaybackOpen | null = open ? { key: open.key, row: open.row } : null;
  let unordered = 0;
  for (const r of rows) {
    const w = waybackRow(r);
    if (!w) continue;
    const key = r.urlkey || w[0];
    if (cur && cur.key === key) {
      if (w[3] >= (cur.row[3] ?? "")) cur.row = w;
      continue;
    }
    if (cur) {
      if (r.urlkey && key < cur.key) unordered++;
      out.push(cur.row);
    }
    cur = { key, row: w };
  }
  if (last && cur) {
    out.push(cur.row);
    cur = null;
  }
  return { out, open: cur, unordered };
}

/** What one CDX answer came to (`readCdxAnswer`): the rows it held, its resumeKey, and its rows folded. */
export interface CdxRead {
  /** Rows of the answer, before the fold. */
  count: number;
  resume: string | null;
  out: WbRow[];
  open: WaybackOpen | null;
  unordered: number;
  /** The urlkey of the answer's first row; null when it has none. */
  firstKey: string | null;
}

/** The fewest rows a chain that keeps failing asks for. */
export const WAYBACK_SMALL_MIN = 1_000;
/** The rows asked for after a failure at `limit`, and after an answer at it. */
export const smallerLimit = (limit: number) => Math.max(WAYBACK_SMALL_MIN, Math.floor(limit / 5));
export const largerLimit = (limit: number) => Math.min(WAYBACK_LIMIT, limit * 2);

/** Rows folded at a time while an answer is read: what is held of an answer is this many rows and its folded rows, never its text. */
const CDX_FOLD_BATCH = 500;
/** The most kept of an answer that is not an array of rows (an HTML page, a bare number): enough to say what it was. */
const CDX_OTHER_CHARS = 1_000_000;

/**
 * A CDX answer read from its stream: `parseWaybackJson` and `foldRuns` of the whole text, without the
 * whole text. One answer is up to 25,000 rows and was 21 MB on accessdata.fda.gov; held as a string,
 * parsed, and turned into rows at once it ran the mini's worker out of its 128 MB heap (2026-12-03).
 * Here each row is parsed as its bytes arrive and folded in batches, so what is held is the folded
 * rows. test/listing.test.mjs holds this equal to the whole-text reading, chunk border by chunk border.
 *
 * Throws what the whole-text reading threw: an `ArchiveError` for a body that broke part-way or an
 * HTML page, a `SyntaxError` for text that is not JSON. Nothing is returned from an answer that threw.
 */
export async function readCdxAnswer(res: Response, open: WaybackOpen | null): Promise<CdxRead> {
  const out: WbRow[] = [];
  let o = open;
  let unordered = 0;
  let count = 0;
  let firstKey: string | null = null;
  let batch: Record<string, string>[] = [];
  const fold = (last: boolean) => {
    const f = foldRuns(batch, o, last);
    for (const r of f.out) out.push(r);
    o = f.open;
    unordered += f.unordered;
    batch = [];
  };
  // The answer's elements, with the last two held back: they may be the empty row and the resumeKey.
  let n = 0;
  let first: unknown;
  let headers: unknown[] | null = null;
  const held: unknown[] = [];
  const take = (v: unknown, index: number) => {
    if (index === 0) {
      first = v;
      if (Array.isArray(v)) headers = v;
      return;
    }
    if (!headers || !Array.isArray(v) || v.length !== headers.length) return;
    const h = headers;
    const row = Object.fromEntries(h.map((k, i) => [k, String(v[i])])) as Record<string, string>;
    if (count === 0) firstKey = row.urlkey ?? null;
    batch.push(row);
    count++;
    if (batch.length >= CDX_FOLD_BATCH) fold(false);
  };
  const element = (text: string) => {
    held.push(JSON.parse(text) as unknown);
    n++;
    if (held.length > 2) take(held.shift(), n - 3);
  };

  // The text not yet settled: before the first character that says what the answer is, the whole of a
  // short answer that is not an array, or the element being read.
  let buf = "";
  const st: { mode: "start" | "array" | "other" | "end" } = { mode: "start" };
  let i = 0; // the next character of `buf` to look at
  let el = -1; // where the element being read starts in `buf`; -1 between elements
  let depth = 0;
  let nested = false; // the element is an array or an object
  let inStr = false;
  let esc = false;
  const scan = () => {
    if (st.mode === "start") {
      const at = buf.search(/\S/);
      if (at < 0) {
        buf = "";
        return;
      }
      if (buf[at] === "[") {
        st.mode = "array";
        i = at + 1;
      } else st.mode = "other";
    }
    if (st.mode === "other") return;
    for (; i < buf.length; i++) {
      const c = buf.charCodeAt(i);
      if (st.mode === "end") {
        if (c !== 32 && c !== 9 && c !== 10 && c !== 13) throw new SyntaxError("Unexpected non-whitespace character after JSON");
        continue;
      }
      if (el < 0) {
        if (c === 32 || c === 9 || c === 10 || c === 13 || c === 44) continue;
        if (c === 93) {
          st.mode = "end";
          continue;
        }
        el = i;
        depth = 0;
        nested = c === 91 || c === 123;
        inStr = false;
        esc = false;
      }
      if (inStr) {
        if (esc) esc = false;
        else if (c === 92) esc = true;
        else if (c === 34) inStr = false;
        continue;
      }
      if (c === 34) inStr = true;
      else if (c === 91 || c === 123) depth++;
      else if (c === 93 || c === 125) {
        if (depth === 0) {
          // The answer's own closing bracket, straight after an element that is not an array.
          element(buf.slice(el, i));
          el = -1;
          st.mode = "end";
        } else if (--depth === 0 && nested) {
          element(buf.slice(el, i + 1));
          el = -1;
        }
      } else if (c === 44 && depth === 0) {
        element(buf.slice(el, i));
        el = -1;
      }
    }
    // Keep only the element being read.
    buf = el < 0 ? "" : buf.slice(el);
    i = buf.length;
    if (el >= 0) el = 0;
  };

  const dec = new TextDecoder("utf-8");
  const reader = res.body?.getReader();
  for (; reader; ) {
    let chunk: ReadableStreamReadResult<Uint8Array>;
    try {
      chunk = await reader.read();
    } catch (e) {
      if (e instanceof ArchiveError) throw e;
      // Connected and answering, then the body stalled or broke: the Archive was reached.
      throw new ArchiveError(`web.archive.org: the answer stopped part-way (${e instanceof Error ? e.message.slice(0, 80) : String(e)})`, null);
    }
    if (chunk.done) break;
    buf += dec.decode(chunk.value, { stream: true });
    scan();
    if (st.mode === "other" && buf.length > CDX_OTHER_CHARS) {
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  buf += dec.decode();
  scan();
  if (st.mode === "other") {
    if (buf.trimStart().startsWith("<")) {
      const offline = /temporarily offline/i.test(buf);
      throw new ArchiveError(offline ? "web.archive.org answered its \"Temporarily Offline\" page" : "web.archive.org answered HTML, not JSON", null);
    }
    // JSON that is not an array of rows (a bare number) holds none; anything else is a SyntaxError.
    JSON.parse(buf);
    fold(true);
    return { count: 0, resume: null, out, open: o, unordered, firstKey: null };
  }
  if (st.mode === "array") throw new SyntaxError("Unexpected end of JSON input");

  // The end of the answer, by `parseWaybackJson`'s two shapes.
  let resume: string | null = null;
  const last = held[held.length - 1];
  const isKey = Array.isArray(last) && last.length === 1 && typeof last[0] === "string";
  const prev = held[held.length - 2];
  const head = n > held.length ? first : held[0];
  let from = n - held.length;
  if (isKey && n >= 3 && Array.isArray(prev) && prev.length === 0) {
    resume = (last as string[])[0];
    held.length -= 2;
  } else if (isKey && n >= 2 && Array.isArray(head) && !head.includes((last as string[])[0])) {
    resume = (last as string[])[0];
    held.length -= 1;
  }
  for (const v of held) take(v, from++);
  fold(!resume);
  return { count, resume, out, open: o, unordered, firstKey };
}

type Get = (url: string, opts: { timeoutMs?: number; gapMs?: number; paceKey?: string }) => Promise<Response>;

const emptyTally = (): ShardTally => ({ walked: 0, complete: 0, failed: 0, split: 0, dropped: 0 });

/**
 * The children of a shard given up: the whole domain (or a host or path read from an old checkpoint)
 * into years from 1996, a year into its twelve months, a month into nothing (it is failed, and kept for
 * a resume). Time windows partition the index — every capture lies in exactly one year and one month —
 * so a split loses no page, whatever the site's shape. wwwtopdf split first by host and by the top 80
 * first path segments; on a flat site (paulgraham.com: 483 first segments, every essay its own file)
 * those 80 are 80 single pages, and the rest were reachable only through the whole-domain query that
 * had just failed. `from`/`to` of six digits cover the whole month (measured live, 2026-11-24).
 */
export function childrenOf(s: WaybackShard, thisYear: number): WaybackShard[] {
  const base = { host: s.host, ...(s.prefix ? { prefix: s.prefix } : {}) };
  if (!s.from) {
    const out: WaybackShard[] = [];
    for (let y = WAYBACK_FIRST_YEAR; y <= thisYear; y++) out.push({ ...base, id: `${s.id}:year:${y}`, split: "year", from: `${y}0101`, to: `${y}1231` });
    return out;
  }
  if (s.split === "year") {
    const y = s.from.slice(0, 4);
    return Array.from({ length: 12 }, (_, i) => {
      const m = `${y}${String(i + 1).padStart(2, "0")}`;
      return { ...base, id: `${s.id}:month:${m}`, split: "month" as const, from: m, to: m };
    });
  }
  return [];
}

const shardName = (s: WaybackShard | null | undefined) => (!s || s.split === "apex" ? "the whole domain" : s.id.replace(/^apex:[^:]+:/, ""));

/**
 * One request of the Wayback chain from a checkpoint: the rows it kept, the next checkpoint, and how
 * long to wait before the next batch. Ported from wwwtopdf's `wayback_collapsed.py`, with one rule made
 * explicit — **only a structural failure splits a shard**:
 * - **No connection** (`ArchiveError.unreachable`: connect timeout, DNS, refused, reset before any
 *   answer): the same shard is asked again from its checkpoint after `waybackWaitSeconds`, up to
 *   `WAYBACK_MAX_ERRORS` in a row; then the stage ends "failed" with its resumeKey, shard and queue
 *   kept and **nothing split**. Splitting cannot help a query that never reaches the Archive: every
 *   shard would fail the same way (wwwtopdf's lesson, `:347-359`).
 * - **429**: waited out — the answer's `Retry-After`, else 60 s — at most `WAYBACK_MAX_429` times in a
 *   row; then "rate-limited", everything kept. Never an immediate retry.
 * - **403/401**: the stage ends "refused".
 * - **A structural failure**, the Archive reached: a 5xx, its HTML page ("Temporarily Offline"), bad
 *   JSON, or a wait that ran out after connecting (headers or body stalled). Asked again like the above;
 *   after `WAYBACK_MAX_ERRORS` of these in a row the shard is **split** (`childrenOf`) when `split` is
 *   allowed. Any other 4xx splits at once. A shard with no children is failed and kept for a resume;
 *   the whole domain with no split allowed fails the stage, resumable, as before shards existed.
 * - **An answer of exactly `WAYBACK_LIMIT` rows with no resumeKey** is counted as possibly truncated;
 *   when it was the shard's only answer, the shard is split (wwwtopdf's `complete_at_limit_single_batch`).
 * - Failures of mixed kinds in a row are bounded too: after twice `WAYBACK_MAX_ERRORS` the stage fails,
 *   nothing split.
 * - **An empty answer right after a failure**, as the shard's first answer, is one more structural
 *   failure, never the shard's end (danluu.com, 2026-11-30).
 * Shards are walked one at a time, one request a batch, each from its own checkpoint, through the same
 * pacer. None of this fails the listing.
 */
export async function waybackStep(
  domain: string,
  ck: WaybackCheckpoint,
  cap: number,
  get: Get = archiveGet,
  split = false,
  thisYear = new Date().getUTCFullYear()
): Promise<{ ck: WaybackCheckpoint; rows: WbRow[]; waitSeconds: number }> {
  // A chain stopped for its key (`keyMissed`) asks nothing, whoever calls: the stop is lifted by a repair of the checkpoint, never by a retry.
  if (ck.keyMissed) return { ck, rows: [], waitSeconds: 900 };
  const at: WaybackCheckpoint = { ...ck, state: "running" };
  delete at.unreachable;
  const shard = ck.shard ?? null;
  const limit = ck.limit ?? WAYBACK_LIMIT;
  // A chain that has had an answer: it has a place in the index that only its resumeKey holds.
  const begun = ck.resume !== null || (ck.shardRequests ?? 0) > 0;
  let read: CdxRead;
  try {
    const res = await get(waybackQuery(domain, ck.resume, limit, shard), { timeoutMs: WAYBACK_TIMEOUT_MS });
    // One row a URL, the newest (`foldRuns`), folded as the answer is read: the run an earlier answer
    // left open is continued only within this shard's chain, and the run this answer ends in is held,
    // not listed, while a resumeKey says more may follow.
    read = await readCdxAnswer(res, ck.resume ? ck.open ?? null : null);
    // An empty answer as a shard's first, right after a failure of it, is the Archive giving up its own
    // scan, not an empty index: danluu.com's whole-domain query, 2026-11-30, most likely failed after
    // about 61 s and then answered with no rows (the gate's timings; no body was logged), and the shard
    // was taken as complete for a site Common Crawl lists 10,000 files of. It is
    // counted as one more failure of the shard instead, so it is asked again and, after
    // WAYBACK_MAX_ERRORS, split into years, whose scans are smaller.
    if (ck.errors > 0 && (ck.shardRequests ?? 0) === 0 && !read.count && !read.resume) throw new ArchiveError("web.archive.org answered empty right after a failure of the same query", null);
  } catch (e) {
    const status = e instanceof ArchiveError ? e.status : null;
    const message = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    if (status === 429) {
      const limited = (ck.limited ?? 0) + 1;
      if (limited > WAYBACK_MAX_429) {
        return {
          ck: { ...at, limited, state: "rate-limited", note: `the Wayback Machine answered 429 (too many requests) ${limited} times in a row, each waited out; this listing stopped there, and resuming it carries on from the same point` },
          rows: [],
          waitSeconds: 0,
        };
      }
      const wait = e instanceof ArchiveError && e.retryAfter !== null && e.retryAfter > 0 ? Math.min(e.retryAfter, 900) : WAYBACK_429_WAIT_S;
      return { ck: { ...at, limited, note: `429 (too many requests); asking again after ${wait} s` }, rows: [], waitSeconds: wait };
    }
    if (status === 403 || status === 401) return { ck: { ...at, state: "refused", note: "the Wayback Machine refuses a domain-wide index query for this domain without authorisation" }, rows: [], waitSeconds: 0 };
    const errors = ck.errors + 1;
    if (e instanceof ArchiveError && e.unreachable) {
      const unreached = (ck.unreached ?? 0) + 1;
      const next = { ...at, errors, unreached, stalled: 0, limited: 0 };
      if (unreached < WAYBACK_MAX_ERRORS && errors < 2 * WAYBACK_MAX_ERRORS) return { ck: { ...next, note: message }, rows: [], waitSeconds: waybackWaitSeconds(errors) };
      return {
        ck: { ...next, state: "failed", unreachable: true, note: `the Wayback Machine could not be reached ${unreached} times in a row (last: ${message}); nothing was split, and resuming the listing tries again from the same point` },
        rows: [],
        waitSeconds: 0,
      };
    }
    const transient = status === null || status >= 500 || e instanceof SyntaxError;
    const stalled = (ck.stalled ?? 0) + 1;
    const next = { ...at, errors, stalled, unreached: 0, limited: 0 };
    // **A chain that has begun is never given up for a transient failure when giving up means a split**
    // (2026-12-03: six failures in a row, 769 requests into fda.gov, split the whole domain into years
    // and dropped the resumeKey; a year or a month of a domain that size is a scan of all of it and
    // never answers). It keeps its key and asks again, at the caller's pace. From the second failure
    // in a row it asks for fewer rows from the same key: an answer then says the page was the trouble,
    // a quick 503 that the Archive was.
    if (transient && begun && split) {
      const smaller = stalled >= 2 ? smallerLimit(limit) : limit;
      return { ck: { ...next, ...(smaller < WAYBACK_LIMIT ? { limit: smaller } : {}), note: message }, rows: [], waitSeconds: waybackWaitSeconds(Math.min(errors, WAYBACK_MAX_ERRORS)) };
    }
    if (transient && stalled < WAYBACK_MAX_ERRORS) {
      if (errors < 2 * WAYBACK_MAX_ERRORS) return { ck: { ...next, note: message }, rows: [], waitSeconds: waybackWaitSeconds(errors) };
      return { ck: { ...next, state: "failed", note: `the Wayback index failed ${errors} times in a row, of mixed kinds (last: ${message}); nothing was split, and resuming the listing tries again from the same point` }, rows: [], waitSeconds: 0 };
    }
    // A chain that has begun is not split for a refusal either (a 400 to its resumeKey, as a made key
    // of the wrong form might get): it stops with its key, and asks nothing more until it is looked at.
    if (begun && split) {
      // What the refusal said goes into the note (the job's record), never a log line.
      const said = e instanceof ArchiveError && e.said ? ` (it said: ${e.said.slice(0, 200)})` : "";
      return { ck: { ...next, keyMissed: true, note: `the Wayback index answered ${message}${said} to a chain ${ck.requests} requests in; it keeps its resume key and asks nothing more until it is looked at` }, rows: [], waitSeconds: 0 };
    }
    const why = transient ? `failed ${stalled} times in a row (last: ${message})` : `answered ${message}`;
    return giveUp(domain, next, cap, why, split, thisYear);
  }
  if (ck.expect && !(read.firstKey !== null && read.firstKey >= ck.expect.from && read.firstKey.startsWith(ck.expect.under))) {
    // The repaired key was not taken as a place in the index. Nothing of the answer is kept, the
    // checkpoint keeps its key and its open run, and the chain asks nothing more (`keyMissed`).
    const where = read.firstKey === null ? "held no rows" : `began at ${read.firstKey.slice(0, 120)}`;
    return {
      ck: { ...at, requests: ck.requests + 1, keyMissed: true, note: `the answer to the repaired resume key ${where}, not at or after ${ck.expect.from.slice(0, 120)}; nothing of it was kept, and nothing more is asked until the key is repaired` },
      rows: [],
      waitSeconds: 0,
    };
  }
  const { resume } = read;
  const kept = read.out;
  // At the limit asked: a smaller page that comes back full with no key is as doubtful as a full one.
  const atLimit = read.count >= limit && !resume;
  const next: WaybackCheckpoint = {
    ...at,
    resume,
    requests: ck.requests + 1,
    rows: ck.rows + read.count,
    kept: ck.kept + kept.length,
    ...(read.unordered || ck.unordered ? { unordered: (ck.unordered ?? 0) + read.unordered } : {}),
    errors: 0,
    stalled: 0,
    unreached: 0,
    limited: 0,
    truncated: (ck.truncated ?? 0) + (atLimit ? 1 : 0),
    shardRequests: (ck.shardRequests ?? 0) + 1,
    shardRows: (ck.shardRows ?? 0) + read.count,
  };
  delete next.note;
  delete next.open;
  delete next.expect;
  delete next.limit;
  // A smaller page that answered: twice as many next time, until the full limit again.
  if (resume && limit < WAYBACK_LIMIT && largerLimit(limit) < WAYBACK_LIMIT) next.limit = largerLimit(limit);
  if (resume) {
    if (read.open) next.open = read.open;
    // The bound is on distinct URLs listed. The open run is not among them: it stays in the checkpoint,
    // so a resume of a capped listing carries on from the same point without listing a URL twice.
    if (next.kept >= cap) return { ck: { ...next, state: "capped", note: `stopped at the listing's bound of ${cap.toLocaleString("en-US")} distinct pages from the Wayback index` }, rows: kept, waitSeconds: 0 };
    return { ck: next, rows: kept, waitSeconds: 0 };
  }
  // The shard's chain ended. A single answer at the limit may have been cut short: split it, as wwwtopdf does.
  if (atLimit && next.shardRequests === 1 && split) {
    const r = await giveUp(domain, next, cap, `answered exactly ${WAYBACK_LIMIT.toLocaleString("en-US")} rows with no resume key, so the Archive may have cut it short`, split, thisYear, true);
    return { ...r, rows: kept };
  }
  if (next.shards) next.shards = { ...next.shards, walked: next.shards.walked + 1, complete: next.shards.complete + 1 };
  return { ck: advance(next, cap), rows: kept, waitSeconds: 0 };
}

/**
 * A shard given up after a structural failure (never after a failure to connect): split into its
 * time windows when it can be (queued first, so the walk stays depth first, as wwwtopdf's), else
 * failed and kept for a resume. The whole domain with no split allowed fails the stage, keeping its
 * resumeKey, as before shards existed. `answered` marks a shard whose chain completed and is split only
 * because its one answer was at the limit.
 */
async function giveUp(
  domain: string,
  ck: WaybackCheckpoint,
  cap: number,
  why: string,
  split: boolean,
  thisYear: number,
  answered = false
): Promise<{ ck: WaybackCheckpoint; rows: WbRow[]; waitSeconds: number }> {
  const shard = ck.shard ?? apexShard(domain);
  const tally = ck.shards ?? emptyTally();
  const children = split ? childrenOf(shard, thisYear) : [];
  if (!children.length && shard.split === "apex") {
    // As before shards: the whole domain failed, resumable from its resumeKey.
    const note = answered ? `the Wayback index ${why}` : `the Wayback index ${why}; resuming the listing tries again from the same point`;
    if (answered) return { ck: advance({ ...ck, note }, cap), rows: [], waitSeconds: 0 };
    return { ck: { ...ck, state: "failed", note }, rows: [], waitSeconds: 0 };
  }
  const queue = [...(ck.queue ?? [])];
  const failed = [...(ck.failed ?? [])];
  const room = Math.max(0, WAYBACK_MAX_QUEUE - queue.length);
  const shards: ShardTally = { ...tally, walked: tally.walked + 1, dropped: tally.dropped + Math.max(0, children.length - room) };
  if (children.length) {
    queue.unshift(...children.slice(0, room));
    shards.split++;
    if (shard.split === "apex") shards.reason = why;
  } else if (answered) {
    shards.complete++;
  } else {
    shards.failed++;
    if (failed.length < WAYBACK_MAX_QUEUE) failed.push(shard);
    else shards.dropped++;
  }
  const lastWhy = `${shardName(shard)} ${why}`;
  return { ck: advance({ ...ck, queue, failed, shards, note: lastWhy.slice(0, 300) }, cap), rows: [], waitSeconds: 0 };
}

/** After a shard's chain ended: the next queued shard, or the stage's end with a note that says how it went. */
function advance(withOpen: WaybackCheckpoint, cap: number): WaybackCheckpoint {
  // A shard that ended, or was given up, leaves no run open: its children or a resume walk it again from its start.
  const ck: WaybackCheckpoint = { ...withOpen };
  delete ck.open;
  const queue = [...(ck.queue ?? [])];
  const nextShard = queue.shift();
  if (nextShard && ck.kept < cap) {
    return { ...ck, state: "running", shard: nextShard, queue, resume: null, errors: 0, stalled: 0, unreached: 0, limited: 0, shardRequests: 0, shardRows: 0 };
  }
  if (nextShard) return { ...ck, state: "capped", note: `stopped at the cap of ${cap.toLocaleString("en-US")} pages` };
  const s = ck.shards;
  const trunc = ck.truncated ? `${ck.truncated} ${ck.truncated === 1 ? "answer" : "answers"} held exactly ${WAYBACK_LIMIT.toLocaleString("en-US")} captures with no resume key, so the Archive may have cut ${ck.truncated === 1 ? "it" : "them"} short` : null;
  const order = ck.unordered ? `${ck.unordered.toLocaleString("en-US")} times a row came with a urlkey sorting before the one before it, which the fold does not expect, so a URL may be listed more than once` : null;
  if (!s) {
    const done: WaybackCheckpoint = { ...ck, state: "complete", resume: null, queue: [] };
    delete done.note;
    const said = [trunc, order].filter(Boolean).join("; ");
    return said ? { ...done, note: said } : done;
  }
  const parts = [
    `walked in ${s.walked} shards (years, then months) after the whole-domain query ${s.reason ?? "was split"}`,
    `${s.complete} complete, ${s.split} split further, ${s.failed} failed`,
    s.failed ? `failed: ${(ck.failed ?? []).slice(0, 5).map((x) => shardName(x)).join(", ")}${s.failed > 5 ? " and more" : ""}` : null,
    s.dropped ? `${s.dropped} shards past the limit were not asked for` : null,
    trunc,
    order,
  ].filter(Boolean);
  const ok = s.failed === 0 && s.dropped === 0;
  return { ...ck, state: ok ? "complete" : "failed", resume: null, queue: [], note: `${parts.join("; ")}${ok ? "" : "; resuming the listing walks the failed shards again"}`.slice(0, 1_000) };
}

// ---------- stage 3: the site's own sitemaps (the live site) ----------

/** A sitemap row: [identity, canonical URL, lastmod month or ""]. */
export type SmRow = [string, string, string];

export interface SitemapCheckpoint {
  state: StageState;
  /** Sitemap files still to read, and every one already queued (so an index loop is read once). */
  queue: string[];
  seen: string[];
  files: number;
  urls: number;
  /**
   * Sitemaps that robots.txt or an index named and that failed to read (network, 5xx), and those the
   * site answered 4xx for (not there). The usual paths read whatever robots.txt says (`seeds`) are
   * not counted here: most sites have only some of them, so one not there is no fault.
   */
  errors: number;
  missing: number;
  /** Sitemaps not read: robots.txt disallows them, or they are on a host whose robots.txt was not read. */
  skipped: number;
  /** What robots.txt said: read (on either host), absent (4xx on every host read: no rules), or not yet read. */
  robots: "read" | "absent" | null;
  note?: string;
  /** The usual paths queued on each host (`SITEMAP_SEEDS`), and how many of them were not there or not a sitemap. */
  seeds?: string[];
  seedMisses?: number;
  /** Answers that were a page, not a sitemap (a site answering every path), discarded unread. */
  notSitemap?: number;
  /** Sitemaps named past the file cap, not queued. */
  over?: number;
  /** Hosts whose robots.txt could not be read (5xx, no connection), with why: nothing there is read. */
  unread?: string[];
  /** When the stage first ran (ms): its wall-time bound counts from here. */
  startedAt?: number;
  /** Which bound stopped the stage, when one did. */
  cappedBy?: "files" | "urls" | "time";
  /**
   * Set when `queue` and `seen` are kept in the run's folder (`sitemap-state.json.gz`), with their
   * lengths; the document then holds them empty. Absent on a checkpoint from before (both on the document).
   */
  stored?: { queue: number; seen: number };
}

const sitemapStatePath = (dir: string) => `${dir}/sitemap-state.json.gz`;

/** The checkpoint as the run's document keeps it: the queue and the seen list written to the run's folder, their lengths kept. */
export async function sitemapForDoc(st: ObjectStore, dir: string, ck: SitemapCheckpoint): Promise<SitemapCheckpoint> {
  await st.write(sitemapStatePath(dir), gzipSync(Buffer.from(JSON.stringify({ queue: ck.queue, seen: ck.seen }), "utf8")), "application/gzip");
  return { ...ck, queue: [], seen: [], stored: { queue: ck.queue.length, seen: ck.seen.length } };
}

/** The checkpoint whole again: its queue and seen list read back from the run's folder (a checkpoint from before is as it is). */
export async function sitemapFromStore(st: ObjectStore, dir: string, ck: SitemapCheckpoint): Promise<SitemapCheckpoint> {
  if (!ck.stored) return ck;
  const buf = await st.read(sitemapStatePath(dir));
  if (!buf) throw new Error("the sitemap stage's queue is missing from the run's folder");
  const { queue, seen } = JSON.parse(gunzipSync(buf).toString("utf8")) as { queue: string[]; seen: string[] };
  return { ...ck, queue, seen };
}

export const freshSitemap = (): SitemapCheckpoint => ({
  state: "pending", queue: [], seen: [], files: 0, urls: 0, errors: 0, missing: 0, skipped: 0, robots: null, seeds: [], seedMisses: 0, notSitemap: 0, over: 0, unread: [],
});

/** The robots.txt rules for our agent: its own group when it has one, else `*`; and every `Sitemap:` line. */
export function parseRobots(text: string, agent = ROBOTS_AGENT): { rules: { allow: boolean; path: string }[]; sitemaps: string[] } {
  const groups: { agents: string[]; rules: { allow: boolean; path: string }[] }[] = [];
  const sitemaps: string[] = [];
  let cur: (typeof groups)[number] | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (field === "user-agent") {
      if (!cur || !lastWasAgent) groups.push((cur = { agents: [], rules: [] }));
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (cur && (field === "allow" || field === "disallow")) {
      if (field === "disallow" && value === "") continue; // "Disallow:" with nothing allows everything
      cur.rules.push({ allow: field === "allow", path: value });
    }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && agent.toLowerCase().startsWith(a)));
  const star = groups.filter((g) => g.agents.includes("*"));
  return { rules: (mine.length ? mine : star).flatMap((g) => g.rules), sitemaps };
}

/** Whether robots.txt rules allow a path: the longest matching rule wins, Allow on a tie; `*` and `$` as Google reads them. */
export function robotsAllows(rules: { allow: boolean; path: string }[], path: string): boolean {
  let best: { allow: boolean; len: number } | null = null;
  for (const r of rules) {
    const re = new RegExp(`^${r.path.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$|\$$/, "$")}`);
    if (!re.test(path)) continue;
    if (!best || r.path.length > best.len || (r.path.length === best.len && r.allow)) best = { allow: r.allow, len: r.path.length };
  }
  return best ? best.allow : true;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const xmlText = (s: string) =>
  s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => ENTITIES[e])
    .replace(/&#(\d+);/g, (_, d: string) => String.fromCodePoint(Number(d)))
    .trim();

/** A sitemap file's contents: the sitemaps an index names, or the URLs (with lastmod) a urlset lists; a text sitemap is a URL a line. */
export function parseSitemap(body: Buffer): { sitemaps: string[]; urls: { loc: string; lastmod: string }[] } {
  const buf = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body;
  const text = buf.toString("utf8");
  const tag = (block: string, name: string) => xmlText(new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`, "i").exec(block)?.[1] ?? "");
  if (/<(?:\w+:)?sitemapindex[\s>]/i.test(text)) {
    return { sitemaps: [...text.matchAll(/<(?:\w+:)?sitemap>([\s\S]*?)<\/(?:\w+:)?sitemap>/gi)].map((m) => tag(m[1], "loc")).filter(Boolean), urls: [] };
  }
  if (/<(?:\w+:)?urlset[\s>]/i.test(text)) {
    return { sitemaps: [], urls: [...text.matchAll(/<(?:\w+:)?url>([\s\S]*?)<\/(?:\w+:)?url>/gi)].map((m) => ({ loc: tag(m[1], "loc"), lastmod: tag(m[1], "lastmod") })).filter((u) => u.loc) };
  }
  return { sitemaps: [], urls: text.split(/\r?\n/).map((l) => l.trim()).filter((l) => /^https?:\/\//i.test(l)).map((loc) => ({ loc, lastmod: "" })) };
}

/** Whether a URL is on the domain or one of its subdomains. */
export function onDomain(url: string, domain: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === domain || h.endsWith(`.${domain}`);
  } catch {
    return false;
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
};
const pathOf = (url: string) => {
  try {
    const x = new URL(url);
    return `${x.pathname}${x.search}`;
  } catch {
    return null;
  }
};
/** A body that is an HTML page rather than a sitemap: what a site that answers every path sends. */
const looksLikePage = (body: Buffer) => /^\s*(<!doctype html|<html)/i.test(body.subarray(0, 512).toString("utf8"));
type Rules = { allow: boolean; path: string }[];

/**
 * One batch of the sitemap stage.
 *
 * First robots.txt, on the domain and on `www.` (every batch, since rules are not kept in the
 * checkpoint): each host's rules for our agent and the sitemaps it names. A host whose robots.txt
 * redirects to the other is read once, and its sitemaps are looked for on the host it redirects to.
 * A 4xx is no rules for that host, as the robots standard reads it; a 5xx or a failure to connect
 * leaves that host unread (named in the note) — and when no host answers, the stage ends as failed (a
 * site that cannot answer for its rules is not read).
 *
 * The first batch queues the sitemaps robots.txt names and, on each host that answered, the usual
 * paths (`SITEMAP_SEEDS`), deduplicated. Then sitemap files, one a second to the site, until the
 * budget, the file cap, the URL cap or the queue runs out. A sitemap whose path its host's rules
 * disallow, or on a host whose robots.txt was not read, is skipped and counted; a redirect is judged
 * by where it lands, and a file reached twice is read once. Only robots.txt and sitemap files are
 * ever asked for; a usual path answered with a page is discarded unread.
 */
export async function sitemapStep(domain: string, ck: SitemapCheckpoint, cap: number, budgetMs: number, get: Get = archiveGet): Promise<{ ck: SitemapCheckpoint; rows: SmRow[] }> {
  const t0 = Date.now();
  const c: SitemapCheckpoint = {
    ...freshSitemap(), ...ck, queue: [...ck.queue], seen: [...ck.seen], seeds: [...(ck.seeds ?? [])], unread: [...(ck.unread ?? [])], state: "running",
    startedAt: ck.startedAt ?? Date.now(),
  };
  // Looked up for every sitemap named: a set, kept beside the list the checkpoint stores.
  const seenSet = new Set(c.seen);
  const see = (u: string) => {
    seenSet.add(u);
    c.seen.push(u);
  };
  const capped = (by: "files" | "urls" | "time", note: string) => ({ ck: { ...c, state: "capped" as StageState, cappedBy: by, note }, rows });
  const rows: SmRow[] = [];
  // One request a second to the site, the apex and www. paced together.
  const opts = { timeoutMs: 60_000, gapMs: ARCHIVE_PACE.siteGapMs, paceKey: `site:${domain}` };
  const rules = new Map<string, Rules>();
  const seedHosts: string[] = [];
  const named: string[] = [];
  const unread: string[] = [];
  let anyRead = false;
  for (const host of [domain, `www.${domain}`]) {
    if (rules.has(host)) continue; // the other host's robots.txt redirected here: read once
    const robotsUrl = `https://${host}/robots.txt`;
    try {
      const res = await get(robotsUrl, opts);
      const base = res.url || robotsUrl;
      const parsed = parseRobots(await res.text());
      rules.set(host, parsed.rules);
      // A redirect (apex → www. or back): the rules are the target's, for both hosts, and the
      // site's sitemaps are looked for where it lands, so one file is not read under two names.
      const landed = hostOf(base);
      const at = landed && onDomain(base, domain) ? landed : host;
      if (!rules.has(at)) rules.set(at, parsed.rules);
      if (!seedHosts.includes(at)) seedHosts.push(at);
      anyRead = true;
      // A `Sitemap:` line is meant to carry a full address, and plenty carry a path instead
      // (paulgraham.com: `Sitemap: /sitemap.xml`). It is resolved against the robots.txt it came
      // from, as a browser would resolve it.
      for (const x of parsed.sitemaps) {
        try {
          named.push(new URL(x, base).href);
        } catch {
          named.push(x);
        }
      }
    } catch (e) {
      const status = e instanceof ArchiveError ? e.status : null;
      if (status !== null && status >= 400 && status < 500 && status !== 429) {
        rules.set(host, []);
        if (!seedHosts.includes(host)) seedHosts.push(host);
      } else {
        unread.push(`${host} (${(e instanceof Error ? e.message : String(e)).slice(0, 120)})`);
      }
    }
  }
  if (rules.size === 0) {
    return { ck: { ...c, state: "failed", note: `the site's robots.txt could not be read (${unread.join("; ")}), so its sitemaps were not` }, rows };
  }
  const admit = (u: string): boolean => {
    if (seenSet.has(u)) return false;
    // Everything queued is remembered (in the run's folder): bounded past the files bound.
    if (seenSet.size >= SITEMAP_SEEN_MAX) {
      c.over = (c.over ?? 0) + 1;
      return false;
    }
    see(u);
    const path = pathOf(u);
    const r = rules.get(hostOf(u));
    if (path === null || !r || !robotsAllows(r, path)) {
      c.skipped++;
      return false;
    }
    return true;
  };
  if (ck.robots === null) {
    c.robots = anyRead ? "read" : "absent";
    c.unread = unread;
    c.seeds = seedHosts.flatMap((h) => SITEMAP_SEEDS.map((p) => `https://${h}${p}`)).filter((s) => !named.includes(s));
    c.queue = [...new Set([...named, ...c.seeds])].filter(admit);
    if (c.queue.length === 0) {
      return { ck: { ...c, state: c.skipped > 0 ? "refused" : "complete", note: c.skipped > 0 ? "the site's robots.txt disallows its sitemaps for this agent, or names them on a host whose robots.txt was not read" : "the site names no sitemap" }, rows };
    }
  }
  while (c.queue.length && Date.now() - t0 < budgetMs) {
    if (c.files >= SITEMAP_MAX_FILES) return capped("files", `stopped at ${SITEMAP_MAX_FILES.toLocaleString("en-US")} sitemap files (the files bound)`);
    if (c.urls >= cap) return capped("urls", `stopped at the listing's bound of ${cap.toLocaleString("en-US")} sitemap URLs (the URL bound)`);
    if (Date.now() - c.startedAt! > SITEMAP_MAX_MS) return capped("time", `stopped after ${SITEMAP_MAX_MS / 3_600_000} hours of reading sitemaps (the time bound), at ${c.files.toLocaleString("en-US")} files`);
    const u = c.queue.shift()!;
    const seed = c.seeds!.includes(u);
    let parsed: ReturnType<typeof parseSitemap>;
    try {
      const res = await get(u, opts);
      const landed = res.url || u;
      if (landed !== u) {
        const queued = c.queue.indexOf(landed);
        if (queued >= 0) c.queue.splice(queued, 1); // read now, under the name it was queued by, not again
        else if (seenSet.has(landed)) continue; // already read (or refused) under its own name
        else {
          see(landed);
          const r = rules.get(hostOf(landed));
          const path = pathOf(landed);
          if (!r || path === null || !robotsAllows(r, path)) {
            c.skipped++;
            continue;
          }
        }
      }
      const body = Buffer.from(await res.arrayBuffer());
      parsed = parseSitemap(body);
      if (!parsed.sitemaps.length && !parsed.urls.length && looksLikePage(body)) {
        c.notSitemap = (c.notSitemap ?? 0) + 1;
        if (seed) c.seedMisses = (c.seedMisses ?? 0) + 1;
        else c.missing++;
        continue;
      }
      c.files++;
    } catch (e) {
      // Not there (4xx): normal for a usual path, a miss for a named one. A 5xx or no connection is
      // a read that failed either way: whether a sitemap is there is not known.
      const status = e instanceof ArchiveError ? e.status : null;
      if (status !== null && status >= 400 && status < 500) {
        if (seed) c.seedMisses = (c.seedMisses ?? 0) + 1;
        else c.missing++;
      } else c.errors++;
      continue;
    }
    for (const s of parsed.sitemaps) if (admit(s)) c.queue.push(s);
    for (const { loc, lastmod } of parsed.urls) {
      if (c.urls >= cap) break;
      if (!onDomain(loc, domain)) continue;
      const url = canonicalUrl(loc);
      rows.push([pageIdentity(url), url, /^\d{4}-\d{2}/.test(lastmod) ? lastmod.slice(0, 7) : ""]);
      c.urls++;
    }
  }
  if (c.queue.length) return { ck: c, rows };
  // A site with no sitemap at all is an answer (complete, said so); one whose sitemaps would not load is a failure, resumable.
  const plural = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  const where = SITEMAP_SEEDS.join(", ");
  const parts = [
    c.errors ? `${plural(c.errors, "sitemap file", "sitemap files")} could not be read` : null,
    c.files === 0
      ? c.missing
        ? `the site has no sitemap: ${c.missing === 1 ? "the one robots.txt names was" : `the ${c.missing} robots.txt names were`} not there, nor any at ${where}`
        : `the site has no sitemap where robots.txt names one or at ${where}`
      : c.missing
        ? `${plural(c.missing, "sitemap file", "sitemap files")} named ${c.missing === 1 ? "was" : "were"} not there`
        : null,
    c.notSitemap ? `${plural(c.notSitemap, "address", "addresses")} answered with a page, not a sitemap, discarded unread` : null,
    c.unread?.length ? `robots.txt could not be read on ${c.unread.join("; ")}, so nothing there was read` : null,
    c.over ? `${plural(c.over, "more sitemap", "more sitemaps")} named past the ${SITEMAP_SEEN_MAX.toLocaleString("en-US")} remembered (the files bound) ${c.over === 1 ? "was" : "were"} not read` : null,
  ].filter(Boolean);
  const state: StageState = c.files === 0 && c.errors > 0 ? "failed" : c.over ? "capped" : "complete";
  return { ck: { ...c, state, ...(c.over ? { cappedBy: "files" as const } : {}), ...(parts.length ? { note: parts.join("; ") } : {}) }, rows };
}

// ---------- merging ----------

/**
 * One line of `urls.jsonl.gz`: a page's URL and, per source, its newest listing (null when that
 * source does not list it). The URL is a real fetchable one; the line's identity is
 * `pageIdentity(url)`.
 */
export interface ArchiveLine {
  url: string;
  /** Common Crawl: newest capture month and its crawl, from every crawl. The cloner reads from Common Crawl only a capture in its newest 16 crawls and a 200 (`CLONE_MAX_CRAWLS`). */
  cc: string | null;
  crawl: string | null;
  /** The Wayback Machine: the month of the newest capture its collapsed index returned for the page or a folded variant. */
  wb: string | null;
  /**
   * The Wayback capture replay fetches (`web.archive.org/web/{wbAt}id_/{wbUrl}`): its 14-digit
   * timestamp and the original URL as captured (credentials redacted), with the capture's mimetype
   * and record length when the index gave one. The page's own newest capture, else its newest
   * folded variant's. Absent on listings written before 2026-11-24: their Wayback pages cannot be
   * cloned until the domain is listed again.
   */
  wbAt?: string;
  wbUrl?: string;
  wbMime?: string;
  wbLen?: number;
  /** The site's sitemap: its newest `lastmod` month, or true when it gives none. */
  sm?: string | true | null;
  /** Query variants of this page folded into it (absent when none). */
  v?: number;
  /**
   * From 2026-11-25, when the listing keeps every file type: the file's best-known type (the Wayback
   * capture's, else Common Crawl's newest; "text/html" for a line built from rows that predate it,
   * which were HTML by their filter), its record length (the Wayback capture's, else Common
   * Crawl's) and its digest. Absent for a file only a sitemap names: its class is guessed from its
   * address (`contentClass`).
   */
  mime?: string;
  len?: number;
  dg?: string;
}

/**
 * Counts by source, in two forms that cannot be misread:
 * - exclusive among the two archives, as before: `cc` (Common Crawl, not Wayback), `wayback` (not
 *   Common Crawl), `both`; plus `sitemapOnly`, pages only the sitemap lists. These four sum to
 *   `distinct`, whatever the sitemap also lists.
 * - overlapping: `inCc` (in Common Crawl, any crawl), `inWayback`, `inSitemap` — each source's own count.
 *   The cloner reads Common Crawl's newest 16 crawls, then the Wayback Machine for listed pages it
 *   has a capture time for (`ArchiveLine.wbAt`).
 */
export interface BySource {
  cc: number;
  wayback: number;
  both: number;
  sitemapOnly: number;
  inCc: number;
  inWayback: number;
  inSitemap: number;
  /** Files, of every type. */
  distinct: number;
  /** Of them, web pages (`contentClass` "page"; a sitemap-only file by its address). Absent before 2026-11-25. */
  pages?: number;
}

export function countSources(lines: Pick<ArchiveLine, "cc" | "wb" | "sm" | "url" | "mime">[]): BySource {
  const b: BySource = { cc: 0, wayback: 0, both: 0, sitemapOnly: 0, inCc: 0, inWayback: 0, inSitemap: 0, distinct: lines.length, pages: 0 };
  for (const l of lines) {
    if (contentClass(l.mime, l.url).cls === "page") b.pages!++;
    const c = l.cc !== null;
    const w = l.wb !== null;
    const s = l.sm !== null && l.sm !== undefined;
    if (c && w) b.both++;
    else if (c) b.cc++;
    else if (w) b.wayback++;
    else b.sitemapOnly++;
    b.inCc += c ? 1 : 0;
    b.inWayback += w ? 1 : 0;
    b.inSitemap += s ? 1 : 0;
  }
  return b;
}

const maxStr = (a: string | null, b: string | null) => (a === null ? b : b === null ? a : a > b ? a : b);
const maxSm = (a: string | true | null | undefined, b: string | true | null | undefined): string | true | null => {
  const x = a ?? null;
  const y = b ?? null;
  if (x === null) return y;
  if (y === null) return x;
  if (x === true) return y;
  if (y === true) return x;
  return x > y ? x : y;
};

/**
 * The sources merged on `pageIdentity`, then query variants folded:
 * - **One identity, one line.** The URL published is a real one: the host variant of the newest
 *   listing, on https when any source listed it on https. Each source keeps its own newest month.
 * - **Query variants.** A line whose identity differs from a listed file's only by its query is folded
 *   into that file **only when the archives say it is the same bytes**: one of its digests is one of
 *   the bare file's. The bare file then keeps the newest month of the family per source and counts
 *   the variants (`v`). A variant with a digest of its own that the bare file does not share is its
 *   own file: on accessdata.fda.gov 1,570 of 1,571 sampled query variants were distinct documents
 *   (PLAN, "Step 2a", 2026-11-25), and `index.cfm?ApplNo=…` is not `index.cfm`. A query URL whose
 *   bare file is not listed stays its own, as before.
 *   - **No digest at all** (rows written before 2026-11-25, and a URL only a sitemap names): folded as
 *     before, a heuristic whose known cost is that a `search?q=` family collapses into `/search`.
 * - **The cap.** Past `cap`, Common Crawl's pages (the cloner's first source) are kept first, then the
 *   Wayback Machine's, then the sitemap's.
 * - **The Wayback capture replay fetches** (`wbAt`, `wbUrl`): the page's own newest one, else its newest
 *   folded variant's.
 * Sorted by URL.
 */
export function mergeSources(cc: CcRow[], wb: WbRow[], cap: number, sm: SmRow[] = []): { lines: ArchiveLine[]; bySource: BySource; capped: boolean } {
  type Capture = { at: string; url: string; mime: string; len: number | null; dg: string };
  /** What a source says of the file: its type, length and digest, and the month they are from. */
  type FileFacts = { month: string; mime: string; len: number | null; dg: string };
  type Fam = Omit<ArchiveLine, "wbAt" | "wbUrl" | "wbMime" | "wbLen" | "mime" | "len" | "dg"> & { bestAt: string; https: boolean; capture?: Capture; ccFile?: FileFacts; wbFile?: FileFacts };
  // Rows from before 2026-11-25 carry no type: they were HTML pages by the listing's own filter then.
  const OLD_ROW_TYPE = "text/html";
  const newer = (a: FileFacts | undefined, b: FileFacts) => (!a || b.month > a.month ? b : a);
  const byId = new Map<string, Fam>();
  const digestsOf = (f: Fam) => new Set([f.capture?.dg, f.wbFile?.dg, f.ccFile?.dg].filter((d): d is string => !!d));
  const touch = (url: string, at: string) => {
    const id = pageIdentity(url);
    let f = byId.get(id);
    if (!f) byId.set(id, (f = { url, cc: null, crawl: null, wb: null, sm: null, bestAt: at, https: false }));
    else if (at > f.bestAt) Object.assign(f, { url, bestAt: at });
    if (url.startsWith("https:")) f.https = true;
    return f;
  };
  for (const r of cc) {
    const [, url, month, crawl] = r;
    const f = touch(url, month);
    if (f.cc === null || month > f.cc) Object.assign(f, { cc: month, crawl });
    const facts: FileFacts = r.length > 4 ? { month, mime: r[4] ?? "", len: r[6] ?? null, dg: r[7] ?? "" } : { month, mime: OLD_ROW_TYPE, len: null, dg: "" };
    f.ccFile = newer(f.ccFile, facts);
  }
  for (const r of wb) {
    const [, url, month] = r;
    const f = touch(url, month);
    f.wb = maxStr(f.wb, month);
    // The newest capture with what replay needs (rows from before 2026-11-24 have none).
    if (r.length > 3 && r[3] && r[4] && (!f.capture || r[3] > f.capture.at)) f.capture = { at: r[3], url: redactUrl(r[4]), mime: r[5] ?? "", len: r[6] ?? null, dg: (r.length > 7 ? r[7] : "") ?? "" };
    f.wbFile = newer(f.wbFile, r.length > 3 ? { month, mime: r[5] ?? "", len: r[6] ?? null, dg: (r.length > 7 ? r[7] : "") ?? "" } : { month, mime: OLD_ROW_TYPE, len: null, dg: "" });
  }
  for (const [, url, lastmod] of sm) {
    const f = touch(url, lastmod);
    f.sm = maxSm(f.sm, lastmod || true);
  }
  // Fold query variants into their listed bare page.
  for (const [id, f] of byId) {
    if (!id.includes("?")) continue;
    const bare = byId.get(bareIdentity(id));
    if (!bare) continue;
    // Same bytes, or nothing to tell by: a variant whose digest the bare file does not share is its own file.
    const mine = digestsOf(f);
    if (mine.size) {
      const theirs = digestsOf(bare);
      if (![...mine].some((d) => theirs.has(d))) continue;
    }
    if (f.cc !== null && (bare.cc === null || f.cc > bare.cc)) Object.assign(bare, { cc: f.cc, crawl: f.crawl });
    bare.wb = maxStr(bare.wb, f.wb);
    // Replay reads the bare page's own capture; a variant's only when the bare page has none.
    if (!bare.capture && f.capture) bare.capture = f.capture;
    // Likewise what is known of the file: the bare page's own, else its variant's.
    if (!bare.ccFile && f.ccFile) bare.ccFile = f.ccFile;
    if (!bare.wbFile && f.wbFile) bare.wbFile = f.wbFile;
    bare.sm = maxSm(bare.sm, f.sm);
    bare.v = (bare.v ?? 0) + 1 + (f.v ?? 0);
    byId.delete(id);
  }
  let fams = [...byId.values()];
  let capped = false;
  if (fams.length > cap) {
    capped = true;
    const rank = (f: Fam) => (f.cc !== null ? 0 : f.wb !== null ? 1 : 2);
    fams = fams.sort((a, b) => rank(a) - rank(b)).slice(0, cap);
  }
  const lines: ArchiveLine[] = fams.map((f) => {
    let url = f.url;
    if (f.https && url.startsWith("http:")) {
      try {
        const u = new URL(url);
        u.protocol = "https:";
        if (u.port === "80" || u.port === "443") u.port = "";
        url = u.toString();
      } catch {
        // keep the URL as listed
      }
    }
    const c = f.capture;
    // The file's best-known facts: the Wayback capture replay fetches, else Wayback's newest row, else
    // Common Crawl's newest. A length or digest a source lacks is taken from the other.
    const first = c ? { mime: c.mime, len: c.len, dg: c.dg } : f.wbFile ?? f.ccFile;
    const other = f.ccFile;
    // A type that says nothing (the Archive's `unk`) gives way to one that says something: Wayback
    // answers `unk` for many captures Common Crawl has a detected type for.
    const mime = [first?.mime, other?.mime].find((m) => mimeBase(m) !== null) ?? (first?.mime || other?.mime || "");
    const len = first?.len ?? other?.len ?? null;
    const dg = first?.dg || other?.dg || "";
    return {
      url, cc: f.cc, crawl: f.crawl, wb: f.wb, sm: f.sm ?? null, ...(f.v ? { v: f.v } : {}),
      ...(c ? { wbAt: c.at, wbUrl: c.url, ...(c.mime ? { wbMime: c.mime } : {}), ...(c.len !== null ? { wbLen: c.len } : {}) } : {}),
      ...(mime ? { mime } : {}), ...(len !== null ? { len } : {}), ...(dg ? { dg } : {}),
    };
  });
  lines.sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
  return { lines, bySource: countSources(lines), capped };
}

/** A stage's summary on the record; every key always present (null when it does not apply), since the record is saved with merge. */
export interface WaybackSummary {
  state: WaybackState;
  rows: number;
  kept: number;
  requests: number;
  note: string | null;
  resume: string | null;
  /** Answers at exactly the row limit with no resume key (possibly truncated by the Archive); 0 when none. Absent before 2026-11-24. */
  truncated?: number;
  /** Shard counts when the whole-domain query was split; null when it was not. Absent before 2026-11-24. */
  shards?: ShardTally | null;
}
export interface SitemapSummary {
  state: StageState;
  files: number;
  urls: number;
  skipped: number;
  errors: number;
  missing: number;
  robots: "read" | "absent" | null;
  note: string | null;
}

/** `archive/{runId}/meta.json`, and `domains/{domain}.archive`. */
export interface ArchiveMeta {
  domain: string;
  runId: string;
  urls: number;
  listedAt: string;
  source: string;
  bySource: BySource;
  /** The crawls read; `commonCrawl` says how many were named and which could not be read. */
  crawls: string[];
  commonCrawl: CommonCrawlSummary;
  wayback: WaybackSummary;
  sitemap: SitemapSummary;
  /** Query variants folded into their bare pages, in all. */
  variants: number;
  /** Pages carrying a Wayback capture time (`wbAt`), which the cloner can fetch by replay. Absent before 2026-11-24, when none did. */
  waybackReplay?: number;
  cap: number;
  capped: boolean;
  path: string;
  /**
   * From 2026-11-25, when corpusMerge writes the listing: whether `urls.jsonl.gz` exists (it does for
   * at most `URLS_JSONL_MAX` files). Absent on a listing written before, which always has it. Past
   * it, today's map and the cloner's Wayback plan say the listing is too large for them.
   */
  urlsFile?: boolean;
  /**
   * The parts the listing was merged from, kept as its rows per source (a resume copies them):
   * `runs/{domain}/list-{runId}/{cc|wb|sm}/NNNNN.jsonl.gz`. Absent on a listing written before, whose
   * rows are `cc.jsonl.gz`, `wb.jsonl.gz` and `sm.jsonl.gz` beside its URL list.
   */
  parts?: { dir: string; cc: number; wb: number; sm: number };
}

/**
 * Write a whole listing: each source's rows as read (so a later resume of one stage needs no other
 * stage again), the merged URL list, the Wayback stage's last checkpoint when it was split (its shard
 * queue and failed shards, which a resume walks again: `wayback.json`), then meta.json. Nothing points
 * at it until the caller says so.
 */
export async function writeArchive(
  st: ObjectStore,
  meta: Omit<ArchiveMeta, "path" | "urls" | "bySource" | "capped" | "source" | "variants" | "sitemap" | "commonCrawl"> & { ccCapped: boolean; sitemap?: SitemapSummary; commonCrawl?: CommonCrawlSummary },
  cc: CcRow[],
  wb: WbRow[],
  sm: SmRow[] = [],
  wbCheckpoint?: WaybackCheckpoint
): Promise<ArchiveMeta> {
  const { lines, bySource, capped } = mergeSources(cc, wb, meta.cap, sm);
  const dir = archiveDir(meta.domain, meta.runId);
  await writeJsonl(st, `${dir}/cc.jsonl.gz`, cc.map((r) => JSON.stringify(r)));
  await writeJsonl(st, `${dir}/wb.jsonl.gz`, wb.map((r) => JSON.stringify(r)));
  await writeJsonl(st, `${dir}/sm.jsonl.gz`, sm.map((r) => JSON.stringify(r)));
  await writeJsonl(st, `${dir}/urls.jsonl.gz`, lines.map((l) => JSON.stringify(l)));
  if (wbCheckpoint && (wbCheckpoint.shards || wbCheckpoint.queue?.length || wbCheckpoint.failed?.length || wbCheckpoint.shard)) {
    await st.write(`${dir}/wayback.json`, JSON.stringify(wbCheckpoint), "application/json");
  }
  const { ccCapped, ...rest } = meta;
  const sitemap: SitemapSummary = meta.sitemap ?? { state: "pending", files: 0, urls: 0, skipped: 0, errors: 0, missing: 0, robots: null, note: null };
  const commonCrawl = meta.commonCrawl ?? commonCrawlSummary(meta.crawls.length, meta.crawls.length, []);
  const out: ArchiveMeta = {
    ...rest,
    commonCrawl,
    sitemap,
    urls: lines.length,
    source: ["cc", bySource.inWayback > 0 ? "wayback" : "", bySource.inSitemap > 0 ? "sitemap" : ""].filter(Boolean).join("+"),
    bySource,
    variants: lines.reduce((s, l) => s + (l.v ?? 0), 0),
    waybackReplay: lines.filter((l) => l.wbAt).length,
    capped: capped || ccCapped || meta.wayback.state === "capped" || sitemap.state === "capped",
    path: `gs://${CORPUS_BUCKET}/${dir}/`,
  };
  await st.write(`${dir}/meta.json`, JSON.stringify(out, null, 1), "application/json");
  return out;
}

/** The URL list of a listing, as written. */
export async function readArchive(st: ObjectStore, domain: string, runId: string): Promise<ArchiveLine[] | null> {
  const lines = await readJsonl(st, `${archiveDir(domain, runId)}/urls.jsonl.gz`);
  return lines ? lines.map((l) => JSON.parse(l) as ArchiveLine) : null;
}

/**
 * A listing's rows per source, as read. A listing written before the raw files existed gives them
 * back from its URL list (the variants it folded are not recoverable from it).
 */
export async function readSourceRows(st: ObjectStore, domain: string, runId: string): Promise<{ cc: CcRow[]; wb: WbRow[]; sm: SmRow[] } | null> {
  const dir = archiveDir(domain, runId);
  const raw = async <T>(name: string) => ((await readJsonl(st, `${dir}/${name}.jsonl.gz`)) ?? null)?.map((l) => JSON.parse(l) as T) ?? null;
  const cc = await raw<CcRow>("cc");
  if (cc) return { cc, wb: (await raw<WbRow>("wb")) ?? [], sm: (await raw<SmRow>("sm")) ?? [] };
  const lines = await readArchive(st, domain, runId);
  if (!lines) return null;
  // Rows re-derived from the old list go through canonicalUrl again, so a credential in it is dropped.
  const row = (url: string) => {
    const u = canonicalUrl(url);
    return [pageIdentity(u), u] as const;
  };
  const wbRow = (l: ArchiveLine): WbRow =>
    l.wbAt && l.wbUrl ? [...row(l.url), l.wb!, l.wbAt, redactUrl(l.wbUrl), l.wbMime ?? "", l.wbLen ?? null] : [...row(l.url), l.wb!];
  return {
    cc: lines.filter((l) => l.cc !== null).map((l) => [...row(l.url), l.cc!, l.crawl ?? ""] as CcRow),
    wb: lines.filter((l) => l.wb !== null).map(wbRow),
    sm: lines.filter((l) => l.sm !== null && l.sm !== undefined).map((l) => [...row(l.url), l.sm === true ? "" : (l.sm as string)] as SmRow),
  };
}

// ---------- the task ----------

/**
 * "held": the listing finished but did not replace the current one, because a stage that completed in
 * the current listing did not complete in this one (`holdReason`). Its rows are kept, and a resume
 * carries on with this listing's own unfinished stage.
 */
export type ListState = "running" | "done" | "failed" | "cancelled" | "held";
/**
 * "merging": the parts are written and corpusMerge (the corpus codebase) has been asked to merge
 * them; the run publishes when the merge's `index.json` appears. The page is told "finishing".
 */
type Phase = "seed" | "cc" | "wayback" | "sitemap" | "finishing" | "merging";

/** What a resume reruns: "cc" is the crawls cut short, each from the block it stopped at, never a new walk. */
export type Rerun = "cc" | "wayback" | "sitemap";

/** `domains/{domain}.listing`, as agreed, plus the run's id, cap, stage and each later stage's progress. */
export interface ListingField {
  state: ListState;
  /**
   * Common Crawl capture rows read so far (every file type, the same file once a crawl that holds
   * it), then, once done, the files the merge published. Until 2026-11-25 it counted distinct pages.
   */
  listed: number;
  /** Crawls walked so far. */
  crawls: number;
  startedAt: number;
  updatedAt: number;
  /** Null when there is none: every key is always written, since the record is saved with merge. */
  error: string | null;
  runId: string;
  cap: number;
  capped: boolean;
  stage: Exclude<Phase, "merging"> | "done";
  /** Null for a full listing; the stages a resume reruns. */
  resumed: Rerun[] | null;
  wayback: { state: WaybackState; rows: number; kept: number; errors: number };
  sitemap: { state: StageState; files: number; urls: number };
  /** When the listing was held back (state "held"): why, and that a resume carries on with it; else null. */
  held: string | null;
}

/** The listing's working record: `domains/{domain}/listRuns/{runId}`. */
export interface ListRun {
  runId: string;
  domain: string;
  cap: number;
  phase: Phase | "done" | "failed" | "cancelled" | "held";
  /** Why a finished listing was held back (`holdReason`); absent otherwise. */
  held?: string;
  crawls: string[];
  crawlCursor: number;
  blockCursor: number;
  ccParts: number;
  /** Common Crawl capture rows read so far (distinct pages on a run started before 2026-11-25). */
  ccListed: number;
  /** The walk stopped at its row bound (`CC_ROW_BOUND`); before 2026-11-25, at the cap of pages. */
  ccCapped: boolean;
  /** Crawls whose index could not be read, skipped (absent on runs from before skipping). */
  ccSkipped?: SkippedCrawl[];
  /** Crawls whose index slice was cut at its read limit (`walkListing`'s `cut`). */
  ccCut?: string[];
  /**
   * The second walk (S6): crawls skipped for a passing reason, to walk again from where they failed,
   * not before `ccRetryAt`. `ccRetried` once it has been asked for: a crawl is walked again once.
   */
  ccRetry?: CcRetry[];
  ccRetryAt?: number;
  ccRetried?: boolean;
  wb: WaybackCheckpoint;
  wbParts: number;
  sm: SitemapCheckpoint;
  smParts: number;
  /** A resume: the listing whose other stages' rows are carried, and the stages rerun. */
  seedFrom?: string;
  rerun?: Rerun[];
  cancel: boolean;
  leaseId: string | null;
  leaseUntil: number;
  startedAt: number;
  updatedAt: number;
  by: string;
  error?: string;
  /** When the merge was asked for (phase "merging"). */
  mergeEnqueuedAt?: number;
  /** Held because the merge never wrote its index: a resume asks for the merge again. */
  mergeStalled?: boolean;
  /** The Wayback stage as a job for the mini (`LISTING_WAYBACK` "mini"): its id, its number, when it was asked for. */
  wbJob?: { id: string; n: number; at: number } | null;
  /** Held because the mini's Wayback job never reported: a resume asks for a new one from the same checkpoint. */
  wbJobStalled?: boolean;
  /** The next Wayback job's number (each ask is a new job id). */
  wbJobN?: number;
}

const RUNNING = new Set<string>(["seed", "cc", "wayback", "sitemap", "finishing", "merging"]);
const domainRef = (domain: string) => db.collection("domains").doc(domain);
const runRef = (domain: string, runId: string) => domainRef(domain).collection("listRuns").doc(runId);
export const part = (dir: string, kind: "cc" | "wb" | "sm", n: number) => `${dir}/${kind}/${String(n).padStart(5, "0")}.jsonl.gz`;

export function listingField(r: ListRun, listed = r.ccListed): ListingField {
  const state: ListState = RUNNING.has(r.phase) ? "running" : (r.phase as ListState);
  return {
    state, listed, crawls: r.crawlCursor, startedAt: r.startedAt, updatedAt: r.updatedAt, error: r.error ?? null,
    runId: r.runId, cap: r.cap, capped: r.ccCapped || r.wb.state === "capped" || r.sm.state === "capped",
    // The page's words for "finishing" are "merging the sources", which is what "merging" is.
    stage: r.phase === "merging" ? "finishing" : RUNNING.has(r.phase) ? (r.phase as Exclude<Phase, "merging">) : "done",
    resumed: r.rerun ?? null,
    wayback: { state: r.wb.state, rows: r.wb.rows, kept: r.wb.kept, errors: r.wb.errors },
    sitemap: { state: r.sm.state, files: r.sm.files, urls: r.sm.urls },
    held: r.phase === "held" ? (r.held ?? null) : null,
  };
}

/** A stage that completed before and has not now: a failure, a refusal, a rate limit, or not run. A cap is a choice, not worse. */
const worse = (before: string | undefined, now: StageState) => before === "complete" && now !== "complete" && now !== "capped";

/**
 * Why a finished listing must not replace the current one: a stage (Wayback, sitemaps) that completed
 * in the current listing did not complete in this one, so publishing would show fewer pages than the
 * archives hold (2026-11-24: a re-listing whose Wayback stage could not connect would have replaced 842
 * pages with 517). Null when there is no current listing (a first listing publishes whatever it has),
 * or when nothing got worse.
 */
export function holdReason(prev: Pick<ArchiveMeta, "listedAt" | "wayback"> & { sitemap?: SitemapSummary | null } | null | undefined, wb: WaybackCheckpoint, sm: SitemapCheckpoint): string | null {
  if (!prev) return null;
  const parts: string[] = [];
  if (worse(prev.wayback?.state, wb.state)) {
    parts.push(wb.unreachable ? "the Wayback Machine could not be reached" : `the Wayback Machine's listing ended ${wb.state}${wb.note ? ` (${wb.note.slice(0, 200)})` : ""}`);
  }
  if (worse(prev.sitemap?.state, sm.state)) parts.push(`the site's sitemaps ended ${sm.state}${sm.note ? ` (${sm.note.slice(0, 200)})` : ""}`);
  if (!parts.length) return null;
  const day = String(prev.listedAt ?? "").slice(0, 10);
  return `kept the earlier listing${day ? ` of ${day}` : ""}: ${parts.join(", and ")}; resume to try again`;
}

/**
 * A held listing's resume: the stages that got worse run again, with this listing's own rows kept —
 * the Wayback stage from its own checkpoint (`reopenWayback`), the sitemaps from the start — and its
 * Common Crawl walk is not repeated.
 */
export function reopenHeld(run: ListRun, prev: Parameters<typeof holdReason>[0]): ListRun {
  if (run.wbJobStalled) {
    // Held because the mini never took its Wayback job: the resume asks for a new one, from the same checkpoint.
    const again: ListRun = { ...run, cancel: false, leaseId: null, leaseUntil: 0, phase: "wayback", wbJob: null };
    delete again.held;
    delete again.error;
    delete again.wbJobStalled;
    return again;
  }
  if (run.mergeStalled) {
    // Held because its merge never wrote an index: the walk is whole, so the resume asks again.
    const again: ListRun = { ...run, cancel: false, leaseId: null, leaseUntil: 0, phase: "finishing" };
    delete again.held;
    delete again.error;
    delete again.mergeStalled;
    delete again.mergeEnqueuedAt;
    return again;
  }
  const wbAgain = worse(prev?.wayback?.state, run.wb.state);
  const smAgain = worse(prev?.sitemap?.state, run.sm.state);
  const wb = wbAgain ? reopenWayback(run.wb) : run.wb;
  const sm = smAgain ? freshSitemap() : run.sm;
  const next: ListRun = { ...run, wb, sm, smParts: smAgain ? 0 : run.smParts, cancel: false, leaseId: null, leaseUntil: 0, phase: nextPhase({ wb, sm }, "cc") };
  delete next.held;
  delete next.error;
  return next;
}

/** The phase after `from`: a stage whose checkpoint already ended is skipped. */
export function nextPhase(r: Pick<ListRun, "wb" | "sm">, from: Phase): Phase {
  const order: Phase[] = ["seed", "cc", "wayback", "sitemap", "finishing"];
  for (const p of order.slice(order.indexOf(from) + 1)) {
    if (p === "wayback" && TERMINAL.has(r.wb.state)) continue;
    if (p === "sitemap" && TERMINAL.has(r.sm.state)) continue;
    if (p === "cc") continue;
    return p;
  }
  return "finishing";
}

/** Which stages of a whole listing a resume would rerun: those that did not complete, and Common Crawl's crawls cut short. */
export function stagesToResume(a: Pick<ArchiveMeta, "wayback"> & { sitemap?: SitemapSummary | null; commonCrawl?: Pick<CommonCrawlSummary, "skipped"> | null }): Rerun[] {
  const out: Rerun[] = [];
  if ((a.commonCrawl?.skipped ?? []).some((k) => cutShortAt(k) !== null)) out.push("cc");
  if (RESUMABLE.has(a.wayback.state)) out.push("wayback");
  if (!a.sitemap || RESUMABLE.has(a.sitemap.state)) out.push("sitemap");
  return out;
}

/**
 * Start a listing, return the one running, or (`resume: true`) rerun only the stages of the current
 * listing that did not complete — the crawls cut short from the block each stopped at, the Wayback
 * stage from its saved resumeKey, the sitemap stage from the start — carrying every other stage's
 * rows, with no new Common Crawl walk. `cap` is the most
 * distinct files the merge publishes (`LIST_CAP_DEFAULT`).
 */
export async function startList(
  domain: string,
  o: { cap?: number; by: string; newestCrawls: string[]; resume?: boolean }
): Promise<{ runId: string; resumed: boolean; listing: ListingField } | { refused: string }> {
  const cap = Math.max(1, Math.floor(o.cap ?? LIST_CAP_DEFAULT));
  let heldRemoved = null as string | null;
  const out = await db.runTransaction(async (tx) => {
    heldRemoved = null;
    const snap = await tx.get(domainRef(domain));
    const d = snap.data() as { listing?: ListingField; archive?: ArchiveMeta } | undefined;
    if (d?.listing?.state === "running") return { runId: d.listing.runId, resumed: true, listing: d.listing };
    const heldId = d?.listing?.state === "held" ? d.listing.runId : null;
    if (o.resume && heldId) {
      // A held listing resumes itself: its own unfinished stage, its own rows, no new walk.
      const hs = await tx.get(runRef(domain, heldId));
      const h = hs.data() as ListRun | undefined;
      if (h && h.phase === "held") {
        const run = { ...reopenHeld(h, d?.archive), updatedAt: Date.now() };
        tx.set(runRef(domain, heldId), run);
        tx.set(domainRef(domain), { listing: listingField(run) }, { merge: true });
        return { runId: heldId, resumed: false, listing: listingField(run) };
      }
    }
    // A new listing (or a resume of the published one) abandons a held one.
    if (heldId) {
      tx.update(runRef(domain, heldId), { phase: "cancelled", updatedAt: Date.now() });
      heldRemoved = heldId;
    }
    const now = Date.now();
    const runId = `${new Date(now).toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
    const base: ListRun = {
      runId, domain, cap, phase: "cc", crawls: o.newestCrawls, crawlCursor: 0, blockCursor: 0,
      ccParts: 0, ccListed: 0, ccCapped: false, wb: freshWayback(), wbParts: 0, sm: freshSitemap(), smParts: 0, cancel: false, leaseId: null, leaseUntil: 0,
      startedAt: now, updatedAt: now, by: o.by,
    };
    let run = base;
    if (o.resume) {
      const a = d?.archive;
      if (!a) return { refused: "there is no whole listing to resume; start one" };
      const rerun = stagesToResume(a);
      if (!rerun.length) return { refused: "every stage of the current listing completed; start a new listing to refresh it" };
      // No new walk: the crawls the listing read, and those it skipped, are carried as they were; those cut short are read on.
      const skipped = a.commonCrawl?.skipped ?? [];
      const crawls = [...new Set([...a.crawls, ...skipped.map((x) => x.crawl)])].sort().reverse();
      run = {
        ...base, cap: a.cap ?? cap, phase: "seed", crawls, crawlCursor: crawls.length, ccSkipped: skipped, ccCapped: false, ccListed: a.bySource?.inCc ?? 0,
        ...(a.commonCrawl?.cut?.length ? { ccCut: a.commonCrawl.cut } : {}),
        ...(rerun.includes("cc") ? { ccRetry: ccResume(skipped), ccRetried: true } : {}),
        seedFrom: a.runId, rerun,
        wb: rerun.includes("wayback")
          ? { ...freshWayback(), resume: a.wayback.resume, requests: a.wayback.requests, rows: a.wayback.rows }
          : { state: a.wayback.state, resume: null, requests: a.wayback.requests, rows: a.wayback.rows, kept: a.wayback.kept, errors: 0, ...(a.wayback.note ? { note: a.wayback.note } : {}) },
        sm: rerun.includes("sitemap")
          ? freshSitemap()
          : { ...freshSitemap(), state: a.sitemap.state, files: a.sitemap.files, urls: a.sitemap.urls, skipped: a.sitemap.skipped, errors: a.sitemap.errors, missing: a.sitemap.missing ?? 0, robots: a.sitemap.robots, ...(a.sitemap.note ? { note: a.sitemap.note } : {}) },
      };
    }
    tx.set(runRef(domain, runId), run);
    tx.set(domainRef(domain), { domain, listing: listingField(run) }, { merge: true });
    return { runId, resumed: false, listing: listingField(run) };
  });
  if ("refused" in out) return out;
  if (!out.resumed) await enqueue(domain, out.runId, 0, "list");
  if (heldRemoved) await removePrefix(store(), `${runDir(domain, heldRemoved)}/`);
  return out;
}

/** Ask a running listing to stop; the next batch marks it cancelled. The archive record is untouched. */
export async function cancelList(domain: string): Promise<boolean> {
  const l = ((await domainRef(domain).get()).data() as { listing?: ListingField } | undefined)?.listing;
  if (l?.state === "held") {
    // No batch is running: it ends here, and its working files go. The published listing is untouched.
    const snap = await runRef(domain, l.runId).get();
    const run = snap.data() as ListRun | undefined;
    if (!run || run.phase !== "held") return false;
    const next: ListRun = { ...run, phase: "cancelled", updatedAt: Date.now() };
    await runRef(domain, l.runId).set(next);
    await domainRef(domain).set({ listing: listingField(next) }, { merge: true });
    await removePrefix(store(), `${runDir(domain, l.runId)}/`);
    return true;
  }
  if (!l || l.state !== "running") return false;
  await runRef(domain, l.runId).update({ cancel: true });
  return true;
}

async function lease(domain: string, runId: string): Promise<{ run: ListRun; leaseId: string } | null> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(runRef(domain, runId));
    if (!snap.exists) return null;
    const run = snap.data() as ListRun;
    if (!RUNNING.has(run.phase) || run.leaseUntil > Date.now()) return null;
    const leaseId = randomUUID();
    tx.update(snap.ref, { leaseId, leaseUntil: Date.now() + LEASE_MS });
    return { run: { ...run, leaseId }, leaseId };
  });
}

async function save(run: ListRun, leaseId: string, patch: Partial<ListRun>, domainPatch: Record<string, unknown> = {}, listed?: number): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const ref = runRef(run.domain, run.runId);
    const cur = (await tx.get(ref)).data() as ListRun | undefined;
    if (!cur || cur.leaseId !== leaseId) return false;
    const next: ListRun = { ...cur, ...patch, updatedAt: Date.now(), leaseId: null, leaseUntil: 0 };
    tx.set(ref, next);
    tx.set(domainRef(run.domain), { listing: listingField(next, listed), ...domainPatch }, { merge: true });
    return true;
  });
}

/** What the worker does next: another batch now, another batch after a wait, or nothing. */
export type BatchResult = "continue" | "done" | "idle" | { waitSeconds: number };

/**
 * One batch of a listing. A part is always written under its number before the cursor moves, so a
 * retried batch rewrites the same part.
 * - seed (a resume): the carried stages' rows from the listing being resumed, as part 0 of each.
 * - cc: walk for about `BATCH_MS`, this batch's new rows as a part.
 * - wayback: one request, its rows as a part, the checkpoint; after a transient failure the next
 *   batch is scheduled `waitSeconds` later.
 * - sitemap: robots.txt, then sitemap files for about `BATCH_MS`.
 * - finishing: merge, write the archive whole, then point the record at it.
 */
export async function runListBatch(domain: string, runId: string, retry = 0): Promise<BatchResult> {
  const got = await lease(domain, runId);
  if (!got) {
    const held = retry > 0 ? ((await runRef(domain, runId).get()).data() as ListRun | undefined) : undefined;
    return deadLeaseWait(held, !!held && RUNNING.has(held.phase), retry) ?? "idle";
  }
  const { run, leaseId } = got;
  // The lease is renewed while the batch runs (a CDX answer may take up to `WAYBACK_TIMEOUT_MS`), so it
  // stays short for a batch that died and long enough for one that is alive.
  const stop = heartbeat(runRef(domain, runId), leaseId);
  try {
    return await listBatch(domain, runId, run, leaseId);
  } finally {
    stop();
  }
}

async function listBatch(domain: string, runId: string, run: ListRun, leaseId: string): Promise<BatchResult> {
  const st = store();
  const dir = runDir(domain, runId);
  if (run.cancel) {
    await save(run, leaseId, { phase: "cancelled" });
    await removePrefix(st, `${dir}/`);
    return "done";
  }
  try {
    if (run.phase === "seed") {
      const keepSm = !run.rerun?.includes("sitemap");
      const prev = ((await domainRef(domain).get()).data() as { archive?: ArchiveMeta } | undefined)?.archive;
      let counts: { cc: number; wb: number; sm: number; wbRows: number };
      if (prev?.runId === run.seedFrom && prev?.parts) {
        // A listing the merge wrote: its parts are its rows; they are copied, never held in memory.
        counts = {
          cc: await copyParts(st, prev.parts.dir, dir, "cc", prev.parts.cc),
          wb: await copyParts(st, prev.parts.dir, dir, "wb", prev.parts.wb),
          sm: keepSm ? await copyParts(st, prev.parts.dir, dir, "sm", prev.parts.sm) : 0,
          wbRows: prev.wayback.kept,
        };
      } else {
        const rows = await readSourceRows(st, domain, run.seedFrom ?? "");
        if (!rows) throw new Error(`the listing ${run.seedFrom} being resumed has no rows`);
        await writeJsonl(st, part(dir, "cc", 0), rows.cc.map((r) => JSON.stringify(r)));
        // The Wayback rows already read are carried whether or not the stage reruns: a rerun resumes the chain.
        await writeJsonl(st, part(dir, "wb", 0), rows.wb.map((r) => JSON.stringify(r)));
        if (keepSm) await writeJsonl(st, part(dir, "sm", 0), rows.sm.map((r) => JSON.stringify(r)));
        counts = { cc: 1, wb: 1, sm: keepSm ? 1 : 0, wbRows: rows.wb.length };
      }
      // A rerun of a split Wayback stage walks its failed shards again, and a stage stopped mid-shard carries on from that shard.
      const wb = run.rerun?.includes("wayback") ? await restoreWayback(st, domain, run.seedFrom ?? "", { ...run.wb, kept: counts.wbRows }) : run.wb;
      const ok = await save(run, leaseId, { ccParts: counts.cc, wbParts: counts.wb, smParts: counts.sm, wb, phase: run.ccRetry?.length ? "cc" : nextPhase({ ...run, wb }, "cc") });
      return ok ? "continue" : "idle";
    }
    if (run.phase === "cc" && run.ccRetry?.length) {
      // The second walk: wait out the pause, then each skipped crawl from the block it failed at.
      const wait = Math.ceil(((run.ccRetryAt ?? 0) - Date.now()) / 1000);
      if (wait > 0) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: wait };
      }
      // Under the one Common Crawl lease both codebases share (domains.ts `withCcLease`).
      const held = await withCcLease(db as unknown as LeaseDb, `list:${domain}/${runId}`, () => ccRetryStep({ domain, retry: run.ccRetry!, rowsBefore: run.ccListed, bound: CC_ROW_BOUND, budgetMs: BATCH_MS }));
      if ("waitSeconds" in held) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: held.waitSeconds };
      }
      const r = held.ran;
      if (r.rows.length) await writeJsonl(st, part(dir, "cc", run.ccParts), r.rows.map((x) => JSON.stringify(x)));
      // Recovered crawls leave the skipped list; those that failed again stay, with both reasons.
      const skipped = [...(run.ccSkipped ?? []).filter((k) => !r.recovered.includes(k.crawl) && !r.failed.some((f) => f.crawl === k.crawl)), ...r.failed];
      const doneRetry = r.retry.length === 0 || r.capped;
      // A resume's Wayback stage was set when its rows were carried; only a full listing's begins here.
      const wb = !doneRetry ? null : run.seedFrom ? { ck: run.wb, parts: run.wbParts } : await seedWayback(st, domain, dir);
      const after = wb ? { ...run, wb: wb.ck } : run;
      const ok = await save(run, leaseId, {
        ccParts: run.ccParts + (r.rows.length ? 1 : 0), ccListed: r.read, ccSkipped: skipped, ccRetry: r.retry,
        ...(doneRetry ? { ccCapped: run.ccCapped || r.capped, wb: wb!.ck, wbParts: wb!.parts, phase: nextPhase(after, "cc") } : {}),
      });
      return ok ? "continue" : "idle";
    }
    if (run.phase === "cc") {
      // No seen-set and no re-read of earlier parts: every capture row is written, and the cursor kept.
      // Under the one Common Crawl lease both codebases share (domains.ts `withCcLease`).
      const held = await withCcLease(db as unknown as LeaseDb, `list:${domain}/${runId}`, () => ccStep({ domain, crawls: run.crawls, cursor: run, rowsBefore: run.ccListed, bound: CC_ROW_BOUND, budgetMs: BATCH_MS }));
      if ("waitSeconds" in held) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: held.waitSeconds };
      }
      const s = held.ran;
      await writeJsonl(st, part(dir, "cc", run.ccParts), s.rows.map((r) => JSON.stringify(r)));
      const doneCc = s.full || s.walked;
      // At the end of the walk, crawls skipped for a passing reason are walked once more, after a wait.
      const again = doneCc && !s.full && !run.ccRetried ? retryPlan([...(run.ccSkipped ?? []), ...s.skipped]).retry : [];
      if (again.length) {
        const ok = await save(run, leaseId, {
          ...s.cursor, ccParts: run.ccParts + 1, ccListed: s.read, ccSkipped: [...(run.ccSkipped ?? []), ...s.skipped],
          ...(s.cut.length ? { ccCut: [...new Set([...(run.ccCut ?? []), ...s.cut])] } : {}),
          ccRetry: again, ccRetryAt: Date.now() + CC_RETRY_WAIT_S * 1000, ccRetried: true,
        });
        return ok ? { waitSeconds: CC_RETRY_WAIT_S } : "idle";
      }
      const wb = doneCc ? await seedWayback(st, domain, dir) : null;
      const after = wb ? { ...run, wb: wb.ck } : run;
      const ok = await save(run, leaseId, {
        ...s.cursor, ccParts: run.ccParts + 1, ccListed: s.read,
        ...(s.skipped.length ? { ccSkipped: [...(run.ccSkipped ?? []), ...s.skipped] } : {}),
        ...(s.cut.length ? { ccCut: [...new Set([...(run.ccCut ?? []), ...s.cut])] } : {}),
        ...(doneCc ? { ccCapped: s.capped, wb: wb!.ck, wbParts: wb!.parts, phase: nextPhase(after, "cc") } : {}),
      });
      return ok ? "continue" : "idle";
    }
    if (run.phase === "wayback" && listingWayback() === "mini") {
      if (!run.wbJob) {
        const n = run.wbJobN ?? 0;
        await enqueueWaybackJob({ domain, runId, n, checkpoint: run.wb, partsFrom: run.wbParts, dir });
        const ok = await save(run, leaseId, { wbJob: { id: waybackJobId(domain, runId, n), n, at: Date.now() }, wbJobN: n + 1 });
        return ok ? { waitSeconds: WB_JOB_POLL_S } : "idle";
      }
      const job = ((await db.collection("archiveJobs").doc(run.wbJob.id).get()).data() ?? null) as WaybackJobLite | null;
      const w = waybackJobWait(job, run.wbJob, Date.now());
      if ("waitSeconds" in w) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: w.waitSeconds };
      }
      if ("stalled" in w) {
        const ok = await save(run, leaseId, { phase: "held", held: w.stalled, wbJobStalled: true });
        return ok ? "done" : "idle";
      }
      const ck = "done" in w ? w.done.ck : { ...run.wb, state: "failed" as const, note: w.failed };
      const ok = await save(run, leaseId, { wb: ck, wbParts: "done" in w ? w.done.parts : run.wbParts, wbJob: null, phase: nextPhase({ ...run, wb: ck }, "wayback") });
      return ok ? "continue" : "idle";
    }
    if (run.phase === "wayback") {
      const { ck, rows, waitSeconds } = await waybackStep(domain, run.wb, WB_ROW_BOUND, archiveGet, true);
      if (rows.length) await writeJsonl(st, part(dir, "wb", run.wbParts), rows.map((r) => JSON.stringify(r)));
      const ended = TERMINAL.has(ck.state);
      const ok = await save(run, leaseId, { wb: ck, wbParts: run.wbParts + (rows.length ? 1 : 0), ...(ended ? { phase: nextPhase({ ...run, wb: ck }, "wayback") } : {}) });
      if (!ok) return "idle";
      return waitSeconds > 0 ? { waitSeconds } : "continue";
    }
    if (run.phase === "sitemap") {
      // The queue and the seen list come from the run's folder and go back there: the document keeps counts.
      const { ck, rows } = await sitemapStep(domain, await sitemapFromStore(st, dir, run.sm), SM_ROW_BOUND, BATCH_MS);
      if (rows.length) await writeJsonl(st, part(dir, "sm", run.smParts), rows.map((r) => JSON.stringify(r)));
      const ended = TERMINAL.has(ck.state);
      const ok = await save(run, leaseId, { sm: await sitemapForDoc(st, dir, ck), smParts: run.smParts + (rows.length ? 1 : 0), ...(ended ? { phase: "finishing" } : {}) });
      return ok ? "continue" : "idle";
    }
    if (run.phase === "finishing") {
      // The hold is decided here, before anything is merged: a held run asks for no merge and writes
      // nothing under corpora/. Its parts stay in its working folder for a resume of this run.
      const prev = ((await domainRef(domain).get()).data() as { archive?: ArchiveMeta } | undefined)?.archive;
      const d = await finishDecision(run, prev, enqueueMerge);
      const ok = await save(run, leaseId, d.patch);
      return ok ? d.result : "idle";
    }
    if (run.phase === "merging") {
      const w = await mergeWait(st, run, Date.now());
      if ("waitSeconds" in w) {
        // Nothing yet: the lease goes back and the next look is scheduled.
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: w.waitSeconds };
      }
      if ("stalled" in w) {
        const ok = await save(run, leaseId, { phase: "held", held: w.stalled, mergeStalled: true });
        return ok ? "done" : "idle";
      }
      const meta = await publishFromIndex(st, run, w.index);
      const ok = await save(run, leaseId, { phase: "done" }, { archive: meta }, meta.urls);
      // A large listing's map is drawn from its cubes, and new ones have no clone on them until corpusCubeJoin
      // joins it: only a clone's publish asked for that, so a new listing lost the map's cloned figures.
      if (ok && meta.urlsFile === false) await enqueueCubeJoin(run.domain, Date.now(), run.runId);
      return ok ? "done" : "idle";
    }
    return "idle";
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    if (err instanceof ArchiveError && err.status === 403 && run.phase === "cc") {
      // Refused: the run ends, and what it walked stays.
      await save(run, leaseId, { phase: "failed", error: message });
      return "done";
    }
    await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0, error: message });
    throw err;
  }
}

/**
 * The Wayback stage's start in a full listing. When the last good listing's Wayback stage stopped
 * early with a resumeKey, this one carries on from there with that listing's Wayback rows as its first
 * part; otherwise it starts at the beginning.
 */
async function seedWayback(st: ObjectStore, domain: string, dir: string): Promise<{ ck: WaybackCheckpoint; parts: number }> {
  const prev = ((await domainRef(domain).get()).data() as { archive?: ArchiveMeta } | undefined)?.archive;
  const w = prev?.wayback;
  if (!prev || !w?.resume || !(w.state === "rate-limited" || w.state === "failed")) return { ck: freshWayback(), parts: 0 };
  if (prev.parts) {
    // A listing the merge wrote: its Wayback parts are copied, not read into memory.
    const parts = await copyParts(st, prev.parts.dir, dir, "wb", prev.parts.wb);
    const ck = await restoreWayback(st, domain, prev.runId, { state: "pending", resume: w.resume, requests: w.requests, rows: w.rows, kept: w.kept, errors: 0 });
    return { ck: { ...ck, note: `resumed from listing ${prev.runId}` }, parts };
  }
  const rows = await readSourceRows(st, domain, prev.runId);
  if (!rows) return { ck: freshWayback(), parts: 0 };
  await writeJsonl(st, part(dir, "wb", 0), rows.wb.map((r) => JSON.stringify(r)));
  const ck = await restoreWayback(st, domain, prev.runId, { state: "pending", resume: w.resume, requests: w.requests, rows: w.rows, kept: rows.wb.length, errors: 0 });
  return { ck: { ...ck, note: `resumed from listing ${prev.runId}` }, parts: 1 };
}

/**
 * A Wayback checkpoint carried on from a listing whose stage was split: the shard it stopped in
 * (rate-limited) from that shard's resumeKey, then the shards still queued, then the failed shards
 * walked again from their start. A listing whose stage was never split has no `wayback.json` and
 * resumes from the summary's resumeKey alone, as before.
 */
export async function restoreWayback(st: ObjectStore, domain: string, fromRunId: string, base: WaybackCheckpoint): Promise<WaybackCheckpoint> {
  const saved = await readJson<WaybackCheckpoint>(st, `${archiveDir(domain, fromRunId)}/wayback.json`);
  return saved ? { ...base, ...reopenWayback(saved) } : base;
}

/**
 * Where a stopped Wayback stage carries on: a chain never split (the whole domain), or one stopped
 * mid-shard (rate-limited, unreachable, or not finished), from its own resumeKey; a stage that ended
 * with failed shards, from the first of them and then the rest, each from its start. The counts of
 * failures in a row start again.
 */
export function reopenWayback(saved: WaybackCheckpoint): WaybackCheckpoint {
  const stopped = saved.state === "rate-limited" || saved.state === "running" || saved.state === "pending" || !!saved.unreachable;
  const continuing = stopped || !saved.shards;
  const queue = [...(saved.queue ?? []), ...(saved.failed ?? [])];
  const first = continuing ? (saved.shard ?? null) : (queue.shift() ?? null);
  const out: WaybackCheckpoint = {
    ...saved,
    state: "pending",
    resume: continuing ? saved.resume : null,
    shard: first,
    queue,
    failed: [],
    ...(saved.shards ? { shards: { ...saved.shards, failed: 0 } } : {}),
    truncated: saved.truncated ?? 0,
    shardRequests: continuing ? (saved.shardRequests ?? 0) : 0,
    shardRows: continuing ? (saved.shardRows ?? 0) : 0,
    errors: 0,
    stalled: 0,
    unreached: 0,
    limited: 0,
  };
  delete out.unreachable;
  delete out.note;
  return out;
}

/**
 * Mark a listing failed after the queue's retries ran out. The archive record is untouched, and so are
 * the run's parts: they are hours of walking, and nothing here can tell a passing failure from a final
 * one. What removes a dead run's parts: a new listing started over a held one, or a cancel. A publish
 * removes nothing (every published listing is kept, 2026-12-03).
 */
export async function failList(domain: string, runId: string, message: string) {
  const snap = await runRef(domain, runId).get();
  const run = snap.data() as ListRun | undefined;
  if (!run || !RUNNING.has(run.phase)) return;
  const next: ListRun = { ...run, phase: "failed", error: message.slice(0, 300), updatedAt: Date.now() };
  await runRef(domain, runId).set(next);
  await domainRef(domain).set({ listing: listingField(next) }, { merge: true });
}

// ---------- the merge, in the corpus codebase ----------

/** Copy a listing's parts of one kind into another run's folder, numbered from 0; returns how many. */
export async function copyParts(st: ObjectStore, fromDir: string, toDir: string, kind: "cc" | "wb" | "sm", n: number): Promise<number> {
  let k = 0;
  for (let i = 0; i < n; i++) {
    const buf = await st.read(part(fromDir, kind, i));
    if (!buf) continue;
    await st.write(part(toDir, kind, k++), buf, "application/gzip");
  }
  return k;
}

export type EnqueueMerge = (domain: string, runId: string, cap: number) => Promise<void>;

/**
 * Ask corpusMerge (the corpus codebase's task queue) to merge the run's parts. It reads
 * `runs/{domain}/list-{runId}/`, writes `corpora/{domain}/archive/{runId}/`, and with `notify: "list"`
 * enqueues this run's next batch when it is done. Addressed as `domainCloneWorker`'s queue is (the
 * function's name in this project's region), under the runtime's own service account.
 */
export function listingWayback(env: Record<string, string | undefined> = process.env): "mini" | "inline" {
  return (env.LISTING_WAYBACK ?? "").trim().toLowerCase() === "mini" ? "mini" : "inline";
}
/** How often a listing waiting on its Wayback job looks, and how long a job nobody took may wait. */
export const WB_JOB_POLL_S = 600;
export const WB_JOB_WAIT_MS = 6 * 3_600_000;
export const waybackJobId = (domain: string, runId: string, n: number) => `wblist-${domain}-${runId}-${n}`;

/** What the listing reads of the job (functions-corpus archive/jobs.ts `ArchiveJob`). */
export interface WaybackJobLite {
  state: "queued" | "claimed" | "waiting" | "done" | "failed" | "cancelled";
  attempts: number;
  /** Claims ever made, never given back (a release gives back `attempts`, not this). */
  claims?: number;
  claim: unknown;
  report: { ck?: WaybackCheckpoint; parts?: number; error?: string; waiting?: string; released?: string } | null;
}

/**
 * Where a listing waiting on its Wayback job stands: done (the stage's checkpoint and the next part
 * number), failed (a note), still waiting, or stalled — no worker took the job within `WB_JOB_WAIT_MS`
 * of asking (`mergeWait`'s hold, applied to the job). A job the mini is working on, or waiting out a
 * 429 on, is waited for however long it takes: it reports. So is one it gave back between parts (the
 * contract's 120 CDX requests a claim, a stop, the quiet window): queued again with `attempts` given
 * back, but `claims` says a worker took it.
 */
export function waybackJobWait(job: WaybackJobLite | null, asked: { at: number }, now: number): { done: { ck: WaybackCheckpoint; parts: number } } | { failed: string } | { waitSeconds: number } | { stalled: string } {
  if (job?.state === "done" && job.report?.ck && typeof job.report.parts === "number") return { done: { ck: job.report.ck, parts: job.report.parts } };
  if (job?.state === "failed") return { failed: `the mini's Wayback listing job failed: ${String(job.report?.error ?? "no reason given").slice(0, 200)}` };
  if (job?.state === "cancelled") return { failed: "the mini's Wayback listing job was cancelled" };
  const untouched = !job || (job.state === "queued" && job.attempts === 0 && !job.claim && !((job.claims ?? 0) > 0));
  if (untouched && now - asked.at > WB_JOB_WAIT_MS) {
    const hours = Math.round((now - asked.at) / 360_000) / 10;
    return { stalled: `the Wayback listing was handed to the mini ${hours} hours ago and no worker has taken it; the walked parts are kept; resume to ask again` };
  }
  return { waitSeconds: WB_JOB_POLL_S };
}

/** Ask the corpus codebase to make the job (it carries the corpus build's version). */
export async function enqueueWaybackJob(o: { domain: string; runId: string; n: number; checkpoint: WaybackCheckpoint; partsFrom: number; dir: string }) {
  await getFunctions()
    .taskQueue("locations/us-central1/functions/corpusArchiveJob")
    .enqueue(o, { dispatchDeadlineSeconds: 300 });
}

export const enqueueMerge: EnqueueMerge = async (domain, runId, cap) => {
  await getFunctions()
    .taskQueue(`locations/us-central1/functions/${MERGE_FUNCTION}`)
    .enqueue({ domain, runId, cap, notify: "list" }, { dispatchDeadlineSeconds: 1_800 });
};

/**
 * The finishing stage's decision, before anything is merged: held (nothing asked for, nothing written
 * under corpora/), or the merge asked for and the run waiting on it.
 */
export async function finishDecision(
  run: ListRun,
  prev: Parameters<typeof holdReason>[0],
  ask: EnqueueMerge,
  now = Date.now()
): Promise<{ patch: Partial<ListRun>; result: BatchResult }> {
  const held = holdReason(prev, run.wb, run.sm);
  if (held) return { patch: { phase: "held", held }, result: "done" };
  await ask(run.domain, run.runId, run.cap);
  return { patch: { phase: "merging", mergeEnqueuedAt: now }, result: { waitSeconds: MERGE_POLL_S } };
}

/** What corpusMerge writes last, read back: the parts of it the listing publishes. */
export interface MergeIndex {
  artifact: number;
  domain: string;
  runId: string;
  rows: number;
  urls: string | null;
  counts: { bySource: BySource; capped: boolean; cap: number | null; variants: number; waybackReplay: number };
}

/**
 * Where a run waiting on its merge stands: the merge's index (publish), still waiting, or stalled — no
 * index after `MERGE_WAIT_MS`, so the run is held with its parts and a resume asks again.
 */
export async function mergeWait(st: ObjectStore, run: ListRun, now: number): Promise<{ index: MergeIndex } | { waitSeconds: number } | { stalled: string }> {
  const index = await readJson<MergeIndex>(st, `${archiveDir(run.domain, run.runId)}/index.json`);
  if (index && index.runId === run.runId && index.domain === run.domain) return { index };
  const since = run.mergeEnqueuedAt ?? run.updatedAt;
  if (now - since > MERGE_WAIT_MS) {
    const hours = Math.round((now - since) / 360_000) / 10;
    return { stalled: `the merge was asked for ${hours} hours ago and has not written its index; the walked parts are kept; resume to merge them again` };
  }
  return { waitSeconds: MERGE_POLL_S };
}

/**
 * The listing published from the merge's index: `meta.json` from its counts and the run's own stage
 * summaries, as `writeArchive` wrote it, plus `wayback.json` when the Wayback stage was split. The
 * merge already wrote the files, the cube, the index and (up to `URLS_JSONL_MAX` files) the URL list.
 */
export async function publishFromIndex(st: ObjectStore, run: ListRun, index: MergeIndex, listedAt = new Date().toISOString()): Promise<ArchiveMeta> {
  const dir = archiveDir(run.domain, run.runId);
  if (run.wb.shards || run.wb.queue?.length || run.wb.failed?.length || run.wb.shard) {
    await st.write(`${dir}/wayback.json`, JSON.stringify(run.wb), "application/json");
  }
  const b = index.counts.bySource;
  const sitemap: SitemapSummary = { state: run.sm.state, files: run.sm.files, urls: run.sm.urls, skipped: run.sm.skipped, errors: run.sm.errors, missing: run.sm.missing ?? 0, robots: run.sm.robots, note: run.sm.note ?? null };
  const meta: ArchiveMeta = {
    domain: run.domain, runId: run.runId, listedAt, cap: run.cap,
    crawls: run.crawls.slice(0, run.crawlCursor).filter((x) => !(run.ccSkipped ?? []).some((k) => k.crawl === x)),
    commonCrawl: commonCrawlSummary(run.crawls.length, run.crawlCursor, run.ccSkipped ?? [], run.ccCut ?? []),
    wayback: {
      state: run.wb.state, rows: run.wb.rows, kept: run.wb.kept, requests: run.wb.requests,
      note: run.wb.note ?? null,
      resume: run.wb.state !== "complete" ? run.wb.resume : null,
      truncated: run.wb.truncated ?? 0,
      shards: run.wb.shards ?? null,
    },
    sitemap,
    urls: index.rows,
    source: ["cc", b.inWayback > 0 ? "wayback" : "", b.inSitemap > 0 ? "sitemap" : ""].filter(Boolean).join("+"),
    bySource: b,
    variants: index.counts.variants,
    waybackReplay: index.counts.waybackReplay,
    capped: index.counts.capped || run.ccCapped || run.wb.state === "capped" || sitemap.state === "capped",
    path: `gs://${CORPUS_BUCKET}/${dir}/`,
    urlsFile: index.urls !== null,
    parts: { dir: runDir(run.domain, run.runId), cc: run.ccParts, wb: run.wbParts, sm: run.smParts },
  };
  await st.write(`${dir}/meta.json`, JSON.stringify(meta, null, 1), "application/json");
  return meta;
}


