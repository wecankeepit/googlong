/**
 * The corpus cloner's run, one step at a time (PLAN, "Step 5c", items 1b, 2, 4 and 6).
 *
 * A step is one task-queue invocation. It does a bounded amount of work and says when to be called
 * again. Everything it needs from the world is passed in (`RunDeps`), so the same step runs in the
 * corpus worker and in tests against fakes.
 *
 * **Phases** (the default cloner's names, so the page's `clone` field reads the same):
 * - `listing`: the plan. A run started with an estimate's id fetches that plan; one started without
 *   plans now. A verdict of `refuse` ends the run with its sentence, and `ask` without `confirm` too.
 *   The Wayback items become replay jobs for the mini.
 * - `fetching`: Common Crawl, in passes. Pass 1 is the plan. A record refused (a 503, or no answer)
 *   goes to the pass's refused list; any other failure is the page's own and final. A later pass asks
 *   the refused again after `passWait(pass)`. The run stops passing when a pass leaves none refused,
 *   after `MAX_PASSES`, or when a pass after the third serves under `MIN_RELENT` of those it asked.
 *   **Then the OCR stage** (still `fetching` to the page; `ocr.pass` > 0), when the run has `ocr`: the
 *   PDFs the reader gave up on (no text layer, or one pdf.js could not open), queued as they failed,
 *   go to the OCR function in AWS (ocr.ts), `OCR_CONCURRENCY` at once under the same lease. Each one
 *   read moves from failed to kept; one Lambda would not take is asked again, for `OCR_MAX_PASSES`.
 * - **Item texts first** (still `fetching`; `item` on the run), when the plan has any: documents an
 *   estimate's overlay moved to Internet Archive items' own text files (item.ts), read in the cloud one
 *   at a time. A refusal (429, 5xx, no answer) waits `itemWait(tries)` and asks the same file again, at
 *   most `ITEM_MAX_TRIES` times, then counts it failed; any other answer is the file's own and final.
 * - `publishing`: what is left in batches becomes a part; the mini's done replay jobs are published
 *   as they arrive, each its own part. The run waits here (`WAYBACK_POLL_S`) until every job is
 *   finished, then is `done`.
 * - **Cancelled** at any step: what it fetched is published as its last part, so it leaves a version
 *   that verifies; its replay jobs are cancelled.
 *
 * **Parts:** batches are written as they are fetched (`runs/{domain}/{runId}/batches/`); a part is
 * made every `PART_DOCS` documents and at the end, published on the run's current version. The run is
 * the domain's only writer of versions: one selection at a time a domain.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import type { ObjectStore } from "../vendor/objectStore.js";
import type { BatchDoc } from "../vendor/clone-parts.js";
import type { PlanEntry, WarcRecord } from "../vendor/extract.js";
import { canonicalUrl, redactUrl } from "../vendor/pageIdentity.js";
import { docFromCcRecord, CLOUD_LIMITS, type ExtractLimits, type Skip } from "./extract.js";
import type { CcItem, Estimate, ItemText, Plan, Selection, WbItem } from "./plan.js";
import { docFromOcr, OCR_CONCURRENCY, OCR_MAX_PASSES, wantsOcr, type OcrAnswer, type OcrItem } from "./ocr.js";
import { lossReport, renderLossReport, type LossItem } from "./losses.js";
import { docFromItem, ITEM_GAP_MS, type ItemAnswer } from "./item.js";

export const PART_DOCS = 10_000;
export const MAX_PASSES = 6;
/** A pass after the third that serves under this share of the records it asked again ends the passes. */
export const MIN_RELENT = 0.1;
/** The wait before pass n (n ≥ 2): 2 minutes times its number. */
export const passWait = (pass: number) => 120 * pass;
/** How often a run waiting on the mini's replay jobs looks again. */
export const WAYBACK_POLL_S = 15 * 60;
/** Asks of one item file archive.org refused before it is counted failed, and the wait before ask n+1 (1, 2, 4, 8, 16 minutes). */
export const ITEM_MAX_TRIES = 6;
export const itemWait = (tries: number) => 60 * 2 ** Math.max(0, tries - 1);

