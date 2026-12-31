import { onCall, HttpsError } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { requireAllowed } from "../vendor/allow.js";
import { ArchiveError, archiveGet, withCcLease, type LeaseDb } from "../vendor/domains.js";
import { parseWarc } from "../vendor/extract.js";
import { heldTexts, writePart, publishParts } from "../vendor/publish.js";
import { docId, type BatchDoc } from "../vendor/clone-parts.js";
import * as F from "../vendor/facets.js";
import { CORPUS_BUCKET, DOMAIN_RE } from "../corpusMerge.js";
import { bucketStore, type MergeStore } from "../merge/store.js";
import type { ObjectStore } from "../vendor/objectStore.js";
import { objectStoreOf } from "./store.js";
import { checkSelection, estimateClone, readPlan } from "./estimate.js";
import { checkStart } from "./start.js";
import { newRun, sentenceOf, step, type CorpusRun, type FetchAnswer, type JobStates, type RunDeps } from "./run.js";
import type { CcItem, Selection, WbItem } from "./plan.js";
import { firestoreJobStore, newJob, replayNeedsOcr, type ArchiveJob, type FirestoreLike } from "../archive/jobs.js";
import { CUBE_JOIN_RUNNING_WINDOW_S, enqueueCubeJoin } from "../corpusCubeJoin.js";
import { enqueueIndex } from "../corpusIndex.js";
import { ccReaderRole, readerCreds, readViaAws, type ReaderAnswer } from "./ccAws.js";
import { readCollectionRecord } from "./captures.js";
import { collectionOfFile } from "./collections.js";
import { ocrOn, ocrViaAws, type OcrItem } from "./ocr.js";
import { fetchItemText } from "./item.js";
import { ensureApp } from "../app.js";

export const CLONE_WORKER = "corpusCloneWorker";
const CC_DATA = "https://data.commoncrawl.org/";
/** Items a replay job: about 33 minutes at the mini's 1 a second. */
export const REPLAY_JOB_ITEMS = 2_000;
/** A step's work before it saves and is enqueued again: well inside the task's deadline. */
const STEP_BUDGET_MS = 8 * 60_000;

/** The build's version, which the replay jobs carry (lib/build.json, written by the build). */
export function buildVersion(): string {
  try {
    return (JSON.parse(readFileSync(fileURLToPath(new URL("../build.json", import.meta.url)), "utf8")) as { version: string }).version;
  } catch {
    return "unbuilt";
  }
}

export async function admin() {
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  return getFirestore();
}

const RUNNING = new Set(["listing", "fetching", "publishing"]);

/**
 * Whether a selection may start while the domain has a run going (PLAN, "Two runs on one domain").
 * One selection at a time a domain, with one exception: a Common Crawl-only selection may run beside
 * corpus runs, so the cloud reads Common Crawl while the mini replays the Wayback part of another
 * selection. At most one Common Crawl-only run at a time; a default-engine run allows nothing beside it
 * (it publishes without the publish lock). Answers `"alone"` (nothing running), `"alongside"`, or a refusal.
 */
export function startVerdict(
  clone: { state?: string; runId?: string; engine?: string } | undefined,
  running: { runId: string; engine?: string; selection?: Selection }[],
  selection: Selection,
  domain: string
): "alone" | "alongside" | { refused: string } {
  const busy = clone?.state && RUNNING.has(clone.state);
  if (!busy && !running.length) return "alone";
  const one = `a clone of ${domain} is running (${clone?.runId ?? running[0]?.runId}): one selection at a time a domain; cancel it or wait for it to finish`;
  if (selection.sources !== "cc") return { refused: one };
  if ((busy && clone?.engine !== "corpus") || running.some((x) => x.engine !== "corpus")) return { refused: one };
  const cc = running.find((x) => x.selection?.sources === "cc");
  if (cc) return { refused: `a Common Crawl-only clone of ${domain} is running (${cc.runId}): one at a time; wait for it to finish` };
  return "alongside";
}

/**
 * Publish onto the newest version, not only the run's own last one: with two runs on a domain the
 * other may have published since. A taken number (`exists already`) means a newer version exists, so
 * the next one up is tried. The same publish asked again still gets the version it made (publishParts).
 */
