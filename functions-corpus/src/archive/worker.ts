/**
 * The Archive worker (PLAN, "Step 5c" item 5): claim one job, run it, report, sleep. One
 * implementation with two entry points:
 * - **`node lib/archive/main.js`**, the process the mini's launchd agent keeps alive
 *   (functions-corpus/mini/); its address class is "home";
 * - **`corpusArchiveWorker`**, a task-queue function in the corpus codebase, switched off unless
 *   `ARCHIVE_TASK_ENTRY` is `on`; its address class is "cloud", so it never runs a job whose `where`
 *   is "home" (`pickJob` decides that, and a must-not test holds it).
 *
 * This module imports neither DuckDB nor anything that does (test/archive.test.mjs walks its imports):
 * the mini's memory is the constraint.
 */
import type { ObjectStore } from "../vendor/objectStore.js";
import type { ExtractLimits } from "../clone/extract.js";
import { JOB_RENEW_MS, type ArchiveJob, type JobStore, type Me, type Outcome } from "./jobs.js";
import { runProbe, runReplay, runWaybackList, type Get, type RunnerDeps } from "./runners.js";
import type { CdxBudget } from "./budget.js";
import type { Room } from "./room.js";
import type { End, Pacer } from "./pacer.js";
import type { OcrRead } from "./ocrCommand.js";

export interface WorkerSettings {
  /** The quiet window, local time, "HH:MM-HH:MM": no new job starts in it. */
  quiet: string | null;
  replayGapMs: number;
  cdxGapMs: number;
  limits: ExtractLimits;
  shardBytes: number;
  /** Resident memory ceiling, in MB: above it no job is claimed and no capture starts. */
  rssMaxMb: number;
  /** Sleep between looks when there is no job. */
  idleMs: number;
}

export interface WorkerDeps {
  me: Me;
  /** On the mini, the gate (archive/gateClient.ts); in the cloud entry, Firestore. */
  jobs: JobStore;
  /** The objects a claimed job may read and write: on the mini, through the gate, its own only. */
  storeFor(job: ArchiveJob): ObjectStore;
  /**
   * Close a dead attempt's open part before the job runs again (settle.ts). The gate does it at the
   * claim for the mini, which cannot write another attempt's objects; the cloud entry does it here.
   */
  settle?(job: ArchiveJob): Promise<ArchiveJob>;
  get?: Get;
  /** The day's CDX requests from this address (the mini's file; none in the cloud). */
  cdxBudget?: CdxBudget;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** Local wall-clock minutes since midnight (a seam for the quiet-window test). */
  localMinutes(): number;
  rssMb(): number;
  /** Whether the machine has room (room.ts: macOS's pressure reading on the mini; always in the cloud). */
  room(): Room;
  stopping(): boolean;
  log(msg: string, data?: Record<string, unknown>): void;
  settings: WorkerSettings;
  /** onebrowser's pacing channel, when the worker runs as its child (`--once`; pacer.ts). */
  pacer?: Pacer;
  /** The node's OCR command (ocrCommand.ts); `me.ocr` says so to the gate. */
  ocr?(pdf: Buffer, timeoutMs: number): Promise<OcrRead>;
  /** Its time a page, and when a `--once` child's last call must have ended (runners.ts). */
  ocrTime?: RunnerDeps["ocrTime"];
  /** Counts for the child's `end` report. */
  tally?: Record<string, number>;
  /** The publisher's hosts' robots.txt between children (home-fetch §10; runners.ts). */
  robots?: import("./robots.js").RobotsCache;
  /** The publisher's host, direct; a fake in tests. */
  primaryGet?: import("./primary.js").PrimaryGet;
}

/** "04:15-05:30" as minutes; a window across midnight ("23:00-01:00") is allowed. */
export function inQuiet(window: string | null, minutes: number): boolean {
  if (!window) return false;
  const m = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/.exec(window.trim());
  if (!m) return false;
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  return a <= b ? minutes >= a && minutes < b : minutes >= a || minutes < b;
}

export type Turn = "ran" | "idle" | "quiet" | "memory" | "other-build";

