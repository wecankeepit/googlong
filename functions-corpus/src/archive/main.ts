import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MINI_LIMITS } from "../clone/extract.js";
import { gateClient } from "./gateClient.js";
import { endOf, loop, runOnce, type Turn, type WorkerDeps, type WorkerSettings } from "./worker.js";
import { fdPacer, type Pacer } from "./pacer.js";
import { ocrPageMs, runOcrCommand } from "./ocrCommand.js";
import type { RobotsCache, RobotsEntry } from "./robots.js";
import { cachedRoom, parseMeminfo, ROOM_RULE, ROOM_SYSCTL_KEYS } from "./room.js";
import { dayBudget } from "./budget.js";

/**
 * `ARCHIVE_LEVEL_MIN`, a whole percent from the contract's 25 up to 100. The contract lets it raise the
 * floor, never lower it: anything under 25, or not a whole number, is 25.
 */
export function levelMinOf(env: Record<string, string | undefined>): number {
  const v = Number(env.ARCHIVE_LEVEL_MIN);
  return Number.isInteger(v) && v >= ROOM_RULE.levelMin && v <= 100 ? v : ROOM_RULE.levelMin;
}

/** Why the process must not start, or null. */
export function refusalOf(env: Record<string, string | undefined>, buildFile: string): string | null {
  const home = env.ARCHIVE_WORKER_HOME;
  if (!home) return "ARCHIVE_WORKER_HOME is not set: say the one directory for logs and scratch";
  if (!existsSync(home)) return `ARCHIVE_WORKER_HOME (${home}) does not exist`;
  const cred = env.ARCHIVE_CREDENTIALS;
  if (!cred) return "ARCHIVE_CREDENTIALS is not set: say where the service account's key file is";
  if (!existsSync(cred)) return `the key file ${cred} does not exist`;
  const mode = statSync(cred).mode & 0o777;
  if (mode & 0o077) return `the key file ${cred} is readable by others (mode ${mode.toString(8)}): chmod 600 it first`;
  const gate = env.ARCHIVE_GATE_URL;
  if (!gate || !/^https:\/\/[\w.-]+(\/[\w./-]*)?$/.test(gate)) return "ARCHIVE_GATE_URL is not set to the gate's https URL (corpusArchiveGate)";
  if (!existsSync(buildFile)) return "this build has no lib/build.json: run npm run build in functions-corpus";
  return null;
}

/** Each publisher host's robots.txt as last read (home-fetch §10), one small file a host under the worker's home. */
export function fileRobotsCache(dir: string): RobotsCache {
  mkdirSync(dir, { recursive: true });
  const file = (host: string) => join(dir, `${host.replace(/[^a-z0-9.-]/gi, "_")}.json`);
  return {
    get(host) {
      try {
        return JSON.parse(readFileSync(file(host), "utf8")) as RobotsEntry;
      } catch {
        return null;
      }
    },
    set(host, e) {
      writeFileSync(`${file(host)}.tmp`, JSON.stringify(e));
      renameSync(`${file(host)}.tmp`, file(host));
    },
  };
}

/** How long a `--once` child runs before it stops at a checkpoint: 22 minutes, or `ARCHIVE_ONCE_MAX_S`, never past 25. */
export function onceRunMs(env: Record<string, string | undefined>): number {
  const s = Number(env.ARCHIVE_ONCE_MAX_S);
  return Math.min(Number.isFinite(s) && s > 0 ? s : 22 * 60, 25 * 60) * 1000;
}

const CHILD_MAX_MS = 30 * 60_000;
/** Kept free before a child would be stopped, to close its part. */
const CLOSE_MS = 2 * 60_000;
/** A child with less than this before its request ends claims nothing. */
const MIN_RUN_MS = 5 * 60_000;

/**
 * A `--once` child's times (contract §9.4b). It may run 30 minutes from its start, and is stopped with the
 * `home_job` it runs in, at `ONEBROWSER_RUN_ENDS_AT` (absent from an older daemon): it plans to the earlier.
 * `stopAt`: no capture is started after it. `ocrEndAt`: the last OCR call must have ended. `cutAt`: the
 * request's end, when that is the earlier one. `tooShort`: it is so near that no job should be claimed.
 */
export function childTimes(env: Record<string, string | undefined>, startedAt: number): { stopAt: number; ocrEndAt: number; cutAt?: number; tooShort: boolean } {
  const t = Date.parse(env.ONEBROWSER_RUN_ENDS_AT ?? "");
  const cut = Number.isFinite(t) && t < startedAt + CHILD_MAX_MS;
  const end = cut ? t : startedAt + CHILD_MAX_MS;
  return { stopAt: Math.min(startedAt + onceRunMs(env), end - 2 * CLOSE_MS), ocrEndAt: end - CLOSE_MS, ...(cut ? { cutAt: t } : {}), tooShort: end - startedAt < MIN_RUN_MS };
}

