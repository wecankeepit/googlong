/**
 * `corpusFacets`: the map of a listing too large for its URL list (PLAN, "Step 4b"). Same request
 * and answer as the default codebase's `domainFacets`, so the page's code is the same either way; the
 * page asks this one when the domain's record says the listing has no URL list
 * (`archive.urlsFile === false`). The answer is facets/answer.ts's: the cubes, then the files.
 *
 * **Allowlist first**, as every domain callable checks it: `requireAllowed`, vendored verbatim from
 * functions/src/common.ts (scripts/vendor-archive-client.mjs). It takes no path: it reads the artifact
 * the domain's record names, `corpora/{domain}/archive/{runId}/`, and nothing else.
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { requireAllowed } from "./vendor/allow.js";
import { CORPUS_BUCKET, DOMAIN_RE } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { corpusFacetsAnswer, type Timing } from "./facets/answer.js";
import type { FacetsAsOf } from "./vendor/facets.js";
import { ensureApp } from "./app.js";

/**
 * 8 GiB and 2 vCPU: the cubes of a listing fda.gov's size are a few hundred thousand rows, and a
 * drill-down holds at most `DRILL_ROWS` rows and `DRILL_PATHS` paths beside DuckDB; the files it reads
 * are kept on the instance's disk, which is memory. 300 s: a cold instance downloads its cubes and a
 * drill-down its files; the page waits as long.
 */
export const FACETS_OPTS = { region: "us-central1", memory: "8GiB", cpu: 2, timeoutSeconds: 300, concurrency: 4, maxInstances: 4 } as const;

export interface MapRecordLite {
  archive?: { runId: string; listedAt: string; urls?: number; urlsFile?: boolean } | null;
  corpus?: { version: number; builtAt: string } | null;
}

/** The listing's artifact, from the domain's record; or why there is none. */
export function artifactOf(domain: string, rec: MapRecordLite): string | { refused: string } {
  const runId = rec.archive?.runId;
  if (!runId || !/^[\w-]{1,64}$/.test(runId)) return { refused: "this domain has not been listed yet, so there is no map of its files" };
  return `corpora/${domain}/archive/${runId}/`;
}

const asOfOf = (rec: MapRecordLite): FacetsAsOf => ({ listedAt: rec.archive?.listedAt ?? null, corpusVersion: rec.corpus?.version ?? null, corpusBuiltAt: rec.corpus?.builtAt ?? null });

let served = 0;

export const corpusFacets = onCall(FACETS_OPTS, async (request) => {
  requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
  const raw = (request.data as { domain?: unknown } | null)?.domain;
  const domain = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!DOMAIN_RE.test(domain)) throw new HttpsError("invalid-argument", "domain required");
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const rec = ((await getFirestore().collection("domains").doc(domain).get()).data() ?? {}) as MapRecordLite;
  const dir = artifactOf(domain, rec);
  if (typeof dir !== "string") throw new HttpsError("failed-precondition", dir.refused);
  const t: Timing = {};
  const t0 = Date.now();
  const r = await corpusFacetsAnswer(await bucketStore(CORPUS_BUCKET), dir, domain, asOfOf(rec), request.data, t);
  logger.info("corpusFacets", { corpusFacets: true, domain, ms: Date.now() - t0, cold: served++ === 0, ...t, refused: "refused" in r });
  if ("refused" in r) throw new HttpsError("invalid-argument", r.refused);
  return r;
});
