/**
 * Domain corpora, phase 2: cloning a domain into the cloud from the archives (PLAN, "Domain corpora").
 *
 * A run lists the domain's latest good HTML capture per URL from Common Crawl's index (newest crawls
 * first), then — up to the same cap — the pages the domain's stored listing holds a Wayback capture
 * for and Common Crawl's plan does not supply (`planFromArchive`). It fetches each Common Crawl record
 * by byte range and each Wayback capture by `id_` replay (`wayback.ts`), turns the HTML into text the
 * same way for both, and — only when every page has been tried — publishes a new version. Up to Step
 * 5b a version was written whole (layout 1: `corpora/{domain}/v{n}/` meta.json, manifest.jsonl.gz,
 * text/NNNNN.jsonl.gz, every earlier document copied in); from Step 5b the run's pages are written once
 * as its own part and the version is its parts and a manifest in chunks (layout 2, corpusLayout.ts),
 * chosen by publishVersion's own rule (`selectVersion`). Readers read either through corpusLayout.ts.
 * A failed or cancelled run never replaces a good version. Never the live site.
 *
 * The work is done by a task-queue function in batches of about a minute that re-enqueue themselves:
 * no invocation runs long, a retried task resumes where the last one wrote its progress, and one
 * worker runs at a time across all domains (`maxConcurrentDispatches: 1`), so the per-host pacer in
 * `domains.ts` is the whole of googlong's rate against Common Crawl.
 */
import { createHash, randomUUID } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { Readability } from "@mozilla/readability";
import { FieldPath, FieldValue } from "firebase-admin/firestore";
import { getFunctions } from "firebase-admin/functions";
import { getStorage } from "firebase-admin/storage";
import { parseHTML } from "linkedom";
import { countWords, db } from "./common.js";
import { ArchiveError, archiveGet, clusterSlice, keyOf, surtRange, withCcLease, type ClusterBlock, type LeaseDb } from "./domains.js";
import { gcsStore, readJson, readJsonl, writeJsonl, type ObjectStore } from "./objectStore.js";
import { inScope, isWhole, scopeKey, type Scope } from "./scope.js";
import { TRACKING, canonicalUrl, isCredentialParam, pageIdentity, redactUrl } from "./pageIdentity.js";
import type { ArchiveLine } from "./listing.js";
import { isHtmlType } from "./contentClass.js";
import { mementoIso, replay } from "./wayback.js";
import { CHUNK_ROWS, bloomAdd, bloomMay, bloomSize, chunkFor, isParts, partBase, readChunk, readLines, readManifest, readMeta, writeChunks, type AnyMeta, type BloomRef, type Chunk, type DeltaRef, type HeldRef, type HeldRow, type TextAddress, type VersionMeta2, type VersionMeta3 } from "./corpusLayout.js";

// The page's URL rules live in pageIdentity.ts; re-exported for the callers and tests that import them from here.
export { canonicalUrl, pageIdentity, redactUrl };

export const CORPUS_BUCKET = "domain-corpora-000000000000";
/** Tonight's hard ceiling, enforced here whatever a caller asks for. */
export const CLONE_CAP_MAX = 2_000;
export const CLONE_CAP_DEFAULT = 2_000;
/**
 * How many of the newest crawls the cloner plans from. The archive listing (`listing.ts`) walks every
 * crawl Common Crawl names; the cloner stays at 16, so a page whose only capture is older than these
 * is listed but not cloned (PLAN, "Every crawl, 2xx, and the sitemap seeds").
 */
export const CLONE_MAX_CRAWLS = 16;
/** Work a single invocation does before it saves and re-enqueues. */
export const BATCH_MS = 60_000;
/**
 * The worker's own limit (`domainCloneWorker`'s `timeoutSeconds`). 900 s, above the listing's longest
 * single wait — one Wayback CDX answer, up to `WAYBACK_TIMEOUT_MS` (600 s, wwwtopdf's) — and above a
 * clone batch's worst case (a minute of fetching plus one Wayback replay's retries).
 */
export const WORKER_TIMEOUT_S = 900;
/** The task's dispatch deadline, above the worker's timeout so Cloud Tasks never re-dispatches a batch still running. At most 1,800 s. */
export const DISPATCH_DEADLINE_S = 1_200;
/**
 * A batch's lease on its run. Short, so a batch that died is retried within minutes; a live batch
 * renews it every `HEARTBEAT_MS` (`heartbeat`), so a long wait cannot let a second batch in.
 */
export const LEASE_MS = 5 * 60_000;
export const HEARTBEAT_MS = 60_000;
/** Text a shard holds before compression (the agreed layout: about 8 MB). */
export const SHARD_BYTES = 8 * 1024 * 1024;
/** A capture larger than this is not fetched: a page of text is never 5 MB of compressed WARC. */
export const MAX_RECORD_BYTES = 5 * 1024 * 1024;
/** Text shorter than this is kept out of the corpus: a redirect stub, an empty template. */
export const MIN_WORDS = 20;

const CC_DATA = "https://data.commoncrawl.org/";
// Exported apart from its declaration, which the Archive worker's build carries word for word.
export { CC_DATA };
const bucket = () => getStorage().bucket(CORPUS_BUCKET);
const store = () => gcsStore(CORPUS_BUCKET);
const runDir = (domain: string, runId: string) => `runs/${domain}/${runId}`;

// ---------- the shapes ----------

/** One page to fetch: the latest 200 HTML capture of a URL, located in Common Crawl's WARC files. */
export interface PlanEntry {
  key: string;
  /** The canonical URL (`canonicalUrl`): what the corpus publishes. */
  url: string;
  /** The URL as Common Crawl captured it, when it differs. */
  capturedUrl?: string;
  ts: string;
  crawl: string;
  file: string;
  offset: number;
  length: number;
  /** The listing's walk only (`anyType`): the capture's type (detected, else declared), status and digest. */
  mime?: string;
  status?: string;
  digest?: string;
}

/**
 * One page to fetch from the Wayback Machine (`id_` replay): a page the domain's listing holds a
 * Wayback capture for and Common Crawl's plan does not supply. `ts` is the capture's 14-digit
 * timestamp and `original` the URL as captured (credentials redacted).
 */
export interface WaybackPlanEntry {
  source: "wayback";
  key: string;
  url: string;
  ts: string;
  original: string;
}

/** A line of the run's plan: a Common Crawl record (no `source`, as before), or a Wayback capture. */
export type CloneEntry = PlanEntry | WaybackPlanEntry;
export const isWaybackEntry = (e: CloneEntry): e is WaybackPlanEntry => (e as WaybackPlanEntry).source === "wayback";

/** What the Wayback tier did in a run: how its plan was made, and its fetches. */
export interface WaybackTier {
  /** The listing the candidates came from; null when the domain has none. */
  listing: string | null;
  /** Listed Wayback pages in scope that Common Crawl's plan lacked; those planned under the cap; those the listing held without a capture time. */
  candidates: number;
  planned: number;
  noCapture: number;
  fetched: number;
  kept: number;
  failed: number;
  /** Why Wayback pages were not fetched, or fewer than listed were; null when nothing needs saying. */
  note: string | null;
}

/** The `clone` field on `domains/{domain}`, as agreed (plus `capped` and `error`, reported). */
export interface CloneField {
  runId: string;
  state: "listing" | "fetching" | "publishing" | "done" | "failed" | "cancelled";
  requested: number;
  fetched: number;
  kept: number;
  failed: number;
  startedAt: number;
  updatedAt: number;
  cap: number;
  capped: boolean;
  error?: string | null;
  /** The scope this run lists and fetches (path prefixes); null is the whole domain. */
  scope?: string[] | null;
  /** When the run's listing finished (ms), and when the run ended (ms): how fresh the numerator is. */
  listedAt?: number | null;
  finishedAt?: number | null;
  /** The Wayback tier's plan and fetches; null on a run from before it existed. */
  wayback?: WaybackTier | null;
  /** Pages that failed, counted by reason, both tiers ("wayback …" for the Wayback tier). */
  reasons?: Record<string, number> | null;
}

/** The run's own working record: `domains/{domain}/cloneRuns/{runId}`. Not read by anyone else. */
export interface RunDoc {
  runId: string;
  domain: string;
  cap: number;
  phase: "listing" | "fetching" | "publishing" | "done" | "failed" | "cancelled";
  crawls: string[];
  crawlCursor: number;
  /** Within the crawl at `crawlCursor`: the next index block to read. */
  blockCursor: number;
  planned: number;
  capped: boolean;
  fetchCursor: number;
  batchNo: number;
  fetched: number;
  kept: number;
  failed: number;
  cancel: boolean;
  leaseId: string | null;
  leaseUntil: number;
  startedAt: number;
  updatedAt: number;
  by: string;
  error?: string;
  /** The scope's prefixes; absent or [] is the whole domain. */
  scope?: string[];
  listedAt?: number;
  wayback?: WaybackTier;
  reasons?: Record<string, number>;
  /** 429s from the replay in a row, each waited out; past `WAYBACK_MAX_429` the run's remaining Wayback pages are not fetched. */
  wbLimited?: number;
  /** Set when the run stopped asking the Wayback Machine (429s past the bound): its remaining pages count as failed. */
  wbStopped?: string;
}

/** A page as a batch holds it before publishing. */
export interface BatchDoc {
  source?: "cc" | "wayback" | "origin" | "item";
  url: string;
  /** The URL as captured, when the published one differs (tracking parameters dropped). */
  capturedUrl?: string;
  title: string;
  text: string;
  capturedAt: string;
  /** The Common Crawl crawl id; "" for a Wayback capture. */
  crawl: string;
  words: number;
  /** Which extractor read it (the corpus cloner sets it: "html", "pdf", "text", or "ocr" for a scanned PDF read by OCR); absent from the default cloner's pages. */
  engine?: "html" | "pdf" | "text" | "ocr";
  /** With `engine` "ocr": the OCR software's own name for itself ("vision-accurate", "tesseract-5-eng"), so its readings can be told apart. Absent when it gave none, and before 2026-12-23. */
  ocr?: string;
}

// ---------- listing ----------

const isHtml = (m: unknown) => typeof m === "string" && /^(text\/html|application\/xhtml\+xml)\b/i.test(m);

/** A SURT key with tracking parameters dropped and the rest sorted: one key per page, not per referrer. */
export function canonicalKey(key: string): string {
  const q = key.indexOf("?");
  if (q < 0) return key;
  const params = key
    .slice(q + 1)
    .split("&")
    .filter((p) => {
      if (!p) return false;
      const [k, v = ""] = p.split("=");
      return !TRACKING.test(decodeURIComponentSafe(k)) && !isCredentialParam(decodeURIComponentSafe(k), decodeURIComponentSafe(v));
    })
    .sort();
  return params.length ? `${key.slice(0, q)}?${params.join("&")}` : key.slice(0, q);
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Where listed entries go: a Map, or anything that answers the same three questions. */
export type PlanSink = { has(key: string): boolean; set(key: string, e: PlanEntry): unknown; readonly size: number };

export interface PlanOptions {
  /** Only URLs inside this scope are listed (`inScope` on the canonical URL). */
  scope?: Scope;
  /** Pages already held (`pageIdentity` → capturedAt ISO): listed only when this capture is newer. */
  held?: Map<string, string>;
  /**
   * Any 2xx capture, not only 200: the archive listing's denominator (as wwwtopdf counts). The cloner
   * keeps 200 only, since a 203, 204 or 206 record may not hold a whole page and `fetchPage` refuses
   * anything but 200.
   */
  any2xx?: boolean;
  /**
   * The listing's walk: every file type, and any size (PLAN, "Step 2a"). The cloner leaves it unset:
   * it fetches HTML, and no record over `MAX_RECORD_BYTES`, exactly as before.
   */
  anyType?: boolean;
  /**
   * Counted when given: index lines in the domain's range, and those carrying a `status` field. Two
   * crawls (CC-MAIN-2015-06 and -11, measured 2026-11-24) index without status or mime type, so no
   * line can be judged a 2xx HTML page: read whole, they list nothing, and `walkListing` says so.
   */
  tally?: { inRange: number; judged: number };
}

/**
 * The plan entries one CDX block adds: 200 HTML captures (any 2xx with `any2xx`) in the domain's range, the first seen per
 * URL key kept (crawls are walked newest first, so the first seen is the latest). With a scope, only
 * URLs inside it; with `held`, a page already in the corpus only when this capture is newer than the
 * one held — so a second run spends its cap on pages it does not have.
 */
export function planFromCdx(text: string, range: { low: string; high: string }, crawl: string, plan: PlanSink, cap: number, opts: PlanOptions = {}): boolean {
  for (const line of text.split("\n")) {
    if (plan.size >= cap) return true;
    if (!line) continue;
    const raw = keyOf(line);
    if (raw < range.low || raw >= range.high) continue;
    const sp2 = line.indexOf(" ", raw.length + 1);
    if (sp2 < 0) continue;
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line.slice(sp2 + 1)) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (opts.tally) {
      opts.tally.inRange++;
      if (m.status !== undefined) opts.tally.judged++;
    }
    const status = String(m.status);
    if (!(opts.any2xx ? /^2\d\d$/.test(status) : status === "200")) continue;
    if (!opts.anyType && !(isHtml(m["mime-detected"]) || isHtml(m.mime))) continue;
    const offset = Number(m.offset);
    const length = Number(m.length);
    if (typeof m.url !== "string" || typeof m.filename !== "string" || !Number.isFinite(offset) || !Number.isFinite(length)) continue;
    // A clone's limit, never the listing's: a 6 MB PDF is a file of the domain all the same.
    if (!opts.anyType && length > MAX_RECORD_BYTES) continue;
    // One key a page (pageIdentity): scheme, www., default ports, tracking and credential parameters folded.
    const url = canonicalUrl(m.url);
    const key = pageIdentity(url);
    if (plan.has(key)) continue;
    if (opts.scope && !inScope(url, opts.scope)) continue;
    const ts = line.slice(raw.length + 1, sp2);
    const heldAt = opts.held?.get(key);
    if (heldAt !== undefined && heldAt >= tsToIso(ts)) continue;
    // The captured URL is kept as provenance with any credential's value removed.
    const captured = redactUrl(m.url);
    const type = typeof m["mime-detected"] === "string" && m["mime-detected"] ? m["mime-detected"] : typeof m.mime === "string" ? m.mime : "";
    plan.set(key, {
      key, url, ...(captured !== url ? { capturedUrl: captured } : {}), ts, crawl, file: m.filename, offset, length,
      ...(opts.anyType ? { mime: type, status, digest: typeof m.digest === "string" ? m.digest : "" } : {}),
    });
  }
  return plan.size >= cap;
}

