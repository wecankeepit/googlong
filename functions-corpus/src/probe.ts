/**
 * `domainProbe`: step 1 of "Domain corpora at scale" (PLAN.md), the cloud half of two questions.
 *
 * 1. **The Archive from the cloud, as a paired control.** One CDX request in the listing's own shape
 *    (`waybackQuery`, `limit=1`, paulgraham.com) through the listing's own client (`archiveGet`, the
 *    one fixed `ARCHIVE_UA`). The same request from a home address in the same minute is
 *    `scripts/probe-pair.mjs`'s local half; together they are the control the rule "home-address work
 *    goes to the mini" asks for before anything moves.
 * 2. **DuckDB in a function:** the native module loads on this runtime, answers `select 42`, and
 *    writes and reads back a 100,000-row Parquet in the instance's temp directory.
 *
 * **Writes nothing anywhere** — no Firestore, no Storage. Each run emits one structured log line
 * (`domainProbe`) with every field, which `probe-pair.mjs` says how to read back.
 *
 * **Started like the first cloud clone**: `gcloud tasks create-http-task` with the default compute
 * service account's OIDC token. The gate is the same as `domainCloneWorker`'s, and it is not in this
 * file's code: a task-queue function is deployed without a public invoker, so Cloud Run refuses a
 * request without a valid token for an allowed account at its front end (403; PLAN records one such
 * refusal of the clone worker on 2026-11-18), and the SDK's dispatch handler throws
 * "unauthenticated" on a request with no bearer token at all. No `invoker` option is set here, so
 * neither is loosened.
 *
 * DuckDB is imported inside the handler, not at the top, even in its own codebase (2026-11-25). The
 * probe exists to answer "does the module load on this runtime", and a top-level import that failed
 * would take the whole codebase down at load — the deploy's health check would fail before any log
 * line could say why. Here a failure is a field in the probe's log line. The at-scale merge, once this
 * is answered, may import it at the top.
 */
import { randomUUID } from "node:crypto";
import { subscribe } from "node:diagnostics_channel";
import { rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
// The listing's own client and query, vendored from functions/src at build time (scripts/
// vendor-archive-client.mjs); test/vendor.test.mjs fails if they differ from the app's.
import { ARCHIVE_UA, ArchiveError, archiveGet } from "./vendor/domains.js";
import { waybackQuery } from "./vendor/wayback-query.js";

/** Made once per instance, at cold start: two runs with the same id ran in the same instance. */
export const INSTANCE_ID = randomUUID();
const STARTED_AT = new Date().toISOString();

export const PROBE_DOMAIN = "paulgraham.com";
/** The one third party asked for anything other than the Archive, and it is sent nothing but a GET. */
export const EGRESS_URL = "https://checkip.amazonaws.com";

/**
 * Connect timing for the Archive host, from undici's own diagnostics channels (the listing's client is
 * undici's `fetch` with its own pool). Null when the request reused a pooled connection.
 */
const connects = new Map<string, number>();
const connected: { host: string; ms: number }[] = [];
subscribe("undici:client:beforeConnect", (m) => {
  const host = (m as { connectParams?: { host?: string } }).connectParams?.host;
  if (host) connects.set(host, performance.now());
});
subscribe("undici:client:connected", (m) => {
  const host = (m as { connectParams?: { host?: string } }).connectParams?.host;
  const t0 = host ? connects.get(host) : undefined;
  if (host && t0 !== undefined) connected.push({ host, ms: Math.round(performance.now() - t0) });
});

export interface ArchiveHalf {
  url: string;
  userAgent: string;
  status: number | null;
  connectMs: number | null;
  totalMs: number;
  bytes: number | null;
  rows: number | null;
  error: string | null;
  errorCode: string | null;
}

/** The listing's CDX request for one domain, `limit=1`: the same URL locally and in the cloud. */
export function probeUrl(domain = PROBE_DOMAIN): string {
  return waybackQuery(domain, null, 1);
}

export async function archiveHalf(domain = PROBE_DOMAIN): Promise<ArchiveHalf> {
  const url = probeUrl(domain);
  const before = connected.length;
  const t0 = performance.now();
  const out: ArchiveHalf = { url, userAgent: ARCHIVE_UA, status: null, connectMs: null, totalMs: 0, bytes: null, rows: null, error: null, errorCode: null };
  try {
    const res = await archiveGet(url, { timeoutMs: 100_000, raw: true });
    out.status = res.status;
    const body = await res.text();
    out.bytes = Buffer.byteLength(body);
    try {
      const j = JSON.parse(body) as unknown[];
      out.rows = Array.isArray(j) ? Math.max(0, j.filter((r) => Array.isArray(r) && r.length > 1).length - 1) : null;
    } catch {
      out.rows = null;
    }
  } catch (e) {
    out.error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
    const cause = e instanceof Error ? (e as { cause?: { code?: unknown } }).cause : undefined;
    out.errorCode = typeof cause?.code === "string" ? cause.code : e instanceof ArchiveError ? (e.unreachable ? "unreachable" : `http-${e.status ?? "?"}`) : e instanceof Error ? e.name : "error";
  }
  out.totalMs = Math.round(performance.now() - t0);
  const c = connected.slice(before).find((x) => x.host.endsWith("archive.org"));
  out.connectMs = c ? c.ms : null;
  return out;
}

/** The address this process reaches the internet from, as one third party sees it. Sent nothing. */
export async function egressAddress(): Promise<string | null> {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10_000);
    const res = await fetch(EGRESS_URL, { signal: ctl.signal });
    clearTimeout(t);
    const s = (await res.text()).trim();
    return /^[0-9a-f.:]{3,64}$/i.test(s) ? s : null;
  } catch {
    return null;
  }
}