export interface CorpusRun {
  runId: string;
  domain: string;
  engine: "corpus";
  phase: "listing" | "fetching" | "publishing" | "done" | "failed" | "cancelled";
  selection: Selection;
  estimateId: string | null;
  confirm: boolean;
  cancel: boolean;
  /** The corpus version the next part is published on; null before the domain has one. */
  version: number | null;
  planned: number;
  fetched: number;
  kept: number;
  failed: number;
  /** Failures by reason (the page's own: status, not text, too few words, truncated...). */
  reasons: Record<string, number>;
  pass: number;
  /** Items in the current pass, and the next to ask. */
  passSize: number;
  fetchCursor: number;
  /** Refused in each pass so far, and served of those asked again. */
  refusedByPass: number[];
  servedByPass: number[];
  /** Refusals by sentence over the whole run (at most 20 sentences; the rest count under "other"). */
  refusedWhy?: Record<string, number>;
  /** Set when the passes end with records still refused: Common Crawl would not serve them. */
  unserved: number;
  /**
   * Scanned PDFs through OCR (absent on runs before it): queued while fetching (pass 0), then read in
   * passes. `read` moved from failed to kept; `failed` stayed failed (OCR found no text, or the record was
   * cut); `unserved` the function never took.
   */
  ocr?: OcrState;
  /**
   * Documents read from Internet Archive items' text files (absent when the plan has none): the plan's
   * `items`, in order. `tries` counts refusals of the file at `cursor`; `read` kept, `failed` the files'
   * own answers or too few words, `unserved` what no reader took (a deployment without one).
   */
  item?: ItemState;
  batchNo: number;
  /** The first batch not yet in a part, and the documents waiting in batches. */
  partFrom: number;
  pendingDocs: number;
  partNo: number;
  /** Replay jobs for the mini: made, and the parts of finished ones already published. */
  wayback: { planned: number; jobs: number; publishedParts: string[]; docs: number; failed: number; states?: JobStates | null };
  error?: string;
  startedAt: number;
  updatedAt: number;
  by: string;
}

export interface ItemState {
  planned: number;
  cursor: number;
  tries: number;
  read: number;
  failed: number;
  unserved: number;
  done: boolean;
}

export interface OcrState {
  queued: number;
  pass: number;
  passSize: number;
  cursor: number;
  read: number;
  failed: number;
  refusedByPass: number[];
  unserved: number;
}

export type FetchAnswer = { rec: WarcRecord } | { refused: string } | { failed: string };

/** The mini's replay jobs as the page shows them: none a bare spinner. */
export interface JobStates {
  queued: number;
  claimed: number;
  /** Waiting out an hour's stop: a 429 from the home address. */
  waiting: number;
  /** Waiting out an hour's stop because the Archive could not be reached from home. */
  unreachable: number;
  /** The earliest time a waiting job may be claimed again (ms), or null. */
  waitingUntil: number | null;
  done: number;
  failed: number;
}

export interface JobsStatus {
  /** Finished jobs' parts, ready to publish (in order), with their documents and failures. */
  done: { part: string; docs: number; failed: number }[];
  /** Jobs not finished yet. */
  open: number;
}

export interface RunDeps {
  store: ObjectStore;
  /** Ask Common Crawl for one record: refused for a 503 or no answer, failed for any other status. */
  fetch(item: CcItem): Promise<FetchAnswer>;
  /** Run `fn` holding the Common Crawl lease (domains.ts `withCcLease`), or be told to wait. */
  lease<T>(fn: () => Promise<T>): Promise<{ ran: T } | { waitSeconds: number; why: string }>;
  /** Plan the selection now (estimate.ts), for a run started without an estimate. */
  estimate(sel: Selection): Promise<({ id: string } & Plan) | { refused: string }>;
  /** A written plan, by id. */
  readPlan(id: string): Promise<Plan | null>;
  /** Publish a part on `previous`; returns the new version. */
  publish(part: string, docs: BatchDoc[] | null, previous: number | null): Promise<number>;
  jobs: {
    create(items: WbItem[]): Promise<number>;
    status(): Promise<JobsStatus>;
    /** The jobs' states for the page; optional (a store that cannot say leaves them out). */
    states?(): Promise<JobStates>;
    cancel(): Promise<void>;
  };
  now(): number;
  /** Stop asking for records after this long in one step. */
  budgetMs: number;
  limits?: ExtractLimits;
  /** Read one scanned PDF by OCR (ocr.ts); absent, the reader's failures stay failures. */
  ocr?(q: OcrItem): Promise<OcrAnswer>;
  /** Read one Internet Archive item's text file (item.ts); absent, a plan's item texts are left unserved. */
  fetchItem?(x: ItemText): Promise<ItemAnswer>;
  /** Wait between two item requests (a timer in the cloud; tests pass one that only counts). */
  sleep?(ms: number): Promise<void>;
}