async function readCdxBlock(crawl: string, b: ClusterBlock): Promise<string> {
  const res = await archiveGet(`${CC_DATA}cc-index/collections/${crawl}/indexes/${b.file}`, { range: [b.offset, b.offset + b.length - 1], timeoutMs: 30_000 });
  return gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
}

/** Where a listing reads Common Crawl's index from: the live archive, or a fixture in a test. */
export interface ListSource {
  /** `cut`: the index slice stopped at its read limit (`clusterSlice`'s 8 MB) before the domain's range ended. */
  slice(crawl: string, range: { low: string; high: string }): Promise<{ blocks: ClusterBlock[]; cut?: boolean }>;
  block(crawl: string, b: ClusterBlock): Promise<string>;
}

/** The live index, through `archiveGet` and its pacer. */
export const ccSource: ListSource = { slice: (crawl, range) => clusterSlice(crawl, range), block: readCdxBlock };

export interface ListCursor {
  crawlCursor: number;
  blockCursor: number;
}

/**
 * The one listing walk, shared by the cloner and the archive listing: the crawls newest first, each
 * crawl's index blocks in order, for at most `budgetMs`, into `plan`. Returns the cursor to resume
 * from, whether the cap was reached (`full`), and whether every crawl has been walked (`walked`).
 */
export async function walkListing(o: {
  domain: string;
  crawls: string[];
  cursor: ListCursor;
  plan: PlanSink;
  cap: number;
  budgetMs: number;
  source?: ListSource;
  opts?: PlanOptions;
  /**
   * The archive listing's choice: a crawl whose index cannot be read is skipped and named, not
   * thrown (the cloner leaves it unset and throws, so the queue retries the batch). A 403 or 429 —
   * Common Crawl refusing or slowing this client — is always thrown: skipping on to the next crawl
   * would only ask again.
   */
  skipUnreadable?: boolean;
}): Promise<{ cursor: ListCursor; full: boolean; walked: boolean; capped: boolean; skipped: SkippedCrawl[]; cut: string[] }> {
  const t0 = Date.now();
  const source = o.source ?? ccSource;
  const range = surtRange(o.domain);
  let { crawlCursor, blockCursor } = o.cursor;
  let full = o.plan.size >= o.cap;
  const skipped: SkippedCrawl[] = [];
  // Crawls whose index slice stopped at its read limit: the blocks past it were never read. Counted and said.
  const cut: string[] = [];
  while (!full && crawlCursor < o.crawls.length && Date.now() - t0 < o.budgetMs) {
    const crawl = o.crawls[crawlCursor];
    let blocks = -1;
    const tally = { inRange: 0, judged: 0 };
    const opts: PlanOptions = o.skipUnreadable ? { ...o.opts, tally } : (o.opts ?? {});
    try {
      const slice = await readOrRetry(() => source.slice(crawl, range), o.skipUnreadable);
      blocks = slice.blocks.length;
      if (slice.cut && !cut.includes(crawl)) cut.push(crawl);
      while (!full && blockCursor < slice.blocks.length && Date.now() - t0 < o.budgetMs) {
        const text = await readOrRetry(() => source.block(crawl, slice.blocks[blockCursor]), o.skipUnreadable);
        full = planFromCdx(text, range, crawl, o.plan, o.cap, opts);
        blockCursor++;
      }
      // Read, but nothing in it could be judged: say so rather than let it pass as a crawl without the site.
      if (o.skipUnreadable && blockCursor >= blocks && tally.inRange > 0 && tally.judged === 0) {
        skipped.push({ crawl, reason: `its index gives no status or mime type for any of the domain's ${tally.inRange} lines, so none could be listed` });
      }
    } catch (e) {
      if (!o.skipUnreadable || refusal(e)) throw e;
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 160);
      // A 5xx or a dropped connection may pass: the listing walks such a crawl once more at the end of
      // its stage, from the block that failed (`from`), so a block is never read twice.
      const transient = e instanceof ArchiveError && (e.status === null || e.status >= 500);
      // Pages already listed from this crawl's earlier blocks stay listed; the rest of it is not read.
      skipped.push({ crawl, reason: blocks < 0 ? message : `${message} (after ${blockCursor} of ${blocks} index blocks)`, ...(transient ? { transient: true as const, from: blocks < 0 ? 0 : blockCursor } : {}) });
      blocks = blockCursor;
    }
    if (blockCursor >= blocks) {
      crawlCursor++;
      blockCursor = 0;
    }
  }
  const walked = crawlCursor >= o.crawls.length;
  // Capped: the cap was reached while crawls or blocks remained unread.
  const capped = full && (crawlCursor < o.crawls.length || blockCursor > 0);
  return { cursor: { crawlCursor, blockCursor }, full, walked, capped, skipped, cut };
}

/** A crawl the listing could not read: its id and why. */
export interface SkippedCrawl {
  crawl: string;
  reason: string;
  /**
   * The failure may pass (a 5xx, a dropped connection), and the index blocks before `from` were read
   * whole: a walk again starts at `from`. Absent for a crawl that cannot be used (no status in its
   * index, a broken block), which is not read again.
   */
  transient?: true;
  from?: number;
}

/** Common Crawl refusing (403) or slowing (429) this client: never skipped past. */
const refusal = (e: unknown) => e instanceof ArchiveError && (e.status === 403 || e.status === 429);

/**
 * One index read; when skipping is allowed, a network failure or a 5xx (after `archiveGet`'s own 503
 * retries) is tried once more before the crawl is given up, so one dropped connection does not cost
 * a whole crawl.
 */
async function readOrRetry<T>(fn: () => Promise<T>, retry?: boolean): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const transient = e instanceof ArchiveError && (e.status === null || e.status >= 500);
    if (!retry || !transient) throw e;
    return fn();
  }
}

// ---------- the Wayback tier's plan ----------

/** 429s from the replay in a row the run waits out before it stops asking the Wayback Machine. */
export const WAYBACK_MAX_429 = 3;

/**
 * Wayback pages for a run's plan, after Common Crawl's walk: every page the stored listing holds a
 * Wayback capture for (`ArchiveLine.wbAt`, `wbUrl`) that the plan does not already supply — a page
 * only Wayback lists, or one whose only Common Crawl capture lies outside the cloner's newest 16 crawls
 * or is not a 200 — inside the scope, and not held at the same or a newer capture. Newest capture
 * first, up to the run's cap. Lines from a listing written before capture times were kept are counted
 * (`noCapture`), never planned.
 */
export function planFromArchive(lines: ArchiveLine[], plan: Map<string, CloneEntry>, cap: number, opts: { scope?: Scope; held?: Map<string, string> } = {}): { candidates: number; planned: number; noCapture: number; capped: boolean } {
  const cands: WaybackPlanEntry[] = [];
  let noCapture = 0;
  for (const l of lines) {
    if (l.wb === null || l.wb === undefined) continue;
    // The listing holds every file type since 2026-11-25; the cloner fetches pages. A line from before
    // that has no type and was HTML by the listing's own filter then.
    const type = l.mime ?? l.wbMime;
    if (type !== undefined && type !== "" && !isHtmlType(type)) continue;
    const url = canonicalUrl(l.url);
    const key = pageIdentity(url);
    if (plan.has(key)) continue;
    if (opts.scope && !inScope(url, opts.scope)) continue;
    if (!l.wbAt || !/^\d{14}$/.test(l.wbAt) || !l.wbUrl) {
      noCapture++;
      continue;
    }
    const heldAt = opts.held?.get(key);
    if (heldAt !== undefined && heldAt >= tsToIso(l.wbAt)) continue;
    cands.push({ source: "wayback", key, url, ts: l.wbAt, original: redactUrl(l.wbUrl) });
  }
  cands.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.url < b.url ? -1 : 1));
  let planned = 0;
  for (const c of cands) {
    if (plan.size >= cap) break;
    plan.set(c.key, c);
    planned++;
  }
  return { candidates: cands.length + noCapture, planned, noCapture, capped: planned < cands.length };
}

/** The sentence a run carries when its Wayback tier planned less than the listing lists. */
export function waybackPlanNote(t: { listing: string | null; candidates: number; planned: number; noCapture: number }, capped: boolean): string | null {
  if (!t.listing) return "the domain has not been listed, so no Wayback page was planned; this run cloned from Common Crawl only";
  const parts = [
    t.noCapture ? `${t.noCapture} Wayback ${t.noCapture === 1 ? "page" : "pages"} from a listing made before capture times were kept (2026-11-24) could not be fetched; listing the domain again lets a run fetch them` : null,
    capped && t.planned < t.candidates - t.noCapture ? `${t.candidates - t.noCapture - t.planned} more Wayback ${t.candidates - t.noCapture - t.planned === 1 ? "page" : "pages"} past the cap were left for a later run` : null,
  ].filter(Boolean);
  return parts.length ? parts.join("; ") : null;
}

/** Why the Wayback tier planned nothing from a listing too large for its URL list. */
export function tooLargeNote(urls: number | undefined): string {
  return `the domain's listing has ${urls ? urls.toLocaleString("en-US") : "more than 500,000"} files, more than the URL list the cloner plans its Wayback pages from (500,000); this run cloned from Common Crawl only, until the cloner plans from the listing's own files (its own step, not yet built)`;
}

/** The listing's URL list, read without importing listing.ts (which imports this module). */
async function archiveLines(st: ObjectStore, domain: string, runId: string): Promise<ArchiveLine[] | null> {
  const lines = await readJsonl(st, `corpora/${domain}/archive/${runId}/urls.jsonl.gz`);
  return lines ? lines.map((l) => JSON.parse(l) as ArchiveLine) : null;
}

// ---------- fetching a record ----------

/** A WARC record, decompressed: its headers, the HTTP status and headers, and the payload bytes. */
export interface WarcRecord {
  warc: Record<string, string>;
  status: number;
  http: Record<string, string>;
  body: Buffer;
}

function headerBlock(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\r\n").slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return out;
}

/**
 * Parses one gzip member of a Common Crawl archive file: WARC headers, then the HTTP response.
 *
 * Common Crawl's crawls of 2008 to 2012 (CC-MAIN-2008-2009, CC-MAIN-2009-2010, CC-MAIN-2012) are ARC
 * files, not WARC (seen 2026-12-04 on fda.gov's device pages: a quarter of the plan). An ARC record
 * opens with one line, `URL IP-address YYYYMMDDhhmmss content-type length`, ended by a bare "\n", then
 * the HTTP response. Its fields are given under the WARC names the extraction reads
 * (`warc-target-uri`, `warc-date`), with `arc: "1"` to say where they came from.
 */
export function parseWarc(gz: Buffer): WarcRecord {
  const raw = gunzipSync(gz);
  let warc: Record<string, string>;
  let rest: Buffer;
  if (raw.subarray(0, 5).toString("latin1") === "WARC/") {
    const sep = raw.indexOf("\r\n\r\n");
    if (sep < 0) throw new Error("no WARC header end");
    warc = headerBlock(raw.subarray(0, sep).toString("latin1"));
    rest = raw.subarray(sep + 4);
  } else {
    const nl = raw.indexOf("\n");
    const line = (nl < 0 ? raw : raw.subarray(0, nl)).toString("latin1").replace(/\r$/, "");
    const m = /^(\S+) (\S+) (\d{14}) (\S+) (\d+)$/.exec(line);
    if (nl < 0 || !m) throw new Error("no WARC or ARC header");
    const [, url, , d, type] = m;
    warc = { "warc-target-uri": url, "warc-date": `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${d.slice(8, 10)}:${d.slice(10, 12)}:${d.slice(12, 14)}Z`, "content-type": type, arc: "1" };
    rest = raw.subarray(nl + 1);
  }
  // An ARC record's HTTP head may end with a bare "\n\n"; a WARC record's always with "\r\n\r\n".
  const crlf = rest.indexOf("\r\n\r\n");
  const lf = warc.arc ? rest.indexOf("\n\n") : -1;
  const [sep2, gap] = lf >= 0 && (crlf < 0 || lf < crlf) ? [lf, 2] : [crlf, 4];
  if (sep2 < 0) throw new Error("no HTTP header end");
  const head = rest.subarray(0, sep2).toString("latin1").replace(/\r?\n/g, "\r\n");
  const status = Number(/^HTTP\/\S+\s+(\d{3})/.exec(head)?.[1] ?? NaN);
  let body = rest.subarray(sep2 + gap);
  const http = headerBlock(head);
  // Common Crawl stores payloads decoded and renames the original header; a body still marked as
  // compressed is decompressed when it can be.
  const enc = (http["content-encoding"] ?? "").toLowerCase();
  if (enc === "gzip" || enc === "x-gzip") {
    try {
      body = gunzipSync(body);
    } catch {
      // already decoded
    }
  }
  return { warc, status, http, body };
}

/** The charset to decode a page with: the HTTP header's, else the page's own meta, else UTF-8. */
export function charsetOf(http: Record<string, string>, body: Buffer): string {
  const fromHeader = /charset=["']?([\w-]+)/i.exec(http["content-type"] ?? "")?.[1];
  const head = body.subarray(0, 4096).toString("latin1");
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/i.exec(head)?.[1];
  for (const label of [fromHeader, fromMeta, "utf-8"]) {
    if (!label) continue;
    try {
      new TextDecoder(label);
      return label.toLowerCase();
    } catch {
      // unknown label: try the next
    }
  }
  return "utf-8";
}

/**
 * windows-1252's 0x80–0x9F. Node 25's TextDecoder("windows-1252") decodes these as ISO-8859-1's
 * control characters (measured 2026-11-25: 0x93 gave U+0093, not U+201C; Node 22 is right), and the
 * corpus cloner's Archive worker runs on Node 26. So every page is decoded through `decodeAs`, which
 * puts them right whatever the runtime; on a correct runtime it changes nothing (the five bytes
 * 1252 leaves undefined are kept as they are). Both cloners use it (functions-corpus vendors it).
 */
const W1252 = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021, 0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178,
];
export function decodeAs(label: string, body: Uint8Array, fatal = false): string {
  const d = new TextDecoder(label, { fatal });
  const s = d.decode(body);
  return d.encoding === "windows-1252" ? s.replace(/[\u0080-\u009f]/g, (c) => String.fromCharCode(W1252[c.charCodeAt(0) - 0x80])) : s;
}

