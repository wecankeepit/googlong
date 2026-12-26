import { ARCHIVE_UA } from "../vendor/domains.js";
import { readCapped } from "../vendor/wayback.js";
import type { Pacer, PrimaryTold } from "./pacer.js";
import { allowed, ROBOTS_TTL_MS, rulesOfEntry, type RobotsCache } from "./robots.js";

export type PrimaryGet = (url: string, init: { redirect: "manual"; headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

export interface PrimaryDeps {
  pacer: Pacer;
  get?: PrimaryGet;
  robots: RobotsCache;
  now(): number;
  maxBytes: number;
  log(msg: string, data?: Record<string, unknown>): void;
}

/** A fetched document; or none there (`gone`, which `denied` marks as robots.txt's); or not now (`blocked` until a time). */
export type PrimaryResult =
  | { ok: true; url: string; status: number; headers: Record<string, string>; body: Buffer; at: number }
  | { gone: string; denied?: true }
  | { blocked: string; until: number };

export const PRIMARY_TIMEOUT_MS = 60_000;
const MAX_HOPS = 5;
/** onebrowser's stops (§10.5), as the child's wait before it asks that host again. */
const STOP_LONG_MS = 24 * 3_600_000;
const STOP_SHORT_MS = 3_600_000;

/** A page that stands where a document was expected: a bot check, a captcha, a block page (§10.3's `challenge`). */
export function isChallenge(url: string, headers: Record<string, string>, body: Buffer): boolean {
  const ct = (headers["content-type"] ?? "").toLowerCase();
  if (!ct.includes("html")) return false;
  const head = body.subarray(0, 65_536).toString("latin1");
  return /captcha|are you (a )?(robot|human)|verify you are human|request rejected|access denied|unusual traffic|cf-chl|challenge-platform|_?incapsula|akamai.{0,40}(reference|block)/i.test(head);
}

/** An HTML page where the address names a document (a PDF, an Office file): not the document, whatever it says. */
export function htmlForDocument(url: string, headers: Record<string, string>): boolean {
  return (headers["content-type"] ?? "").toLowerCase().includes("html") && /\.(pdf|docx?|xlsx?|pptx?)$/i.test(new URL(url).pathname);
}

function headersOf(res: Response): Record<string, string> {
  const h: Record<string, string> = {};
  res.headers.forEach((v, k) => (h[k.toLowerCase()] = v));
  return h;
}

function toldOfError(e: unknown): "refused" | "dropped" {
  const text = e instanceof Error ? `${e.message} ${String((e as { cause?: { code?: unknown } }).cause?.code ?? "")}` : String(e);
  return /ECONNREFUSED|refused/i.test(text) ? "refused" : "dropped";
}

const defaultGet: PrimaryGet = (url, init) => fetch(url, init);

/** One request, asked for and told. A thrown error is told as refused or dropped and returned as a stop. */
async function asked(d: PrimaryDeps, host: string, kind: "robots" | "fetch", url: string): Promise<{ res: Response } | { no: { go: false; until: number; why: string } } | { failed: "refused" | "dropped" }> {
  const a = await d.pacer.askPrimary(host, kind);
  if (!a.go) return { no: a };
  try {
    const res = await (d.get ?? defaultGet)(url, { redirect: "manual", headers: { "user-agent": ARCHIVE_UA }, signal: AbortSignal.timeout(PRIMARY_TIMEOUT_MS) });
    return { res };
  } catch (e) {
    const t = toldOfError(e);
    d.pacer.toldPrimary(host, kind, t);
    d.log("primary request", { host, kind, status: t });
    return { failed: t };
  }
}

/** The host's rules: from the cache when read in the last day, else asked for and read. */
async function robotsOf(d: PrimaryDeps, host: string): Promise<{ rules: ReturnType<typeof rulesOfEntry> } | { gone: string } | { blocked: string; until: number }> {
  const cached = d.robots.get(host);
  if (cached && d.now() - cached.at < ROBOTS_TTL_MS) return { rules: rulesOfEntry(cached) };
  let url = `https://${host}/robots.txt`;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const h = new URL(url).hostname.toLowerCase();
    if (h !== host) return { blocked: `${host}: robots.txt redirects to another host (${h})`, until: d.now() + STOP_SHORT_MS };
    const r = await asked(d, host, "robots", url);
    if ("no" in r) return r.no.why.startsWith("host_not_allowed") ? { gone: `${host} is not a host onebrowser paces` } : { blocked: `${host}: ${r.no.why}`, until: r.no.until };
    if ("failed" in r) return { blocked: `${host}: robots.txt ${r.failed}`, until: d.now() + STOP_SHORT_MS };
    const res = r.res;
    const status = res.status;
    if (status >= 300 && status < 400 && res.headers.get("location")) {
      d.pacer.toldPrimary(host, "robots", status);
      await res.body?.cancel();
      url = new URL(res.headers.get("location")!, url).href;
      continue;
    }
    const got = status === 200 ? await readCapped(res, 512 * 1024) : null;
    if (status !== 200) await res.body?.cancel();
    d.pacer.toldPrimary(host, "robots", status);
    d.log("primary request", { host, kind: "robots", status });
    // 401, 403 and 429 stop the host (onebrowser, §10.5); 5xx leaves it unread; any other 4xx means no rules.
    if (status === 401 || status === 403 || status === 429) return { blocked: `${host}: robots.txt answered ${status}`, until: d.now() + STOP_LONG_MS };
    if (status >= 500) return { blocked: `${host}: robots.txt answered ${status}`, until: d.now() + STOP_SHORT_MS };
    const text = got && "body" in got ? got.body.toString("utf8") : undefined;
    const e = { at: d.now(), status: status === 200 && text === undefined ? 404 : status, ...(text !== undefined ? { text } : {}) };
    d.robots.set(host, e);
    return { rules: rulesOfEntry(e) };
  }
  return { blocked: `${host}: robots.txt redirects more than ${MAX_HOPS} times`, until: d.now() + STOP_SHORT_MS };
}

/** One candidate address, followed through its redirects. */
export async function fetchPrimary(d: PrimaryDeps, start: string): Promise<PrimaryResult> {
  let url = start;
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    let u: URL;
    try {
      u = new URL(url);
    } catch {
      return { gone: `not an address: ${url.slice(0, 80)}` };
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") return { gone: `not a web address: ${u.protocol}` };
    const host = u.hostname.toLowerCase();
    if (/(^|\.)archive\.org$/.test(host)) return { gone: "the publisher's address redirects to the Archive" };
    const rb = await robotsOf(d, host);
    if (!("rules" in rb)) return rb;
    if (!allowed(rb.rules, `${u.pathname}${u.search}`)) return { gone: `${host}'s robots.txt disallows ${u.pathname} for googlong-corpus`, denied: true };
    let r = await asked(d, host, "fetch", url);
    if ("no" in r && r.no.why.startsWith("robots_first")) {
      // onebrowser's record of the robots ask is older than ours: ask for it again, once.
      d.robots.set(host, { at: 0, status: 0 });
      const again = await robotsOf(d, host);
      if (!("rules" in again)) return again;
      r = await asked(d, host, "fetch", url);
    }
    if ("no" in r) return r.no.why.startsWith("host_not_allowed") ? { gone: `${host} is not a host onebrowser paces` } : { blocked: `${host}: ${r.no.why}`, until: r.no.until };
    if ("failed" in r) return { blocked: `${host}: ${r.failed}`, until: d.now() + STOP_SHORT_MS };
    const res = r.res;
    const status = res.status;
    if (status >= 300 && status < 400 && res.headers.get("location")) {
      d.pacer.toldPrimary(host, "fetch", status);
      d.log("primary request", { host, kind: "fetch", status });
      await res.body?.cancel();
      url = new URL(res.headers.get("location")!, url).href;
      continue;
    }
    if (status !== 200) {
      await res.body?.cancel();
      d.pacer.toldPrimary(host, "fetch", status);
      d.log("primary request", { host, kind: "fetch", status });
      if (status === 401 || status === 403 || status === 429) return { blocked: `${host} answered ${status}`, until: d.now() + STOP_LONG_MS };
      if (status >= 500) return { blocked: `${host} answered ${status}`, until: d.now() + STOP_SHORT_MS };
      return { gone: `${host} answered ${status}` };
    }
    const headers = headersOf(res);
    const got = await readCapped(res, d.maxBytes);
    if (!("body" in got)) {
      d.pacer.toldPrimary(host, "fetch", 200);
      d.log("primary request", { host, kind: "fetch", status: 200, over: got.over });
      return { gone: `${host}: the document is over ${Math.round(d.maxBytes / 1048576)} MiB` };
    }
    const told: PrimaryTold = isChallenge(url, headers, got.body) ? "challenge" : 200;
    d.pacer.toldPrimary(host, "fetch", told);
    d.log("primary request", { host, kind: "fetch", status: told });
    if (told === "challenge") return { blocked: `${host} answered with a gate page, not the document`, until: d.now() + STOP_LONG_MS };
    if (htmlForDocument(url, headers)) return { gone: `${host} answered a web page where the document was expected` };
    return { ok: true, url, status, headers, body: got.body, at: d.now() };
  }
  return { gone: `redirected more than ${MAX_HOPS} times` };
}
