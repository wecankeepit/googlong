/**
 * Archive jobs (`archiveJobs/{jobId}`, PLAN "Step 5c" item 5): work for whoever may make requests to
 * web.archive.org, today the mini alone (`where: ["home"]`).
 *
 * The claim's rules are one pure function (`pickJob`), used by the Firestore store and the memory
 * store alike, so the tests' store and the real one cannot decide differently:
 * - a job is claimable when `queued`; `waiting` with its `retryAt` passed; or `claimed` with its lease
 *   lapsed (its worker died: the job is recovered from its last checkpoint);
 * - only a job whose `where` names the worker's address class;
 * - only a job of the worker's own build (`version`); another build's is left, and said;
 * - one claimer an address a `paceKey`: while another live claim from the same address holds the
 *   pace key, none of that key is claimed.
 * Firestore needs nothing added: the claim reads `archiveJobs` by `state` (a single-field index,
 * automatic) and decides among at most `CLAIM_SCAN` in code.
 */
import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";

export const JOB_LEASE_MS = 5 * 60_000;
export const JOB_RENEW_MS = 60_000;
export const JOB_MAX_ATTEMPTS = 3;
export const CLAIM_SCAN = 50;
/** Finished jobs go after this long, when the advised TTL is set on `expireAt`. */
export const JOB_TTL_MS = 30 * 24 * 3_600_000;
/** A stop for an hour: a 429, or a refused or dropped connection, from the home address. */
export const HOME_STOP_MS = 3_600_000;

export type JobKind = "replay" | "wayback-list" | "wayback-probe";
export type JobState = "queued" | "claimed" | "waiting" | "done" | "failed" | "cancelled";

export interface ArchiveJob {
  id: string;
  kind: JobKind;
  where: string[];
  version: string;
  domain: string;
  runId: string;
  /** `replay`: the input object; `wayback-list`: the listing's checkpoint and its next part number; `wayback-probe`: the probe's name (`PROBE_QUERIES`). */
  input: { path?: string; checkpoint?: unknown; partsFrom?: number; dir?: string; probe?: string };
  /**
   * Where it writes. `replay`: the part's base name, `corpora/{domain}/parts/{runId}-wb{n}`; each
   * attempt writes its own part, `{output}-a{attempt}/`, so nothing is ever overwritten.
   * `wayback-list`: the listing's `wb/` folder, at numbers the gate hands out (`allocate`).
   */
  output: string;
  paceKey: string;
  /**
   * What a worker must have to run it (absent: nothing). `ocr`: a replay with PDFs, claimed only by a
   * worker whose node has the OCR command (`ONEBROWSER_OCR`, contract home-fetch §9.4): elsewhere its
   * scans would fail as "no text layer" for want of it.
   */
  needs?: "ocr"[];
  state: JobState;
  claim: { worker: string; address: string; leaseUntil: number; attempt: number; firstPart?: number } | null;
  /** `wayback-list`: the next part number to hand out; never handed out twice. */
  nextPart?: number;
  attempts: number;
  /**
   * Claims ever made, which number the attempts (`claim.attempt`) and so name a replay's parts. Never
   * given back: a stop for an hour gives back the attempt (`attempts`) but not its number, so the next
   * claim's part has a name of its own.
   */
  claims?: number;
  /** Errors in a row; `failed` after `JOB_MAX_ATTEMPTS`. */
  errors: number;
  checkpoint: unknown;
  retryAt: number | null;
  report: unknown;
  createdAt: number;
  updatedAt: number;
  expireAt: Date | null;
}

export interface Me {
  worker: string;
  /** The address class: "home" on the mini, "cloud" in a Cloud Run instance. */
  address: string;
  version: string;
  /** The node has the OCR command, so it may claim a job that `needs` it. */
  ocr?: boolean;
}

const live = (j: ArchiveJob, now: number) => j.state === "claimed" && !!j.claim && j.claim.leaseUntil > now;

/** Which of these jobs `me` may claim now, and why others were passed over (another build's, said once). */
export function pickJob(jobs: ArchiveJob[], me: Me, now: number): { job: ArchiveJob | null; otherBuild: ArchiveJob[] } {
  const busy = new Set(jobs.filter((j) => live(j, now) && j.claim!.address === me.address).map((j) => j.paceKey));
  const otherBuild: ArchiveJob[] = [];
  const ready = jobs
    .filter((j) => j.where.includes(me.address))
    .filter((j) => j.state === "queued" || (j.state === "waiting" && (j.retryAt ?? 0) <= now) || (j.state === "claimed" && !live(j, now)))
    .filter((j) => {
      if (j.version === me.version) return true;
      otherBuild.push(j);
      return false;
    })
    .filter((j) => !busy.has(j.paceKey))
    .filter((j) => (j.needs ?? []).every((n) => n === "ocr" && me.ocr === true))
    .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  return { job: ready[0] ?? null, otherBuild };
}