export type StepResult = { again: number } | { finished: CorpusRun["phase"] };

const batchPath = (r: CorpusRun, n: number) => `runs/${r.domain}/${r.runId}/batches/${String(n).padStart(5, "0")}.jsonl.gz`;
const refusedPath = (r: CorpusRun, pass: number, n: number) => `runs/${r.domain}/${r.runId}/refused/${pass}/${String(n).padStart(5, "0")}.jsonl.gz`;
/** PDFs for OCR: `ocr/0/` queued while fetching (named by the fetch pass), `ocr/{n}/` those Lambda would not take in OCR pass n. */
const ocrPath = (r: CorpusRun, pass: number, name: string) => `runs/${r.domain}/${r.runId}/ocr/${pass}/${name}.jsonl.gz`;
const pad = (n: number) => String(n).padStart(6, "0");
/** Each record served and not kept, with why (PLAN, "The loss report"); `found/` the keys OCR read after all. */
const lostPath = (r: CorpusRun, name: string) => `runs/${r.domain}/${r.runId}/lost/${name}.jsonl.gz`;
const foundPath = (r: CorpusRun, name: string) => `runs/${r.domain}/${r.runId}/found/${name}.jsonl.gz`;
/** The run's loss report, written as it ends: JSON for a page, text for a person. */
export const lossReportPath = (domain: string, runId: string, ext: "json" | "txt") => `runs/${domain}/${runId}/losses.${ext}`;

/** A refusal's sentence counted on the run (at most 20 sentences; the rest under "other"). */
function countWhy(r: CorpusRun, sentence: string) {
  const why = (r.refusedWhy ??= {});
  if (!(sentence in why) && Object.keys(why).length >= 20) why.other = (why.other ?? 0) + 1;
  else why[sentence] = (why[sentence] ?? 0) + 1;
}

async function readGz<T>(st: ObjectStore, path: string): Promise<T[]> {
  const b = await st.read(path);
  if (!b) return [];
  const s = gunzipSync(b).toString("utf8");
  return s ? s.split("\n").map((l) => JSON.parse(l) as T) : [];
}
const writeGz = (st: ObjectStore, path: string, xs: unknown[]) => st.write(path, gzipSync(xs.map((x) => JSON.stringify(x)).join("\n")), "application/gzip");

/** The record's own URL and time, as the default cloner plans them from the CDX: the canonical URL, the captured one when it differs. */
export function entryOf(item: CcItem, rec: WarcRecord): PlanEntry {
  const target = rec.warc["warc-target-uri"] ?? "";
  const url = canonicalUrl(target);
  const captured = redactUrl(target);
  const ts = (rec.warc["warc-date"] ?? "").replace(/\D/g, "").slice(0, 14);
  return { key: item.key, url, ...(captured !== url ? { capturedUrl: captured } : {}), ts, crawl: item.crawl, file: item.file, offset: item.offset, length: item.length };
}

/** The items of the current pass: the plan, or the last pass's refused. */
async function passItems(d: RunDeps, r: CorpusRun): Promise<CcItem[]> {
  if (r.pass === 1) return (await d.readPlan(r.estimateId!))?.cc ?? [];
  const out: CcItem[] = [];
  for (const k of await d.store.list(`runs/${r.domain}/${r.runId}/refused/${r.pass - 1}/`)) out.push(...(await readGz<CcItem>(d.store, k)));
  return out;
}

async function publishPending(d: RunDeps, r: CorpusRun): Promise<void> {
  if (r.partFrom >= r.batchNo) return;
  const docs: BatchDoc[] = [];
  for (let b = r.partFrom; b < r.batchNo; b++) docs.push(...(await readGz<BatchDoc>(d.store, batchPath(r, b))));
  if (docs.length) {
    r.version = await d.publish(`${r.runId}-${String(r.partNo).padStart(3, "0")}`, docs, r.version);
    r.partNo++;
  }
  r.partFrom = r.batchNo;
  r.pendingDocs = 0;
}

