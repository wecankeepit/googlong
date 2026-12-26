/**
 * Domain corpora, phase 1: what a domain's own corpus would be, read from the archives' indexes.
 *
 * your-project-id.web.app/<domain> becomes a page for that domain's corpus (the operator, 2026-11-17: googlong
 * "sort of becomes a wiki"). This module answers the first question such a page has — how big is it —
 * from **Common Crawl's URL index and the Wayback Machine's CDX API only**. It never touches the live
 * site, and nothing here clones.
 *
 * Ported from `~/develop/wwwtopdf/src/wwwtopdf/inventory/` (cli.py's cluster.idx sweep, wayback_collapsed.py),
 * with two things deliberately not carried over: wwwtopdf rotated browser User-Agents on retry "to
 * evade UA-based throttling", and it never read robots exclusions. This identifies itself with one
 * fixed honest User-Agent, keeps to the archives' guidance (`ARCHIVE_PACE`), and backs off on 429/503.
 */
import { Agent, fetch as undiciFetch } from "undici";

/** One fixed, honest User-Agent: a client name and the app's address. Never a person's email. */
export const ARCHIVE_UA = "googlong-corpus/1 (+https://your-project-id.web.app)";

/**
 * The archives' guidance, as it stood on 2026-11-17 (cited in PLAN, "Domain corpora"):
 * - Common Crawl publishes no number. Its status page and list say S3-backed reads return 503 under
 *   load and ask callers to slow down and use fewer threads. **Measured the hard way:** about 1,800
 *   range reads in two minutes from one address got CloudFront's 403 "Request blocked" on every
 *   data.commoncrawl.org path, for any User-Agent. So: every request to a host goes through one
 *   pacer — at most 2 a second to Common Crawl — and a 503 backs off rather than retrying fast.
 * - The Internet Archive publishes no CDX number either. Staff once said 60 a minute averaged over
 *   five minutes; the `wayback` library cut its default to 24 a minute "to match the actual hard
 *   limits", and staff advise against automatic retry loops on 429. So: one CDX request at a time, at
 *   least 2.5 s apart. A 429 is never retried at once: the listing's Wayback stage waits the answer's
 *   `Retry-After`, else 60 s (EDGI's default, as wwwtopdf), and asks again a bounded number of times
 *   before it stops and waits for a resume. Memento replay (the cloner's Wayback tier) is paced on its
 *   own key (`REPLAY_PACE_KEY`).
 */
export const ARCHIVE_PACE = { ccConcurrency: 2, ccGapMs: 500, waybackGapMs: 2_500, siteGapMs: 1_000, replayConcurrency: 2, replayGapMs: 250 } as const;

/**
 * The pacer's key for the Wayback Machine's memento replay (`/web/{ts}id_/{url}`), apart from its CDX
 * index: the Archive states 600 replays a minute against 60 CDX queries (EDGI, `wayback_patterns.md`),
 * so replay has its own gap (`replayGapMs`, at most 4 starts a second, with at most
 * `replayConcurrency` in flight) and CDX keeps its slower one.
 */
export const REPLAY_PACE_KEY = "web.archive.org#replay";

/** The minimum gap between request starts, per host. Hosts not listed are not paced. */
const GAP_MS: Record<string, number> = {
  "data.commoncrawl.org": ARCHIVE_PACE.ccGapMs,
  "index.commoncrawl.org": ARCHIVE_PACE.ccGapMs,
  "web.archive.org": ARCHIVE_PACE.waybackGapMs,
  [REPLAY_PACE_KEY]: ARCHIVE_PACE.replayGapMs,
};

/**
 * The Internet Archive's connection allowance. Node's fetch (undici) gives up connecting after 10 s
 * (`UND_ERR_CONNECT_TIMEOUT`), which is what failed four listings of five from the cloud on
 * 2026-11-18; wwwtopdf's one Python timeout of 600 s covered the connection as well as each read.
 * Requests to web.archive.org get a 60 s connection allowance and wwwtopdf's 600 s for waiting on
 * headers and between body chunks (undici's own defaults are 300 s, which would cut a slow CDX
 * answer short of the caller's own timeout). Every other host keeps Node's defaults.
 */
export const ARCHIVE_CONNECT_TIMEOUT_MS = 60_000;
export const ARCHIVE_IDLE_TIMEOUT_MS = 600_000;
const SLOW_CONNECT_HOSTS = new Set(["web.archive.org"]);

/** A connection pool with the Archive's allowances (exported so a test can prove it against a stalled server). */
export function slowConnectAgent(connectMs = ARCHIVE_CONNECT_TIMEOUT_MS): Agent {
  return new Agent({ connect: { timeout: connectMs }, headersTimeout: ARCHIVE_IDLE_TIMEOUT_MS, bodyTimeout: ARCHIVE_IDLE_TIMEOUT_MS });
}
let archiveAgent: Agent | null = null;

/** The pool a host's requests go through: the Archive's own for web.archive.org, null (Node's default) for every other host. */
export function dispatcherFor(host: string): Agent | null {
  if (!SLOW_CONNECT_HOSTS.has(host)) return null;
  return (archiveAgent ??= slowConnectAgent());
}
const nextStart = new Map<string, number>();