/** The claim applied: the job's next attempt, leased to `me`. */
export function claimed(j: ArchiveJob, me: Me, now: number): ArchiveJob {
  const next = j.nextPart ?? j.input.partsFrom ?? 0;
  const n = (j.claims ?? j.attempts) + 1;
  return { ...j, state: "claimed", claim: { worker: me.worker, address: me.address, leaseUntil: now + JOB_LEASE_MS, attempt: n, firstPart: next }, nextPart: next, claims: n, attempts: j.attempts + 1, updatedAt: now };
}

/**
 * A replay job with a PDF among its captures needs a worker with the OCR command (jobs.ts `needs`): its
 * scans are read there, and fail as "no text layer" anywhere else (contract home-fetch §9.4).
 */
export function replayNeedsOcr(items: readonly { original: string; url: string; cls: string }[]): boolean {
  return items.some((x) => x.cls === "document" || /\.pdf(?:[?#]|$)/i.test(x.original) || /\.pdf(?:[?#]|$)/i.test(x.url));
}

/** A replay attempt's part: `{runId}-wb{n}-a{attempt}`. */
export const attemptPart = (j: Pick<ArchiveJob, "output">, attempt: number) => `${j.output.replace(/\/+$/, "").split("/").pop()}-a${attempt}`;

/**
 * Whether `name` is an object this claim may write: its own attempt's part (shards, manifest,
 * part.json) for a replay; a part number handed to this attempt for a wayback-list. Nothing else:
 * no other job's, no other attempt's, no published object.
 */
export function ownsName(j: ArchiveJob, name: string): boolean {
  if (!j.claim) return false;
  if (j.kind === "replay") {
    const base = `corpora/${j.domain}/parts/${attemptPart(j, j.claim.attempt)}/`;
    if (!j.output.startsWith(`corpora/${j.domain}/parts/`) || !name.startsWith(base)) return false;
    return /^(text\/\d{5}\.jsonl\.gz|manifest\.jsonl\.gz|part\.json)$/.test(name.slice(base.length));
  }
  const m = /^(.*)\/(\d{5})\.jsonl\.gz$/.exec(name);
  if (!m || `${m[1]}/` !== j.output || !j.output.startsWith(`runs/${j.domain}/list-`)) return false;
  const n = Number(m[2]);
  return n >= (j.claim.firstPart ?? 0) && n < (j.nextPart ?? 0);
}

export type Outcome =
  | { done: unknown }
  /** Given back until `retryAt`. `more`: only this job waits; another job may be run now (the worker's own, not reported to the gate). */
  | { waiting: string; retryAt: number; more?: true }
  | { error: string }
  /** Given back unrun (a quiet window, memory pressure, a stop): no attempt spent. */
  | { release: string };

/** A report applied: done, waiting, failed after `JOB_MAX_ATTEMPTS` errors in a row, or given back. */
export function reported(j: ArchiveJob, o: Outcome, now: number): ArchiveJob {
  const base = { ...j, claim: null, updatedAt: now };
  if ("done" in o) return { ...base, state: "done", report: o.done, errors: 0, retryAt: null, expireAt: new Date(now + JOB_TTL_MS) };
  if ("waiting" in o) return { ...base, state: "waiting", report: { waiting: o.waiting }, retryAt: o.retryAt, attempts: j.attempts - 1 };
  if ("release" in o) return { ...base, state: "queued", report: { released: o.release }, attempts: j.attempts - 1 };
  const errors = j.errors + 1;
  return errors >= JOB_MAX_ATTEMPTS
    ? { ...base, state: "failed", errors, report: { error: o.error }, expireAt: new Date(now + JOB_TTL_MS) }
    : { ...base, state: "queued", errors, report: { error: o.error } };
}

export interface JobStore {
  /** Claim one job for `me`, in a transaction; and the jobs of another build passed over. */
  claim(me: Me, now: number): Promise<{ job: ArchiveJob | null; otherBuild: ArchiveJob[] }>;
  /** Extend the lease, and save a checkpoint with it; false when the job is no longer `me`'s. */
  renew(id: string, me: Me, now: number, checkpoint?: unknown): Promise<boolean>;
  report(id: string, me: Me, o: Outcome, now: number): Promise<boolean>;
  /** Hand the holder of a wayback-list job its next part number; null when the job is not `me`'s. */
  allocate(id: string, me: Me, now: number): Promise<number | null>;
  create(jobs: ArchiveJob[]): Promise<void>;
  get(id: string): Promise<ArchiveJob | null>;
  /** Jobs of a run (the cloner's status and cancel). */
  ofRun(domain: string, runId: string): Promise<ArchiveJob[]>;
  cancel(id: string, now: number): Promise<void>;
}

/** A new job, queued. */
export function newJob(o: Pick<ArchiveJob, "id" | "kind" | "version" | "domain" | "runId" | "input" | "output" | "paceKey" | "needs"> & { where?: string[]; now: number }): ArchiveJob {
  return {
    id: o.id, kind: o.kind, where: o.where ?? ["home"], version: o.version, domain: o.domain, runId: o.runId, input: o.input, output: o.output, paceKey: o.paceKey,
    ...(o.needs?.length ? { needs: o.needs } : {}),
    state: "queued", claim: null, attempts: 0, errors: 0, checkpoint: null, retryAt: null, report: null, createdAt: o.now, updatedAt: o.now, expireAt: null,
  };
}

/**
 * A job moved to another build: the one step that lets a job outlive a worker update when nothing it
 * writes has changed (scripts/move-job-build.mjs; first for fda.gov's Wayback job, 2026-12-01, when the
 * contract's window stop came in mid-listing). Only from the build named, only while no worker holds
 * it (queued or waiting), never a finished one; every move is recorded on the job. A string is the
 * reason it was refused.
 */
export function movedToBuild(j: ArchiveJob, from: string, to: string, now: number): ArchiveJob | string {
  if (!/^[0-9a-f]{12}$/.test(to)) return `"${to}" is not a build version`;
  if (j.version !== from) return `the job is build ${j.version}, not ${from}`;
  if (from === to) return "the job is already that build";
  if (j.state !== "queued" && j.state !== "waiting") return `the job is ${j.state}; only a queued or waiting job is moved (a claimed one is given back first)`;
  const moved = [...((j as ArchiveJob & { moved?: unknown[] }).moved ?? []), { from, to, at: now }];
  return { ...j, version: to, updatedAt: now, moved } as ArchiveJob;
}

/**
 * A resumeKey in the Archive's real form (seen 2026-12-03 by the `key` probe): the text
 * `<urlkey> <timestamp>`, zlib-compressed, as URL-safe base64 without padding. Another zlib build may
 * give other characters for the same text; the Archive reads both (the agreed restart key was the
 * onebrowser manager's characters). The URL-encoded form the documentation gives was refused with a
 * 400 on 2026-12-03.
 */
export const madeResumeKey = (urlkey: string, timestamp: string) => deflateSync(Buffer.from(`${urlkey} ${timestamp}`)).toString("base64url");

/**
 * A Wayback listing job set back to the whole-domain chain at an address, after the split rule gave
 * that chain up and dropped its resumeKey (fda.gov, 2026-12-03; scripts/restart-wayback.mjs; agreed
 * once in the contract). The key is made, not handed out, so the checkpoint carries `expect`: the
 * stage keeps nothing of a first answer that does not begin at or after `urlkey` and under `under`.
 * The slices queued by the split are dropped; the counts of what was read and kept stay. Only while no
 * worker holds the job; recorded on the job (`repaired`). A string is the reason it was refused.
 */
export function restartedAt(j: ArchiveJob, o: { urlkey: string; under: string; timestamp?: string; resume?: string }, now: number): ArchiveJob | string {
  if (j.kind !== "wayback-list") return `the job is a ${j.kind}, not a Wayback listing`;
  if (j.state !== "queued" && j.state !== "waiting") return `the job is ${j.state}; only a queued or waiting job is repaired`;
  if (!o.urlkey.startsWith(o.under) || !/^[a-z0-9,.-]+\)\//.test(o.under)) return `"${o.under}" is not a urlkey prefix of "${o.urlkey}"`;
  const timestamp = o.timestamp ?? "19960101000000";
  if (!/^\d{14}$/.test(timestamp)) return `"${timestamp}" is not a 14-digit timestamp`;
  if (o.resume !== undefined && (o.resume === "" || /\s/.test(o.resume))) return "the resume key given is empty or holds a space";
  const held = j.checkpoint as { ck?: Record<string, unknown>; recent?: string } | null;
  const was = (held?.ck ?? (j.input as { checkpoint?: Record<string, unknown> }).checkpoint) as Record<string, unknown> | undefined;
  if (!was) return "the job has no checkpoint to repair";
  const { shard, queue, failed, shards, open: _open, limit: _limit, keyMissed: _missed, note: _note, unreachable: _un, ...kept } = was;
  const ck = {
    ...kept,
    state: "running",
    resume: o.resume ?? madeResumeKey(o.urlkey, timestamp),
    expect: { from: o.urlkey, under: o.under },
    errors: 0,
    stalled: 0,
    unreached: 0,
    limited: 0,
    // The chain has begun: its requests so far are the whole domain's.
    shardRequests: Number(was.requests ?? 0),
    shardRows: Number(was.rows ?? 0),
  };
  const repaired = [
    ...((j as ArchiveJob & { repaired?: unknown[] }).repaired ?? []),
    { at: now, urlkey: o.urlkey, under: o.under, timestamp, ...(o.resume !== undefined ? { given: true } : {}), from: { shard: (shard as { id?: string } | undefined)?.id ?? null, queued: Array.isArray(queue) ? queue.length : 0, failed: Array.isArray(failed) ? failed.length : 0, shards: shards ?? null } },
  ];
  // Claimable at once: a stop before the repair may have left the retry a day ahead (2026-12-03).
  return { ...j, checkpoint: { ck, recent: "" }, updatedAt: now, retryAt: now, repaired } as ArchiveJob;
}

/** A memory store with the Firestore store's semantics (transactions serialised): for tests, and a dry run. */
export function memJobStore(): JobStore & { jobs: Map<string, ArchiveJob> } {
  const jobs = new Map<string, ArchiveJob>();
  let chain = Promise.resolve();
  const tx = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const run = chain.then(fn);
    chain = run.then(() => undefined, () => undefined);
    return run;
  };
  const mine = (id: string, me: Me, now: number) => {
    const j = jobs.get(id);
    return j && j.state === "claimed" && j.claim?.worker === me.worker && j.claim.leaseUntil > now ? j : null;
  };
  return {
    jobs,
    claim: (me, now) =>
      tx(() => {
        const r = pickJob([...jobs.values()].filter((j) => ["queued", "waiting", "claimed"].includes(j.state)).slice(0, CLAIM_SCAN), me, now);
        if (r.job) jobs.set(r.job.id, claimed(r.job, me, now));
        return { job: r.job ? jobs.get(r.job.id)! : null, otherBuild: r.otherBuild };
      }),
    renew: (id, me, now, checkpoint) =>
      tx(() => {
        const j = mine(id, me, now);
        if (!j) return false;
        jobs.set(id, { ...j, claim: { ...j.claim!, leaseUntil: now + JOB_LEASE_MS }, ...(checkpoint !== undefined ? { checkpoint } : {}), updatedAt: now });
        return true;
      }),
    report: (id, me, o, now) =>
      tx(() => {
        const j = mine(id, me, now);
        if (!j) return false;
        jobs.set(id, reported(j, o, now));
        return true;
      }),
    allocate: (id, me, now) =>
      tx(() => {
        const j = mine(id, me, now);
        if (!j) return null;
        const n = j.nextPart ?? 0;
        jobs.set(id, { ...j, nextPart: n + 1, updatedAt: now });
        return n;
      }),
    create: (xs) => tx(() => void xs.forEach((j) => jobs.set(j.id, structuredClone(j)))),
    get: async (id) => jobs.get(id) ?? null,
    ofRun: async (domain, runId) => [...jobs.values()].filter((j) => j.domain === domain && j.runId === runId),
    cancel: (id, now) =>
      tx(() => {
        const j = jobs.get(id);
        if (j && !["done", "failed"].includes(j.state)) jobs.set(id, { ...j, state: "cancelled", claim: null, updatedAt: now, expireAt: new Date(now + JOB_TTL_MS) });
      }),
  };
}

/** What Firestore offers the store: the Admin SDK's shapes, as far as they are used. */
export interface FirestoreLike {
  collection(path: string): {
    doc(id: string): unknown;
    where(field: string, op: string, value: unknown): { where(field: string, op: string, value: unknown): unknown; limit(n: number): unknown; get(): Promise<{ docs: { data(): unknown }[] }> };
  };
  runTransaction<T>(fn: (tx: { get(ref: unknown): Promise<{ data(): unknown; docs?: { data(): unknown }[] }>; set(ref: unknown, data: unknown): unknown; update(ref: unknown, data: unknown): unknown }) => Promise<T>): Promise<T>;
  batch(): { set(ref: unknown, data: unknown): unknown; commit(): Promise<unknown> };
}

const fromDoc = (x: unknown): ArchiveJob => {
  const j = x as ArchiveJob & { expireAt: { toDate?: () => Date } | Date | null };
  return { ...j, expireAt: j.expireAt && "toDate" in j.expireAt && j.expireAt.toDate ? j.expireAt.toDate() : (j.expireAt as Date | null) };
};

/** The store in Firestore, `archiveJobs/{id}`, for the mini's worker and the cloud's functions alike. */
export function firestoreJobStore(db: FirestoreLike): JobStore {
  const col = () => db.collection("archiveJobs");
  const ref = (id: string) => col().doc(id);
  const mineIn = async (tx: Parameters<Parameters<FirestoreLike["runTransaction"]>[0]>[0], id: string, me: Me, now: number) => {
    const d = (await tx.get(ref(id))).data();
    if (!d) return null;
    const j = fromDoc(d);
    return j.state === "claimed" && j.claim?.worker === me.worker && j.claim.leaseUntil > now ? j : null;
  };
  return {
    claim: (me, now) =>
      db.runTransaction(async (tx) => {
        const q = col().where("state", "in", ["queued", "waiting", "claimed"]).limit(CLAIM_SCAN);
        const snap = await tx.get(q);
        const r = pickJob((snap.docs ?? []).map((d) => fromDoc(d.data())), me, now);
        if (!r.job) return { job: null, otherBuild: r.otherBuild };
        const c = claimed(r.job, me, now);
        tx.set(ref(c.id), c);
        return { job: c, otherBuild: r.otherBuild };
      }),
    renew: (id, me, now, checkpoint) =>
      db.runTransaction(async (tx) => {
        const j = await mineIn(tx, id, me, now);
        if (!j) return false;
        tx.update(ref(id), { "claim.leaseUntil": now + JOB_LEASE_MS, updatedAt: now, ...(checkpoint !== undefined ? { checkpoint } : {}) });
        return true;
      }),
    report: (id, me, o, now) =>
      db.runTransaction(async (tx) => {
        const j = await mineIn(tx, id, me, now);
        if (!j) return false;
        tx.set(ref(id), reported(j, o, now));
        return true;
      }),
    allocate: (id, me, now) =>
      db.runTransaction(async (tx) => {
        const j = await mineIn(tx, id, me, now);
        if (!j) return null;
        const n = j.nextPart ?? 0;
        tx.update(ref(id), { nextPart: n + 1, updatedAt: now });
        return n;
      }),
    async create(xs) {
      for (let i = 0; i < xs.length; i += 400) {
        const b = db.batch();
        for (const j of xs.slice(i, i + 400)) b.set(ref(j.id), j);
        await b.commit();
      }
    },
    get: async (id) => {
      const d = await db.runTransaction(async (tx) => (await tx.get(ref(id))).data());
      return d ? fromDoc(d) : null;
    },
    ofRun: async (domain, runId) => {
      const q = col().where("domain", "==", domain).where("runId", "==", runId) as { get(): Promise<{ docs: { data(): unknown }[] }> };
      return (await q.get()).docs.map((d) => fromDoc(d.data()));
    },
    cancel: (id, now) =>
      db.runTransaction(async (tx) => {
        const d = (await tx.get(ref(id))).data();
        if (!d) return;
        const j = fromDoc(d);
        if (!["done", "failed"].includes(j.state)) tx.set(ref(id), { ...j, state: "cancelled", claim: null, updatedAt: now, expireAt: new Date(now + JOB_TTL_MS) });
      }),
  };
}

/** The build's version: the sha1 of the sources that decide what a job writes. Written to lib/build.json by the build. */
export function buildVersion(files: { name: string; text: string }[]): string {
  const h = createHash("sha1");
  for (const f of [...files].sort((a, b) => (a.name < b.name ? -1 : 1))) h.update(`${f.name}\n${f.text}\n`);
  return h.digest("hex").slice(0, 12);
}
