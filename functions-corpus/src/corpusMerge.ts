/**
 * `corpusMerge`: a listing's parts merged into its artifact (merge/merge.ts), one task a listing.
 *
 * **Gated as `domainProbe` and `domainCloneWorker` are:** a task-queue function deployed without a
 * public invoker, so Cloud Run refuses an unauthenticated request at its front end and the SDK's
 * dispatch handler refuses one with no bearer token. No `invoker` is set.
 *
 * **Room.** 16 GiB and 4 vCPU: step 1 measured the whole fda.gov merge at 6.3–9.1 GB of RSS + temp,
 * and Cloud Run's temp directory is memory. The merge counts its rows first and takes the partition
 * path past `budgetRows`, so a larger domain still fits.
 *
 * **Timeout 1,800 s, the most a task-queue function is given** (Cloud Tasks' dispatch deadline is
 * 30 minutes). Until 2026-12-27 fda.gov's merge took longer (1,878 s for 7.7 million rows, 3,117 s for
 * 15.9 million) and ended only because an instance went on working while its retry ran. So partitions
 * are folded `FOLDERS` at a time, none is begun after `LAST_START_MS`, and what is finished is kept
 * (merge/keep.ts): the retry carries on from there (PLAN, "The merge that could not end").
 *
 * **Retries: three attempts, each with half the budget for what is left.** DuckDB's own out-of-memory
 * error is caught inside the merge and the partition split; a process the platform kills for memory
 * cannot catch anything, so its retry goes on with smaller partitions. A failed merge deletes nothing it
 * did not write; a retry repairs its own prefix. A retry that finds the artifact whole does nothing:
 * the earlier attempt ended after all, and a clone may have been joined to it since.
 *
 * It logs one structured line a run (`corpusMerge`): outcome, seconds by stage, peak RSS, peak temp,
 * partitions, splits and counts — what `scripts/merge-trial.mjs` reads back.
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { collectionsFor } from "./clone/collections.js";
import { runMerge } from "./merge/merge.js";
import { bucketStore, type MergeStore } from "./merge/store.js";
import { ensureApp } from "./app.js";

export const CORPUS_BUCKET = "domain-corpora-000000000000";
/**
 * Staged rows one partition may hold, and partitions folded at once, on a 16 GiB instance. At 15.9 million rows of
 * fda.gov's addresses, 3 folders of 1 million rows peaked at 11.3 GB on a Mac; the one folder before, at 11.4 there
 * and 8.9 here (PLAN, "The merge that could not end").
 */
export const BUDGET_ROWS = 1_000_000;
export const FOLDERS = 3;
/** No partition is begun later than this into an attempt: one takes minutes at most, and 1,800 s is the end. */
export const LAST_START_MS = 1_500_000;
export const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;

export interface CorpusMergeRequest {
  domain: string;
  runId: string;
  /** Default `runs/{domain}/list-{runId}/`. Allowed: under `runs/{domain}/` or `scratch/`. */
  input?: string;
  /** Default `corpora/{domain}/archive/{runId}/`. Allowed: under `corpora/{domain}/archive/` or `scratch/`. */
  output?: string;
  cap?: number;
  budgetRows?: number;
  /**
   * "list": a listing run is waiting on this merge (functions/src/listing.ts, phase "merging"); when
   * the index is written, its next batch is enqueued on the listing's worker so it publishes at once.
   * The run also looks for the index every ten minutes, which is the backstop if this never arrives.
   */
  notify?: "list";
}

/**
 * The listing's worker, in the default codebase: addressed as its own callers address it (the
 * function's name in this project's region), under this runtime's service account. The task body is
 * the one the listing enqueues for itself.
 */
export async function notifyListing(domain: string, runId: string): Promise<void> {
  await ensureApp();
  const { getFunctions } = await import("firebase-admin/functions");
  await getFunctions().taskQueue("locations/us-central1/functions/domainCloneWorker").enqueue({ domain, runId, kind: "list" }, { dispatchDeadlineSeconds: 1_800 });
}

/**
 * Ask for a listed domain's captures in the public collections that cover it (corpusCollections.ts), so its
 * first plan can use them. Not asked for a domain none covers; the task itself does nothing for one collected already.
 */
export async function askCollections(domain: string): Promise<"asked" | "not covered"> {
  if (!collectionsFor(domain).length) return "not covered";
  await ensureApp();
  const { getFunctions } = await import("firebase-admin/functions");
  await getFunctions().taskQueue("locations/us-central1/functions/corpusCollections").enqueue({ domain }, { dispatchDeadlineSeconds: 1_800 });
  return "asked";
}