/**
 * Common Crawl's pace adapts to its refusals (PLAN, "Step 5c", refusals). Its 503 means "slower",
 * and on 2026-11-25 a fifth of the cloner's records were refused at 2 a second, against 7% the same
 * morning. So the gap between Common Crawl requests starts at `ccGapMs` (2 a second) and:
 * - after each window of `window` answers with at least `slowShare` of them refused (a 503, or no
 *   answer at all), it grows by half, up to `maxGapMs` (one every 4 s);
 * - after each window with none refused, it shrinks by a tenth, down to `ccGapMs`: from the ceiling
 *   back to 2 a second takes 20 clean windows, 400 answers;
 * - a window in between keeps it.
 * The gap is the process's, and through the Common Crawl lease it is everyone's: a taker adopts the
 * lease's `gapMs`, and the holder writes its own back as it renews and releases. So the listing's walk
 * slows with the cloner and the cloner with the listing.
 */
export const CC_ADAPT = { window: 20, slowShare: 0.1, grow: 1.5, shrink: 0.9, maxGapMs: 4_000 } as const;

/**
 * The shared rate (the lease) and the adaptive pace are on only when `CC_SHARED_RATE` is "on" (in
 * functions/.env and functions-corpus/.env alike). Unset, a deploy changes nothing: no lease is
 * taken, and Common Crawl's gap stays 500 ms, as before S7.
 */
export function ccSharedRate(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CC_SHARED_RATE ?? "").trim().toLowerCase() === "on";
}
const CC_HOSTS = new Set(["data.commoncrawl.org", "index.commoncrawl.org"]);
const ccPace = { gapMs: ARCHIVE_PACE.ccGapMs as number, answers: 0, refused: 0 };

/** The Common Crawl gap now, in ms. */
export const ccGapMs = (): number => ccPace.gapMs;
/** Adopt a gap (the lease's, on taking it); a reset for tests. */
export function setCcGap(ms: number): void {
  ccPace.gapMs = Math.min(CC_ADAPT.maxGapMs, Math.max(ARCHIVE_PACE.ccGapMs, Math.round(ms) || ARCHIVE_PACE.ccGapMs));
  ccPace.answers = 0;
  ccPace.refused = 0;
}
/** One Common Crawl answer seen: `refused` for a 503 or no answer at all. Moves the gap at each window's end. */
export function ccAnswered(refused: boolean): void {
  if (!ccSharedRate()) return;
  ccPace.answers++;
  if (refused) ccPace.refused++;
  if (ccPace.answers < CC_ADAPT.window) return;
  const share = ccPace.refused / ccPace.answers;
  const g = share >= CC_ADAPT.slowShare ? ccPace.gapMs * CC_ADAPT.grow : share === 0 ? ccPace.gapMs * CC_ADAPT.shrink : ccPace.gapMs;
  setCcGap(g);
}

/**
 * Waits for this host's next slot. Shared by every caller in the process, so concurrency cannot outrun
 * it. A host not in the table is paced only when the caller names a gap (`gapMs`): the listing's
 * sitemap stage reads a live site's robots.txt and sitemaps at one request a second.
 */
export async function pace(host: string, now = Date.now, gapMs?: number): Promise<void> {
  const gap = CC_HOSTS.has(host) ? ccPace.gapMs : GAP_MS[host] ?? gapMs;
  if (!gap) return;
  const t = now();
  const at = Math.max(t, nextStart.get(host) ?? 0);
  nextStart.set(host, at + gap);
  if (at > t) await sleep(at - t);
}

// ---------- the hostname in a path ----------

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
/** Paths that look like hostnames but are files the app or a browser asks for. */
const FILE_EXT = /\.(html?|js|mjs|css|map|png|jpe?g|gif|svg|ico|txt|json|xml|webmanifest|woff2?|ttf|pdf)$/i;

/**
 * The domain a path names, or null when the path is anything else. A single path segment with at
 * least one dot and valid labels; lower-cased; a leading `www.` folded away. The last label must be
 * letters (or an IDN `xn--` label), so `1.2.3.4` and `index.html` are not domains.
 */
export function domainFromPath(pathname: string): string | null {
  let seg: string;
  try {
    seg = decodeURIComponent(pathname).replace(/^\/+|\/+$/g, "");
  } catch {
    return null;
  }
  if (!seg || seg.includes("/") || FILE_EXT.test(seg)) return null;
  return normaliseDomain(seg);
}

export function normaliseDomain(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]+$/.test(tld)) return null;
  return host;
}

// ---------- SURT ranges ----------

/**
 * The SURT key range that holds a domain and all its subdomains in a CDX index. Common Crawl's keys
 * fold `www.`, so `www.fda.gov/x` is `gov,fda)/x` and `accessdata.fda.gov/x` is `gov,fda,accessdata)/x`.
 * `)` (0x29) sorts below `,` (0x2C), and `-` (0x2D) is the first byte above `,`, so `[gov,fda), gov,fda-)`
 * holds both and nothing else a hostname can produce (`*` and `+` cannot appear in one).
 */
export function surtRange(domain: string): { low: string; high: string; apex: string } {
  const rev = domain.split(".").reverse().join(",");
  return { low: `${rev})`, high: `${rev}-`, apex: `${rev})` };
}

/** The key of an index line: everything before the first space (cluster.idx and CDX lines alike). */
export const keyOf = (line: string) => {
  const sp = line.indexOf(" ");
  return sp < 0 ? line : line.slice(0, sp);
};

export interface ClusterBlock {
  key: string;
  file: string;
  offset: number;
  length: number;
}

