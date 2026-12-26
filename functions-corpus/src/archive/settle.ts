/**
 * Settling a claim (PLAN, "Step 5c" item 5), done by the cloud on the worker's behalf, since the
 * worker may write only its own attempt's objects: when a replay job is claimed again after its last
 * holder died with a part open, that part is closed here from the checkpoint (the shards the
 * checkpoint names, its manifest and `part.json`), and the new attempt starts a part of its own at
 * the checkpoint's cursor. A shard the dead holder uploaded after its last checkpoint is left out of
 * the manifest, and its pages are replayed again.
 */
import { gunzipSync } from "node:zlib";
import type { ObjectStore } from "../vendor/objectStore.js";
import { writeJsonl } from "../vendor/objectStore.js";
import { partBase } from "../vendor/corpusLayout.js";
import type { ManifestLine } from "../vendor/clone-parts.js";
import type { PartMeta } from "../vendor/publish.js";
import { attemptPart, type ArchiveJob } from "./jobs.js";
import type { ReplayCheckpoint } from "./runners.js";

/** The checkpoint a new attempt starts from: a dead attempt's open part closed. Unchanged when there is none. */
export async function settle(st: ObjectStore, job: ArchiveJob, builtAt = new Date().toISOString()): Promise<ReplayCheckpoint | null> {
  const ck = job.checkpoint as ReplayCheckpoint | null;
  if (job.kind !== "replay" || !ck?.part || !job.claim || ck.attempt === job.claim.attempt) return ck;
  const part = attemptPart(job, ck.attempt);
  const base = partBase(job.domain, part);
  const rows = ck.part.rows ? (gunzipSync(Buffer.from(ck.part.rows, "base64")).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) as ManifestLine[]) : [];
  if (!rows.length) return { ...ck, part: null };
  await writeJsonl(st, `${base}/manifest.jsonl.gz`, rows.map((m) => JSON.stringify(m)));
  const meta: PartMeta = { layout: 3, domain: job.domain, part, builtAt, pages: rows.length, words: ck.part.words, shards: ck.part.shard, texts: new Set(rows.map((x) => x.id)).size };
  await st.write(`${base}/part.json`, JSON.stringify(meta, null, 1), "application/json");
  return { ...ck, part: null, parts: [...ck.parts, { part, docs: rows.length, failed: 0 }] };
}
