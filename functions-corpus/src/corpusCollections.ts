/**
 * `corpusCollections`: a domain's captures in the public collections that cover it (clone/collections.ts, captures.ts),
 * read from their indexes and kept beside its listings, for the cloner's plans. A task, one domain at a time.
 *
 * **Who asks.** The merge of a domain's listing (corpusMerge.ts), so a newly listed `.gov` or `.mil` domain has
 * them by its first plan; and an operator's task, `{ domain }`, for one listed before. A domain no collection
 * covers is not asked for. Asking never fails a listing: a plan without them reads the Wayback Machine, as before.
 *
 * A domain already collected is not read again (these crawls are finished ones, and their indexes do not
 * change) unless the task says `again: true` or the collection has a crawl the last collecting did not read.
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { CORPUS_BUCKET, DOMAIN_RE } from "./corpusMerge.js";
import { bucketStore, type MergeStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { collect } from "./clone/collect.js";
import { collectionDir, type CollectionIndex } from "./clone/captures.js";
import { collectionsFor, type Collection } from "./clone/collections.js";

/** Whether a domain's captures in a collection still have to be read. */
export async function wantsCollecting(st: MergeStore, domain: string, c: Collection): Promise<boolean> {
  const b = await objectStoreOf(st).read(`${collectionDir(domain, c.id)}current.json`);
  if (!b) return true;
  const have = new Set((JSON.parse(b.toString("utf8")) as CollectionIndex).crawls.map((x) => x.crawl));
  return c.crawls.some((x) => !have.has(x));
}

export const corpusCollections = onTaskDispatched(
  { region: "us-central1", memory: "8GiB", cpu: 2, timeoutSeconds: 1_800, retryConfig: { maxAttempts: 4, minBackoffSeconds: 300 }, rateLimits: { maxConcurrentDispatches: 1 } },
  async (req) => {
    const d = (req.data ?? {}) as { domain?: unknown; again?: unknown; run?: unknown };
    const domain = typeof d.domain === "string" ? d.domain.trim().toLowerCase() : "";
    // The run's name is the task's, so a retry goes on from the crawls already written.
    const run = typeof d.run === "string" && /^[\w-]{1,64}$/.test(d.run) ? d.run : String(req.id ?? "").split("/").at(-1)!.replace(/[^\w-]/g, "").slice(0, 64);
    if (!DOMAIN_RE.test(domain) || !run) return logger.warn("corpusCollections: refused", { domain, run });
    const st = await bucketStore(CORPUS_BUCKET);
    for (const collection of collectionsFor(domain)) {
      if (d.again !== true && !(await wantsCollecting(st, domain, collection))) {
        logger.info("corpusCollections: held already", { domain, collection: collection.id });
        continue;
      }
      const t0 = Date.now();
      const r = await collect({ store: st, collection, domain, run, log: (m, f) => logger.info(`corpusCollections ${m}`, f) });
      logger.info("corpusCollections", { ...r, seconds: Math.round((Date.now() - t0) / 1000) });
    }
  }
);