export function settingsOf(env: Record<string, string | undefined>): WorkerSettings {
  const n = (k: string, d: number) => (env[k] && Number.isFinite(Number(env[k])) ? Number(env[k]) : d);
  return {
    quiet: env.ARCHIVE_QUIET ?? "04:15-05:30",
    replayGapMs: n("ARCHIVE_REPLAY_GAP_MS", 1_000),
    cdxGapMs: n("ARCHIVE_CDX_GAP_MS", 2_500),
    limits: { ...MINI_LIMITS, pdfMaxBytes: n("ARCHIVE_PDF_MAX_MB", 2) * 1024 * 1024 },
    shardBytes: n("ARCHIVE_SHARD_KB", 1024) * 1024,
    rssMaxMb: n("ARCHIVE_RSS_MAX_MB", 300),
    idleMs: n("ARCHIVE_IDLE_S", 300) * 1000,
  };
}

/**
 * Sleeps that a stop cuts short. A stop used to be noticed only when the current sleep ended, so a
 * SIGTERM in a 300 s idle sleep waited it out and launchd killed the worker at ExitTimeOut (the first
 * update, 2026-11-30). `wake()` ends every sleep in progress at once, and a sleep asked for after it
 * returns at once.
 */
export function stoppableSleep() {
  const pending = new Set<() => void>();
  let woken = false;
  return {
    sleep: (ms: number) =>
      new Promise<void>((resolve) => {
        if (woken) return resolve();
        const done = () => {
          clearTimeout(timer);
          pending.delete(done);
          resolve();
        };
        const timer = setTimeout(done, ms);
        pending.add(done);
      }),
    wake: () => {
      woken = true;
      for (const done of [...pending]) done();
    },
  };
}