// ---------- HTML to text ----------

const BLOCKS = /^(p|div|section|article|li|ul|ol|h[1-6]|tr|table|blockquote|pre|br|hr|dd|dt|figcaption|header|footer|main|aside|nav)$/i;

/** Text from a DOM subtree with a line break at every block element, so paragraphs survive. */
function blockText(node: Node): string {
  let out = "";
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      out += (n.textContent ?? "").replace(/\s+/g, " ");
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    if (/^(script|style|noscript|template|svg|iframe)$/i.test(el.tagName)) return;
    const block = BLOCKS.test(el.tagName);
    if (block) out += "\n";
    for (const c of Array.from(el.childNodes)) walk(c);
    if (block) out += "\n";
  };
  walk(node);
  return out
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");
}

/**
 * Above this many characters, or `HTML_DOM_MAX_TAGS` start tags, a page is not parsed into a DOM: it
 * goes through `streamHtmlText`. A DOM costs heap by its elements, not its text: fda.gov's import-alert
 * pages of 4.45 and 4.77 MiB needed 205 and 343 MB to extract through linkedom and Readability, and one
 * parse of the larger 158 MB, while the mini's Archive worker runs in 128 MB (PLAN, "The worker's heap
 * deaths of 12-05 to 12-07, found"). Measured under 128 MB: the densest real page cut to 999,000
 * characters (16,290 tags) peaked at 46 MB; a page of nothing but table cells held at 80,000 elements
 * (69 MB) and died near 100,000, so the tag limit is half that.
 */
export const HTML_DOM_MAX_CHARS = 1_000_000;
export const HTML_DOM_MAX_TAGS = 40_000;

/**
 * HTML to readable text. `nav`, `footer`, `aside` and navigation roles are removed first; then
 * Mozilla's Readability, which scores blocks by text density and link density and keeps the main
 * article, dropping most remaining boilerplate (site headers, sidebars, share bars). Where it finds no article (an index page, a page of short blocks or tables) the body
 * is used instead with script, style, nav, header, footer, aside and form removed. Paragraphs are kept
 * as line breaks. One DOM of the page is held at a time. A page over `HTML_DOM_MAX_CHARS` or
 * `HTML_DOM_MAX_TAGS` is read by
 * `streamHtmlText` instead (`via` "stream"): the body's text as the fallback would give it, with no DOM.
 */
export function htmlToText(html: string): { title: string; text: string; via: "readability" | "body" | "stream" } {
  let tags = 0;
  for (let k = html.indexOf("<"); k >= 0 && tags <= HTML_DOM_MAX_TAGS; k = html.indexOf("<", k + 1)) {
    const c = html.charCodeAt(k + 1) | 0x20;
    if (c >= 97 && c <= 122) tags++;
  }
  if (html.length > HTML_DOM_MAX_CHARS || tags > HTML_DOM_MAX_TAGS) return { ...streamHtmlText(html), via: "stream" };
  let pageTitle = "";
  try {
    const clone = parseHTML(html).document;
    pageTitle = (clone.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();
    // Readability scores what is left; a bare <nav> or <footer> can survive its scoring on a short
    // page, so they go first. <header> stays: many sites put the article's own title in one.
    for (const el of Array.from(clone.querySelectorAll('nav, footer, aside, [role="navigation"], [role="contentinfo"]'))) el.remove();
    const article = new Readability(clone as unknown as Document, { charThreshold: 200 }).parse();
    if (article?.content) {
      const holder = parseHTML(`<!doctype html><html><body>${article.content}</body></html>`).document.body;
      const text = blockText(holder as unknown as Node);
      if (countWords(text) >= MIN_WORDS) return { title: (article.title ?? "").trim() || pageTitle, text, via: "readability" };
    }
  } catch {
    // fall through to the body
  }
  // The body from a fresh parse: Readability changed the first one.
  const { document } = parseHTML(html);
  if (!pageTitle) pageTitle = (document.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();
  for (const sel of ["script", "style", "noscript", "nav", "header", "footer", "aside", "form", "template", "svg"]) {
    for (const el of Array.from(document.querySelectorAll(sel))) el.remove();
  }
  return { title: pageTitle, text: document.body ? blockText(document.body as unknown as Node) : "", via: "body" };
}

/** HTML's named character references that pages use, beyond the numeric ones; a name not here is left as written. */
const ENTITIES: Record<string, number> = (() => {
  const m: Record<string, number> = {
    amp: 38, lt: 60, gt: 62, quot: 34, apos: 39, OElig: 338, oelig: 339, Scaron: 352, scaron: 353, Yuml: 376, fnof: 402, circ: 710, tilde: 732,
    ensp: 8194, emsp: 8195, thinsp: 8201, zwnj: 8204, zwj: 8205, lrm: 8206, rlm: 8207, ndash: 8211, mdash: 8212, lsquo: 8216, rsquo: 8217,
    sbquo: 8218, ldquo: 8220, rdquo: 8221, bdquo: 8222, dagger: 8224, Dagger: 8225, bull: 8226, hellip: 8230, permil: 8240, prime: 8242,
    Prime: 8243, lsaquo: 8249, rsaquo: 8250, euro: 8364, trade: 8482, larr: 8592, uarr: 8593, rarr: 8594, darr: 8595, harr: 8596,
    minus: 8722, infin: 8734, asymp: 8776, ne: 8800, le: 8804, ge: 8805, alpha: 945, beta: 946, gamma: 947, delta: 948, epsilon: 949,
    lambda: 955, mu: 956, pi: 960, sigma: 963, tau: 964, phi: 966, omega: 969, Delta: 916, Sigma: 931, Omega: 937,
  };
  // ISO-8859-1's names, U+00A0 to U+00FF in order.
  const latin1 = "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml".split(" ");
  latin1.forEach((n, i) => (m[n] = 0xa0 + i));
  return m;
})();

/** Character references decoded: numeric ones, and the names in `ENTITIES` (with their semicolon). */
function decodeEntities(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,31}));/g, (all, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    const cp = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : ENTITIES[name!];
    if (cp === undefined || !Number.isFinite(cp)) return all;
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return "\ufffd";
    // The numeric references to 0x80–0x9F mean windows-1252's characters, as browsers read them.
    return String.fromCodePoint(cp >= 0x80 && cp <= 0x9f ? W1252[cp - 0x80] : cp);
  });
}

/**
 * A page's title and body text with no DOM, for pages too large to parse (`HTML_DOM_MAX_CHARS`): one
 * pass over the markup, the text kept as the body fallback of `htmlToText` keeps it. Script, style and
 * the other raw-text elements are skipped whole; the content of script, style, noscript, nav, header,
 * footer, aside, form, template, svg and iframe is dropped (nested ones counted, so a nav inside a nav
 * closes right); a line break at every `BLOCKS` element; whitespace collapsed; blank lines dropped.
 * The head's text is not the body's. Memory is the text kept, not the markup.
 */
function streamHtmlText(html: string): { title: string; text: string } {
  const RAW = /^(script|style|title|textarea|xmp|iframe|noembed|noframes|noscript)$/;
  const DROP = /^(script|style|noscript|nav|header|footer|aside|form|template|svg|iframe)$/;
  const HEAD_ONLY = /^(head|html|meta|link|base|title|style|script|noscript)$/;
  // Lines are finished as they end, so the text is never held twice over (a page of 4.8 MiB of text
  // peaked at 96 MB when joined whole and split again).
  const lines: string[] = [];
  let cur: string[] = [];
  const breakLine = () => {
    if (!cur.length) return;
    const l = (cur.length === 1 ? cur[0] : cur.join("")).trim();
    cur = [];
    if (l) lines.push(l);
  };
  const dropped: string[] = [];
  let title: string | null = null;
  let inHead = false;
  const text = (s: string) => {
    if (!dropped.length && !inHead && s) cur.push(decodeEntities(s).replace(/\s+/g, " "));
  };
  const n = html.length;
  let i = 0;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      text(html.slice(i));
      break;
    }
    if (lt > i) text(html.slice(i, lt));
    const c = html.charCodeAt(lt + 1);
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (c === 33 /* ! */ || c === 63 /* ? */) {
      const end = html.indexOf(">", lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const closing = c === 47; /* / */
    const m = /^[A-Za-z][A-Za-z0-9:-]*/.exec(html.slice(lt + (closing ? 2 : 1), lt + (closing ? 2 : 1) + 64));
    if (!m) {
      // A "<" that opens no tag is text.
      text("<");
      i = lt + 1;
      continue;
    }
    const name = m[0].toLowerCase();
    // The tag's end: the first ">" outside a quoted attribute value.
    let j = lt + (closing ? 2 : 1) + m[0].length;
    let quote = 0;
    for (; j < n; j++) {
      const ch = html.charCodeAt(j);
      if (quote) {
        if (ch === quote) quote = 0;
      } else if (ch === 34 || ch === 39) quote = ch;
      else if (ch === 62) break;
    }
    const selfClosed = html.charCodeAt(j - 1) === 47;
    i = j < n ? j + 1 : n;
    const block = BLOCKS.test(name);
    if (closing) {
      if (name === "head") inHead = false;
      if (dropped.length && dropped[dropped.length - 1] === name) dropped.pop();
      if (block) breakLine();
      continue;
    }
    if (name === "head") inHead = true;
    else if (inHead && !HEAD_ONLY.test(name)) inHead = false;
    if (name === "body") inHead = false;
    if (block) breakLine();
    if (RAW.test(name) && !selfClosed) {
      // Raw text: everything to the matching end tag, never parsed.
      const close = indexOfCi(html, `</${name}`, i);
      const inner = html.slice(i, close < 0 ? n : close);
      if (name === "title" && title === null && !dropped.length) title = decodeEntities(inner).replace(/\s+/g, " ").trim();
      else if (!DROP.test(name)) text(inner); // textarea, xmp and the like keep their text
      const end = close < 0 ? n : html.indexOf(">", close);
      i = end < 0 ? n : end + 1;
      continue;
    }
    if (DROP.test(name) && !selfClosed) dropped.push(name);
  }
  breakLine();
  return { title: title ?? "", text: lines.join("\n") };
}

/** `s.indexOf(needle, from)`, ignoring ASCII case in `s` (the needle is lower case). */
function indexOfCi(s: string, needle: string, from: number): number {
  const first = needle.charCodeAt(0);
  for (let k = s.indexOf(String.fromCharCode(first), from); k >= 0; k = s.indexOf(String.fromCharCode(first), k + 1)) {
    if (s.slice(k, k + needle.length).toLowerCase() === needle) return k;
  }
  return -1;
}

/** A page from a plan entry: the record fetched by range, checked, decoded and extracted. Null with a reason when unusable. */
export async function fetchPage(e: PlanEntry): Promise<{ doc: BatchDoc } | { reason: string }> {
  let rec: WarcRecord;
  try {
    const read = async () => Buffer.from(await (await archiveGet(`${CC_DATA}${e.file}`, { range: [e.offset, e.offset + e.length - 1], timeoutMs: 45_000 })).arrayBuffer());
    // A connection that breaks off is asked once more; an answer with a status is final here (archiveGet retried its 503s).
    const body = await read().catch((err) => {
      if (err instanceof ArchiveError && err.status !== null) throw err;
      return read();
    });
    rec = parseWarc(body);
  } catch (err) {
    if (err instanceof ArchiveError && err.status === 403) throw err; // the CDN refused this client: stop the batch
    return { reason: err instanceof Error ? err.message : String(err) };
  }
  return docFromRecord(e, rec);
}

/**
 * An HTML page from its Common Crawl record: a 200, an HTML type (or none), decoded by its charset,
 * through `htmlToText`, at least `MIN_WORDS`. The default cloner (`fetchPage`) and the corpus cloner
 * (functions-corpus, vendored) both read a record with this, so their pages cannot differ.
 */
export function docFromRecord(e: PlanEntry, rec: WarcRecord): { doc: BatchDoc } | { reason: string } {
  if (rec.status !== 200) return { reason: `HTTP ${rec.status} in the record` };
  const ctype = rec.http["content-type"] ?? "";
  if (ctype && !/html/i.test(ctype)) return { reason: `not HTML: ${ctype.slice(0, 60)}` };
  const html = decodeAs(charsetOf(rec.http, rec.body), rec.body);
  const { title, text } = htmlToText(html);
  const words = countWords(text);
  if (words < MIN_WORDS) return { reason: `${words} words of text` };
  return { doc: { url: e.url, ...(e.capturedUrl ? { capturedUrl: e.capturedUrl } : {}), title, text, capturedAt: tsToIso(e.ts), crawl: e.crawl, words } };
}

/**
 * A page by Wayback replay (`wayback.ts`): the capture's bytes checked, decoded and extracted the way a
 * Common Crawl record is — the charset from the header, else the page's meta, else UTF-8; then
 * `htmlToText`; under `MIN_WORDS` is a failure. The capture time is the answer's `Memento-Datetime`.
 * A 429 comes back as `limited` with the wait to honour; every other failure as a reason starting
 * "wayback", never thrown.
 */
export async function fetchWaybackPage(e: WaybackPlanEntry, o: Parameters<typeof replay>[2] = {}): Promise<{ doc: BatchDoc } | { reason: string } | { limited: number }> {
  const r = await replay(e.ts, e.original, o);
  if (r.kind === "rate-limited") return { limited: r.waitSeconds };
  if (r.kind === "failed") return { reason: `wayback ${r.reason}` };
  const ctype = r.headers["content-type"] ?? "";
  if (ctype && !/html/i.test(ctype)) return { reason: `wayback not HTML: ${ctype.slice(0, 60)}` };
  const html = decodeAs(charsetOf(r.headers, r.body), r.body);
  const { title, text } = htmlToText(html);
  const words = countWords(text);
  if (words < MIN_WORDS) return { reason: `wayback ${words} words of text` };
  return {
    doc: {
      source: "wayback", url: e.url, capturedUrl: redactUrl(e.original), title, text,
      capturedAt: mementoIso(r.mementoAt) ?? tsToIso(e.ts), crawl: "", words,
    },
  };
}