/** One turn: a job claimed, run and reported; or why not. */
export async function runOnce(d: WorkerDeps): Promise<{ turn: Turn; job?: ArchiveJob; outcome?: Outcome | null }> {
  const s = d.settings;
  if (inQuiet(s.quiet, d.localMinutes())) return { turn: "quiet" };
  const memoryOk = () => d.rssMb() < s.rssMaxMb && d.room().ok;
  if (!memoryOk()) {
    d.log("memory short: no job claimed", { rssMb: Math.round(d.rssMb()), rssMaxMb: s.rssMaxMb, room: d.room().reading });
    return { turn: "memory" };
  }
  const { job, otherBuild } = await d.jobs.claim(d.me, d.now());
  if (!job) {
    if (otherBuild.length) {
      d.log(`refused ${otherBuild.length} job(s) of another build: they ask for ${[...new Set(otherBuild.map((j) => j.version))].join(", ")}, this is ${d.me.version}. Update the mini: git pull, npm ci, npm run build in functions-corpus, then restart the agent (mini/README.md)`);
      return { turn: "other-build" };
    }
    return { turn: "idle" };
  }
  const run = d.settle ? await d.settle(job) : job;
  d.log("claimed", { id: run.id, kind: run.kind, attempt: run.claim?.attempt });
  // The lease is renewed every minute while the job runs, with the last checkpoint.
  let lost = false;
  const renew = setInterval(() => {
    d.jobs.renew(job.id, d.me, d.now()).then((ok) => (lost ||= !ok), (e) => d.log("renewal failed", { error: String(e).slice(0, 120) }));
  }, JOB_RENEW_MS);
  renew.unref?.();
  const r: RunnerDeps = {
    store: d.storeFor(run), get: d.get, allocate: () => d.jobs.allocate(job.id, d.me, d.now()), sleep: d.sleep, now: d.now,
    checkpoint: async (ck) => !lost && (await d.jobs.renew(job.id, d.me, d.now(), ck)),
    memoryOk, stopping: () => d.stopping() || lost,
    limits: s.limits, shardBytes: s.shardBytes, replayGapMs: s.replayGapMs, cdxGapMs: s.cdxGapMs, version: d.me.version, log: d.log, cdxBudget: d.cdxBudget,
    pacer: d.pacer, ocr: d.ocr, ocrTime: d.ocrTime, tally: d.tally, robots: d.robots, primaryGet: d.primaryGet,
  };
  let outcome: Outcome | null;
  try {
    outcome = run.kind === "replay" ? await runReplay(run, r) : run.kind === "wayback-list" ? await runWaybackList(run, r) : run.kind === "wayback-probe" ? await runProbe(run, r) : { error: `no runner for ${run.kind}` };
  } catch (e) {
    outcome = { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) };
  } finally {
    clearInterval(renew);
  }
  if (outcome && !lost) await d.jobs.report(job.id, d.me, outcome, d.now());
  d.log("reported", { id: job.id, outcome: outcome ? Object.keys(outcome)[0] : "lost the lease" });
  return { turn: "ran", job, outcome };
}

/**
 * One turn as onebrowser's child reports it (contract home-fetch §9.3): `claimed` when a claim was run
 * to its end (done, given back, failed or lost: more may remain), `waiting` with the time to ask again
 * when the job went back waiting or nothing could start, `none` when the gate had nothing for this build.
 */
export function endOf(t: { turn: Turn; outcome?: Outcome | null }, now: number, report: Record<string, number>): End {
  const at = (ms: number) => new Date(ms).toISOString();
  if (t.turn === "ran") {
    const o = t.outcome;
    if (o && "waiting" in o && !o.more) return { end: "waiting", until: at(o.retryAt), why: o.waiting.slice(0, 200), report };
    return { end: "claimed", report };
  }
  if (t.turn === "quiet") return { end: "waiting", until: at(now + 15 * 60_000), why: "the worker's quiet window", report };
  if (t.turn === "memory") return { end: "waiting", until: at(now + 60_000), why: "memory short", report };
  if (t.turn === "other-build") return { end: "none", why: "only jobs of another build are open: install this commit's build", report };
  return { end: "none", report };
}

/** How often an idle worker says so: the first empty claim after start, then one an hour. */
export const IDLE_LOG_EVERY_MS = 60 * 60_000;

/**
 * The loop: turns until asked to stop; an idle or quiet turn sleeps. An empty claim is logged the
 * first time after start and then at most once an hour, so that a working gate shows in the log as a
 * line, not as the absence of one (the onebrowser manager's first install, 2026-11-30).
 */
export async function loop(d: WorkerDeps): Promise<void> {
  let idleSaid: number | null = null;
  let idleSince = 0;
  while (!d.stopping()) {
    let failed = false;
    const { turn } = await runOnce(d).catch((e) => {
      failed = true;
      d.log("turn failed", { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
      return { turn: "idle" as Turn };
    });
    if (turn === "idle" && !failed) {
      idleSince++;
      const t = d.now();
      if (idleSaid === null || t - idleSaid >= IDLE_LOG_EVERY_MS) {
        d.log("idle: the gate answered, no job for this build", { emptyClaims: idleSince });
        idleSaid = t;
        idleSince = 0;
      }
    }
    if (turn !== "ran") await d.sleep(turn === "memory" ? 60_000 : d.settings.idleMs);
  }
}

/** The task-queue entry's whole decision: off unless `ARCHIVE_TASK_ENTRY` is "on"; a cloud address either way. */
export function taskEntryEnabled(env: Record<string, string | undefined>): boolean {
  return (env.ARCHIVE_TASK_ENTRY ?? "off").trim().toLowerCase() === "on";
}