/** A log that rotates by size: worker.log, worker.log.1 … worker.log.{keep}. */
export function rotatingLog(dir: string, maxBytes: number, keep: number) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "worker.log");
  return (msg: string, data?: Record<string, unknown>) => {
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) {
        for (let i = keep - 1; i >= 1; i--) if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`);
        renameSync(file, `${file}.1`);
      }
      appendFileSync(file, `${new Date().toISOString()} ${msg}${data ? ` ${JSON.stringify(data)}` : ""}\n`);
    } catch {
      // A log that cannot be written never stops the worker.
    }
  };
}

async function main() {
  const env = process.env;
  const buildFile = fileURLToPath(new URL("../build.json", import.meta.url));
  const refused = refusalOf(env, buildFile);
  if (refused) {
    console.error(`archive worker not started: ${refused}`);
    process.exit(78);
  }
  const home = env.ARCHIVE_WORKER_HOME!;
  // Scratch under the home, never the internal volume's temp (nothing is written there today).
  process.env.TMPDIR = join(home, "tmp");
  mkdirSync(process.env.TMPDIR, { recursive: true });
  const log = rotatingLog(join(home, "logs"), Number(env.ARCHIVE_LOG_MAX_MB ?? 10) * 1024 * 1024, Number(env.ARCHIVE_LOG_KEEP ?? 5));
  const { version } = JSON.parse(readFileSync(buildFile, "utf8")) as { version: string };
  const gateUrl = env.ARCHIVE_GATE_URL!;
  const { GoogleAuth } = await import("google-auth-library");
  const idClient = await new GoogleAuth({ keyFile: env.ARCHIVE_CREDENTIALS! }).getIdTokenClient(gateUrl);
  let token: { value: string; until: number } | null = null;
  const tokenFn = async () => {
    if (!token || token.until < Date.now()) {
      const value = await idClient.idTokenProvider.fetchIdToken(gateUrl);
      const exp = (JSON.parse(Buffer.from(value.split(".")[1], "base64url").toString("utf8")) as { exp?: number }).exp ?? 0;
      token = { value, until: exp * 1000 - 5 * 60_000 };
    }
    return token.value;
  };
  const gate = gateClient({ url: gateUrl, token: tokenFn });
  let stopping = false;
  const startedAt = Date.now();
  const sleeper = stoppableSleep();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => {
    stopping = true;
    sleeper.wake();
    log(`${sig}: stopping after the current capture`);
  });
  const settings = settingsOf(env);
  const once = process.argv.includes("--once");
  // A child stops itself, at a checkpoint, well inside onebrowser's 30-minute limit (§9.2): a replay
  // job of 2,000 captures runs for hours, so most claims end here, given back for the next child.
  const times = once ? childTimes(env, startedAt) : null;
  if (times) {
    const t = setTimeout(() => {
      stopping = true;
      sleeper.wake();
      log("the child's time is up: stopping after the current capture");
    }, Math.max(0, times.stopAt - Date.now()));
    t.unref();
  }
  const fd = Number(env.ONEBROWSER_ARCHIVE_FD);
  const pacer: (Pacer & { close(): void }) | undefined = Number.isInteger(fd) && fd > 2 ? fdPacer(fd) : undefined;
  const ocrCmd = (env.ONEBROWSER_OCR ?? "").trim() || null;
  const tally: Record<string, number> = {};
  log("started", { version, node: process.version, address: env.ARCHIVE_ADDRESS ?? "home", settings, levelMin: levelMinOf(env), once, paced: !!pacer, ocr: !!ocrCmd, ...(ocrCmd ? { ocrPageMs: ocrPageMs(env) } : {}) });
  const deps: WorkerDeps = {
    me: { worker: `${hostname()}:${process.pid}`, address: env.ARCHIVE_ADDRESS ?? "home", version, ...(ocrCmd ? { ocr: true } : {}) },
    pacer,
    // The publisher's own hosts are asked for only through onebrowser's channel (§10): no pacer, no robots, no fallback.
    ...(pacer ? { robots: fileRobotsCache(join(home, "robots")) } : {}),
    ...(ocrCmd ? { ocr: (pdf: Buffer, timeoutMs: number) => runOcrCommand(ocrCmd, pdf, timeoutMs), ocrTime: { pageMs: ocrPageMs(env), ...(times ? { endAt: times.ocrEndAt, cutAt: times.cutAt } : {}) } } : {}),
    tally,
    jobs: gate.jobs,
    storeFor: gate.storeFor,
    now: Date.now,
    sleep: sleeper.sleep,
    localMinutes: () => {
      const d = new Date();
      return d.getHours() * 60 + d.getMinutes();
    },
    rssMb: () => process.memoryUsage().rss / 1048576,
    room: cachedRoom({
      // Linux says it in a file. On macOS it is the one child process the worker starts (the contract, §3):
      // two numbers, a minute apart at most. Any other system has neither, and that is no room.
      ...(process.platform === "linux"
        ? { read: () => readFileSync("/proc/meminfo", "utf8"), parse: parseMeminfo }
        : { read: () => execFileSync("/usr/sbin/sysctl", ["-n", ...ROOM_SYSCTL_KEYS], { encoding: "utf8", timeout: 5_000 }) }),
      now: Date.now,
      levelMin: levelMinOf(env),
    }),
    // The contract's 1,000 CDX requests a local day from this address, counted across jobs and restarts.
    cdxBudget: dayBudget({
      read: () => (existsSync(join(home, "cdx-day.json")) ? readFileSync(join(home, "cdx-day.json"), "utf8") : null),
      write: (text) => {
        writeFileSync(join(home, "cdx-day.json.tmp"), text);
        renameSync(join(home, "cdx-day.json.tmp"), join(home, "cdx-day.json"));
      },
      now: Date.now,
    }),
    stopping: () => stopping,
    log,
    settings,
  };
  if (!once) {
    await loop(deps);
    log("stopped");
    return;
  }
  // One claim, one `end` line, exit 0 (§9.3). A turn that throws (the gate unreachable) is a wait, not a death.
  let t: { turn: Turn; outcome?: import("./jobs.js").Outcome | null };
  try {
    t = times?.tooShort
      ? { turn: "ran", outcome: { waiting: "the request ends too soon to claim a job", retryAt: Math.max(Date.now(), times.cutAt ?? 0) } }
      : await runOnce(deps);
  } catch (e) {
    log("turn failed", { error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    t = { turn: "ran", outcome: { waiting: `the turn failed: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`, retryAt: Date.now() + 5 * 60_000 } };
  }
  const c = pacer?.counts() ?? { replay: 0, cdx: 0 };
  const end = endOf(t, Date.now(), { requests_replay: c.replay, requests_cdx: c.cdx, ...tally });
  log("end", end as unknown as Record<string, unknown>);
  if (pacer) await pacer.end(end);
  else console.log(JSON.stringify(end));
  process.exit(0);
}

/**
 * Whether this module is the one node was asked to run. `import.meta.url` is the real path, with
 * symlinks resolved; `argv[1]` is the path as given. Through the mini's `current/` link the two
 * differed and the child loaded and exited 0 having done nothing (found by the onebrowser manager,
 * 2026-12-22), so the given path is resolved first.
 */
export function isEntry(argv1: string | undefined, moduleUrl: string): boolean {
  if (!argv1) return false;
  const self = fileURLToPath(moduleUrl);
  if (argv1 === self) return true;
  try {
    return realpathSync(argv1) === realpathSync(self);
  } catch {
    return false;
  }
}

if (isEntry(process.argv[1], import.meta.url)) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