/** A failure's reason as a count's key: word counts folded, no character Firestore treats as a path. */
export function reasonKey(reason: string): string {
  return reason.replace(/\b\d+ words\b/, "n words").replace(/\d{4,}/g, "n").replace(/[.~*/[\]`]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "unknown";
}

/** `20261010123456` → ISO. */
export function tsToIso(ts: string): string {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(ts);
  return m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : ts;
}

// ---------- publishing ----------

/** The document id agreed for everyone: the first 16 hex of the sha256 of the text. */
export const docId = (text: string) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);

/** Tokens estimated from characters (4 a token): language-neutral, unlike a word count times a constant. */
export const tokensEst = (text: string) => Math.ceil(text.length / 4);

/** A version's count by source: a row without one is Common Crawl's (written before the Wayback tier). */
export function sourceCounts(rows: readonly { source?: "cc" | "wayback" | "origin" | "item" }[]): { cc: number; wayback: number; origin?: number; item?: number } {
  let cc = 0;
  let wayback = 0;
  let origin = 0;
  let item = 0;
  for (const r of rows) {
    if (r.source === "wayback") wayback++;
    else if (r.source === "origin") origin++;
    else if (r.source === "item") item++;
    else cc++;
  }
  return { cc, wayback, ...(origin ? { origin } : {}), ...(item ? { item } : {}) };
}

/** The previous version's counts, less the rows removed, plus the rows added. */
export function sourcesAfter(
  prev: { cc: number; wayback: number; origin?: number; item?: number } | undefined,
  removed: readonly { source?: "cc" | "wayback" | "origin" | "item" }[],
  added: readonly { source?: "cc" | "wayback" | "origin" | "item" }[],
): { cc: number; wayback: number; origin?: number; item?: number } {
  const r = sourceCounts(removed);
  const a = sourceCounts(added);
  const origin = (prev?.origin ?? 0) - (r.origin ?? 0) + (a.origin ?? 0);
  const item = (prev?.item ?? 0) - (r.item ?? 0) + (a.item ?? 0);
  return { cc: (prev?.cc ?? 0) - r.cc + a.cc, wayback: (prev?.wayback ?? 0) - r.wayback + a.wayback, ...(origin ? { origin } : {}), ...(item ? { item } : {}) };
}

export interface ManifestLine {
  id: string;
  url: string;
  title: string;
  capturedAt: string;
  source: "cc" | "wayback" | "origin" | "item";
  crawl: string;
  words: number;
  tokensEst: number;
  shard: number;
  line: number;
  /** The URL as the archive captured it — provenance. Last, so the agreed fields keep their order. `crawl` is "" for a Wayback capture. */
  capturedUrl: string;
  /** Which extractor read it (a version of parts from the corpus cloner); absent before. */
  engine?: "html" | "pdf" | "text" | "ocr";
  /** With `engine` "ocr": the OCR software's name (BatchDoc `ocr`). */
  ocr?: string;
  /** Layout 3: the text's gzip member in its shard (byte offset and length). */
  off?: number;
  len?: number;
  /** Layout 3, in a part's manifest: the part that stores the text, when another part's (a text the corpus already held). */
  part?: string;
  /** Layout 3: the stored line was written for another address, so its url and title are not this row's (search reads such a row's text; see corpusLayout). */
  borrowed?: true;
}

/**
 * The agreed layout, written as it goes: documents are added one at a time, one per identical text (a
 * later page with the same text as an earlier one is dropped), and a shard is closed when the next
 * line would take it past `shardBytes` of text before compression. Closed shards are taken with
 * `takeClosed()` and written while the rest is still being added, so a large accumulated version
 * never holds every text in memory at once.
 */
export class Assembler {
  readonly manifest: ManifestLine[] = [];
  words = 0;
  tokens = 0;
  private seen = new Set<string>();
  private cur: string[] = [];
  private size = 0;
  private shardNo = 0;
  private closed: { n: number; lines: string[] }[] = [];
  constructor(private shardBytes = SHARD_BYTES) {}

  /** False when the text is already held (an identical text was added before). */
  add(d: BatchDoc): boolean {
    const id = docId(d.text);
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    // The last guard before storage: the published URL canonical, the captured one with no credential.
    const url = canonicalUrl(d.url);
    const capturedUrl = redactUrl(d.capturedUrl ?? d.url);
    const line = JSON.stringify({ id, url, title: d.title, text: d.text });
    const bytes = Buffer.byteLength(line, "utf8");
    if (this.size > 0 && this.size + bytes > this.shardBytes) {
      this.closed.push({ n: this.shardNo, lines: this.cur });
      this.shardNo++;
      this.cur = [];
      this.size = 0;
    }
    this.cur.push(line);
    this.size += bytes;
    const t = tokensEst(d.text);
    this.words += d.words;
    this.tokens += t;
    this.manifest.push({
      id, url, title: d.title, capturedAt: d.capturedAt, source: d.source ?? "cc", crawl: d.crawl, words: d.words, tokensEst: t, shard: this.shardNo, line: this.cur.length - 1,
      capturedUrl,
    });
    return true;
  }

  /** Shards that are full and will not change. */
  takeClosed(): { n: number; lines: string[] }[] {
    const out = this.closed;
    this.closed = [];
    return out;
  }

  /** The last shard (the only one, empty, when nothing was added). */
  finish(): { n: number; lines: string[] } {
    return { n: this.shardNo, lines: this.cur };
  }
}

/**
 * The version's files from the run's pages, in plan order, held in memory: the Assembler's output
 * gathered. Kept for the tests and small callers; publishing streams through `publishVersion`.
 */
export function assemble(docs: BatchDoc[], shardBytes = SHARD_BYTES): { manifest: ManifestLine[]; shards: string[][]; words: number; tokens: number } {
  const asm = new Assembler(shardBytes);
  const shards: string[][] = [];
  for (const d of docs) {
    asm.add(d);
    for (const c of asm.takeClosed()) shards[c.n] = c.lines;
  }
  const last = asm.finish();
  shards[last.n] = last.lines;
  return { manifest: asm.manifest, shards, words: asm.words, tokens: asm.tokens };
}

const shardName = (n: number) => `text/${String(n).padStart(5, "0")}.jsonl.gz`;

const versionBase = (domain: string, version: number) => `corpora/${domain}/v${version}`;

/** `meta.json` as written: the agreed fields in their order, then the fields accumulation added. */
export interface VersionMeta {
  layout: 1;
  domain: string;
  version: number;
  builtAt: string;
  docs: number;
  words: number;
  tokensEst: number;
  /** `origin` (a text fetched from its publisher) and `item` (an Internet Archive item's text file) only once a version holds one (absent means none). */
  sources: { cc: number; wayback: number; origin?: number; item?: number };
  crawls: string[];
  capped: boolean;
  /** The version this one was built on (it holds everything that one held, newer captures replacing older); null for a first version. */
  previous: number | null;
  /** Documents carried from `previous`, documents new to this version, and held pages replaced by a newer capture. */
  carried: number;
  added: number;
  replaced: number;
  /** Every scope cloned into this corpus so far, each as its path prefixes; [] is the whole domain. */
  scopes: string[][];
  /** The newest and oldest capture in the version, "YYYY-MM". */
  latestCapture: string | null;
  earliestCapture: string | null;
}

/** What `selectVersion` reads of a held row or a new page: its text's id, its URL and its capture. */
export interface Selectable {
  id: string;
  url: string;
  capturedAt: string;
}

/** The documents a version holds, as indices: the previous version's carried (in their order), then the new ones (in theirs). */
export interface Selection {
  carried: number[];
  added: { i: number; replaced: boolean }[];
}

/**
 * Which documents version `previous + 1` holds (publishVersion's rule, apart from its bytes): of each
 * page (`pageIdentity`) the newest capture among the held rows and the new pages, a new page winning
 * a tie (its text is from today's extraction) and the first of the new pages winning a tie among
 * them; then one document per identical text (`id`), the held rows first. A version that grows by
 * parts (PLAN, "Step 5a") folds this over its parts, so it holds exactly what publishVersion would.
 */
export function selectVersion(prev: readonly Selectable[], docs: readonly Selectable[]): Selection {
  const newest = new Map<string, { at: string; isNew: boolean; i: number }>();
  prev.forEach((r, i) => {
    const k = pageIdentity(r.url);
    const cur = newest.get(k);
    if (!cur || r.capturedAt > cur.at) newest.set(k, { at: r.capturedAt, isNew: false, i });
  });
  const oldKeys = new Set(newest.keys());
  docs.forEach((d, i) => {
    const k = pageIdentity(d.url);
    const cur = newest.get(k);
    if (!cur || d.capturedAt > cur.at || (d.capturedAt === cur.at && !cur.isNew)) newest.set(k, { at: d.capturedAt, isNew: true, i });
  });
  const seen = new Set<string>();
  const carried: number[] = [];
  prev.forEach((r, i) => {
    const w = newest.get(pageIdentity(r.url));
    if (!w || w.isNew || w.i !== i || seen.has(r.id)) return;
    seen.add(r.id);
    carried.push(i);
  });
  const added: Selection["added"] = [];
  docs.forEach((d, i) => {
    const k = pageIdentity(d.url);
    const w = newest.get(k);
    if (!w || !w.isNew || w.i !== i || seen.has(d.id)) return;
    seen.add(d.id);
    added.push({ i, replaced: oldKeys.has(k) });
  });
  return { carried, added };
}

/**
 * Layout 3's choice (PLAN, "Step 6b"): of each page (`pageIdentity`), the newest capture among the
 * held rows and the new pages, a new page winning a tie (its text is from today's extraction) and the
 * first of the new pages winning a tie among them. **Every page keeps its row**, whatever its text:
 * two pages with one text are two documents of one stored text. A held row is carried unless a new
 * page of its identity replaced it.
 */
export function selectVersion3(prev: readonly Selectable[], docs: readonly Selectable[]): Selection {
  const newest = new Map<string, { at: string; isNew: boolean; i: number }>();
  prev.forEach((r, i) => {
    const k = pageIdentity(r.url);
    const cur = newest.get(k);
    if (!cur || r.capturedAt > cur.at) newest.set(k, { at: r.capturedAt, isNew: false, i });
  });
  const oldKeys = new Set(newest.keys());
  docs.forEach((d, i) => {
    const k = pageIdentity(d.url);
    const cur = newest.get(k);
    if (!cur || d.capturedAt > cur.at || (d.capturedAt === cur.at && !cur.isNew)) newest.set(k, { at: d.capturedAt, isNew: true, i });
  });
  const carried: number[] = [];
  prev.forEach((r, i) => {
    const w = newest.get(pageIdentity(r.url));
    if (w && !w.isNew && w.i === i) carried.push(i);
  });
  const added: Selection["added"] = [];
  docs.forEach((d, i) => {
    const k = pageIdentity(d.url);
    const w = newest.get(k);
    if (w && w.isNew && w.i === i) added.push({ i, replaced: oldKeys.has(k) });
  });
  return { carried, added };
}

/**
 * Where the texts with these ids are stored, when version `version` holds them (layout 3's id index;
 * an empty map for an older layout or no version): what a cloner passes `writePart` so a text the
 * corpus holds is not stored again. The delta answers first, then the filter, then the one base chunk.
 */
export async function heldTexts(st: ObjectStore, domain: string, version: number | null | undefined, ids: Iterable<string>): Promise<Map<string, TextAddress>> {
  const out = new Map<string, TextAddress>();
  if (!version) return out;
  const meta = await readMeta(st, domain, version);
  if (!meta || meta.layout !== 3) return out;
  const got = await idEntries(st, meta, new Set(ids));
  for (const [id, e] of got.entries) if (e) out.set(id, e.addr);
  return out;
}

/** Layout 3's id entries for these ids: from the delta, else (the filter permitting) the base chunk. Absent: not held. */
async function idEntries(st: ObjectStore, meta: VersionMeta3, ids: Set<string>): Promise<{ entries: Map<string, { addr: TextAddress; holders: number } | null>; maybe: string[]; chunksRead: number }> {
  const out = new Map<string, { addr: TextAddress; holders: number } | null>();
  const delta = new Map<string, { addr: TextAddress; holders: number } | null>();
  if (meta.idDelta) {
    const dl = await readLines(st, meta.idDelta.path);
    if (!dl) throw new Error(`the id delta ${meta.idDelta.path} is missing`);
    for (const l of dl) {
      const [id, addr, holders] = JSON.parse(l) as [string, TextAddress | null, number];
      delta.set(id, addr ? { addr, holders } : null);
    }
  }
  const bloom = meta.idBloom ? await st.read(meta.idBloom.path) : null;
  if (meta.idBloom && !bloom) throw new Error(`the id filter ${meta.idBloom.path} is missing`);
  const maybe: string[] = [];
  for (const id of ids) {
    if (delta.has(id)) out.set(id, delta.get(id)!);
    else if (!bloom || bloomMay(bloom, meta.idBloom!.bits, meta.idBloom!.hashes, id)) maybe.push(id);
  }
  const want = new Set(maybe);
  const read = await readChunksFor<[string, TextAddress, number]>(st, meta.ids, maybe);
  for (const rows of read.values()) for (const [id, addr, holders] of rows) if (want.has(id)) out.set(id, { addr, holders });
  return { entries: out, maybe, chunksRead: read.size };
}

/**
 * A layout-1 or layout-2 version given layout 3's indexes, by its manifest alone: the id index as
 * text → [address, holders] (a layout-2 version holds each text once, at its row's own address; its
 * rows have no member range, so they are read by whole shard as before), and the held-set index. Run
 * once, when a layout-3 version is first published on it. Its own files are never touched; the new
 * objects are named by their content, like every other manifest object.
 */
async function toLayout3(st: ObjectStore, domain: string, prev: VersionMeta2, chunkRows: number): Promise<VersionMeta3> {
  const dir = `corpora/${domain}/manifest`;
  const rows: HeldRow[] = [];
  for (const c of prev.chunks) rows.push(...(await readChunk<HeldRow>(st, c)));
  rows.sort((a, b) => a.seq - b.seq);
  const ids = new Map<string, [TextAddress, number]>();
  let textTokensEst = 0;
  for (const r of rows) {
    const e = ids.get(r.id);
    if (e) e[1]++;
    else {
      ids.set(r.id, [[r.part, r.shard, r.line, r.off ?? null, r.len ?? null], 1]);
      textTokensEst += r.tokensEst;
    }
  }
  const idRows = [...ids].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([id, [addr, holders]]) => [id, addr, holders] as [string, TextAddress, number]);
  const idChunks = await writeChunks(st, dir, idRows, (x) => x[0], chunkRows, "ids-");
  const capacity = Math.max(100_000, 2 * idRows.length);
  const { bits, hashes } = bloomSize(capacity);
  const data = new Uint8Array(Math.ceil(bits / 8));
  for (const [id] of idRows) bloomAdd(data, bits, hashes, id);
  const idBloom: BloomRef = { path: await writeBlob(st, dir, "ids-bloom-", Buffer.from(data)), bits, hashes, capacity, n: idRows.length };
  const held = await rehold(st, dir, [], [], rows);
  return { ...prev, layout: 3, ids: idChunks, idDelta: null, idBloom, texts: idRows.length, textTokensEst, held };
}

/** A held address: shard and line in one number, as the index segments number documents. */
export const heldAddress = (r: { shard: number; line: number }) => r.shard * 65_536 + r.line;

/**
 * The held-set index after a publish: for each part whose addresses it removed or added, that part's
 * `[address, key]` list rewritten (named by its content); every other part's object reused.
 */
async function rehold(st: ObjectStore, dir: string, prev: readonly HeldRef[], removed: readonly HeldRow[], added: readonly HeldRow[]): Promise<HeldRef[]> {
  const minus = new Map<string, Set<string>>();
  const plus = new Map<string, [number, string][]>();
  for (const r of removed) {
    const m = minus.get(r.part) ?? new Set<string>();
    m.add(`${heldAddress(r)} ${r.key}`);
    minus.set(r.part, m);
  }
  for (const r of added) {
    const l = plus.get(r.part) ?? [];
    l.push([heldAddress(r), r.key]);
    plus.set(r.part, l);
  }
  const touched = new Set([...minus.keys(), ...plus.keys()]);
  const out: HeldRef[] = [];
  const write = async (part: string, base: [number, string][]) => {
    const m = minus.get(part) ?? new Set<string>();
    const rows = [...base.filter(([a, k]) => !m.has(`${a} ${k}`)), ...(plus.get(part) ?? [])].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    if (!rows.length) return;
    const body = gzipSync(Buffer.from(`${rows.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8"));
    out.push({ part, path: await writeBlob(st, dir, "held-", body, ".jsonl.gz"), n: rows.length });
  };
  for (const h of prev) {
    if (!touched.has(h.part)) {
      out.push(h);
      continue;
    }
    await write(h.part, await readChunk<[number, string]>(st, { path: h.path, first: "", last: "", rows: h.n }));
    touched.delete(h.part);
  }
  for (const part of touched) await write(part, []);
  return out;
}

/** What a corpus already holds, page by page: `pageIdentity` → the capture held (ISO). Empty for none. */
export async function heldCaptures(st: ObjectStore, domain: string, version: number | null | undefined): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!version) return out;
  // Either layout, through the reading layer (corpusLayout.ts).
  for (const m of (await readManifest(st, domain, version)).rows) {
    const k = m.key ?? pageIdentity(m.url);
    if ((out.get(k) ?? "") < m.capturedAt) out.set(k, m.capturedAt);
  }
  return out;
}

