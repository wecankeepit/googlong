/**
 * The Wayback Machine's memento replay: one archived page by its capture time and the URL it was
 * captured under (PLAN, "Domain corpora", the cloner's Wayback tier).
 *
 * Ported, not reinvented, from wwwtopdf's `sources/wayback.py` and its study note
 * `wayback_patterns.md`, which took it from EDGI's `wayback` client:
 * - **`id_` replay**: `https://web.archive.org/web/{timestamp}id_/{original}` returns the captured
 *   bytes, not the Archive's page around them. No CDX call at fetch time: the listing already holds
 *   the timestamp and the original URL.
 * - **No redirect is followed.** A captured 3xx is recorded as such and skipped; a 3xx without
 *   `Memento-Datetime` (the Archive's own, to another capture) is recorded and skipped too.
 * - **A response is a capture only if it carries `Memento-Datetime`** (EDGI's `is_memento_response`),
 *   whatever its status. A 200 without it — the "Temporarily Offline" page, an error page — is not.
 * - **EDGI's retry list**: 413, 421, 500, 502, 503, 504, 599 and network errors, up to 6 retries, the
 *   first at once and then `2 × 2^(n−1)` s, at most 60 s, `Retry-After` honoured. A **429 is never
 *   retried at once**: it is handed back with its wait (`Retry-After`, else 60 s) for the caller to
 *   end its batch and come back later.
 * - **60 s** for each request, its body included.
 * - **One fixed honest User-Agent** (`archiveGet`, `ARCHIVE_UA`), never rotated; paced on its own key
 *   (`REPLAY_PACE_KEY`: at least 250 ms between starts, at most 4 a second, against the Archive's
 *   stated 600 a minute), with at most 2 in flight (the caller's pairs). No adaptive ramp.
 * Nothing here touches the live site: every request is to web.archive.org.
 */
import { ArchiveError, archiveGet, parseRetryAfter, REPLAY_PACE_KEY } from "./domains.js";

export const REPLAY_TIMEOUT_MS = 60_000;
/** EDGI's status allowlist for a retry (404 and 451 are answers, not failures). */
export const REPLAY_RETRY_STATUSES: ReadonlySet<number> = new Set([413, 421, 500, 502, 503, 504, 599]);
export const REPLAY_MAX_RETRIES = 6;
export const REPLAY_BACKOFF_S = 2;
export const REPLAY_MAX_DELAY_S = 60;
/** EDGI's wait after a 429 with no `Retry-After`. */
export const REPLAY_429_WAIT_S = 60;

export const mementoUrl = (timestamp: string, original: string) => `https://web.archive.org/web/${timestamp}id_/${original}`;

export type Replay =
  | { kind: "capture"; status: number; mementoAt: string; headers: Record<string, string>; body: Buffer; contentLocation: string | null }
  | { kind: "failed"; reason: string; status: number | null; mementoAt?: string }
  | { kind: "rate-limited"; waitSeconds: number };

type Get = (url: string, opts: { timeoutMs?: number; paceKey?: string; raw?: boolean; redirect?: "manual"; signal?: AbortSignal }) => Promise<Response>;

/** EDGI's `get_retry_delay`: the first retry at once, then `2 × 2^(n−1)` s, never under `Retry-After`, at most 60 s. */
export function retryDelaySeconds(retries: number, retryAfter: number | null): number {
  let delay = retryAfter ?? 0;
  if (retries > 0) delay = Math.max(REPLAY_BACKOFF_S * 2 ** (retries - 1), delay);
  return Math.min(delay, REPLAY_MAX_DELAY_S);
}

/** EDGI's failure taxonomy for an answer that is not a memento (wwwtopdf's `_classify_non_memento`). */
export function classifyNonMemento(status: number, headers: Record<string, string>, body: string): string {
  // Measured 2026-11-24: a capture whose own answer was a 301 is replayed as the Archive's 302 to the
  // target's capture, with no Memento-Datetime and `x-archive-redirect-reason: found capture at …`;
  // so is a timestamp that is not exactly a capture's. Either is recorded and not followed.
  if (status >= 300 && status < 400) {
    const why = (headers["x-archive-redirect-reason"] ?? "").slice(0, 60);
    return `redirect ${status} without Memento-Datetime (${why || "the Archive's own"}), not followed`;
  }
  if (status === 200) return "200 without Memento-Datetime: not a capture";
  if (status === 404) return "no capture at that time (404)";
  if (status === 451) return "blocked for legal reasons (451)";
  const runtime = headers["x-archive-wayback-runtime-error"] ?? "";
  if (/AdministrativeAccessControlException/.test(runtime) || /URL has been excluded/i.test(body)) return `blocked site (${status})`;
  if (/RobotAccessControlException/.test(runtime) || /robots\.txt/i.test(body)) return `blocked by robots.txt (${status})`;
  return `playback ${status}`;
}