const fail = (r: CorpusRun, why: string): StepResult => {
  r.phase = "failed";
  r.error = why;
  return { finished: "failed" };
};

/** One step of a run. Mutates `r`; the caller saves it, and calls again after `again` seconds. */
export async function step(d: RunDeps, r: CorpusRun): Promise<StepResult> {
  const t0 = d.now();
  r.updatedAt = t0;
  if (r.cancel && (r.phase === "listing" || r.phase === "fetching" || r.phase === "publishing")) {
    await publishPending(d, r);
    await d.jobs.cancel();
    r.phase = "cancelled";
    return { finished: "cancelled" };
  }

  if (r.phase === "listing") {
    let plan: Plan | null;
    if (r.estimateId) {
      plan = await d.readPlan(r.estimateId);
      if (!plan) return fail(r, `the estimate ${r.estimateId} is not there to run: ask for a new one`);
    } else {
      const e = await d.estimate(r.selection);
      if ("refused" in e) return fail(r, e.refused);
      r.estimateId = e.id;
      plan = e;
    }
    if (plan.estimate.mode === "index-walk") return fail(r, `${plan.estimate.sentence}: that walk is the default cloner's; start this selection with it`);
    if (plan.estimate.verdict === "refuse") return fail(r, plan.estimate.sentence);
    if (plan.estimate.verdict === "ask" && !r.confirm) return fail(r, `${plan.estimate.sentence} (estimate ${r.estimateId})`);
    const items = plan.items?.length ?? 0;
    r.planned = plan.cc.length + plan.wb.length + items;
    if (items) r.item = { planned: items, cursor: 0, tries: 0, read: 0, failed: 0, unserved: 0, done: false };
    r.wayback.planned = plan.wb.length;
    r.wayback.jobs = plan.wb.length ? await d.jobs.create(plan.wb) : 0;
    r.phase = "fetching";
    r.pass = 1;
    r.passSize = plan.cc.length;
    r.fetchCursor = 0;
    return { again: 0 };
  }

  if (r.phase === "fetching") {
    if (r.wayback.jobs && d.jobs.states) r.wayback.states = await d.jobs.states();
    if (r.ocr && r.ocr.pass > 0) return ocrStep(d, r, t0);
    if (r.item && !r.item.done) return itemStep(d, r, t0);
    const items = await passItems(d, r);
    const docs: BatchDoc[] = [];
    const refused: CcItem[] = [];
    const toOcr: OcrItem[] = [];
    const lost: LossItem[] = [];
    let served = 0;
    const got = await d.lease(async () => {
      while (r.fetchCursor < items.length && d.now() - t0 < d.budgetMs) {
        const item = items[r.fetchCursor++];
        const a = await d.fetch(item);
        if ("refused" in a) {
          refused.push(item);
          countWhy(r, a.refused);
          if (refused.length === 1) console.warn(`clone ${r.domain} ${r.runId}: refused: ${a.refused}`);
          continue;
        }
        served++;
        r.fetched++;
        if ("failed" in a) {
          r.failed++;
          r.reasons[a.failed] = (r.reasons[a.failed] ?? 0) + 1;
          lost.push({ key: item.key, reason: a.failed });
          continue;
        }
        // One record's extraction may throw (2026-12-06: an HTML body with no element at all, empty or
        // bare text, made linkedom's `document.body` throw); that record fails, the run goes on. Before
        // this, the throw failed the step, and every retry of the task met the same record (chunk A
        // stood still for a day at 74,243 records: PLAN).
        let out: { doc: BatchDoc } | Skip;
        try {
          out = await docFromCcRecord(entryOf(item, a.rec), a.rec, d.limits ?? CLOUD_LIMITS);
        } catch (e) {
          out = { kind: "not-text", reason: `the text extractor failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}` };
        }
        if ("doc" in out) {
          docs.push(out.doc);
          r.kept++;
        } else {
          r.failed++;
          r.reasons[out.reason] = (r.reasons[out.reason] ?? 0) + 1;
          lost.push({ key: item.key, reason: out.reason });
          if (d.ocr && wantsOcr(out)) toOcr.push({ item, entry: entryOf(item, a.rec), reason: out.reason });
        }
      }
    });
    if ("waitSeconds" in got) return { again: got.waitSeconds };
    if (docs.length) {
      await writeGz(d.store, batchPath(r, r.batchNo), docs);
      r.batchNo++;
      r.pendingDocs += docs.length;
    }
    if (refused.length) await writeGz(d.store, refusedPath(r, r.pass, r.batchNo + r.fetchCursor), refused);
    if (lost.length) await writeGz(d.store, lostPath(r, `${r.pass}-${pad(r.fetchCursor)}`), lost);
    if (toOcr.length) {
      await writeGz(d.store, ocrPath(r, 0, `${r.pass}-${pad(r.fetchCursor)}`), toOcr);
      (r.ocr ??= { queued: 0, pass: 0, passSize: 0, cursor: 0, read: 0, failed: 0, refusedByPass: [], unserved: 0 }).queued += toOcr.length;
    }
    r.refusedByPass[r.pass - 1] = (r.refusedByPass[r.pass - 1] ?? 0) + refused.length;
    r.servedByPass[r.pass - 1] = (r.servedByPass[r.pass - 1] ?? 0) + served;
    if (r.pendingDocs >= PART_DOCS) await publishPending(d, r);
    if (r.fetchCursor < items.length) return { again: 0 };
    // The pass is over.
    const left = r.refusedByPass[r.pass - 1] ?? 0;
    const relented = r.pass === 1 ? 1 : (r.servedByPass[r.pass - 1] ?? 0) / Math.max(1, r.passSize);
    if (left === 0 || r.pass >= MAX_PASSES || (r.pass > 3 && relented < MIN_RELENT)) {
      r.unserved = left;
      if (d.ocr && r.ocr?.queued) {
        r.ocr.pass = 1;
        r.ocr.passSize = r.ocr.queued;
        r.ocr.cursor = 0;
        return { again: 0 };
      }
      r.phase = "publishing";
      return { again: 0 };
    }
    r.pass++;
    r.passSize = left;
    r.fetchCursor = 0;
    return { again: passWait(r.pass) };
  }

  if (r.phase === "publishing") {
    await publishPending(d, r);
    const s = r.wayback.jobs ? await d.jobs.status() : { done: [], open: 0 };
    if (r.wayback.jobs && d.jobs.states) r.wayback.states = await d.jobs.states();
    for (const j of s.done) {
      if (r.wayback.publishedParts.includes(j.part)) continue;
      if (j.docs) r.version = await d.publish(j.part, null, r.version);
      r.wayback.publishedParts.push(j.part);
      r.wayback.docs += j.docs;
      r.wayback.failed += j.failed;
      r.kept += j.docs;
      r.failed += j.failed;
    }
    if (s.open > 0) return { again: WAYBACK_POLL_S };
    await writeLosses(d, r);
    r.phase = "done";
    return { finished: "done" };
  }
  return { finished: r.phase };
}