export function parseClusterLine(line: string): ClusterBlock | null {
  const parts = line.split("\t");
  if (parts.length < 4) return null;
  const offset = Number(parts[2]);
  const length = Number(parts[3]);
  if (!Number.isFinite(offset) || !Number.isFinite(length)) return null;
  return { key: keyOf(parts[0]), file: parts[1], offset, length };
}

// ---------- counting a CDX block ----------

export interface CdxTally {
  /** Every capture line in range. */
  captures: number;
  /** Distinct URL keys in range. */
  urls: Set<string>;
  /** Distinct URL keys with a 200 HTML capture. */
  htmlUrls: Set<string>;
  /** WARC record bytes (compressed, as stored) of one 200 HTML capture per URL — what a clone would fetch. */
  htmlBytes: number;
  /** Captures on the apex host (`www.` folded) as against its subdomains. */
  apexCaptures: number;
}

export const emptyTally = (): CdxTally => ({ captures: 0, urls: new Set(), htmlUrls: new Set(), htmlBytes: 0, apexCaptures: 0 });

const isHtml = (mime: unknown) => typeof mime === "string" && /^(text\/html|application\/xhtml\+xml)\b/i.test(mime);

/** Adds one decompressed CDX block's lines in `[low, high)` to the tally. Lines outside are ignored. */
export function tallyCdx(text: string, range: { low: string; high: string; apex: string }, t: CdxTally): CdxTally {
  for (const line of text.split("\n")) {
    if (!line) continue;
    const key = keyOf(line);
    if (key < range.low || key >= range.high) continue;
    const sp2 = line.indexOf(" ", key.length + 1);
    if (sp2 < 0) continue;
    let meta: Record<string, unknown>;
    try {
      meta = JSON.parse(line.slice(sp2 + 1)) as Record<string, unknown>;
    } catch {
      continue;
    }
    t.captures++;
    if (key.startsWith(range.apex)) t.apexCaptures++;
    t.urls.add(key);
    const status = String(meta.status ?? "");
    if (status === "200" && (isHtml(meta["mime-detected"]) || isHtml(meta.mime)) && !t.htmlUrls.has(key)) {
      t.htmlUrls.add(key);
      const len = Number(meta.length);
      if (Number.isFinite(len)) t.htmlBytes += len;
    }
  }
  return t;
}

// ---------- estimates ----------

/**
 * Assumptions behind every estimate on the page, stated where they are used:
 * - **Words a page:** 300 to 1,500 of readable text once markup and boilerplate are removed — a range,
 *   because a site of short notices and a site of long reports differ by that much.
 * - **Tokens a word:** 1.3 (English prose in common tokenisers).
 * - **Clone time:** one archived page a second to 4 a second (range reads from Common Crawl at the
 *   pace above, plus extraction), in one worker.
 * - **Clone cost:** Cloud Functions and Storage only — the archives charge nothing; $0.10 to $0.40 a
 *   thousand pages for compute, egress-free reads and a few MB stored.
 * - **One full-read search:** every token read once at $0.10 a million tokens, at 50,000 to 200,000
 *   tokens a second across parallel calls.
 */
export const ESTIMATE = {
  wordsPerPage: [300, 1_500] as const,
  tokensPerWord: 1.3,
  clonePagesPerSec: [1, 4] as const,
  cloneDollarsPer1000: [0.1, 0.4] as const,
  readDollarsPerMTok: 0.1,
  readTokensPerSec: [50_000, 200_000] as const,
};

export interface Estimates {
  pages: [number, number];
  tokens: [number, number];
  cloneDollars: [number, number];
  cloneSeconds: [number, number];
  readDollars: [number, number];
  readSeconds: [number, number];
}

/** Ranges from a page count range. Every figure is an estimate and is labelled so on the page. */
export function estimates(pagesLow: number, pagesHigh: number): Estimates {
  const e = ESTIMATE;
  const tokens: [number, number] = [pagesLow * e.wordsPerPage[0] * e.tokensPerWord, pagesHigh * e.wordsPerPage[1] * e.tokensPerWord];
  return {
    pages: [pagesLow, pagesHigh],
    tokens,
    cloneDollars: [(pagesLow / 1000) * e.cloneDollarsPer1000[0], (pagesHigh / 1000) * e.cloneDollarsPer1000[1]],
    cloneSeconds: [pagesLow / e.clonePagesPerSec[1], pagesHigh / e.clonePagesPerSec[0]],
    readDollars: [(tokens[0] / 1e6) * e.readDollarsPerMTok, (tokens[1] / 1e6) * e.readDollarsPerMTok],
    readSeconds: [tokens[0] / e.readTokensPerSec[1], tokens[1] / e.readTokensPerSec[0]],
  };
}

// ---------- fetching, politely ----------

export class ArchiveError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    /** The answer's `Retry-After`, in seconds, when it gave one (a 429 or 503); null otherwise. */
    readonly retryAfter: number | null = null,
    /**
     * True when no HTTP answer came at all because no connection was made or it was dropped before
     * any response: a connect timeout, DNS failure, refusal or reset (`connectionFailed`). False for
     * an answer, and for a wait that ran out after connecting (headers or body stalled).
     */
    readonly unreachable = false,
    /** What a refusal (a 4xx) said, as text: its first characters, tags out. Null otherwise. Never a log line's: it may quote the request. */
    readonly said: string | null = null
  ) {
    super(message);
  }
}

