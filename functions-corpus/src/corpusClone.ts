/**
 * The corpus cloner's callables (PLAN, "Step 5c"). Allowlist first, as every domain callable.
 *
 * `corpusCloneEstimate` `{ domain, selection }` → the estimate (clone/estimate.ts), written with its
 * plan under `runs/{domain}/estimates/{id}`. Nothing is fetched. A start that carries the id runs
 * exactly that plan; one whose verdict was `ask` must also carry `confirm: true`, and one whose
 * verdict was `refuse` cannot start. Every refusal is a sentence.
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { randomUUID } from "node:crypto";
import { requireAllowed } from "./vendor/allow.js";
import { CORPUS_BUCKET, DOMAIN_RE } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { checkSelection, estimateClone } from "./clone/estimate.js";
import type { MapRecordLite } from "./corpusFacets.js";
import { ensureApp } from "./app.js";

/** As the map's: the estimate reads the same files a drill-down reads, held on the instance's disk. */
export const ESTIMATE_OPTS = { region: "us-central1", memory: "8GiB", cpu: 2, timeoutSeconds: 300, concurrency: 2, maxInstances: 2 } as const;

export const corpusCloneEstimate = onCall(ESTIMATE_OPTS, async (request) => {
  requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
  const data = (request.data ?? {}) as { domain?: unknown; selection?: unknown };
  const domain = typeof data.domain === "string" ? data.domain.trim().toLowerCase() : "";
  if (!DOMAIN_RE.test(domain)) throw new HttpsError("invalid-argument", "domain required");
  const selection = checkSelection(data.selection);
  if ("refused" in selection) throw new HttpsError("invalid-argument", selection.refused);
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const rec = ((await getFirestore().collection("domains").doc(domain).get()).data() ?? {}) as MapRecordLite;
  const runId = rec.archive?.runId;
  if (!runId || !/^[\w-]{1,64}$/.test(runId)) throw new HttpsError("failed-precondition", "this domain has not been listed yet, so there is nothing to plan a clone from");
  const st = await bucketStore(CORPUS_BUCKET);
  const id = randomUUID().slice(0, 12);
  const t0 = Date.now();
  const r = await estimateClone({ listingStore: st, corpus: objectStoreOf(st), domain, listing: runId, version: rec.corpus?.version ?? null, selection, id });
  if ("refused" in r) throw new HttpsError("failed-precondition", r.refused);
  logger.info("corpusCloneEstimate", { domain, id, ms: Date.now() - t0, docs: r.estimate.fetch.cc.docs + r.estimate.fetch.wayback.docs, verdict: r.estimate.verdict });
  return { id, ...r.estimate };
});