/** One step of the item stage: the plan's item texts from `cursor`, one at a time, up to the budget. */
async function itemStep(d: RunDeps, r: CorpusRun, t0: number): Promise<StepResult> {
  const s = r.item!;
  const all = (await d.readPlan(r.estimateId!))?.items ?? [];
  const docs: BatchDoc[] = [];
  const lost: LossItem[] = [];
  const at = s.cursor;
  const finish = (): StepResult => {
    s.done = true;
    return { again: 0 };
  };
  let again: number | null = null;
  if (!d.fetchItem) {
    for (const x of all.slice(s.cursor)) lost.push({ key: x.key, reason: "no reader for Internet Archive items in this deployment" });
    s.unserved = all.length - s.cursor;
    s.cursor = all.length;
  } else {
    let first = true;
    while (s.cursor < all.length && d.now() - t0 < d.budgetMs) {
      if (!first) await (d.sleep ?? ((ms) => new Promise((ok) => setTimeout(ok, ms))))(ITEM_GAP_MS);
      first = false;
      const x = all[s.cursor];
      const a = await d.fetchItem(x);
      if ("refused" in a) {
        countWhy(r, a.refused);
        s.tries++;
        if (s.tries < ITEM_MAX_TRIES) {
          again = itemWait(s.tries);
          break;
        }
        // Asked ITEM_MAX_TRIES times and refused each: counted failed under its last refusal.
        lost.push({ key: x.key, reason: `archive.org would not serve the item's file: ${a.refused}` });
        r.failed++;
        s.failed++;
        r.reasons[`archive.org would not serve the item's file`] = (r.reasons[`archive.org would not serve the item's file`] ?? 0) + 1;
      } else {
        const got = "failed" in a ? a : docFromItem(x, a.text);
        r.fetched++;
        if ("doc" in got) {
          docs.push(got.doc);
          r.kept++;
          s.read++;
        } else {
          r.failed++;
          s.failed++;
          r.reasons[got.failed] = (r.reasons[got.failed] ?? 0) + 1;
          lost.push({ key: x.key, reason: got.failed });
        }
      }
      s.tries = 0;
      s.cursor++;
    }
  }
  if (docs.length) {
    await writeGz(d.store, batchPath(r, r.batchNo), docs);
    r.batchNo++;
    r.pendingDocs += docs.length;
  }
  if (lost.length) await writeGz(d.store, lostPath(r, `item-${pad(at)}`), lost);
  if (r.pendingDocs >= PART_DOCS) await publishPending(d, r);
  if (again !== null) return { again };
  if (s.cursor < all.length) return { again: 0 };
  return finish();
}