/** Waits that run out after the connection was made: the request's own timer, and undici's header and body timeouts. */
const STALLED = new Set(["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);

/**
 * Whether a failed fetch got no answer because no connection could be made or kept up to the first
 * byte of a response. The request's own timeout (an abort) and undici's header and body timeouts are
 * not: by then the connection was made (the connect allowance is shorter than the request timeout).
 */
export function connectionFailed(e: unknown): boolean {
  if (!(e instanceof Error) || e.name === "AbortError" || e.name === "TimeoutError") return false;
  const code = (e as { cause?: { code?: unknown } }).cause?.code;
  return !(typeof code === "string" && STALLED.has(code));
}

/**
 * `Retry-After` in seconds: a number of seconds, or an HTTP date (0 when it is past); null when
 * absent or unreadable. EDGI's `parse_retry_after`, as wwwtopdf ported it.
 */
export function parseRetryAfter(header: string | null | undefined, now = Date.now()): number | null {
  if (!header) return null;
  const s = header.trim();
  if (/^\d+$/.test(s)) return Number(s);
  const at = Date.parse(s);
  return Number.isFinite(at) ? Math.max(0, Math.round((at - now) / 1000)) : null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Send = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect?: "manual" }) => Promise<Response>;

/** The fetch for a host: undici's own fetch with the Archive's pool for web.archive.org, Node's fetch for every other host. */
function senderFor(host: string): Send {
  const dispatcher = dispatcherFor(host);
  if (!dispatcher) return (url, init) => globalThis.fetch(url, init);
  // undici's own fetch with its own pool, so the pair never depends on the undici Node bundles.
  return (url, init) => undiciFetch(url, { ...init, dispatcher }) as unknown as Promise<Response>;
}

/**
 * One GET with the honest User-Agent. A 503 (Common Crawl's "slow down") is retried at most twice,
 * after 2 s and 6 s, or after `Retry-After` when given; a 429 is never retried here — the caller
 * decides (the Wayback stage waits and asks again a bounded number of times; `ArchiveError.retryAfter`
 * carries the archive's own wait). With `raw`, every answer is returned as it came — no retry, no
 * throw on a status — for a caller with its own retry policy (the Wayback replay, `wayback.ts`);
 * `redirect: "manual"` returns a 3xx instead of following it.
 */
export async function archiveGet(
  url: string,
  opts: { range?: [number, number]; timeoutMs?: number; signal?: AbortSignal; gapMs?: number; paceKey?: string; raw?: boolean; redirect?: "manual"; once?: boolean } = {}
): Promise<Response> {
  const host = new URL(url).host;
  const send = senderFor(host);
  for (let attempt = 0; ; attempt++) {
    // `paceKey` paces several hostnames as one site: the sitemap stage reads the apex and www.
    await pace(opts.paceKey ?? host, Date.now, opts.gapMs);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), opts.timeoutMs ?? 30_000);
    opts.signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    let res: Response;
    try {
      res = await send(url, {
        headers: { "User-Agent": ARCHIVE_UA, ...(opts.range ? { Range: `bytes=${opts.range[0]}-${opts.range[1]}` } : {}) },
        signal: ctl.signal,
        ...(opts.redirect ? { redirect: opts.redirect } : {}),
      });
    } catch (e) {
      clearTimeout(timer);
      // Node's fetch reports every network failure as "fetch failed" and keeps the reason on
      // `cause` (ECONNRESET, ENOTFOUND, UND_ERR_CONNECT_TIMEOUT, …). The first live Wayback
      // listing from the cloud failed with the bare phrase and nothing to tell a refused
      // connection from a slow one, so the code is carried into the sentence.
      const cause = e instanceof Error ? (e as { cause?: { code?: unknown; message?: unknown } }).cause : undefined;
      const why = cause && typeof cause.code === "string" ? ` (${cause.code})` : cause && typeof cause.message === "string" ? ` (${cause.message.slice(0, 80)})` : "";
      if (CC_HOSTS.has(host)) ccAnswered(true);
      throw new ArchiveError(`${new URL(url).host}: ${e instanceof Error && e.name === "AbortError" ? "timed out" : e instanceof Error ? `${e.message}${why}` : String(e)}`, null, null, connectionFailed(e));
    }
    clearTimeout(timer);
    if (CC_HOSTS.has(host)) ccAnswered(res.status === 503);
    if (opts.raw) return res;
    // `once`: exactly one request a call, so a caller that counts requests (the mini's worker: 120 a
    // job, 3 5xx in a row, 1,000 a day; the contract, 2026-11-30) counts every one; it retries itself.
    if (res.status === 503 && attempt < 2 && !opts.once) {
      const after = parseRetryAfter(res.headers.get("retry-after"));
      await res.arrayBuffer().catch(() => null); // drained, so the connection goes back to the pool
      await sleep(after !== null && after > 0 ? Math.min(after, 30) * 1000 : attempt === 0 ? 2_000 : 6_000);
      continue;
    }
    if (!res.ok && res.status !== 206) {
      const body = await res.text().catch(() => "");
      if (res.status === 403 && /Request blocked/i.test(body)) {
        throw new ArchiveError(`${host} refused this client (403, "Request blocked"): too many requests from this address; wait before trying again`, 403);
      }
      const said = res.status >= 400 && res.status < 500 ? body.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 300) : "";
      throw new ArchiveError(`${host} answered ${res.status}`, res.status, parseRetryAfter(res.headers.get("retry-after")), false, said || null);
    }
    return res;
  }
}

/** Runs `fn` over `items` with at most `n` in flight. */
export async function pool<T, R>(items: T[], n: number, fn: (x: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    })
  );
  return out;
}

// ---------- Common Crawl ----------

