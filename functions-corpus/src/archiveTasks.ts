/**
 * The Archive worker's cloud side (PLAN, "Step 5c" item 5).
 *
 * - **`corpusArchiveJob`** makes a listing's `wayback-list` job. The listing (default codebase)
 *   enqueues it as it enqueues `corpusMerge`, with the stage's checkpoint and its next part number; the
 *   job carries this build's version, so the mini runs it with the extraction and stage code of the
 *   same build. Idempotent: a job of that id already made is left as it is.
 * - **`corpusArchiveWorker`** is the worker's second entry point: deployed, and switched off unless
 *   `ARCHIVE_TASK_ENTRY` is `on`. Even on, it claims as the "cloud" address, and every job made today
 *   says `where: ["home"]`, so it runs none of them (`pickJob`; test/archive.test.mjs's must-not).
 */
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { firestoreJobStore, newJob, type FirestoreLike } from "./archive/jobs.js";
import { gateHandle, type UploadMode } from "./archive/gate.js";
import { settle } from "./archive/settle.js";
import { runOnce, taskEntryEnabled } from "./archive/worker.js";
import { CLOUD_LIMITS } from "./clone/extract.js";
import { buildVersion } from "./clone/cloud.js";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { ensureApp } from "./app.js";

/** The id the listing reads back: one wayback-list job a listing run and attempt. */
export const waybackListJobId = (domain: string, runId: string, n: number) => `wblist-${domain}-${runId}-${n}`;

export const corpusArchiveJob = onTaskDispatched({ region: "us-central1", memory: "256MiB", retryConfig: { maxAttempts: 5, minBackoffSeconds: 30 } }, async (req) => {
  const d = req.data as { domain: string; runId: string; n: number; checkpoint: unknown; partsFrom: number; dir: string };
  if (!/^[a-z0-9.-]+$/.test(d.domain) || !/^[\w-]{1,64}$/.test(d.runId) || !d.dir?.startsWith(`runs/${d.domain}/list-`)) {
    logger.warn("corpusArchiveJob: refused a malformed request", { domain: d.domain, runId: d.runId });
    return;
  }
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const jobs = firestoreJobStore(getFirestore() as unknown as FirestoreLike);
  const id = waybackListJobId(d.domain, d.runId, d.n);
  if (await jobs.get(id)) return;
  await jobs.create([
    newJob({ id, kind: "wayback-list", version: buildVersion(), domain: d.domain, runId: d.runId, input: { checkpoint: d.checkpoint, partsFrom: d.partsFrom, dir: d.dir }, output: `${d.dir}/wb/`, paceKey: "web.archive.org#cdx", now: Date.now() }),
  ]);
  logger.info("corpusArchiveJob", { id, version: buildVersion() });
});

export const corpusArchiveWorker = onTaskDispatched({ region: "us-central1", memory: "1GiB", timeoutSeconds: 1_800, retryConfig: { maxAttempts: 1 } }, async () => {
  if (!taskEntryEnabled(process.env)) {
    logger.info("corpusArchiveWorker: switched off (ARCHIVE_TASK_ENTRY is not on); nothing claimed");
    return;
  }
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const { gcsStore } = await import("./vendor/objectStore.js");
  const store = gcsStore(CORPUS_BUCKET);
  const me = { worker: `cloud:${process.env.K_REVISION ?? "local"}`, address: "cloud", version: buildVersion() };
  const jobs = firestoreJobStore(getFirestore() as unknown as FirestoreLike);
  const r = await runOnce({
    me,
    jobs,
    storeFor: () => store,
    settle: async (job) => {
      const ck = await settle(store, job);
      if (ck === job.checkpoint) return job;
      await jobs.renew(job.id, me, Date.now(), ck);
      return { ...job, checkpoint: ck };
    },
    now: Date.now,
    sleep: (ms) => new Promise((res) => setTimeout(res, ms)),
    localMinutes: () => new Date().getUTCHours() * 60 + new Date().getUTCMinutes(),
    rssMb: () => process.memoryUsage().rss / 1048576,
    room: () => ({ ok: true, reading: { cloud: true } }),
    stopping: () => false,
    log: (msg, data) => logger.info(`corpusArchiveWorker: ${msg}`, data ?? {}),
    settings: { quiet: null, replayGapMs: 1_000, cdxGapMs: 2_500, limits: CLOUD_LIMITS, shardBytes: 1024 * 1024, rssMaxMb: 900, idleMs: 0 },
  });
  logger.info("corpusArchiveWorker", { turn: r.turn, job: r.job?.id ?? null });
});