/**
 * Publish version `previous + 1` of a domain's corpus: everything `previous` held plus the run's new
 * pages, the newer capture winning for the same page (`pageIdentity`), one document per identical text as
 * always. Writes the shards as they close, then the manifest, then `meta.json` last — so a reader that
 * finds meta.json finds every file it names, and a publish that throws part-way leaves no meta.json and
 * the previous version untouched. Returns the meta; the caller points the record at it.
 */
export async function publishVersion(
  st: ObjectStore,
  o: { domain: string; previous: number | null; docs: BatchDoc[]; capped: boolean; scope: string[]; builtAt?: string; shardBytes?: number }
): Promise<VersionMeta> {
  const { domain } = o;
  const version = (o.previous ?? 0) + 1;
  const base = versionBase(domain, version);
  if (await readJson(st, `${base}/meta.json`)) throw new Error(`version ${version} of ${domain} exists already: a publish never writes over a version; build on the newest version instead`);
  const asm = new Assembler(o.shardBytes ?? SHARD_BYTES);
  const writeClosed = async () => {
    for (const c of asm.takeClosed()) await writeJsonl(st, `${base}/${shardName(c.n)}`, c.lines);
  };

  // The previous version's pages, and the newest capture of each page across old and new.
  let prevRows: ManifestLine[] = [];
  let prevMeta: Partial<VersionMeta> | null = null;
  if (o.previous) {
    const pb = versionBase(domain, o.previous);
    prevMeta = await readJson<Partial<VersionMeta>>(st, `${pb}/meta.json`);
    const lines = await readJsonl(st, `${pb}/manifest.jsonl.gz`);
    if (!prevMeta || !lines) throw new Error(`version ${o.previous} of ${domain} is not whole: it cannot be built on`);
    prevRows = lines.map((l) => JSON.parse(l) as ManifestLine);
  }
  // Which documents the version holds (`selectVersion`), then their bytes: the held ones a shard at a time.
  const sel = selectVersion(prevRows, o.docs.map((d) => ({ id: docId(d.text), url: d.url, capturedAt: d.capturedAt })));
  let carried = 0;
  const byShard = new Map<number, number[]>();
  for (const i of sel.carried) {
    const r = prevRows[i];
    const list = byShard.get(r.shard);
    if (list) list.push(i);
    else byShard.set(r.shard, [i]);
  }
  for (const [shard, idx] of [...byShard].sort((a, b) => a[0] - b[0])) {
    const lines = await readJsonl(st, `${versionBase(domain, o.previous!)}/${shardName(shard)}`);
    if (!lines) throw new Error(`version ${o.previous} of ${domain} is missing shard ${shard}`);
    for (const i of idx) {
      const r = prevRows[i];
      const t = JSON.parse(lines[r.line] ?? "null") as { id: string; text: string } | null;
      if (!t || t.id !== r.id) throw new Error(`version ${o.previous} of ${domain}: shard ${shard} line ${r.line} is not document ${r.id}`);
      if (asm.add({ source: r.source, url: canonicalUrl(r.url), capturedUrl: redactUrl(r.capturedUrl ?? r.url), title: r.title, text: t.text, capturedAt: r.capturedAt, crawl: r.crawl, words: r.words })) carried++;
      await writeClosed();
    }
  }
  // Then the run's pages that won.
  let added = 0;
  let replaced = 0;
  for (const a of sel.added) {
    if (asm.add(o.docs[a.i])) {
      if (a.replaced) replaced++;
      else added++;
    }
    await writeClosed();
  }
  if (asm.manifest.length === 0) throw new Error("no page yielded text");
  const last = asm.finish();
  await writeJsonl(st, `${base}/${shardName(last.n)}`, last.lines);
  await writeJsonl(st, `${base}/manifest.jsonl.gz`, asm.manifest.map((m) => JSON.stringify(m)));

  const manifest = asm.manifest;
  // Common Crawl's crawls only: a Wayback capture has none ("").
  const crawls = [...new Set(manifest.map((m) => m.crawl).filter(Boolean))].sort().reverse();
  const months = manifest.map((m) => m.capturedAt.slice(0, 7)).sort();
  // A version written before scopes existed was a whole-domain clone.
  const scopes = [...(prevMeta ? (prevMeta.scopes ?? [[]]) : []), o.scope];
  const uniqueScopes = [...new Map(scopes.map((p) => [scopeKey({ prefixes: p }), p] as const)).values()];
  const meta: VersionMeta = {
    layout: 1, domain, version, builtAt: o.builtAt ?? new Date().toISOString(), docs: manifest.length, words: asm.words, tokensEst: asm.tokens,
    sources: sourceCounts(manifest),
    crawls, capped: o.capped,
    previous: o.previous, carried, added, replaced, scopes: uniqueScopes,
    latestCapture: months[months.length - 1] ?? null, earliestCapture: months[0] ?? null,
  };
  // meta.json last: a reader that finds it finds every file it names.
  await st.write(`${base}/meta.json`, JSON.stringify(meta, null, 1), "application/json");
  return meta;
}

// ---------- a corpus that grows by parts (layout 2, PLAN "Step 5b") ----------

/** What a part's `part.json` says: the run's pages, as fetched. */
export interface PartMeta {
  layout: 2 | 3;
  domain: string;
  part: string;
  builtAt: string;
  /** Pages: addresses with text, each its own manifest row. */
  pages: number;
  words: number;
  shards: number;
  /** Layout 3: the texts this part stores (a text the corpus held already, or the part had already, is not stored again). */
  texts?: number;
}

/** Where a text is: its part, shard, line and gzip member (corpusLayout.ts `TextAddress`). */
export type { TextAddress } from "./corpusLayout.js";

/**
 * One run's pages as a part (`corpusLayout.ts` says where), layout 3: its text shards, its manifest,
 * then `part.json` last.
 * - **Every page keeps its row**: which of them a version holds is the choice's (`selectVersion3`),
 *   by identity alone.
 * - **A text is stored once:** a text the part has already written, or one the corpus already holds
 *   (`held`, from the previous version's id index), is not written again; the row points at it, and
 *   says which part it is in when it is not this one.
 * - **One gzip member a document:** a shard is the concatenation of one gzip member a line, so it is
 *   still one gzip stream for a whole-shard reader, and each row carries its member's byte range
 *   (`off`, `len`).
 * The URL is made canonical and the captured URL redacted as the Assembler does, before anything is
 * stored. Written again whole by a retry, under the same names, the same bytes.
 */
export async function writePart(
  st: ObjectStore,
  o: { domain: string; part: string; docs: BatchDoc[]; builtAt?: string; shardBytes?: number; held?: ReadonlyMap<string, TextAddress> }
): Promise<PartMeta> {
  const base = partBase(o.domain, o.part);
  const limit = o.shardBytes ?? SHARD_BYTES;
  const manifest: ManifestLine[] = [];
  const written = new Map<string, { shard: number; line: number; off: number; len: number; url: string; title: string }>();
  let members: Buffer[] = [];
  let lines = 0;
  let off = 0;
  let size = 0;
  let shard = 0;
  let words = 0;
  const flush = async () => {
    await st.write(`${base}/${shardName(shard)}`, Buffer.concat(members), "application/gzip");
    members = [];
    lines = 0;
    off = 0;
    size = 0;
  };
  for (const d of o.docs) {
    const id = docId(d.text);
    const url = canonicalUrl(d.url);
    words += d.words;
    const row = {
      id, url, title: d.title, capturedAt: d.capturedAt, source: d.source ?? ("cc" as const), crawl: d.crawl, words: d.words, tokensEst: tokensEst(d.text),
    };
    const tail = {
      capturedUrl: redactUrl(d.capturedUrl ?? d.url),
      // Last, so the agreed keys keep their order: which extractor read it, when one says.
      ...(d.engine ? { engine: d.engine } : {}),
      ...(d.ocr ? { ocr: d.ocr } : {}),
    };
    const elsewhere = o.held?.get(id);
    if (elsewhere) {
      const [part, sh, ln, mo, ml] = elsewhere;
      manifest.push({ ...row, shard: sh, line: ln, ...tail, ...(mo === null ? {} : { off: mo, len: ml! }), part, borrowed: true } as ManifestLine);
      continue;
    }
    const here = written.get(id);
    if (here) {
      const borrowed = here.url !== url || here.title !== d.title;
      manifest.push({ ...row, shard: here.shard, line: here.line, ...tail, off: here.off, len: here.len, ...(borrowed ? { borrowed: true } : {}) } as ManifestLine);
      continue;
    }
    const line = JSON.stringify({ id, url, title: d.title, text: d.text });
    const bytes = Buffer.byteLength(line, "utf8");
    if (size > 0 && size + bytes > limit) {
      await flush();
      shard++;
    }
    const member = gzipSync(Buffer.from(`${line}\n`, "utf8"));
    const at = { shard, line: lines, off, len: member.length, url, title: d.title };
    members.push(member);
    written.set(id, at);
    lines++;
    off += member.length;
    size += bytes;
    manifest.push({ ...row, shard: at.shard, line: at.line, ...tail, off: at.off, len: at.len } as ManifestLine);
  }
  await flush();
  await writeJsonl(st, `${base}/manifest.jsonl.gz`, manifest.map((m) => JSON.stringify(m)));
  const meta: PartMeta = { layout: 3, domain: o.domain, part: o.part, builtAt: o.builtAt ?? new Date().toISOString(), pages: manifest.length, words, shards: shard + 1, texts: written.size };
  await st.write(`${base}/part.json`, JSON.stringify(meta, null, 1), "application/json");
  return meta;
}

const month = (r: { capturedAt: string }) => r.capturedAt.slice(0, 7);
const bump = (m: Record<string, number>, k: string, by: number) => {
  const n = (m[k] ?? 0) + by;
  if (n > 0) m[k] = n;
  else delete m[k];
};

/** A layout-1 version's manifest carried into layout 2 once: its rows, their text left where it is (`@v{n}`). */
async function carryLayout1(st: ObjectStore, domain: string, version: number, chunkRows: number): Promise<VersionMeta2> {
  const meta = await readJson<VersionMeta>(st, `${versionBase(domain, version)}/meta.json`);
  const lines = await readJsonl(st, `${versionBase(domain, version)}/manifest.jsonl.gz`);
  if (!meta || !lines) throw new Error(`version ${version} of ${domain} is not whole: it cannot be built on`);
  const rows: HeldRow[] = lines.map((l, i) => {
    const m = JSON.parse(l) as ManifestLine;
    return { ...m, key: pageIdentity(m.url), seq: i, part: `@v${version}` };
  });
  const crawlCounts: Record<string, number> = {};
  const monthCounts: Record<string, number> = {};
  for (const r of rows) {
    if (r.crawl) bump(crawlCounts, r.crawl, 1);
    bump(monthCounts, month(r), 1);
  }
  const dir = `corpora/${domain}/manifest`;
  const chunks = await writeChunks(st, dir, [...rows].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)), (r) => r.key, chunkRows);
  const ids = await writeChunks(st, dir, rows.map((r) => [r.id, r.key] as [string, string]).sort((a, b) => (a[0] < b[0] ? -1 : 1)), (x) => x[0], chunkRows, "ids-");
  return { ...meta, layout: 2, scopes: meta.scopes ?? [[]], parts: [`@v${version}`], chunks, ids, nextSeq: rows.length, crawlCounts, monthCounts };
}