const CC_INDEX = "https://index.commoncrawl.org/collinfo.json";
const ccIdx = (crawl: string, file: string) => `https://data.commoncrawl.org/cc-index/collections/${crawl}/indexes/${file}`;

/**
 * Crawl ids, newest first, from the index server's own list. By default the week-numbered ones
 * (`CC-MAIN-YYYY-WW`), which the cloner plans from. With `every`, every `CC-MAIN-*` collection the
 * list names — the archive listing's set, as wwwtopdf walks it — which adds the early collections
 * named by year (`CC-MAIN-2012`, `CC-MAIN-2009-2010`, `CC-MAIN-2008-2009` on 2026-11-24: ARC files,
 * not WARC). Their ids sort among the rest by year, so the order stays newest first.
 */
export async function newestCrawls(o: { every?: boolean } = {}): Promise<string[]> {
  const res = await archiveGet(CC_INDEX, { timeoutMs: 20_000 });
  const ids = crawlIds((await res.json()) as { id?: string }[], o);
  if (!ids.length) throw new ArchiveError("Common Crawl's crawl list was empty", null);
  return ids;
}

/** The crawl ids of a `collinfo.json` answer, newest first (`newestCrawls`). */
export function crawlIds(list: { id?: string }[], o: { every?: boolean } = {}): string[] {
  const re = o.every ? /^CC-MAIN-[\w-]+$/ : /^CC-MAIN-\d{4}-\d{2}$/;
  return [...new Set(list.map((c) => c.id ?? "").filter((id) => re.test(id)))].sort().reverse();
}

/** The newest crawl id, from the index server's own list. */
export async function newestCrawl(): Promise<string> {
  const res = await archiveGet(CC_INDEX, { timeoutMs: 20_000 });
  const list = (await res.json()) as { id?: string }[];
  const ids = list.map((c) => c.id ?? "").filter((id) => /^CC-MAIN-\d{4}-\d{2}$/.test(id)).sort();
  if (!ids.length) throw new ArchiveError("Common Crawl's crawl list was empty", null);
  return ids[ids.length - 1];
}

async function rangeText(url: string, from: number, to: number): Promise<string> {
  const res = await archiveGet(url, { range: [from, to], timeoutMs: 30_000 });
  return Buffer.from(await res.arrayBuffer()).toString("utf8");
}

async function sizeOf(url: string): Promise<number> {
  const res = await archiveGet(url, { range: [0, 0], timeoutMs: 20_000 });
  const cr = res.headers.get("content-range");
  const total = cr ? Number(cr.split("/")[1]) : NaN;
  await res.arrayBuffer();
  if (!Number.isFinite(total)) throw new ArchiveError("cluster.idx gave no size", null);
  return total;
}

export interface ClusterSlice {
  /** The blocks that can hold keys in range: the one before the first in-range key, and every in-range one. */
  blocks: ClusterBlock[];
  /** Keys read on either side of the range: proof the index was read where the domain would be. */
  before: string | null;
  after: string | null;
  /** True when the slice was cut at `maxBytes` of cluster.idx before the range ended. */
  cut: boolean;
}

/**
 * Finds the domain's slice of `cluster.idx` (104 MB for CC-MAIN-2026-43) by binary search over byte
 * ranges, never by downloading it: about 12 reads of 8 KB, then forward reads of 256 KB until a key
 * at or past the range's end.
 */
export async function clusterSlice(crawl: string, range: { low: string; high: string }, maxBytes = 8 * 1024 * 1024): Promise<ClusterSlice> {
  const url = ccIdx(crawl, "cluster.idx");
  const size = await sizeOf(url);
  let lo = 0;
  let hi = size;
  while (hi - lo > 1024 * 1024) {
    const mid = Math.floor((lo + hi) / 2);
    const text = await rangeText(url, mid, Math.min(mid + 8191, size - 1));
    const nl = text.indexOf("\n");
    const line = nl < 0 ? "" : text.slice(nl + 1).split("\n")[0];
    if (line && keyOf(line) < range.low) lo = mid;
    else hi = mid;
  }
  const out: ClusterSlice = { blocks: [], before: null, after: null, cut: false };
  let prev: ClusterBlock | null = null;
  let pos = lo;
  let carry = "";
  let first = lo > 0;
  const CHUNK = 1024 * 1024;
  while (pos < size) {
    if (pos - lo > maxBytes) {
      out.cut = true;
      break;
    }
    const text = carry + (await rangeText(url, pos, Math.min(pos + CHUNK - 1, size - 1)));
    pos += CHUNK;
    const lines = text.split("\n");
    carry = pos < size ? (lines.pop() ?? "") : "";
    if (first) {
      lines.shift(); // a partial line where the range read began
      first = false;
    }
    for (const line of lines) {
      if (!line) continue;
      const b = parseClusterLine(line);
      if (!b) continue;
      if (b.key < range.low) {
        prev = b;
        out.before = b.key;
        continue;
      }
      if (b.key >= range.high) {
        out.after = b.key;
        if (prev) out.blocks.unshift(prev);
        return out;
      }
      out.blocks.push(b);
    }
  }
  if (prev) out.blocks.unshift(prev);
  return out;
}

async function readBlock(crawl: string, b: ClusterBlock): Promise<string> {
  const res = await archiveGet(ccIdx(crawl, b.file), { range: [b.offset, b.offset + b.length - 1], timeoutMs: 30_000 });
  const { gunzipSync } = await import("node:zlib");
  return gunzipSync(Buffer.from(await res.arrayBuffer())).toString("utf8");
}

