/**
 * `corpusCubeJoin`: the clone joined into a large listing's cubes after a publish (PLAN, "Step 4c";
 * merge/cubeJoin.ts). A task, one domain at a time.
 *
 * **Who asks.** The corpus cloner's publish (clone/cloud.ts), always; the default cloner's
 * (functions/src/clone.ts) only under `CUBE_JOIN=on`. Both ask through `enqueueCubeJoin`, which never
 * throws into a publish: a join that cannot be asked for, or fails, leaves the map's clone figures as
 * of the version its cubes carry, and the map says so (facets/answer.ts `cloneAsOf`).
 *
 * **Coalesced.** A long run publishes many times (a part every 10,000 documents, one a mini job), so
 * the task is named for the domain and a window and runs at its end: at most one join a domain a
 * window (six hours while a run goes on, 15 minutes once it has ended), and it joins the version
 * current when it runs, not the one that asked.
 *
 * **Only where it is drawn from.** A listing small enough for its URL list (`archive.urlsFile` true)
 * is mapped by domainFacets, which joins the clone itself; nothing is done for it.
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { joinClone } from "./merge/cubeJoin.js";
import { ensureApp } from "./app.js";

export const CUBE_JOIN_FUNCTION = "corpusCubeJoin";
/** The coalescing window, in seconds. */
export const CUBE_JOIN_WINDOW_S = 15 * 60;
/**
 * The window while a run is still going: six hours. In December 2026 a join every quarter of an hour of fda.gov's runs was 130 joins, $2.22 of
 * list price, and each redrew the map only for the next to redraw it. A run's end asks in the short window, so its map is as soon as before.
 */
export const CUBE_JOIN_RUNNING_WINDOW_S = 6 * 60 * 60;

/** The task's name for a domain now: one a window. */
export function cubeJoinTaskId(domain: string, now = Date.now(), windowS = CUBE_JOIN_WINDOW_S): string {
  return `cubejoin-${domain.replace(/[^a-z0-9-]/g, "-")}-${Math.floor(now / (windowS * 1000))}`;
}

/** Ask for a join at the end of this window; a second ask in the window is the same task. Never throws. */
export async function enqueueCubeJoin(domain: string, now = Date.now(), windowS = CUBE_JOIN_WINDOW_S): Promise<"asked" | "already" | "failed"> {
  try {
    const { getFunctions } = await import("firebase-admin/functions");
    const wait = windowS - Math.floor((now / 1000) % windowS);
    await getFunctions()
      .taskQueue(`locations/us-central1/functions/${CUBE_JOIN_FUNCTION}`)
      .enqueue({ domain }, { id: cubeJoinTaskId(domain, now, windowS), scheduleDelaySeconds: wait, dispatchDeadlineSeconds: 1_800 });
    return "asked";
  } catch (e) {
    if ((e as { code?: string }).code === "functions/task-already-exists") return "already";
    logger.warn("corpusCubeJoin could not be asked for; the map's clone figures stay as of the cubes' version", { domain, error: e instanceof Error ? e.message : String(e) });
    return "failed";
  }
}

// 8 GiB: the files, DuckDB's spill and the cubes all sit in /tmp, which is memory here. fda.gov's version 201
// (2.23 million documents) passed 4 GiB after six and a half minutes (PLAN, "How the deadline ended").
export const corpusCubeJoin = onTaskDispatched(
  { region: "us-central1", memory: "8GiB", cpu: 2, timeoutSeconds: 1_800, retryConfig: { maxAttempts: 3, minBackoffSeconds: 300 }, rateLimits: { maxConcurrentDispatches: 1 } },
  async (req) => {
    const { domain } = req.data as { domain: string };
    if (!/^[a-z0-9.-]+$/.test(domain ?? "")) return;
    await ensureApp();
    const { getFirestore } = await import("firebase-admin/firestore");
    const ref = getFirestore().collection("domains").doc(domain);
    const rec = (await ref.get()).data() as { archive?: { runId?: string; urlsFile?: boolean }; corpus?: { version?: number } } | undefined;
    const listing = rec?.archive?.runId;
    const version = rec?.corpus?.version;
    if (!listing || typeof version !== "number") return logger.info("corpusCubeJoin: nothing to join", { domain, listing: listing ?? null, version: version ?? null });
    if (rec?.archive?.urlsFile !== false) return logger.info("corpusCubeJoin: a listing with a URL list is mapped by domainFacets, which joins the clone itself", { domain });
    const st = await bucketStore(CORPUS_BUCKET);
    const t0 = Date.now();
    try {
      const r = await joinClone({ store: st, corpus: objectStoreOf(st), domain, listing, version, memoryGb: 2, threads: 2, log: (m, d) => logger.info(m, { domain, ...d }) });
      await ref.set({ cubeJoin: { version, ok: true, skipped: r.skipped ?? null, at: Date.now(), seconds: Math.round((Date.now() - t0) / 1000) } }, { merge: true });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await ref.set({ cubeJoin: { version, ok: false, error, at: Date.now() } }, { merge: true }).catch(() => {});
      throw e;
    }
  }
);