/** Rewrite the chunks a publish touched: each read chunk minus the removed keys, plus the inserted rows; the rest reused. */
async function rechunk<T>(st: ObjectStore, dir: string, chunks: Chunk[], read: Map<number, T[]>, removed: Set<string>, inserted: T[], keyOf: (x: T) => string, chunkRows: number, prefix = ""): Promise<Chunk[]> {
  const into = new Map<number, T[]>();
  for (const x of inserted) {
    const at = chunks.length ? chunkFor(chunks, keyOf(x)) : 0;
    const list = into.get(at);
    if (list) list.push(x);
    else into.set(at, [x]);
  }
  const out: Chunk[] = [];
  const count = Math.max(chunks.length, into.size ? 1 : 0);
  for (let i = 0; i < count; i++) {
    const adds = into.get(i) ?? [];
    const rows = read.get(i);
    if (!rows && adds.length === 0) {
      out.push(chunks[i]);
      continue;
    }
    if (!rows && i < chunks.length) throw new Error(`chunk ${chunks[i].path} was not read before it was rewritten`);
    const kept = [...(rows ?? []).filter((x) => !removed.has(keyOf(x))), ...adds].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
    // One chunk until it is twice the target, then even pieces: a chunk that gains a few rows is
    // not split into a full one and a sliver, publish after publish.
    const size = kept.length <= 2 * chunkRows ? kept.length : Math.ceil(kept.length / Math.ceil(kept.length / chunkRows));
    if (kept.length) out.push(...(await writeChunks(st, dir, kept, keyOf, Math.max(1, size), prefix)));
  }
  return out;
}

/**
 * Ids in the delta, at most, before a publish compacts it into the base chunks: about 25 runs of 2,000
 * pages. A compaction reads and rewrites the whole id index once (23 MB at 1.37 million documents).
 */
export const IDS_DELTA_MAX = 50_000;

/** A blob written under its content's name (never overwritten); returns its path. */
async function writeBlob(st: ObjectStore, dir: string, prefix: string, body: Buffer, ext = ".bin"): Promise<string> {
  const path = `${dir}/${prefix}${createHash("sha1").update(body).digest("hex").slice(0, 20)}${ext}`;
  await st.write(path, body, ext === ".bin" ? "application/octet-stream" : "application/gzip");
  return path;
}

/** Read the chunks that hold these keys, once each (those already in `out` are not read again). */
async function readChunksFor<T>(st: ObjectStore, chunks: Chunk[], keys: Iterable<string>, out = new Map<number, T[]>()): Promise<Map<number, T[]>> {
  if (!chunks.length) return out;
  for (const k of keys) {
    const i = chunkFor(chunks, k);
    if (!out.has(i)) out.set(i, await readChunk<T>(st, chunks[i]));
  }
  return out;
}

/**
 * Publish a run's part as version `previous + 1` (layout 2): the same documents, in the same order,
 * with the same counts, as publishVersion would publish from the same pages; no earlier text is read
 * or copied. The choice is `selectVersion`, over **only the held rows the part touches**: those of the
 * identities its pages have, and those holding a text one of its pages repeats. Every other held row
 * is carried unchanged in its place (it shares neither an identity nor a text with the part), so the
 * answer is the whole choice's (tested against publishVersion). Only the chunks those rows sit in are
 * read and rewritten. A layout-1 `previous` is carried in once, by its manifest. `meta.json` last.
 */
export async function publishParts(
  st: ObjectStore,
  o: {
    domain: string; previous: number | null; part: string; capped: boolean; scope: string[]; builtAt?: string; chunkRows?: number;
    /** The id delta's bound before a compaction (`IDS_DELTA_MAX`), and the Bloom filter's false-positive rate: both for tests. */
    idsDeltaMax?: number; bloomP?: number;
    /** A filter of exactly this many bits and one hash, never outgrown: dense enough in a test to say "maybe" for nearly every id. */
    bloomBits?: number;
    /** Told which ids the filter answered "maybe" for and which base chunks were read for them: for tests. */
    onIds?: (x: { maybe: string[]; chunksRead: number; compacted: boolean }) => void;
    /** The collector after the publish (`collectCorpus`): its bounds, or false to skip it; told what it did. */
    collect?: false | CollectOptions;
    onCollect?: (r: CollectReport | { failed: string }) => void;
  }
): Promise<VersionMeta3> {
  const { domain } = o;
  const chunkRows = o.chunkRows ?? CHUNK_ROWS;
  const deltaMax = o.idsDeltaMax ?? IDS_DELTA_MAX;
  const dir = `corpora/${domain}/manifest`;
  const prevRaw = o.previous ? await readMeta(st, domain, o.previous) : null;
  if (o.previous && !prevRaw) throw new Error(`version ${o.previous} of ${domain} is not whole: it cannot be built on`);
  // A version is never written over (every version is kept, PLAN "Keep every version"). The same
  // publish asked again (the same base and the same part: its first attempt wrote meta.json, and what
  // came after failed) gets the version it made; any other publish onto a taken number is refused.
  const taken = await readMeta(st, domain, (o.previous ?? 0) + 1);
  if (taken) {
    if ((taken.layout === 2 || taken.layout === 3) && (taken.previous ?? null) === (o.previous ?? null) && taken.parts[taken.parts.length - 1] === o.part) return taken as VersionMeta3;
    throw new Error(`version ${(o.previous ?? 0) + 1} of ${domain} exists already: a publish never writes over a version; build on the newest version instead`);
  }
  // The base, in layout 3: a layout-2 version's manifest carried as it is, a layout-1 version's
  // carried once (`carryLayout1`), each given layout 3's id index and held-set index (`toLayout3`).
  // Their own files are never touched.
  const prev: VersionMeta3 | null = !prevRaw
    ? null
    : prevRaw.layout === 3
      ? prevRaw
      : await toLayout3(st, domain, prevRaw.layout === 2 ? prevRaw : await carryLayout1(st, domain, o.previous!, chunkRows), chunkRows);
  const lines = await readJsonl(st, `${partBase(domain, o.part)}/manifest.jsonl.gz`);
  if (!lines || !(await readJson<PartMeta>(st, `${partBase(domain, o.part)}/part.json`))) throw new Error(`part ${o.part} of ${domain} is not whole`);
  // A page's text may be in another part (a text the corpus held when the part was written).
  const pages: HeldRow[] = lines.map((l) => {
    const m = JSON.parse(l) as ManifestLine;
    return { ...m, key: pageIdentity(m.url), seq: -1, part: m.part ?? o.part };
  });
  const chunks = prev?.chunks ?? [];
  const idChunks = prev?.ids ?? [];

  // The choice, over the held rows of the part's identities: a text no longer ties one page to another.
  const keys = new Set(pages.map((r) => r.key));
  const read = await readChunksFor<HeldRow>(st, chunks, keys);
  const subset = [...read.values()].flat().filter((r) => keys.has(r.key)).sort((a, b) => a.seq - b.seq);
  const sel = selectVersion3(subset, pages);
  const kept = new Set(sel.carried);
  const removed = subset.filter((_, i) => !kept.has(i));
  let seq = prev?.nextSeq ?? 0;

  // The texts: who holds each one the publish touches, and where it is stored. A page whose text the
  // corpus holds points at it (stored once); a new text is where its part wrote it.
  const touched = new Set([...removed.map((r) => r.id), ...sel.added.map((a) => pages[a.i].id)]);
  const found = prev ? await idEntries(st, prev, touched) : { entries: new Map<string, { addr: TextAddress; holders: number } | null>(), maybe: [] as string[], chunksRead: 0 };
  const state = new Map<string, { addr: TextAddress; holders: number } | null>();
  for (const id of touched) {
    const e = found.entries.get(id);
    state.set(id, e ? { addr: e.addr, holders: e.holders } : null);
  }
  let texts = prev?.texts ?? 0;
  let textTokensEst = prev?.textTokensEst ?? 0;
  for (const r of removed) {
    const e = state.get(r.id);
    if (!e) throw new Error(`version ${o.previous} of ${domain} holds ${r.key} with text ${r.id}, which its id index does not hold`);
    e.holders--;
    if (e.holders === 0) {
      state.set(r.id, null);
      texts--;
      textTokensEst -= r.tokensEst;
    }
  }
  const added: HeldRow[] = sel.added.map((a) => {
    const p = pages[a.i];
    const e = state.get(p.id);
    if (e) {
      e.holders++;
      const [part, shard, line, off, len] = e.addr;
      // Pointed elsewhere than the line its part wrote for it: the stored line is another address's.
      const own = part === p.part && shard === p.shard && line === p.line;
      const { off: _o, len: _l, borrowed: _b, ...rest } = p;
      void _o;
      void _l;
      void _b;
      return { ...rest, part, shard, line, ...(off === null ? {} : { off, len: len! }), ...(own && !p.borrowed ? {} : { borrowed: true as const }), seq: seq++ };
    }
    state.set(p.id, { addr: [p.part, p.shard, p.line, p.off ?? null, p.len ?? null], holders: 1 });
    texts++;
    textTokensEst += p.tokensEst;
    return { ...p, seq: seq++ };
  });
  const removedKeys = new Set(removed.map((r) => r.key));

  const newChunks = await rechunk(st, dir, chunks, read, removedKeys, added, (r) => r.key, chunkRows);

  // The id index: every touched text's holders and place, as delta operations; the base chunks are
  // rewritten only when the delta passes its bound (a compaction), or when there is no filter yet.
  const delta = new Map<string, [TextAddress | null, number]>();
  if (prev?.idDelta) {
    const dl = await readLines(st, prev.idDelta.path);
    if (!dl) throw new Error(`the id delta ${prev.idDelta.path} is missing`);
    for (const l of dl) {
      const [id, addr, holders] = JSON.parse(l) as [string, TextAddress | null, number];
      delta.set(id, [addr, holders]);
    }
  }
  for (const [id, e] of state) delta.set(id, e ? [e.addr, e.holders] : [null, 0]);
  const bloom = prev?.idBloom ? await st.read(prev.idBloom.path) : null;
  const compact = !prev?.idBloom || !bloom || delta.size > deltaMax;
  let newIds: Chunk[] = idChunks;
  let idDelta: DeltaRef | null = null;
  let idBloom: BloomRef;
  if (compact) {
    const all = new Map<string, [TextAddress, number]>();
    for (const c of idChunks) for (const [id, addr, holders] of await readChunk<[string, TextAddress, number]>(st, c)) all.set(id, [addr, holders]);
    for (const [id, [addr, holders]] of delta) {
      if (addr === null) all.delete(id);
      else all.set(id, [addr, holders]);
    }
    const rows = [...all].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([id, [addr, holders]]) => [id, addr, holders] as [string, TextAddress, number]);
    newIds = await writeChunks(st, dir, rows, (x) => x[0], chunkRows, "ids-");
    const capacity = o.bloomBits ? 1e9 : Math.max(100_000, 2 * rows.length);
    const { bits, hashes } = o.bloomBits ? { bits: o.bloomBits, hashes: 1 } : bloomSize(capacity, o.bloomP);
    const data = new Uint8Array(Math.ceil(bits / 8));
    for (const [id] of rows) bloomAdd(data, bits, hashes, id);
    idBloom = { path: await writeBlob(st, dir, "ids-bloom-", Buffer.from(data)), bits, hashes, capacity, n: rows.length };
  } else {
    const ops = [...delta].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([id, [addr, holders]]) => [id, addr, holders]);
    idDelta = { path: await writeBlob(st, dir, "ids-delta-", gzipSync(Buffer.from(`${ops.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8")), ".jsonl.gz"), ops: ops.length };
    // The filter covers the base chunks only: a text the delta holds is found in the delta, which a
    // lookup reads first. So between compactions the filter is not rewritten (it was the larger part
    // of a clustered publish's bytes at fda.gov's size: 4.9 MB of 7.3 MB).
    idBloom = prev!.idBloom!;
  }
  o.onIds?.({ maybe: found.maybe, chunksRead: found.chunksRead, compacted: compact });

  // The held-set index: only the parts whose addresses the publish removed or added are rewritten.
  const held = await rehold(st, dir, prev?.held ?? [], removed, added);

  // The counts, updated rather than recounted. `docs` counts addresses; `texts` distinct texts.
  const crawlCounts = { ...(prev?.crawlCounts ?? {}) };
  const monthCounts = { ...(prev?.monthCounts ?? {}) };
  for (const r of removed) {
    if (r.crawl) bump(crawlCounts, r.crawl, -1);
    bump(monthCounts, month(r), -1);
  }
  for (const r of added) {
    if (r.crawl) bump(crawlCounts, r.crawl, 1);
    bump(monthCounts, month(r), 1);
  }
  const sum = (rows: HeldRow[], f: (r: HeldRow) => number) => rows.reduce((s2, r) => s2 + f(r), 0);
  const docs = (prev?.docs ?? 0) - removed.length + added.length;
  if (docs === 0) throw new Error("no page yielded text");
  const months = Object.keys(monthCounts).sort();
  const scopes = [...(prev ? prev.scopes : []), o.scope];
  const version = (o.previous ?? 0) + 1;
  const meta: VersionMeta3 = {
    layout: 3, domain, version, builtAt: o.builtAt ?? new Date().toISOString(), docs,
    words: (prev?.words ?? 0) - sum(removed, (r) => r.words) + sum(added, (r) => r.words),
    tokensEst: (prev?.tokensEst ?? 0) - sum(removed, (r) => r.tokensEst) + sum(added, (r) => r.tokensEst),
    sources: sourcesAfter(prev?.sources, removed, added),
    crawls: Object.keys(crawlCounts).sort().reverse(), capped: o.capped,
    previous: o.previous, carried: (prev?.docs ?? 0) - removed.length, added: sel.added.filter((a) => !a.replaced).length, replaced: sel.added.filter((a) => a.replaced).length,
    scopes: [...new Map(scopes.map((p) => [scopeKey({ prefixes: p }), p] as const)).values()],
    latestCapture: months[months.length - 1] ?? null, earliestCapture: months[0] ?? null,
    parts: [...(prev?.parts ?? []), o.part], chunks: newChunks, ids: newIds, nextSeq: seq, crawlCounts, monthCounts, idDelta, idBloom,
    texts, textTokensEst, held,
  };
  // meta.json last: a reader that finds it finds every chunk it names.
  await st.write(`${versionBase(domain, version)}/meta.json`, JSON.stringify(meta, null, 1), "application/json");
  // Then the abandoned parts (`collectCorpus`). Bounded, and never a reason for the publish to fail:
  // what it leaves, the next publish collects.
  if (o.collect !== false) {
    try {
      // Run first, then tell: `o.onCollect?.(await …)` would skip the collector when no one listens.
      const report = await collectCorpus(st, domain, meta, o.collect ?? {});
      o.onCollect?.(report);
    } catch (e) {
      o.onCollect?.({ failed: e instanceof Error ? e.message : String(e) });
    }
  }
  return meta;
}

export interface CollectOptions {
  /** Wall time and deletions one run of the collector may spend (a publish's tail, not its body). */
  budgetMs?: number;
  maxDeletes?: number;
}

export interface CollectReport {
  /** Parts the current version names (every part ever published). */
  kept: number;
  deleted: number;
  /** Abandoned parts (no version names them, older than `PART_GRACE_MS`) whose files were deleted. */
  parts: string[];
  /** True when the budget ended it with objects still to delete (the next publish goes on). */
  more: boolean;
}

/**
 * How old a part no version names must be before its files go. A part can be complete and not yet
 * published: the corpus cloner publishes the mini's replay parts when it next looks (every 15
 * minutes), and a replay job may take days. A job's record lives 30 days (`archiveJobs` TTL), so a
 * part older than that, by its own `part.json`, can no longer be published by anyone.
 */
export const PART_GRACE_MS = 30 * 24 * 3_600_000;

export async function collectCorpus(st: ObjectStore, domain: string, current: VersionMeta2 | VersionMeta3, o: CollectOptions = {}): Promise<CollectReport> {
  const t0 = Date.now();
  const budgetMs = o.budgetMs ?? 20_000;
  const maxDeletes = o.maxDeletes ?? 2_000;
  const named = new Set(current.parts);
  const before = Date.parse(current.builtAt) - PART_GRACE_MS;
  let deleted = 0;
  let more = false;
  const out = () => Date.now() - t0 > budgetMs || deleted >= maxDeletes;
  const base = `corpora/${domain}/parts/`;
  const byPart = new Map<string, string[]>();
  for (const name of await st.list(base)) {
    const part = name.slice(base.length).split("/")[0];
    if (!part || named.has(part)) continue;
    byPart.set(part, [...(byPart.get(part) ?? []), name]);
  }
  const parts: string[] = [];
  for (const [part, names] of byPart) {
    const meta = await readJson<PartMeta>(st, `${base}${part}/part.json`);
    if (!meta || !(Date.parse(meta.builtAt) < before)) continue;
    // part.json last, as a part is written, so a part interrupted here is still seen as old next time.
    for (const name of [...names.filter((n) => !n.endsWith("/part.json")), `${base}${part}/part.json`]) {
      if (out()) {
        more = true;
        break;
      }
      await st.remove(name);
      deleted++;
    }
    if (more) break;
    parts.push(part);
  }
  return { kept: named.size, deleted, parts, more };
}

async function writeGz(path: string, lines: string[]) {
  await writeJsonl(store(), path, lines);
}

async function readGzLines(path: string): Promise<string[]> {
  const lines = await readJsonl(store(), path);
  if (!lines) throw new Error(`${path} is missing`);
  return lines;
}

// ---------- the run ----------

const domainRef = (domain: string) => db.collection("domains").doc(domain);
const runRef = (domain: string, runId: string) => domainRef(domain).collection("cloneRuns").doc(runId);

/**
 * The field paths a domain-record write names (Firestore `mergeFields`): each key in `whole` entire,
 * and every other key leaf by leaf, as `{merge: true}` would merge it. `{merge: true}` merges maps
 * key by key, so a `clone` field written for one run kept the keys an earlier run wrote that this
 * one does not (2026-11-25, thebanner.com: a default run's field kept the corpus run's engine,
 * estimate, pass and sentence; and either engine's `reasons` kept the other's). Naming `clone` whole
 * replaces it. Paths come from the payload's own keys, so no named path is absent from it (an absent
 * named path would be deleted); an undefined value names nothing.
 */
export function recordPaths(data: Record<string, unknown>, whole: readonly string[]): string[][] {
  const out: string[][] = [];
  const walk = (v: unknown, path: string[]) => {
    if (v === undefined) return;
    const map = v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype && Object.keys(v).length > 0;
    if (map && !(path.length === 1 && whole.includes(path[0]))) for (const [k, x] of Object.entries(v as Record<string, unknown>)) walk(x, [...path, k]);
    else out.push(path);
  };
  for (const [k, v] of Object.entries(data)) walk(v, [k]);
  return out;
}

/** The `set` options for a domain-record write whose `clone` field is this run's alone (`recordPaths`). */
export const cloneWrite = (data: Record<string, unknown>) => ({ mergeFields: recordPaths(data, ["clone"]).map((p) => new FieldPath(...p)) });

export function cloneField(r: RunDoc): CloneField {
  return {
    runId: r.runId,
    state: r.phase,
    requested: r.planned,
    fetched: r.fetched,
    kept: r.kept,
    failed: r.failed,
    startedAt: r.startedAt,
    updatedAt: r.updatedAt,
    cap: r.cap,
    capped: r.capped,
    // Every key always written (null when it does not apply): the record is saved with merge, which
    // would otherwise keep an earlier run's error, scope or finish time on this run's field.
    error: r.error ?? null,
    scope: r.scope?.length ? r.scope : null,
    listedAt: r.listedAt ?? null,
    finishedAt: RUNNING.has(r.phase) ? null : r.updatedAt,
    wayback: r.wayback ?? null,
    reasons: r.reasons ?? null,
  };
}

export const WORKER = "domainCloneWorker";

/**
 * One queue, one dispatch at a time, for every archive task: a clone batch, or (`kind: "list"`) a
 * batch of the archive listing (`listing.ts`). Sharing it keeps the pacer the whole of googlong's
 * rate against the archives — two queues would be two workers, each with its own pacer.
 */
export async function enqueue(domain: string, runId: string, delaySeconds = 0, kind: "clone" | "list" = "clone") {
  await getFunctions()
    .taskQueue(`locations/us-central1/functions/${WORKER}`)
    .enqueue({ domain, runId, ...(kind === "list" ? { kind } : {}) }, { dispatchDeadlineSeconds: DISPATCH_DEADLINE_S, ...(delaySeconds ? { scheduleDelaySeconds: delaySeconds } : {}) });
}

const RUNNING = new Set(["listing", "fetching", "publishing"]);

/**
 * Start a run, or resume the one that is running. A domain with a corpus gets an update: a new run
 * whose version replaces the old only when whole. `cap` is clamped to `CLONE_CAP_MAX`.
 */
export async function startClone(
  domain: string,
  o: { cap?: number; by: string; newestCrawls: string[]; scope?: Scope }
): Promise<{ runId: string; resumed: boolean; clone: CloneField } | { estimateFirst: true; engine: "corpus"; resumed: false; clone?: CloneField }> {
  const cap = Math.max(1, Math.min(CLONE_CAP_MAX, Math.floor(o.cap ?? CLONE_CAP_DEFAULT)));
  const corpusEngine = cloneEngine() === "corpus";
  const out = await db.runTransaction(async (tx) => {
    const snap = await tx.get(domainRef(domain));
    const d = snap.data() as { clone?: CloneField; corpus?: unknown } | undefined;
    if (d?.clone && RUNNING.has(d.clone.state)) {
      // Which worker resumes it is the RUN's engine: the domain's field is only a mirror of it.
      const run = (await tx.get(runRef(domain, d.clone.runId))).data() as { engine?: string } | undefined;
      return { runId: d.clone.runId, resumed: true, clone: d.clone, corpusRun: run?.engine === "corpus" };
    }
    // The corpus cloner starts only from an estimate the reader has seen (PLAN, "Step 5d"): the page
    // asks corpusCloneEstimate, then corpusCloneStart with its id. Nothing is started here, and the
    // answer says so; under the default engine this branch is never taken.
    if (corpusEngine) return { estimateFirst: true as const, engine: "corpus" as const, resumed: false as const, ...(d?.clone ? { clone: d.clone } : {}) };
    const now = Date.now();
    const runId = `${new Date(now).toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
    const run: RunDoc = {
      runId, domain, cap, phase: "listing", crawls: o.newestCrawls.slice(0, CLONE_MAX_CRAWLS), crawlCursor: 0, blockCursor: 0,
      planned: 0, capped: false, fetchCursor: 0, batchNo: 0, fetched: 0, kept: 0, failed: 0, cancel: false,
      leaseId: null, leaseUntil: 0, startedAt: now, updatedAt: now, by: o.by,
      ...(o.scope && !isWhole(o.scope) ? { scope: o.scope.prefixes } : {}),
    };
    tx.set(runRef(domain, runId), run);
    const rec = { domain, state: "cloning", clone: cloneField(run) };
    tx.set(domainRef(domain), rec, cloneWrite(rec));
    return { runId, resumed: false, clone: cloneField(run), corpusRun: false };
  });
  if ("estimateFirst" in out) return out;
  const { corpusRun, ...answer } = out;
  if (answer.resumed && corpusRun) await enqueueCorpusClone(domain, answer.runId, null);
  else await enqueue(domain, answer.runId);
  return answer;
}

/**
 * Whether a publish here asks the corpus codebase to join the clone into a large listing's cubes
 * (functions-corpus corpusCubeJoin, PLAN "Step 4c"): `CUBE_JOIN=on` in functions/.env; off when unset,
 * so a deploy changes nothing.
 */
export function cubeJoinEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CUBE_JOIN ?? "").trim().toLowerCase() === "on";
}