/** Lines in a ZipNum block: Common Crawl's index is written 3,000 lines a block (measured; see PLAN). */
export const LINES_PER_BLOCK = 3_000;

export interface CcInventory {
  crawl: string;
  /** Blocks of the index that hold the domain. */
  blocks: number;
  /** Blocks actually read and counted. */
  blocksRead: number;
  complete: boolean;
  captures: number;
  urls: number;
  htmlPages: number;
  htmlBytes: number;
  apexCaptures: number;
  /** When not complete: the captures the unread blocks must hold at least (interior blocks are full). */
  capturesAtLeast: number | null;
  proof: { before: string | null; after: string | null };
  seconds: number;
}

/**
 * The newest crawl's figures for a domain. Every block is read when there are at most `blockCap`;
 * past that, `blockCap` evenly spaced blocks are read and the totals scaled by blocks — labelled
 * as a sample, with the lower bound the full interior blocks guarantee.
 */
export async function ccInventory(domain: string, crawl: string, blockCap = 60): Promise<CcInventory> {
  return (await ccCrawl(domain, crawl, blockCap)).summary;
}

/** One crawl's figures, and its HTML URL keys when the crawl was read whole (for a union across crawls). */
export async function ccCrawl(domain: string, crawl: string, blockCap = 60, orNone = false): Promise<{ summary: CcInventory; htmlUrls: Set<string> | null }> {
  const t0 = Date.now();
  const range = surtRange(domain);
  const slice = await clusterSlice(crawl, range);
  const all = slice.blocks;
  const pick =
    all.length <= blockCap ? all : orNone || blockCap === 0 ? [] : Array.from({ length: blockCap }, (_, i) => all[Math.round((i * (all.length - 1)) / Math.max(1, blockCap - 1))]);
  const tally = emptyTally();
  await pool(pick, ARCHIVE_PACE.ccConcurrency, async (b) => {
    tallyCdx(await readBlock(crawl, b), range, tally);
  });
  const complete = pick.length === all.length && !slice.cut;
  const scale = complete || pick.length === 0 ? 1 : all.length / pick.length;
  // Not read at all (an older crawl counted by its blocks): the figures are not counts, and say so.
  const unread = pick.length === 0 && all.length > 0;
  const summary: CcInventory = {
    crawl,
    blocks: all.length,
    blocksRead: pick.length,
    complete,
    captures: Math.round(tally.captures * scale),
    urls: Math.round(tally.urls.size * scale),
    htmlPages: Math.round(tally.htmlUrls.size * scale),
    htmlBytes: Math.round(tally.htmlBytes * scale),
    apexCaptures: Math.round(tally.apexCaptures * scale),
    capturesAtLeast: complete ? null : Math.max(0, all.length - 2) * LINES_PER_BLOCK,
    ...(unread ? { captures: 0, urls: 0, htmlPages: 0, htmlBytes: 0, apexCaptures: 0 } : {}),
    proof: { before: slice.before, after: slice.after },
    seconds: (Date.now() - t0) / 1000,
  };
  return { summary, htmlUrls: complete ? tally.htmlUrls : null };
}

// ---------- the Wayback Machine ----------

const CDX = "https://web.archive.org/cdx/search/cdx";

export interface WaybackInventory {
  /** "ok": counted; "pages-only": the index's page count, not paged through; "refused"/"failed": with the archive's words. */
  status: "ok" | "pages-only" | "refused" | "failed";
  /** The CDX index pages the domain spans (each about 5,000 captures, measured on thebanner.com). */
  indexPages: number | null;
  /** Distinct URLs with a 200 capture, when every page could be read inside the budget. */
  successUrls: number | null;
  /** First page read empty: a real zero, told apart from a failed read. */
  empty: boolean | null;
  reason: string | null;
  seconds: number;
}

/**
 * The Wayback CDX API's figures. One request at a time, 2.5 s apart. The page count first; then, only
 * when the domain spans few enough pages to read inside `budgetMs`, every page collapsed to distinct
 * successful URLs. A large domain gets its page count and says the URL count could not be had.
 */