const headersOf = (res: Response): Record<string, string> => {
  const out: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    out[k.toLowerCase()] = v;
  });
  return out;
};

/**
 * A response's body, read as it streams and given up once it passes `maxBytes` (the stream cancelled,
 * so the rest is never fetched): `over` with the bytes seen. A Content-Length over the cap is refused
 * before anything is read. With no cap, the whole body. Before this the Archive worker read every body
 * whole and only then compared it with its 5 MiB cap: the device replay downloaded 853 such captures in
 * full, resident memory twice each body (PLAN, "The worker's heap deaths of 12-05 to 12-07, found").
 */
export async function readCapped(res: Response, maxBytes?: number): Promise<{ body: Buffer } | { over: number }> {
  if (maxBytes === undefined) return { body: Buffer.from(await res.arrayBuffer()) };
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return { over: declared };
  }
  const reader = res.body?.getReader();
  if (!reader) return { body: Buffer.alloc(0) };
  const chunks: Uint8Array[] = [];
  let seen = 0;
  for (;;) {
    const c = await reader.read();
    if (c.done) break;
    seen += c.value.byteLength;
    if (seen > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return { over: seen };
    }
    chunks.push(c.value);
  }
  return { body: Buffer.concat(chunks, seen) };
}

const MiB = 1024 * 1024;

/**
 * One capture by replay, with EDGI's retries. Never throws: a failure comes back with its reason, and
 * a 429 with the wait the caller must honour before asking the Archive again.
 */
export async function replay(
  timestamp: string,
  original: string,
  /** `maxBytes`: a body past it is not read, and the capture fails "a body over N MiB, not read" (no cap when absent). */
  o: { get?: Get; sleep?: (ms: number) => Promise<void>; maxBytes?: number } = {}
): Promise<Replay> {
  const get: Get = o.get ?? archiveGet;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const url = mementoUrl(timestamp, original);
  for (let retries = 0; ; retries++) {
    let res: Response;
    let body: Buffer;
    try {
      // The signal bounds the body too: the request's own timer stops at the headers.
      res = await get(url, { raw: true, redirect: "manual", paceKey: REPLAY_PACE_KEY, timeoutMs: REPLAY_TIMEOUT_MS, signal: AbortSignal.timeout(REPLAY_TIMEOUT_MS) });
      const got = await readCapped(res, o.maxBytes);
      if ("over" in got) {
        const at = res.headers.get("memento-datetime");
        return { kind: "failed", reason: `a body over ${+(o.maxBytes! / MiB).toFixed(1)} MiB, not read`, status: res.status, ...(at ? { mementoAt: at } : {}) };
      }
      body = got.body;
    } catch (e) {
      const message = (e instanceof Error ? (e.name === "TimeoutError" || e.name === "AbortError" ? "web.archive.org: timed out" : e.message) : String(e)).slice(0, 120);
      if (retries >= REPLAY_MAX_RETRIES) return { kind: "failed", reason: `network: ${message}`, status: e instanceof ArchiveError ? e.status : null };
      await sleep(retryDelaySeconds(retries, null) * 1000);
      continue;
    }
    const headers = headersOf(res);
    const mementoAt = headers["memento-datetime"];
    if (mementoAt) {
      // A memento, whatever its status: what the site answered when the Archive captured it.
      if (res.status >= 300 && res.status < 400) return { kind: "failed", reason: `captured redirect (${res.status}), not followed`, status: res.status, mementoAt };
      if (res.status >= 400) return { kind: "failed", reason: `captured ${res.status}`, status: res.status, mementoAt };
      return { kind: "capture", status: res.status, mementoAt, headers, body, contentLocation: headers["content-location"] ?? null };
    }
    if (res.status === 429) return { kind: "rate-limited", waitSeconds: parseRetryAfter(headers["retry-after"]) || REPLAY_429_WAIT_S };
    if (REPLAY_RETRY_STATUSES.has(res.status) && retries < REPLAY_MAX_RETRIES) {
      await sleep(retryDelaySeconds(retries, parseRetryAfter(headers["retry-after"])) * 1000);
      continue;
    }
    return { kind: "failed", reason: classifyNonMemento(res.status, headers, body.subarray(0, 10_240).toString("utf8")), status: res.status };
  }
}

/** `Memento-Datetime` (an HTTP date) as the corpus writes a capture time: `2007-06-05T12:00:00Z`; null when unreadable. */
export function mementoIso(httpDate: string | null | undefined): string | null {
  if (!httpDate) return null;
  const t = Date.parse(httpDate);
  return Number.isFinite(t) ? new Date(t).toISOString().replace(/\.\d{3}Z$/, "Z") : null;
}