/** One step of the OCR stage: up to the budget, `OCR_CONCURRENCY` PDFs at a time (the next starts as one ends, so a long scan holds up no other), holding the lease. */
async function ocrStep(d: RunDeps, r: CorpusRun, t0: number): Promise<StepResult> {
  const o = r.ocr!;
  const keys = (await d.store.list(`runs/${r.domain}/${r.runId}/ocr/${o.pass - 1}/`)).sort();
  const items: OcrItem[] = [];
  for (const k of keys) items.push(...(await readGz<OcrItem>(d.store, k)));
  if (!d.ocr) {
    // Turned off part-way: what is left stays failed under its reason.
    o.unserved = items.length - o.cursor;
    r.phase = "publishing";
    return { again: 0 };
  }
  const ocr = d.ocr;
  const docs: BatchDoc[] = [];
  const refused: OcrItem[] = [];
  const found: string[] = [];
  const at = o.cursor;
  const got = await d.lease(async () => {
    const one = async () => {
      while (o.cursor < items.length && d.now() - t0 < d.budgetMs) {
        const q = items[o.cursor++];
        const a = await ocr(q);
        if ("refused" in a) {
          refused.push(q);
          countWhy(r, a.refused);
        } else if ("failed" in a) {
          o.failed++;
        } else {
          docs.push(docFromOcr(q, a));
          found.push(q.item.key);
          o.read++;
          r.kept++;
          r.failed--;
          const left = (r.reasons[q.reason] ?? 1) - 1;
          if (left > 0) r.reasons[q.reason] = left;
          else delete r.reasons[q.reason];
        }
      }
    };
    // Every PDF taken is answered before the step is saved, so the cursor stands for work done.
    await Promise.all(Array.from({ length: OCR_CONCURRENCY }, one));
  });
  if ("waitSeconds" in got) return { again: got.waitSeconds };
  if (docs.length) {
    await writeGz(d.store, batchPath(r, r.batchNo), docs);
    r.batchNo++;
    r.pendingDocs += docs.length;
  }
  if (refused.length) await writeGz(d.store, ocrPath(r, o.pass, pad(at)), refused);
  if (found.length) await writeGz(d.store, foundPath(r, `${o.pass}-${pad(at)}`), found);
  o.refusedByPass[o.pass - 1] = (o.refusedByPass[o.pass - 1] ?? 0) + refused.length;
  if (r.pendingDocs >= PART_DOCS) await publishPending(d, r);
  if (o.cursor < items.length) return { again: 0 };
  const left = o.refusedByPass[o.pass - 1] ?? 0;
  if (left === 0 || o.pass >= OCR_MAX_PASSES) {
    o.unserved = left;
    r.phase = "publishing";
    return { again: 0 };
  }
  o.pass++;
  o.passSize = left;
  o.cursor = 0;
  return { again: passWait(o.pass) };
}

/**
 * The run's loss report (losses.ts), written once its last part is published. What it counts as lost:
 * every record served and not kept (`lost/`), less those OCR read after all (`found/`); every record
 * Common Crawl would not serve by the last pass (`refused/`); and every Wayback capture none of the
 * published replay parts holds, matched by its address or its publisher's (the mini's jobs keep only counts
 * by reason, so these carry one sentence). A failure here is logged and never fails the run.
 */
