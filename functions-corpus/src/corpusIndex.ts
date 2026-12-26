/**
 * `corpusIndex`: the full-text index written after a publish (PLAN, "Step 6c"; read/tiers.ts). A
 * task, one domain at a time.
 *
 * **Who asks.** The corpus cloner's publish (clone/cloud.ts): its own parts and the mini's replay
 * parts, which it publishes. It asks through `enqueueIndex`, which never throws into a publish. A
 * default cloner's part gets its segment when this task next runs for the domain: a version's index
 * needs every one of its parts' segments, and builds those that are missing.
 *
 * **Coalesced,** as the cube join is: one task a domain a 15-minute window, run at its end, for the
 * version current then. It also writes the `v{n}.json` of each earlier version that has none, newest
 * first and at most `BACKFILL` of them, so a version published inside a window is indexed too. Every
 * segment is built once and kept; a version's file is written once.
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { ensureCopies, indexVersion, readVersionIndex, type IndexReport } from "./read/tiers.js";
import { ensureHeld } from "./read/heldFile.js";
import type { ObjectStore } from "./vendor/objectStore.js";
import type { DuckDBConnection } from "@duckdb/node-api";
import { ensureApp } from "./app.js";

export const INDEX_FUNCTION = "corpusIndex";
export const INDEX_WINDOW_S = 15 * 60;
/** Earlier versions given their `v{n}.json` by one task, at most. */
export const BACKFILL = 50;

export function indexTaskId(domain: string, now = Date.now()): string {
  return `index-${domain.replace(/[^a-z0-9-]/g, "-")}-${Math.floor(now / (INDEX_WINDOW_S * 1000))}`;
}

/** Ask for the domain's index at the end of this window; a second ask in the window is the same task. Never throws. */
export async function enqueueIndex(domain: string, now = Date.now()): Promise<"asked" | "already" | "failed"> {
  try {
    const { getFunctions } = await import("firebase-admin/functions");
    const wait = INDEX_WINDOW_S - Math.floor((now / 1000) % INDEX_WINDOW_S);
    await getFunctions()
      .taskQueue(`locations/us-central1/functions/${INDEX_FUNCTION}`)
      .enqueue({ domain }, { id: indexTaskId(domain, now), scheduleDelaySeconds: wait, dispatchDeadlineSeconds: 1_800 });
    return "asked";
  } catch (e) {
    if ((e as { code?: string }).code === "functions/task-already-exists") return "already";
    logger.warn("corpusIndex could not be asked for; search reads the parts' own segments where they exist", { domain, error: e instanceof Error ? e.message : String(e) });
    return "failed";
  }
}

/**
 * Index `version`, with its copies' segments (copies.ts; an earlier version's are made when asked for,
 * by the reader) and its held file (heldFile.ts), and the earlier versions without a `v{n}.json` (newest first, at most `backfill`,
 * stopping at the first that has one). Returns each version's report.
 */
export async function indexDomain(o: { c: DuckDBConnection; st: ObjectStore; domain: string; version: number; tiers?: readonly number[]; backfill?: number; scratch?: string }): Promise<IndexReport[]> {
  const out: IndexReport[] = [];
  const limit = o.backfill ?? BACKFILL;
  for (let v = o.version; v >= 1 && out.length <= limit; v--) {
    if (v < o.version && (await readVersionIndex(o.st, o.domain, v))) break;
    const tmp = mkdtempSync(join(o.scratch ?? tmpdir(), `index-${v}-`));
    out.push(await indexVersion({ c: o.c, st: o.st, domain: o.domain, version: v, tmp, tiers: o.tiers }));
    // A layout-1 version has no index, and nothing before it does either.
    if (!out.at(-1)!.index) break;
    if (v === o.version) {
      const n = await ensureCopies({ c: o.c, st: o.st, domain: o.domain, version: v, tmp: mkdtempSync(join(o.scratch ?? tmpdir(), `copies-${v}-`)) });
      if (n !== null) out.at(-1)!.copies = n;
      // Only faster with it: a version whose file could not be made is indexed all the same, and says so.
      try {
        const bytes = await ensureHeld({ c: o.c, st: o.st, domain: o.domain, version: v, tmp: mkdtempSync(join(o.scratch ?? tmpdir(), `held-${v}-`)) });
        if (bytes !== null) out.at(-1)!.heldBytes = bytes;
      } catch (e) {
        out.at(-1)!.heldError = e instanceof Error ? e.message : String(e);
      }
    }
  }
  return out;
}

export const corpusIndex = onTaskDispatched(
  // 16 GiB: indexing fda.gov's size in one process peaked at 8.2 GB resident (PLAN, "Step 6c").
  { region: "us-central1", memory: "16GiB", cpu: 4, timeoutSeconds: 1_800, retryConfig: { maxAttempts: 3, minBackoffSeconds: 300 }, rateLimits: { maxConcurrentDispatches: 1 } },
  async (req) => {
    const { domain } = req.data as { domain: string };
    if (!/^[a-z0-9.-]+$/.test(domain ?? "")) return;
    await ensureApp();
    const { getFirestore } = await import("firebase-admin/firestore");
    const version = ((await getFirestore().collection("domains").doc(domain).get()).data() as { corpus?: { version?: number } } | undefined)?.corpus?.version;
    if (!version) return;
    const { DuckDBInstance } = await import("@duckdb/node-api");
    // A tier-2 merge sorts about 500 million postings at fda.gov's size: DuckDB spills past its limit.
    const db = await DuckDBInstance.create(":memory:", { threads: "2", memory_limit: "5GB", temp_directory: join(tmpdir(), "duck-index") });
    const c = await db.connect();
    const st = objectStoreOf(await bucketStore(CORPUS_BUCKET));
    const reports = await indexDomain({ c, st, domain, version });
    for (const r of reports) if (r.heldError) logger.error("corpusIndex: no held file", { domain, version: r.version, error: r.heldError });
    for (const r of reports) logger.info("corpusIndex", { domain, version: r.version, built: r.built.length, merged: r.merged, reused: r.reused, segments: r.index?.segments.length ?? 0, seconds: r.seconds, copies: r.copies ?? null, heldBytes: r.heldBytes ?? null });
  }
);