/** The task's paths, defaulted and confined: nothing is read or written outside its own places. */
export function mergePaths(d: CorpusMergeRequest): { domain: string; runId: string; input: string; output: string } | string {
  const domain = typeof d?.domain === "string" ? d.domain.trim().toLowerCase() : "";
  const runId = typeof d?.runId === "string" ? d.runId.trim() : "";
  if (!DOMAIN_RE.test(domain)) return "domain required";
  if (!/^[\w-]{1,64}$/.test(runId)) return "runId required";
  const slash = (p: string) => (p.endsWith("/") ? p : `${p}/`);
  const input = slash(d.input ?? `runs/${domain}/list-${runId}/`);
  const output = slash(d.output ?? `corpora/${domain}/archive/${runId}/`);
  const clean = (p: string) => !p.includes("..") && !p.startsWith("/") && /^[\w./-]+$/.test(p);
  if (!clean(input) || !(input.startsWith(`runs/${domain}/`) || input.startsWith("scratch/"))) return `input must be under runs/${domain}/ or scratch/`;
  if (!clean(output) || !(output.startsWith(`corpora/${domain}/archive/`) || output.startsWith("scratch/"))) return `output must be under corpora/${domain}/archive/ or scratch/`;
  return { domain, runId, input, output };
}

/** The run whose merge wrote the artifact at `output`: its index.json is written last, so it is whole. Null when there is none. */
export async function artifactRun(store: Pick<MergeStore, "size" | "open">, output: string): Promise<string | null> {
  const path = `${output}index.json`;
  if ((await store.size(path)) === null) return null;
  const chunks: Buffer[] = [];
  for await (const b of await store.open(path)) chunks.push(b as Buffer);
  try {
    return (JSON.parse(Buffer.concat(chunks).toString("utf8")) as { runId?: string }).runId ?? null;
  } catch {
    return null;
  }
}

export const corpusMerge = onTaskDispatched<CorpusMergeRequest>(
  {
    region: "us-central1",
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 60, maxBackoffSeconds: 600 },
    rateLimits: { maxConcurrentDispatches: 2 },
    timeoutSeconds: 1800,
    memory: "16GiB",
    cpu: 4,
    concurrency: 1,
    maxInstances: 2,
  },
  async (req) => {
    const t0 = Date.now();
    const paths = mergePaths(req.data);
    if (typeof paths === "string") {
      logger.warn("corpusMerge", { corpusMerge: true, outcome: "refused", reason: paths });
      return;
    }
    const attempt = req.retryCount ?? 0;
    const budgetRows = Math.max(100_000, Math.floor((req.data.budgetRows ?? BUDGET_ROWS) / 2 ** attempt));
    try {
      const store = await bucketStore(CORPUS_BUCKET);
      if (attempt > 0 && (await artifactRun(store, paths.output)) === paths.runId) {
        logger.info("corpusMerge", { corpusMerge: true, outcome: "already whole", ...paths, attempt });
        return;
      }
      const r = await runMerge(store, {
        ...paths,
        folders: FOLDERS,
        keep: `${paths.input}merge/`,
        until: t0 + LAST_START_MS,
        cap: typeof req.data.cap === "number" && req.data.cap > 0 ? req.data.cap : undefined,
        budgetRows,
        memoryGb: 10,
        threads: 4,
        codeVersion: process.env.K_REVISION ?? "unknown",
        log: (msg, fields) => logger.info(`corpusMerge ${msg}`, { ...paths, ...fields }),
      });
      const ru = process.resourceUsage();
      logger.info("corpusMerge", {
        corpusMerge: true, outcome: "done", ...paths, attempt, budgetRows,
        seconds: (Date.now() - t0) / 1000, stages: r.seconds,
        peakRssMb: Math.round(ru.maxRSS / 1024), peakTempMb: Math.round(r.peakTempBytes / 2 ** 20),
        partitions: r.partitions, splits: r.splits, carried: r.carried, stagedRows: r.stagedRows, rows: r.rows, files: r.files.length,
        bySource: r.bySource, capped: r.capped, identityDrift: r.identityDrift, revision: process.env.K_REVISION ?? null,
      });
      if (req.data.notify === "list") {
        // Best effort: without them a plan reads the Wayback Machine, as for any other domain.
        await askCollections(paths.domain).catch((e) => logger.warn("corpusMerge: the collections were not asked for", { ...paths, error: e instanceof Error ? e.message : String(e) }));
        // Best effort: the run's own ten-minute look finds the index if this enqueue fails.
        await notifyListing(paths.domain, paths.runId).catch((e) =>
          logger.warn("corpusMerge notify failed", { ...paths, error: e instanceof Error ? e.message : String(e) })
        );
      }
    } catch (e) {
      const ru = process.resourceUsage();
      logger.error("corpusMerge", {
        corpusMerge: true, outcome: "failed", ...paths, attempt, budgetRows, seconds: (Date.now() - t0) / 1000,
        peakRssMb: Math.round(ru.maxRSS / 1024), error: (e instanceof Error ? e.message : String(e)).slice(0, 500),
      });
      throw e;
    }
  }
);