export async function publishOnNewest<T>(base: number | null, attempt: (previous: number | null) => Promise<T>, tries = 20): Promise<T> {
  let previous = base;
  for (let n = 0; ; n++) {
    try {
      return await attempt(previous);
    } catch (e) {
      if (n + 1 >= tries || !/exists already/.test(e instanceof Error ? e.message : String(e))) throw e;
      previous = (previous ?? 0) + 1;
    }
  }
}

/** Waiting for another publish of the domain: inside the step's budget, then the task's retry. */
const PUBLISH_WAIT_MS = 6 * 60_000;
/**
 * A publish holds the lock at most this long: longer than the worker's whole step (timeoutSeconds
 * 1,800), so a live holder's lock never lapses under it; a crashed holder's lapses after that.
 */
const PUBLISH_LEASE_MS = 35 * 60_000;

/** One publish of a domain at a time, across runs: a lease document `domains/{domain}/locks/publish`. */
async function withPublishLock<T>(db: FirebaseFirestore.Firestore, domain: string, fn: () => Promise<T>): Promise<T> {
  const ref = db.collection("domains").doc(domain).collection("locks").doc("publish");
  const me = randomUUID();
  const deadline = Date.now() + PUBLISH_WAIT_MS;
  for (;;) {
    const got = await db.runTransaction(async (tx) => {
      const d = (await tx.get(ref)).data() as { holder?: string; until?: number } | undefined;
      if (d?.holder && (d.until ?? 0) > Date.now()) return false;
      tx.set(ref, { holder: me, until: Date.now() + PUBLISH_LEASE_MS });
      return true;
    });
    if (got) break;
    if (Date.now() > deadline) throw new Error(`another publish of ${domain} holds the lock; this step is retried`);
    await new Promise((res) => setTimeout(res, 5_000));
  }
  try {
    return await fn();
  } finally {
    await db.runTransaction(async (tx) => {
      if (((await tx.get(ref)).data() as { holder?: string } | undefined)?.holder === me) tx.delete(ref);
    });
  }
}

/** The page's `clone` field, as the default cloner writes it. */
/**
 * The field paths a domain-record write names (Firestore `mergeFields`): `clone` entire, every other
 * key leaf by leaf, as `{merge: true}` would merge it. The default codebase's `recordPaths`, restated:
 * `{merge: true}` kept an earlier run's clone keys this run does not write (2026-11-25: a default run
 * after this engine's run kept `engine: "corpus"`, the estimate, the pass and the sentence; and either
 * engine's `reasons` kept the other's).
 */