/**
 * Who Cloud Run lets through to the gate: the one account the operator approved (2026-11-25), the one
 * the mini already holds.
 *
 * Firebase rewrites a function's invoker policy on every deploy. With `invoker: "private"` it wrote an
 * empty policy: the run.invoker binding made by hand on 2026-11-25 was gone at the next deploy, two
 * minutes later. So the account is declared here and each deploy writes it.
 * It is a constant, not `process.env.ARCHIVE_GATE_SA`: the CLI reads this file with Firebase's own
 * variables only, not `.env` (firebase-tools 14.26, deploy/functions/prepare.js), so an env value would
 * be absent at deploy and give "private" again. `ARCHIVE_GATE_SA` stays the switch: unset, the gate
 * refuses this account too.
 */
export const GATE_INVOKER = "onebrowser@your-project-id.iam.gserviceaccount.com";

/**
 * The mini's only door (archive/gate.ts). Cloud Run lets through only `GATE_INVOKER`, and the gate
 * then lets through only `ARCHIVE_GATE_SA`.
 * `ARCHIVE_GATE_UPLOAD`: "post" (unset: the gate writes each object itself, which needs nothing new)
 * or "signed" (V4 signed URLs; the runtime account must be able to sign: see PLAN).
 */
export const corpusArchiveGate = onRequest({ region: "us-central1", invoker: [GATE_INVOKER], memory: "512MiB", timeoutSeconds: 120, concurrency: 8, maxInstances: 2 }, async (req, res) => {
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const { getStorage } = await import("firebase-admin/storage");
  const { gcsStore } = await import("./vendor/objectStore.js");
  const bucket = getStorage().bucket(CORPUS_BUCKET);
  const upload: UploadMode = (process.env.ARCHIVE_GATE_UPLOAD ?? "").trim() === "signed" ? "signed" : "post";
  const out = await gateHandle(
    { method: req.method, path: req.path, query: req.query as Record<string, string>, headers: req.headers, body: (req as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0) },
    {
      jobs: firestoreJobStore(getFirestore() as unknown as FirestoreLike),
      store: gcsStore(CORPUS_BUCKET),
      async putNew(path, data, contentType) {
        try {
          await bucket.file(path).save(data, { contentType, resumable: false, preconditionOpts: { ifGenerationMatch: 0 } });
          return "written";
        } catch (e) {
          if ((e as { code?: number }).code === 412) return "exists";
          throw e;
        }
      },
      async sign(path, action, contentType) {
        const ext = action === "write" ? { "x-goog-if-generation-match": "0" } : {};
        const [url] = await bucket.file(path).getSignedUrl({ version: "v4", action, expires: Date.now() + 15 * 60_000, ...(action === "write" ? { contentType, extensionHeaders: ext } : {}) });
        return { url, headers: action === "write" ? { "content-type": contentType, ...ext } : {} };
      },
      account: (process.env.ARCHIVE_GATE_SA ?? "").trim() || null,
      upload,
      now: Date.now,
    }
  );
  if (out.status >= 400) logger.warn("corpusArchiveGate refused", { path: req.path, status: out.status, why: (out.json as { refused?: string } | undefined)?.refused });
  res.status(out.status);
  if (out.bytes) res.type("application/octet-stream").send(out.bytes);
  else res.json(out.json ?? {});
});