/**
 * Ask for the join, named for the domain and a 15-minute window as the corpus codebase names it
 * (`cubeJoinTaskId`), so the two cloners' asks coalesce. Never throws into a publish: a join not
 * asked for leaves the map's clone figures as of an older version, and the map says so.
 * `listing`: a new listing's id. Its cubes carry no clone at all until the join, and it publishes
 * once, so its ask waits for no window.
 */
export async function enqueueCubeJoin(domain: string, now = Date.now(), listing?: string): Promise<void> {
  const windowS = 15 * 60;
  const when = listing
    ? { id: `cubejoin-${domain.replace(/[^a-z0-9-]/g, "-")}-list-${listing}` }
    : { id: `cubejoin-${domain.replace(/[^a-z0-9-]/g, "-")}-${Math.floor(now / (windowS * 1000))}`, scheduleDelaySeconds: windowS - Math.floor((now / 1000) % windowS) };
  try {
    await getFunctions()
      .taskQueue("locations/us-central1/functions/corpusCubeJoin")
      .enqueue({ domain }, { ...when, dispatchDeadlineSeconds: 1_800 });
  } catch (e) {
    if ((e as { code?: string }).code !== "functions/task-already-exists") console.warn("corpusCubeJoin could not be asked for", domain, e instanceof Error ? e.message : e);
  }
}

/**
 * Which cloner a start uses (PLAN, "Step 5c"): `CLONE_ENGINE` in functions/.env, "corpus" or
 * "default"; "default" when unset. The default cloner stays as the control until both have run live.
 */
export function cloneEngine(env: Record<string, string | undefined> = process.env): "corpus" | "default" {
  return (env.CLONE_ENGINE ?? "").trim().toLowerCase() === "corpus" ? "corpus" : "default";
}

/** A corpus run's first step, in the corpus codebase's worker: it makes the run's record from `start`. */
export async function enqueueCorpusClone(domain: string, runId: string, start: { scope: string[]; by: string } | null) {
  await getFunctions()
    .taskQueue("locations/us-central1/functions/corpusCloneWorker")
    .enqueue({ domain, runId, ...(start ? { start: { selection: start.scope.length ? { scope: start.scope } : {}, by: start.by } } : {}) }, { dispatchDeadlineSeconds: 1_800 });
}

/** Ask a running run to stop. The worker sees it at its next batch and marks the run cancelled. */
export async function cancelClone(domain: string): Promise<boolean> {
  const snap = await domainRef(domain).get();
  const c = (snap.data() as { clone?: CloneField } | undefined)?.clone;
  if (!c || !RUNNING.has(c.state)) return false;
  await runRef(domain, c.runId).update({ cancel: true });
  return true;
}

/**
 * Renew a lease while its batch runs: every `HEARTBEAT_MS`, `leaseUntil` moves to `LEASE_MS` ahead,
 * in a transaction, only while the run still carries this lease (a save releases it, and a renewal
 * after that does nothing). Returns the stop.
 */
export function heartbeat(ref: FirebaseFirestore.DocumentReference, leaseId: string, everyMs = HEARTBEAT_MS): () => void {
  const timer = setInterval(() => {
    db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data() as { leaseId?: string | null } | undefined;
      if (cur?.leaseId === leaseId) tx.update(ref, { leaseUntil: Date.now() + LEASE_MS });
    }).catch((e) => console.warn("lease renewal failed", ref.path, e instanceof Error ? e.message : e));
  }, everyMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

/**
 * How long a task that Cloud Tasks sent again waits when it could not take the run's lease: until that lease
 * ends, plus a little. Null when there is nothing to wait for. A worker killed in mid-batch (fda.gov's resume,
 * 2026-12-27: out of memory) leaves its lease standing for up to `LEASE_MS`; the task comes again within a
 * minute, and answering "idle" to it ended the run without a word. Only a retry waits (`retry` > 0): a first
 * delivery that finds a live lease is a second chain, and ends as before.
 */
export function deadLeaseWait(run: { leaseUntil?: number } | undefined, running: boolean, retry: number, now = Date.now()): { waitSeconds: number } | null {
  const left = (run?.leaseUntil ?? 0) - now;
  return retry > 0 && running && left > 0 ? { waitSeconds: Math.ceil(left / 1000) + 5 } : null;
}

/** Take the run's lease for one batch; null when another worker holds it or the run is over. */
async function lease(domain: string, runId: string): Promise<{ run: RunDoc; leaseId: string } | null> {
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(runRef(domain, runId));
    if (!snap.exists) return null;
    const run = snap.data() as RunDoc;
    // A corpus run is the corpus codebase's worker's alone, whatever was enqueued here.
    if ((run as { engine?: string }).engine === "corpus") return null;
    if (!RUNNING.has(run.phase)) return null;
    if (run.leaseUntil > Date.now()) return null;
    const leaseId = randomUUID();
    tx.update(snap.ref, { leaseId, leaseUntil: Date.now() + LEASE_MS });
    return { run: { ...run, leaseId }, leaseId };
  });
}