async function writeLosses(d: RunDeps, r: CorpusRun): Promise<void> {
  try {
    const plan = r.estimateId ? await d.readPlan(r.estimateId) : null;
    if (!plan) return;
    const items = async <T>(prefix: string) => {
      const out: T[] = [];
      for (const k of (await d.store.list(prefix)).sort()) out.push(...(await readGz<T>(d.store, k)));
      return out;
    };
    const base = `runs/${r.domain}/${r.runId}`;
    const found = new Set(await items<string>(`${base}/found/`));
    const lost: LossItem[] = (await items<LossItem>(`${base}/lost/`)).filter((x) => !found.has(x.key));
    if (r.unserved) for (const x of await items<CcItem>(`${base}/refused/${r.pass}/`)) lost.push({ key: x.key, reason: "Common Crawl would not serve the record" });
    if (plan.wb.length) {
      const kept = new Set<string>();
      for (const part of r.wayback.publishedParts) {
        if (part.includes(":")) continue;
        const b = await d.store.read(`corpora/${r.domain}/parts/${part}/manifest.jsonl.gz`);
        if (!b) continue;
        for (const l of gunzipSync(b).toString("utf8").split("\n")) if (l) kept.add((JSON.parse(l) as { url: string }).url);
      }
      for (const x of plan.wb)
        if (![x.url, ...(x.primary ?? [])].some((u) => kept.has(u))) lost.push({ key: x.key, reason: "not kept by the Archive replay (its jobs keep only counts by reason)" });
    }
    const report = lossReport([...plan.cc.map((x) => x.key), ...plan.wb.map((x) => x.key), ...(plan.items ?? []).map((x) => x.key)], lost);
    await d.store.write(lossReportPath(r.domain, r.runId, "json"), JSON.stringify(report, null, 1), "application/json");
    await d.store.write(lossReportPath(r.domain, r.runId, "txt"), renderLossReport(report, `${r.domain} run ${r.runId}`), "text/plain; charset=utf-8");
  } catch (e) {
    console.warn(`clone ${r.domain} ${r.runId}: the loss report was not written: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** A new run's record. */
export function newRun(o: { runId: string; domain: string; selection: Selection; estimateId?: string | null; confirm?: boolean; version: number | null; by: string; now: number }): CorpusRun {
  return {
    runId: o.runId, domain: o.domain, engine: "corpus", phase: "listing", selection: o.selection, estimateId: o.estimateId ?? null, confirm: !!o.confirm,
    cancel: false, version: o.version, planned: 0, fetched: 0, kept: 0, failed: 0, reasons: {}, pass: 0, passSize: 0, fetchCursor: 0,
    refusedByPass: [], servedByPass: [], unserved: 0, batchNo: 0, partFrom: 0, pendingDocs: 0, partNo: 0,
    wayback: { planned: 0, jobs: 0, publishedParts: [], docs: 0, failed: 0 }, startedAt: o.now, updatedAt: o.now, by: o.by,
  };
}

/** The run's last word, as a sentence: kept, failed for their own reasons, and what Common Crawl would not serve. */
export function sentenceOf(r: CorpusRun): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const parts = [`${n(r.kept)} of ${n(r.planned)} documents kept`, `${n(r.failed)} failed for their own reasons`];
  if (r.unserved) parts.push(`Common Crawl would not serve ${n(r.unserved)} records after ${r.pass} passes`);
  if (r.ocr?.read) parts.push(`${n(r.ocr.read)} scanned PDFs read by OCR`);
  if (r.ocr?.unserved) parts.push(`the OCR function would not take ${n(r.ocr.unserved)} PDFs`);
  if (r.item?.read) parts.push(`${n(r.item.read)} read from Internet Archive items' text files`);
  if (r.item?.unserved) parts.push(`${n(r.item.unserved)} Internet Archive item texts left unread (no reader here)`);
  if (r.item && !r.item.done) parts.push(`${n(r.item.planned - r.item.cursor)} Internet Archive item texts still to read`);
  const waiting = r.wayback.planned - r.wayback.docs - r.wayback.failed;
  if (r.wayback.planned && waiting > 0) parts.push(`${n(waiting)} Wayback pages wait for the mini`);
  return parts.join("; ");
}