export async function waybackInventory(domain: string, budgetMs = 60_000, maxPages = 3): Promise<WaybackInventory> {
  const t0 = Date.now();
  const done = (w: Omit<WaybackInventory, "seconds">): WaybackInventory => ({ ...w, seconds: (Date.now() - t0) / 1000 });
  const q = (extra: Record<string, string>) => `${CDX}?${new URLSearchParams({ url: domain, matchType: "domain", ...extra })}`;
  let pages: number;
  try {
    const res = await archiveGet(q({ showNumPages: "true" }), { timeoutMs: 30_000 });
    pages = Number((await res.text()).trim());
    if (!Number.isFinite(pages)) return done({ status: "failed", indexPages: null, successUrls: null, empty: null, reason: "the page count was not a number" });
  } catch (e) {
    const status = e instanceof ArchiveError ? e.status : null;
    return done({
      status: status === 403 || status === 401 ? "refused" : "failed",
      indexPages: null,
      successUrls: null,
      empty: null,
      reason: status === 403 ? "the Wayback Machine refuses a domain-wide index query for this domain without authorisation" : e instanceof Error ? e.message : String(e),
    });
  }
  if (pages > maxPages) return done({ status: "pages-only", indexPages: pages, successUrls: null, empty: false, reason: `${pages} index pages: too many to page through in one pass` });
  const urls = new Set<string>();
  let empty: boolean | null = null;
  for (let page = 0; page < pages; page++) {
    if (Date.now() - t0 > budgetMs) return done({ status: "pages-only", indexPages: pages, successUrls: null, empty, reason: "the time budget ran out before every page was read" });
    await sleep(ARCHIVE_PACE.waybackGapMs);
    try {
      const res = await archiveGet(q({ page: String(page), fl: "urlkey,statuscode" }), { timeoutMs: 45_000 });
      const lines = (await res.text()).split("\n").filter(Boolean);
      if (page === 0) empty = lines.length === 0;
      for (const l of lines) {
        const [k, s] = l.split(" ");
        if (s === "200") urls.add(k);
      }
    } catch (e) {
      return done({ status: "failed", indexPages: pages, successUrls: null, empty, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  return done({ status: "ok", indexPages: pages, successUrls: urls.size, empty, reason: null });
}

// ---------- the whole inventory ----------

/** A crawl's line in the record: small, and enough to say what each crawl held. */
export interface CrawlLine {
  crawl: string;
  /** "read": every block counted; "sampled": evenly spaced blocks, scaled; "blocks": only the blocks counted. */
  counted: "read" | "sampled" | "blocks";
  blocks: number;
  /** For "blocks" and "sampled": the captures the full interior blocks guarantee. */
  capturesAtLeast: number | null;
  complete: boolean;
  captures: number;
  urls: number;
  htmlPages: number;
  htmlBytes: number;
}

export interface Inventory {
  domain: string;
  at: number;
  newest: CcInventory;
  /** The crawls read, newest first, each with its own figures. */
  crawls: CrawlLine[];
  /** Crawls the index lists that were not read inside the budget. */
  crawlsNotRead: number;
  /** Distinct HTML URLs across the crawls read whole (older crawls counted only by blocks are not in it); null once a crawl was sampled. */
  htmlUnion: number | null;
  /** The newest crawl that held any HTML page of the domain. */
  newestWithHtml: string | null;
  wayback: WaybackInventory;
  /** Estimated pages: low = the most any one crawl held; high = the union, or past it when sampled. */
  estimates: Estimates;
  /** True when some figure is a lower bound or a sample rather than a count. */
  partial: boolean;
  seconds: number;
}

/**
 * Everything the domain page shows, inside one budget. Common Crawl's crawls are walked newest
 * first — a site can vanish from recent crawls and be whole in older ones (thebanner.com: one URL a
 * crawl since CC-MAIN-2026-12, 4,388 HTML pages in CC-MAIN-2026-08) — until `ccBudgetMs` or
 * `maxCrawls`. The Wayback read runs beside it. A failed read throws; it never becomes a zero.
 */
export async function domainInventory(domain: string, o: { ccBudgetMs?: number; maxCrawls?: number; waybackBudgetMs?: number } = {}): Promise<Inventory> {
  const t0 = Date.now();
  const ccBudget = o.ccBudgetMs ?? 90_000;
  const maxCrawls = o.maxCrawls ?? 24;
  const wb = waybackInventory(domain, o.waybackBudgetMs ?? 60_000);
  const res = await archiveGet(CC_INDEX, { timeoutMs: 20_000 });
  const ids = ((await res.json()) as { id?: string }[]).map((c) => c.id ?? "").filter((id) => /^CC-MAIN-\d{4}-\d{2}$/.test(id)).sort().reverse();
  if (!ids.length) throw new ArchiveError("Common Crawl's crawl list was empty", null);
  const lines: CrawlLine[] = [];
  let newest: CcInventory | null = null;
  let union: Set<string> | null = new Set();
  for (const crawl of ids.slice(0, maxCrawls)) {
    if (newest && Date.now() - t0 > ccBudget) break;
    // The newest crawl is read whole (sampled past 60 blocks). An older one is read only when the
    // domain spans at most 4 of its blocks — enough to find a small site that left recent crawls —
    // and otherwise counted by its blocks: about 8 requests a crawl instead of dozens.
    const read: { summary: CcInventory; htmlUrls: Set<string> | null } = newest ? await ccCrawl(domain, crawl, 4, true) : await ccCrawl(domain, crawl);
    const { summary, htmlUrls } = read;
    newest ??= summary;
    const counted = summary.complete ? "read" : summary.blocksRead > 0 ? "sampled" : "blocks";
    lines.push({
      crawl, counted, blocks: summary.blocks, capturesAtLeast: summary.capturesAtLeast, complete: summary.complete,
      captures: summary.captures, urls: summary.urls, htmlPages: summary.htmlPages, htmlBytes: summary.htmlBytes,
    });
    if (union && htmlUrls && union.size + htmlUrls.size < 3_000_000) for (const k of htmlUrls) union.add(k);
    else if (counted !== "blocks") union = null;
  }
  const wayback = await wb;
  const most = Math.max(0, ...lines.map((l) => l.htmlPages));
  const sampled = lines.some((l) => l.counted !== "read");
  const high = union ? union.size : Math.round(most * 1.5);
  return {
    domain,
    at: Date.now(),
    newest: newest!,
    crawls: lines,
    crawlsNotRead: ids.length - lines.length,
    htmlUnion: union ? union.size : null,
    newestWithHtml: lines.find((l) => l.htmlPages > 0)?.crawl ?? null,
    wayback,
    estimates: estimates(most, Math.max(most, high)),
    partial: sampled || wayback.status !== "ok",
    seconds: (Date.now() - t0) / 1000,
  };
}

// ---------- one rate against Common Crawl, across processes (PLAN, "Step 5c") ----------

/**
 * The lease both codebases take before their Common Crawl work: the listing's walk (default codebase)
 * and the cloner (corpus codebase). One holder at a time, so the in-process pacer's 2 a second is the
 * whole of googlong's rate. A refusal either sees (a 503 past archiveGet's retries, a 403) is written
 * to the lease (`slowUntil`) and the next taker, in either codebase, waits it out.
 */
export const CC_LEASE = { path: "rateLeases/commoncrawl", holdMs: 90_000, renewMs: 30_000, slow503Ms: 60_000, slow403Ms: 15 * 60_000 } as const;

export interface CcLeaseDoc {
  holder: string | null;
  until: number;
  slowUntil: number;
  lastRefusal: { status: number; at: number; by: string } | null;
  /** The shared Common Crawl gap (`CC_ADAPT`): adopted on taking, written back on renewing and releasing. */
  gapMs?: number;
}

/** What the lease needs of Firestore: a transaction over one document (`db` in either codebase). */
export interface LeaseDb {
  doc(path: string): unknown;
  runTransaction<T>(fn: (tx: { get(ref: unknown): Promise<{ data(): unknown }>; set(ref: unknown, data: unknown): unknown }) => Promise<T>): Promise<T>;
}

const leaseOf = (x: unknown): CcLeaseDoc => ({ holder: null, until: 0, slowUntil: 0, lastRefusal: null, ...((x as Partial<CcLeaseDoc>) ?? {}) });

/** Take the lease for `holder`, or say how long to wait: until it lapses, or until a refusal's slow-down ends. */
export async function takeCcLease(db: LeaseDb, holder: string, now = Date.now): Promise<{ ok: true } | { waitMs: number; why: string }> {
  const ref = db.doc(CC_LEASE.path);
  return db.runTransaction(async (tx) => {
    const cur = leaseOf((await tx.get(ref)).data());
    const t = now();
    if (cur.slowUntil > t) return { waitMs: cur.slowUntil - t, why: `Common Crawl answered ${cur.lastRefusal?.status ?? "a refusal"} to ${cur.lastRefusal?.by ?? "another worker"}; waiting before asking again` };
    if (cur.holder && cur.holder !== holder && cur.until > t) return { waitMs: cur.until - t, why: `${cur.holder} is reading Common Crawl` };
    tx.set(ref, { ...cur, holder, until: t + CC_LEASE.holdMs });
    setCcGap(cur.gapMs ?? ARCHIVE_PACE.ccGapMs);
    return { ok: true as const };
  });
}

/** Extend the lease while it is still `holder`'s; false when it is not. */
export async function renewCcLease(db: LeaseDb, holder: string, now = Date.now): Promise<boolean> {
  const ref = db.doc(CC_LEASE.path);
  return db.runTransaction(async (tx) => {
    const cur = leaseOf((await tx.get(ref)).data());
    if (cur.holder !== holder) return false;
    tx.set(ref, { ...cur, until: now() + CC_LEASE.holdMs, gapMs: ccGapMs() });
    return true;
  });
}

/** Let the lease go (its slow-down, if any, stays). */
export async function releaseCcLease(db: LeaseDb, holder: string): Promise<void> {
  const ref = db.doc(CC_LEASE.path);
  await db.runTransaction(async (tx) => {
    const cur = leaseOf((await tx.get(ref)).data());
    if (cur.holder === holder) tx.set(ref, { ...cur, holder: null, until: 0, gapMs: ccGapMs() });
  });
}

/** Record a refusal from Common Crawl: every taker, in either codebase, waits it out. */
export async function slowCc(db: LeaseDb, by: string, status: number, now = Date.now): Promise<void> {
  const ref = db.doc(CC_LEASE.path);
  await db.runTransaction(async (tx) => {
    const cur = leaseOf((await tx.get(ref)).data());
    const t = now();
    const until = t + (status === 403 ? CC_LEASE.slow403Ms : CC_LEASE.slow503Ms);
    tx.set(ref, { ...cur, slowUntil: Math.max(cur.slowUntil, until), lastRefusal: { status, at: t, by } });
  });
}

/**
 * Run `fn` holding the lease: taken first (or `{ waitSeconds }` when another holds it or a slow-down
 * runs), renewed every `renewMs` while `fn` runs, released after. A Common Crawl refusal `fn` throws
 * (503 or 403) is recorded before it is thrown on.
 */
export async function withCcLease<T>(db: LeaseDb, holder: string, fn: () => Promise<T>, now = Date.now): Promise<{ ran: T } | { waitSeconds: number; why: string }> {
  if (!ccSharedRate()) return { ran: await fn() };
  const got = await takeCcLease(db, holder, now);
  if (!("ok" in got)) return { waitSeconds: Math.ceil(got.waitMs / 1000) + 1 + Math.floor(Math.random() * 5), why: got.why };
  const timer = setInterval(() => {
    renewCcLease(db, holder, now).catch((e) => console.warn("Common Crawl lease renewal failed", e instanceof Error ? e.message : e));
  }, CC_LEASE.renewMs);
  timer.unref?.();
  try {
    return { ran: await fn() };
  } catch (e) {
    if (e instanceof ArchiveError && (e.status === 503 || e.status === 403)) await slowCc(db, holder, e.status, now).catch(() => {});
    throw e;
  } finally {
    clearInterval(timer);
    await releaseCcLease(db, holder).catch(() => {});
  }
}