/** Save a batch's progress under the lease, and mirror it on the domain record. False if the lease was lost. */
async function save(run: RunDoc, leaseId: string, patch: Partial<RunDoc>, domainPatch: Record<string, unknown> = {}): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    const ref = runRef(run.domain, run.runId);
    const snap = await tx.get(ref);
    const cur = snap.data() as RunDoc | undefined;
    if (!cur || cur.leaseId !== leaseId) return false;
    const next: RunDoc = { ...cur, ...patch, updatedAt: Date.now(), leaseId: null, leaseUntil: 0 };
    tx.set(ref, next);
    const rec = { clone: cloneField(next), ...domainPatch };
    tx.set(domainRef(run.domain), rec, cloneWrite(rec));
    return true;
  });
}

/**
 * One batch of a run: whatever phase it is in, for about `BATCH_MS`, then save and say whether to
 * continue. Idempotent under retry: a batch's output is written under its number before the cursor
 * moves, and the cursor only moves under the lease.
 */
export async function runBatch(domain: string, runId: string, retry = 0): Promise<"continue" | "done" | "idle" | { waitSeconds: number }> {
  const got = await lease(domain, runId);
  if (!got) {
    const held = retry > 0 ? ((await runRef(domain, runId).get()).data() as RunDoc | undefined) : undefined;
    return deadLeaseWait(held, !!held && RUNNING.has(held.phase) && (held as { engine?: string }).engine !== "corpus", retry) ?? "idle";
  }
  const { run, leaseId } = got;
  // Renewed while the batch runs: a Wayback replay's retries can outlast the lease.
  const stop = heartbeat(runRef(domain, runId), leaseId);
  try {
    return await cloneBatch(domain, runId, run, leaseId);
  } finally {
    stop();
  }
}

/** What the fetch loop does with a pair's answers: count them, end the batch at a 429 (`fetchStep`). */
export interface FetchTally {
  docs: BatchDoc[];
  fetched: number;
  failed: number;
  reasons: Record<string, number>;
  wb: { fetched: number; kept: number; failed: number };
  wbLimited: number;
  wbStopped?: string;
  /** Set when a 429 ended the batch: the wait before the next. */
  waitSeconds: number;
}

/**
 * One pair's answers, in plan order, into the tally; returns how many plan entries were used (the
 * cursor moves by that). A 429 ends the batch at that page, which is asked again after the wait
 * (an answer after it in the same pair is dropped and fetched again then). Past `WAYBACK_MAX_429`
 * 429s in a row, the page counts as failed and the run's remaining Wayback pages are not asked for.
 */
export function tallyPair(t: FetchTally, two: CloneEntry[], got: ({ doc: BatchDoc } | { reason: string } | { limited: number })[]): number {
  const fail = (reason: string) => {
    t.failed++;
    const k = reasonKey(reason);
    t.reasons[k] = (t.reasons[k] ?? 0) + 1;
  };
  let used = 0;
  for (let j = 0; j < got.length; j++) {
    const g = got[j];
    const wbEntry = isWaybackEntry(two[j]);
    if ("limited" in g) {
      t.wbLimited++;
      if (t.wbLimited <= WAYBACK_MAX_429) {
        t.waitSeconds = Math.max(1, Math.min(g.limited, 900));
        return used;
      }
      t.wbStopped = `the Wayback Machine answered 429 ${t.wbLimited} times in a row, each waited out`;
      t.fetched++;
      t.wb.fetched++;
      t.wb.failed++;
      fail("wayback not fetched: rate-limited (429)");
      used = j + 1;
      continue;
    }
    used = j + 1;
    t.fetched++;
    if (wbEntry) t.wb.fetched++;
    if ("doc" in g) {
      t.docs.push(g.doc);
      if (wbEntry) {
        t.wb.kept++;
        t.wbLimited = 0;
      }
    } else {
      fail(g.reason);
      if (wbEntry) {
        t.wb.failed++;
        if (!g.reason.startsWith("wayback not fetched")) t.wbLimited = 0;
      }
    }
  }
  return used;
}

async function cloneBatch(domain: string, runId: string, run: RunDoc, leaseId: string): Promise<"continue" | "done" | "idle" | { waitSeconds: number }> {
  const t0 = Date.now();
  const dir = runDir(domain, runId);

  if (run.cancel) {
    await save(run, leaseId, { phase: "cancelled" }, { state: (await hasCorpus(domain)) ? "cloned" : "inventoried" });
    await cleanup(dir);
    return "done";
  }

  try {
    if (run.phase === "listing") {
      const plan = new Map<string, CloneEntry>();
      if (run.crawlCursor > 0 || run.blockCursor > 0) for (const l of await readGzLines(`${dir}/plan.jsonl.gz`).catch(() => [])) {
        const e = JSON.parse(l) as CloneEntry;
        plan.set(e.key, e);
      }
      // Pages the corpus already holds are listed only when a newer capture exists, so a run spends
      // its cap on what the corpus lacks; a scope keeps the listing inside it.
      const rec = (await domainRef(domain).get()).data() as { corpus?: { version?: number }; archive?: { runId?: string; urls?: number; urlsFile?: boolean } } | undefined;
      const prevVersion = rec?.corpus?.version ?? null;
      const held = await heldCaptures(store(), domain, prevVersion);
      const scope: Scope | undefined = run.scope?.length ? { prefixes: run.scope } : undefined;
      // Common Crawl's walk fills the plan first; the Wayback tier's entries are added once it is done.
      const ccPlan = new Map([...plan].filter(([, e]) => !isWaybackEntry(e))) as Map<string, PlanEntry>;
      // Under the one Common Crawl lease both codebases share (domains.ts `withCcLease`).
      const leased = await withCcLease(db as unknown as LeaseDb, `clone:${domain}/${runId}`, () => walkListing({ domain, crawls: run.crawls, cursor: run, plan: ccPlan, cap: run.cap, budgetMs: BATCH_MS, opts: { scope, held } }));
      if ("waitSeconds" in leased) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: leased.waitSeconds };
      }
      const w = leased.ran;
      const { crawlCursor, blockCursor } = w.cursor;
      const listed = w.full || w.walked;
      const all = new Map<string, CloneEntry>(ccPlan);
      let wayback: WaybackTier | undefined;
      let capped = w.capped;
      if (listed) {
        // Then the pages the stored listing holds a Wayback capture for and Common Crawl's plan lacks, up to the same cap.
        const listing = rec?.archive?.runId ?? null;
        // A listing with more files than its URL list holds (corpusMerge writes it up to 500,000) has
        // none to plan from: the run clones from Common Crawl and says why, until the cloner plans from
        // the listing's own files (its own step, not yet built).
        const large = listing && rec?.archive?.urlsFile === false ? tooLargeNote(rec.archive.urls) : null;
        const lines = listing && !large ? await archiveLines(store(), domain, listing) : null;
        const p = lines ? planFromArchive(lines, all, run.cap, { scope, held }) : { candidates: 0, planned: 0, noCapture: 0, capped: false };
        capped = capped || p.capped;
        const t = { listing: lines ? listing : null, candidates: p.candidates, planned: p.planned, noCapture: p.noCapture };
        wayback = { ...t, fetched: 0, kept: 0, failed: 0, note: large ?? waybackPlanNote(t, p.capped) };
      }
      await writeGz(`${dir}/plan.jsonl.gz`, [...all.values()].map((e) => JSON.stringify(e)));
      const ok = await save(
        run,
        leaseId,
        listed
          ? { phase: all.size ? "fetching" : "publishing", planned: all.size, capped, crawlCursor, blockCursor, listedAt: Date.now(), ...(wayback ? { wayback } : {}) }
          : { crawlCursor, blockCursor, planned: all.size }
      );
      return ok ? "continue" : "idle";
    }
    if (run.phase === "fetching") {
      const plan = (await readGzLines(`${dir}/plan.jsonl.gz`)).map((l) => JSON.parse(l) as CloneEntry);
      const t: FetchTally = { docs: [], fetched: 0, failed: 0, reasons: {}, wb: { fetched: 0, kept: 0, failed: 0 }, wbLimited: run.wbLimited ?? 0, wbStopped: run.wbStopped, waitSeconds: 0 };
      let i = run.fetchCursor;
      // Under the one Common Crawl lease both codebases share (domains.ts `withCcLease`).
      const leased = await withCcLease(db as unknown as LeaseDb, `clone:${domain}/${runId}`, async () => {
        while (i < plan.length && Date.now() - t0 < BATCH_MS && !t.waitSeconds) {
          // Two at a time, each tier on its own pacer key (Common Crawl's data host; the Archive's replay).
          const two = plan.slice(i, i + 2);
          const stopped = t.wbStopped;
          const got2 = await Promise.all(
            two.map((e) => (isWaybackEntry(e) ? (stopped ? Promise.resolve({ reason: "wayback not fetched: the run stopped asking after repeated 429s" }) : fetchWaybackPage(e)) : fetchPage(e)))
          );
          i += tallyPair(t, two, got2);
        }
      });
      if ("waitSeconds" in leased) {
        await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0 });
        return { waitSeconds: leased.waitSeconds };
      }
      await writeGz(`${dir}/batches/${String(run.batchNo).padStart(5, "0")}.jsonl.gz`, t.docs.map((d) => JSON.stringify(d)));
      if (Object.keys(t.reasons).length) console.log("clone batch reasons", domain, runId, JSON.stringify(t.reasons));
      const merged: Record<string, number> = { ...(run.reasons ?? {}) };
      for (const [k, v] of Object.entries(t.reasons)) merged[k] = (merged[k] ?? 0) + v;
      const tier = run.wayback;
      const stoppedNow = t.wbStopped && !run.wbStopped ? `${t.wbStopped}; the run's remaining Wayback pages were not fetched` : null;
      const ok = await save(run, leaseId, {
        fetchCursor: i,
        batchNo: run.batchNo + 1,
        fetched: run.fetched + t.fetched,
        kept: run.kept + t.docs.length,
        failed: run.failed + t.failed,
        reasons: merged,
        wbLimited: t.wbLimited,
        ...(t.wbStopped ? { wbStopped: t.wbStopped } : {}),
        ...(tier
          ? {
              wayback: {
                ...tier, fetched: tier.fetched + t.wb.fetched, kept: tier.kept + t.wb.kept, failed: tier.failed + t.wb.failed,
                note: stoppedNow ? [tier.note, stoppedNow].filter(Boolean).join("; ") : tier.note,
              },
            }
          : {}),
        ...(i >= plan.length ? { phase: "publishing" } : {}),
      });
      if (!ok) return "idle";
      return t.waitSeconds > 0 ? { waitSeconds: t.waitSeconds } : "continue";
    }

    if (run.phase === "publishing") {
      const docs: BatchDoc[] = [];
      for (let b = 0; b < run.batchNo; b++) for (const l of await readGzLines(`${dir}/batches/${String(b).padStart(5, "0")}.jsonl.gz`)) docs.push(JSON.parse(l) as BatchDoc);
      const prev = (await domainRef(domain).get()).data() as { corpus?: { version?: number } } | undefined;
      const previous = prev?.corpus?.version ?? null;
      if (docs.length === 0) {
        // Nothing new: with a corpus, it is already as new as the archive has; without one, a failure.
        if (previous) await save(run, leaseId, { phase: "done" }, { state: "cloned" });
        else await save(run, leaseId, { phase: "failed", error: "no page yielded text" }, { state: "inventoried" });
        await cleanup(dir);
        return "done";
      }
      // Version n+1 holds everything n held plus this run's pages, as publishVersion would choose them;
      // the run's pages are written once, as its part, and nothing earlier is copied (layout 2,
      // PLAN "Step 5b"). meta.json is its last file.
      // A text the corpus already holds is pointed at, not stored again (layout 3).
      const held = await heldTexts(store(), domain, previous, docs.map((d) => docId(d.text)));
      await writePart(store(), { domain, part: runId, docs, held });
      const meta = await publishParts(store(), { domain, previous, part: runId, capped: run.capped, scope: run.scope ?? [] });
      const { version, builtAt, docs: count, words, tokensEst: tokens } = meta;
      const base = `corpora/${domain}/v${version}`;
      const corpus = {
        version, docs: count, words, tokensEst: tokens, builtAt, path: `gs://${CORPUS_BUCKET}/${base}/`,
        latestCapture: meta.latestCapture, previous: meta.previous, added: meta.added, replaced: meta.replaced, scopes: meta.scopes.map((p) => (p.length ? p.join(" ") : "/")),
      };
      const ok = await save(run, leaseId, { phase: "done" }, { state: "cloned", corpus });
      if (ok && cubeJoinEnabled()) await enqueueCubeJoin(domain);
      await cleanup(dir);
      return ok ? "done" : "idle";
    }
    return "idle";
  } catch (err) {
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 300);
    // The CDN refusing this client is a stop, not a retry: the run fails and says why.
    if (err instanceof ArchiveError && err.status === 403) {
      await save(run, leaseId, { phase: "failed", error: message }, { state: (await hasCorpus(domain)) ? "cloned" : "inventoried" });
      return "done";
    }
    // Anything else: release the lease and let the task's retry resume from the saved cursor.
    await runRef(domain, runId).update({ leaseId: null, leaseUntil: 0, error: message });
    throw err;
  }
}

async function hasCorpus(domain: string): Promise<boolean> {
  return !!((await domainRef(domain).get()).data() as { corpus?: unknown } | undefined)?.corpus;
}

async function cleanup(dir: string) {
  await bucket()
    .deleteFiles({ prefix: `${dir}/` })
    .catch((e) => console.warn("clone cleanup failed", dir, e instanceof Error ? e.message : e));
}

/** Mark a run failed after its retries ran out (the task queue gave up). */
export async function failRun(domain: string, runId: string, message: string) {
  const snap = await runRef(domain, runId).get();
  const run = snap.data() as RunDoc | undefined;
  if (!run || !RUNNING.has(run.phase)) return;
  const next: RunDoc = { ...run, phase: "failed", error: message.slice(0, 300), updatedAt: Date.now() };
  await runRef(domain, runId).set(next);
  const rec = { clone: cloneField(next), state: (await hasCorpus(domain)) ? "cloned" : "inventoried" };
  await domainRef(domain).set(rec, cloneWrite(rec));
  await cleanup(runDir(domain, runId));
}

export { FieldValue };