export function recordPaths(data: Record<string, unknown>, whole: readonly string[] = ["clone"]): string[][] {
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

async function cloneWrite(data: Record<string, unknown>) {
  const { FieldPath } = await import("firebase-admin/firestore");
  return { mergeFields: recordPaths(data).map((p) => new FieldPath(...p)) };
}

export function cloneFieldOf(r: CorpusRun) {
  return {
    runId: r.runId, state: r.phase, requested: r.planned, fetched: r.fetched + r.wayback.docs + r.wayback.failed, kept: r.kept, failed: r.failed,
    startedAt: r.startedAt, updatedAt: r.updatedAt, cap: r.planned, capped: false, error: r.error ?? null,
    scope: r.selection.scope?.length ? r.selection.scope : null, listedAt: null,
    finishedAt: RUNNING.has(r.phase) ? null : r.updatedAt,
    wayback: r.wayback.planned ? { planned: r.wayback.planned, fetched: r.wayback.docs + r.wayback.failed, kept: r.wayback.docs, failed: r.wayback.failed, limited: 0 } : null,
    reasons: Object.keys(r.reasons).length ? r.reasons : null,
    engine: "corpus", estimate: r.estimateId, unserved: r.unserved, sentence: sentenceOf(r),
    // What the page shows of a corpus run (PLAN, "Step 5d"): the pass, the records refused in it so
    // far, and the mini's jobs by state.
    pass: r.pass, refused: r.refusedByPass[r.pass - 1] ?? 0, jobs: r.wayback.states ?? null,
  };
}

/**
 * The closed parts of a run's replay jobs, ready to publish: a finished job's, and those an open one has
 * closed so far. A job may wait days for the Archive (runners.ts `archiveOnly`), and what it already read
 * is not kept from the corpus meanwhile. A closed part never changes. A job's count of failures is one
 * entry of its own, with no documents, once it is done.
 */
export function replayParts(all: ArchiveJob[]): { part: string; docs: number; failed: number }[] {
  type Parts = { parts?: { part: string; docs: number; failed: number }[] } | null;
  return all
    .filter((j) => j.kind === "replay" && j.state !== "failed" && j.state !== "cancelled")
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .flatMap((j) => {
      const parts = ((j.state === "done" ? j.report : j.checkpoint) as Parts)?.parts ?? [];
      const failed = j.state === "done" ? parts.reduce((n, p) => n + p.failed, 0) : 0;
      return [...parts.map((p) => ({ ...p, failed: 0 })), ...(failed ? [{ part: `${j.id}:lost`, docs: 0, failed }] : [])];
    });
}

/** The run's replay jobs counted by state; a wait the Archive's silence caused is "unreachable". */
export function jobStates(all: ArchiveJob[], now: number): JobStates {
  const out: JobStates = { queued: 0, claimed: 0, waiting: 0, unreachable: 0, waitingUntil: null, done: 0, failed: 0 };
  for (const j of all.filter((x) => x.kind === "replay")) {
    if (j.state === "claimed" && j.claim && j.claim.leaseUntil > now) out.claimed++;
    else if (j.state === "queued" || j.state === "claimed") out.queued++;
    else if (j.state === "waiting") {
      const why = String((j.report as { waiting?: string } | null)?.waiting ?? "");
      if (/no connection|could not be reached/.test(why)) out.unreachable++;
      else out.waiting++;
      if (j.retryAt && (out.waitingUntil === null || j.retryAt < out.waitingUntil)) out.waitingUntil = j.retryAt;
    } else if (j.state === "done") out.done++;
    else if (j.state === "failed" || j.state === "cancelled") out.failed++;
  }
  return out;
}

/** The scope a version records for a selection: a scope's paths; a zoom's tile paths; the whole domain. */
export function scopeOf(sel: Selection): string[] {
  if (sel.scope?.length) return sel.scope;
  const read = sel.within?.length ? F.drillRead(sel.within) : null;
  return read ? read.rows.map((r) => r.slice(r.indexOf("/"))) : [];
}

/**
 * Whether a replay job with PDFs is marked as needing the node's OCR command (jobs.ts `needs`). Off
 * unless `ARCHIVE_OCR` is "on": until onebrowser runs the worker as its child with `ONEBROWSER_OCR`
 * (contract home-fetch §9), no worker could claim such a job and the replay would wait.
 */
export function archiveOcrOn(env: Record<string, string | undefined> = process.env): boolean {
  return (env.ARCHIVE_OCR ?? "off").trim().toLowerCase() === "on";
}

/** One record of Common Crawl or of a public collection, refused or failed as run.ts reads them. */
export async function fetchCc(item: CcItem, get = archiveGet, aws: { role: string | null; read: (item: CcItem, role: string) => Promise<ReaderAnswer> } = { role: ccReaderRole(), read: async (i, role) => readViaAws(i, await readerCreds(role)) }, fromCollection: typeof readCollectionRecord = readCollectionRecord): Promise<FetchAnswer> {
  // A public collection's record: from its own open bucket, without the reader (collections.ts).
  const collection = collectionOfFile(item.file);
  if (collection) {
    const a = await fromCollection(collection, item);
    if (!("body" in a)) return a;
    try {
      return { rec: parseWarc(a.body) };
    } catch (e) {
      return { failed: `a broken record: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}` };
    }
  }
  // From inside AWS when the reader is set up (ccAws.ts); a record over the Lambda's limit reads as before.
  if (aws.role) {
    let a: ReaderAnswer;
    try {
      a = await aws.read(item, aws.role);
    } catch (e) {
      // The metadata server, STS or the network failed: a refusal for the next pass, as a failed
      // request to data.commoncrawl.org is, so the step keeps its batch.
      return { refused: `the AWS reader: ${(e instanceof Error ? e.message : String(e)).slice(0, 100)}` };
    }
    if (a.body) {
      try {
        return { rec: parseWarc(a.body) };
      } catch (e) {
        return { failed: `a broken record: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}` };
      }
    }
    if (a.status === 404 || a.status === 403) return { failed: `commoncrawl has no such record (${a.status} ${a.error ?? ""})`.trim() };
    if (a.status !== 413) return { refused: `the AWS reader: ${a.error ?? a.status}`.slice(0, 120) };
  }
  let res: Response;
  try {
    res = await get(`${CC_DATA}${item.file}`, { range: [item.offset, item.offset + item.length - 1], raw: true, timeoutMs: 30_000 });
  } catch (e) {
    if (e instanceof ArchiveError) return { refused: e.message.slice(0, 120) };
    throw e;
  }
  if (res.status === 503) {
    await res.arrayBuffer().catch(() => null);
    return { refused: "data.commoncrawl.org answered 503" };
  }
  if (res.status === 403) {
    // S3 behind CloudFront answers 403 AccessDenied for a key it does not hold: that record is gone,
    // not this client refused. Anything else (CloudFront's "Request blocked") refuses the address.
    const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
    if (/AccessDenied|NoSuchKey/.test(body)) return { failed: "data.commoncrawl.org has no such record (403 AccessDenied)" };
    throw new ArchiveError(`data.commoncrawl.org refused this client (403${res.headers.get("x-cache") ? `, ${res.headers.get("x-cache")}` : ""}): ${body || "no body"}`, 403);
  }
  if (res.status !== 206 && res.status !== 200) {
    await res.arrayBuffer().catch(() => null);
    return { failed: `data.commoncrawl.org answered ${res.status}` };
  }
  let body: Buffer;
  try {
    body = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    // The connection broke off part-way: asked again in a later pass, not a broken record.
    return { refused: `data.commoncrawl.org: the answer broke off (${(e instanceof Error ? e.message : String(e)).slice(0, 60)})` };
  }
  try {
    return { rec: parseWarc(body) };
  } catch (e) {
    return { failed: `a broken record: ${(e instanceof Error ? e.message : String(e)).slice(0, 80)}` };
  }
}

/**
 * Publish one part on the domain's newest version, under the publish lock, and record the corpus on
 * the domain: what a run's step does, and what a local job (scripts/ocr-publish.mjs) does with
 * documents it made itself. Answers the new version.
 *
 * `home` (scripts/home-publish.mjs, PLAN "Reading at home"): the bucket through the caller's own store, no
 * collecting of abandoned parts, and nothing asked of the cloud afterwards, since the caller indexes too.
 */
export async function publishPart(db: FirebaseFirestore.Firestore, domain: string, part: string, docs: BatchDoc[] | null, previous: number | null, scope: string[], home?: { store: ObjectStore }): Promise<number> {
  const domainRef = db.collection("domains").doc(domain);
  const store = home?.store ?? objectStoreOf(await bucketStore(CORPUS_BUCKET));
  // One publish of the domain at a time, onto its newest version (PLAN, "Two runs on one domain").
  const meta = await withPublishLock(db, domain, async () => {
    const newest = ((await domainRef.get()).data() as { corpus?: { version?: number } } | undefined)?.corpus?.version ?? null;
    const base = newest != null && (previous == null || newest > previous) ? newest : previous;
    // A text the corpus already holds is pointed at, not stored again (layout 3).
    if (docs) await writePart(store, { domain, part, docs, held: await heldTexts(store, domain, base, docs.map((d) => docId(d.text))) });
    const meta = await publishOnNewest(base, (prev) => publishParts(store, { domain, previous: prev, part, capped: false, scope, ...(home ? { collect: false as const } : {}) }));
    const corpus = {
      version: meta.version, docs: meta.docs, words: meta.words, tokensEst: meta.tokensEst, builtAt: meta.builtAt, path: `gs://${CORPUS_BUCKET}/corpora/${domain}/v${meta.version}/`,
      latestCapture: meta.latestCapture, previous: meta.previous, added: meta.added, replaced: meta.replaced, scopes: meta.scopes.map((p) => (p.length ? p.join(" ") : "/")),
    };
    await domainRef.set({ state: "cloned", corpus }, { merge: true });
    return meta;
  });
  if (home) return meta.version;
  // The large map's cubes carry the clone after a join (PLAN, "Step 4c"); asking never fails a publish.
  await enqueueCubeJoin(domain, Date.now(), CUBE_JOIN_RUNNING_WINDOW_S);
  // The full-text index, segments at publish and merged in tiers (PLAN, "Step 6c"); asking never fails a publish.
  await enqueueIndex(domain);
  return meta.version;
}

async function depsFor(r: CorpusRun, db: FirebaseFirestore.Firestore): Promise<RunDeps> {
  const st = await bucketStore(CORPUS_BUCKET);
  const store = objectStoreOf(st);
  const jobs = firestoreJobStore(db as unknown as FirestoreLike);
  const version = buildVersion();
  const domainRef = db.collection("domains").doc(r.domain);
  const ocrRole = ccReaderRole();
  return {
    store,
    fetch: (item) => fetchCc(item),
    lease: (fn) => withCcLease(db as unknown as LeaseDb, `clone:${r.domain}/${r.runId}`, fn),
    async estimate(sel) {
      const rec = (await domainRef.get()).data() as { archive?: { runId?: string } } | undefined;
      const listing = rec?.archive?.runId;
      if (!listing) return { refused: "this domain has not been listed yet, so there is nothing to plan a clone from" };
      const id = randomUUID().slice(0, 12);
      const e = await estimateClone({ listingStore: st, corpus: store, domain: r.domain, listing, version: r.version, selection: sel, id });
      return "refused" in e ? e : { id, ...e };
    },
    readPlan: (id) => readPlan(store, r.domain, id),
    publish: (part, docs, previous) => publishPart(db, r.domain, part, docs, previous, scopeOf(r.selection)),
    jobs: {
      async create(items: WbItem[]) {
        const made = [];
        for (let n = 0; n * REPLAY_JOB_ITEMS < items.length; n++) {
          const path = `runs/${r.domain}/${r.runId}/replay/${n}.jsonl.gz`;
          await store.write(path, gzipSync(items.slice(n * REPLAY_JOB_ITEMS, (n + 1) * REPLAY_JOB_ITEMS).map((x) => JSON.stringify(x)).join("\n")), "application/gzip");
          const chunk = items.slice(n * REPLAY_JOB_ITEMS, (n + 1) * REPLAY_JOB_ITEMS);
          made.push(newJob({ id: `replay-${r.domain}-${r.runId}-${n}`, kind: "replay", version, domain: r.domain, runId: r.runId, input: { path }, output: `corpora/${r.domain}/parts/${r.runId}-wb${n}/`, paceKey: "web.archive.org#replay", ...(archiveOcrOn() && replayNeedsOcr(chunk) ? { needs: ["ocr" as const] } : {}), now: Date.now() }));
        }
        await jobs.create(made);
        return made.length;
      },
      async status() {
        const all = await jobs.ofRun(r.domain, r.runId);
        const done = replayParts(all);
        const failedJobs = all.filter((j) => j.kind === "replay" && j.state === "failed");
        return { done: [...done, ...failedJobs.map((j) => ({ part: `${j.id}:failed`, docs: 0, failed: 0 }))], open: all.filter((j) => j.kind === "replay" && !["done", "failed", "cancelled"].includes(j.state)).length };
      },
      async cancel() {
        for (const j of await jobs.ofRun(r.domain, r.runId)) await jobs.cancel(j.id, Date.now());
      },
      async states() {
        return jobStates(await jobs.ofRun(r.domain, r.runId), Date.now());
      },
    },
    now: Date.now,
    budgetMs: STEP_BUDGET_MS,
    // Scanned PDFs through the OCR function in AWS, with the reader's credentials (ocr.ts).
    ...(ocrRole && ocrOn() ? { ocr: async (q: OcrItem) => ocrViaAws(q, await readerCreds(ocrRole)) } : {}),
    fetchItem: (x) => fetchItemText(x),
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
  };
}

async function enqueueStep(domain: string, runId: string, delaySeconds = 0) {
  const { getFunctions } = await import("firebase-admin/functions");
  await getFunctions()
    .taskQueue(`locations/us-central1/functions/${CLONE_WORKER}`)
    .enqueue({ domain, runId }, { dispatchDeadlineSeconds: 1_800, ...(delaySeconds ? { scheduleDelaySeconds: Math.ceil(delaySeconds) } : {}) });
}

/** Start a corpus run for a selection (from the callable, or the default codebase's `startClone` when `CLONE_ENGINE=corpus`). */
export async function startCorpusClone(o: { domain: string; selection: Selection; estimateId?: string | null; confirm?: boolean; by: string }): Promise<{ runId: string } | { refused: string }> {
  const db = await admin();
  const domainRef = db.collection("domains").doc(o.domain);
  const { FieldPath } = await import("firebase-admin/firestore");
  const opts = (rec: Record<string, unknown>) => ({ mergeFields: recordPaths(rec).map((p) => new FieldPath(...p)) });
  const out = await db.runTransaction(async (tx): Promise<{ runId: string } | { refused: string }> => {
    const d = (await tx.get(domainRef)).data() as { clone?: { state?: string; runId?: string; engine?: string }; corpus?: { version?: number } } | undefined;
    const runs = await tx.get(domainRef.collection("cloneRuns").where("phase", "in", [...RUNNING]));
    const verdict = startVerdict(d?.clone, runs.docs.map((x) => ({ runId: x.id, ...(x.data() as { engine?: string; selection?: Selection }) })), o.selection, o.domain);
    if (typeof verdict === "object") return verdict;
    const now = Date.now();
    const runId = `${new Date(now).toISOString().slice(0, 10).replace(/-/g, "")}-${randomUUID().slice(0, 8)}`;
    const r = newRun({ runId, domain: o.domain, selection: o.selection, estimateId: o.estimateId ?? null, confirm: o.confirm, version: d?.corpus?.version ?? null, by: o.by, now });
    tx.set(domainRef.collection("cloneRuns").doc(runId), r);
    // A run beside another reports in `cloneAlongside`; the page's `clone` stays the first run's.
    if (verdict === "alongside") {
      tx.set(domainRef, { cloneAlongside: cloneFieldOf(r) }, { mergeFields: ["cloneAlongside"] });
      return { runId };
    }
    const rec = { domain: o.domain, state: "cloning", clone: cloneFieldOf(r) };
    tx.set(domainRef, rec, opts(rec));
    return { runId };
  });
  if ("runId" in out) {
    try {
      await enqueueStep(o.domain, out.runId);
    } catch (e) {
      // The run is written before its first task. A caller that may not create tasks (an operator's
      // shell, scripts/clone-start.mjs) needs the run id to start it by hand: it rides on the error.
      throw Object.assign(e instanceof Error ? e : new Error(String(e)), { runId: out.runId });
    }
  }
  return out;
}

export const corpusCloneStart = onCall({ region: "us-central1", memory: "512MiB", timeoutSeconds: 60 }, async (request) => {
  requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
  const r = await startChecked((request.data ?? {}) as Parameters<typeof checkStart>[0], request.auth?.token.email ?? "");
  if ("refused" in r) throw new HttpsError(r.code, r.refused);
  return r;
});

/**
 * A start, checked (start.ts) and made (`startCorpusClone`): the callable's whole body, and what
 * scripts/clone-start.mjs runs from the operator's shell. `by` says who: an email, or "operator: …".
 */
export async function startChecked(
  raw: Parameters<typeof checkStart>[0],
  by: string,
  /** Where the estimate is read from: the bucket, or (scripts/clone-start.mjs --root) a local mirror of it. */
  estimates?: MergeStore
): Promise<{ runId: string } | { refused: string; code: "invalid-argument" | "failed-precondition" }> {
  const st = objectStoreOf(estimates ?? (await bucketStore(CORPUS_BUCKET)));
  const c = await checkStart(raw, async (domain, id) => (await readPlan(st, domain, id))?.estimate ?? null);
  if ("refused" in c) return c;
  const r = await startCorpusClone({ ...c.ok, by });
  return "refused" in r ? { refused: r.refused, code: "failed-precondition" } : r;
}

/**
 * One step of a corpus run. 4 GiB: a part of `PART_DOCS` pages is assembled in memory to publish, as
 * the default cloner's is; the estimate, when the run plans for itself, reads the listing's files.
 * One processor: a step mostly waits for downloads. On December 2026's busiest days it used a tenth of two, and 41% of them at most.
 * Its own lease on the run (`leaseUntil`) keeps a duplicate dispatch from running the same step twice.
 */
export const corpusCloneWorker = onTaskDispatched(
  { region: "us-central1", memory: "4GiB", cpu: 1, timeoutSeconds: 1_800, retryConfig: { maxAttempts: 5, minBackoffSeconds: 60 }, rateLimits: { maxConcurrentDispatches: 2 } },
  async (req) => {
    const { domain, runId, start } = req.data as { domain: string; runId: string; start?: { selection: unknown; by: string } };
    const db = await admin();
    const runRef = db.collection("domains").doc(domain).collection("cloneRuns").doc(runId);
    if (start) {
      // Started by the default codebase's startClone (CLONE_ENGINE=corpus): the run's record is made here, once.
      const selection = checkSelection(start.selection);
      await db.runTransaction(async (tx) => {
        if ((await tx.get(runRef)).exists) return;
        const d = (await tx.get(db.collection("domains").doc(domain))).data() as { corpus?: { version?: number } } | undefined;
        const r = newRun({ runId, domain, selection: "refused" in selection ? {} : selection, version: d?.corpus?.version ?? null, by: start.by, now: Date.now() });
        if ("refused" in selection) {
          r.phase = "failed";
          r.error = selection.refused;
        }
        tx.set(runRef, r);
      });
    }
    const leaseId = randomUUID();
    const took = await db.runTransaction(async (tx) => {
      const r = (await tx.get(runRef)).data() as (CorpusRun & { leaseId?: string | null; leaseUntil?: number }) | undefined;
      if (!r || r.engine !== "corpus" || !RUNNING.has(r.phase)) return null;
      if (r.leaseId && (r.leaseUntil ?? 0) > Date.now()) return null;
      tx.update(runRef, { leaseId, leaseUntil: Date.now() + 35 * 60_000 });
      return r;
    });
    if (!took) return;
    const r = took as CorpusRun;
    // A cancel may have landed since the lease was taken: read it at the step's start.
    r.cancel = ((await runRef.get()).data() as CorpusRun | undefined)?.cancel ?? r.cancel;
    let res;
    try {
      res = await step(await depsFor(r, db), r);
    } catch (e) {
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      if (e instanceof ArchiveError && e.status === 403) {
        // A refusal still keeps what was fetched: the cancel path publishes the saved batches (what
        // the refused step held in memory is lost), then the run fails with the refusal's sentence.
        // 2026-12-05: chunk A's first refusal lost 837 documents' publish this way (PLAN).
        r.cancel = true;
        try {
          await step(await depsFor(r, db), r);
        } catch (e2) {
          logger.warn("corpusCloneWorker: publishing before the refusal's failure did not finish", { domain, runId, error: String(e2).slice(0, 200) });
        }
        r.phase = "failed";
        r.error = message;
        res = { finished: "failed" as const };
      } else {
        await runRef.update({ leaseId: null, leaseUntil: 0, error: message });
        throw e;
      }
    }
    const { cancel: _c, ...save } = r;
    void _c;
    await runRef.set({ ...save, leaseId: null, leaseUntil: 0 }, { merge: true });
    // The page's `clone` is the run that holds it; a run beside it reports in `cloneAlongside`, and
    // takes `clone` once the first has finished (PLAN, "Two runs on one domain").
    const domainDoc = db.collection("domains").doc(domain);
    const now = (await domainDoc.get()).data() as { clone?: { state?: string; runId?: string }; cloneAlongside?: { runId?: string } } | undefined;
    const held = now?.clone;
    if (held?.runId && held.runId !== runId && held.state && RUNNING.has(held.state)) {
      await domainDoc.set({ cloneAlongside: cloneFieldOf(r) }, { mergeFields: ["cloneAlongside"] });
    } else {
      const rec = { clone: cloneFieldOf(r), ...("finished" in res && r.phase !== "done" && !r.version ? { state: "inventoried" } : {}) };
      await domainDoc.set(rec, await cloneWrite(rec));
      if (now?.cloneAlongside?.runId === runId) {
        const { FieldValue } = await import("firebase-admin/firestore");
        await domainDoc.update({ cloneAlongside: FieldValue.delete() });
      }
    }
    logger.info("corpusCloneWorker", { domain, runId, phase: r.phase, kept: r.kept, failed: r.failed, pass: r.pass, unserved: r.unserved });
    // The run is over and published something: its map follows in the short window, not the running one.
    if ("finished" in res && r.version) await enqueueCubeJoin(domain);
    if ("again" in res) await enqueueStep(domain, runId, res.again);
  }
);