export interface DuckHalf {
  loaded: boolean;
  error: string | null;
  version: string | null;
  loadMs: number | null;
  select42Ms: number | null;
  select42: number | null;
  parquetWriteMs: number | null;
  parquetReadMs: number | null;
  parquetRows: number | null;
  parquetBytes: number | null;
}

export async function duckHalf(rows = 100_000): Promise<DuckHalf> {
  const out: DuckHalf = { loaded: false, error: null, version: null, loadMs: null, select42Ms: null, select42: null, parquetWriteMs: null, parquetReadMs: null, parquetRows: null, parquetBytes: null };
  const file = join(tmpdir(), `probe-${INSTANCE_ID}-${Date.now()}.parquet`);
  try {
    let t = performance.now();
    const duck = await import("@duckdb/node-api");
    const db = await duck.DuckDBInstance.create(":memory:");
    const c = await db.connect();
    out.loadMs = Math.round(performance.now() - t);
    out.loaded = true;
    out.version = duck.version();
    t = performance.now();
    out.select42 = Number((await c.runAndReadAll("SELECT 42")).getRows()[0][0]);
    out.select42Ms = +(performance.now() - t).toFixed(1);
    t = performance.now();
    const lit = `'${file.replace(/'/g, "''")}'`;
    await c.run(
      `COPY (SELECT i AS id, 'fda.gov/s' || (i % 80) || '/p' || i || '.html' AS url, i % 7 AS k FROM range(${rows}) t(i))
       TO ${lit} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`
    );
    out.parquetWriteMs = Math.round(performance.now() - t);
    out.parquetBytes = statSync(file).size;
    t = performance.now();
    out.parquetRows = Number((await c.runAndReadAll(`SELECT COUNT(*) FROM read_parquet(${lit}) WHERE k >= 0`)).getRows()[0][0]);
    out.parquetReadMs = Math.round(performance.now() - t);
    c.closeSync();
  } catch (e) {
    out.error = (e instanceof Error ? e.message : String(e)).slice(0, 400);
  } finally {
    rmSync(file, { force: true });
  }
  return out;
}

export const domainProbe = onTaskDispatched<{ label?: string }>(
  {
    region: "us-central1",
    // Once only: a probe that failed is a finding, not something to try again.
    retryConfig: { maxAttempts: 1 },
    rateLimits: { maxConcurrentDispatches: 5 },
    timeoutSeconds: 120,
    memory: "2GiB",
    // One run an instance, so N tasks close together can land on several instances (and addresses).
    concurrency: 1,
    maxInstances: 5,
  },
  async (req) => {
    const at = new Date().toISOString();
    const label = typeof req.data?.label === "string" ? req.data.label.slice(0, 40) : null;
    const [archive, egress] = await Promise.all([archiveHalf(), egressAddress()]);
    const duck = await duckHalf();
    logger.info("domainProbe", {
      probe: "domainProbe",
      at,
      label,
      instanceId: INSTANCE_ID,
      instanceStartedAt: STARTED_AT,
      revision: process.env.K_REVISION ?? null,
      egress,
      archive,
      duck,
      retryCount: req.retryCount,
    });
  }
);
