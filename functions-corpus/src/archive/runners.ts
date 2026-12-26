import { once } from "node:events";
import { createGzip, gunzipSync } from "node:zlib";
import type { ObjectStore } from "../vendor/objectStore.js";
import { writeJsonl } from "../vendor/objectStore.js";
import { ArchiveError, archiveGet } from "../vendor/domains.js";
import { mementoIso, replay } from "../vendor/wayback.js";
import { TERMINAL, WAYBACK_TIMEOUT_MS, WB_ROW_BOUND, parseWaybackJson, part as stagePart, waybackStep, type WaybackCheckpoint } from "../vendor/wayback-stage.js";
import { WAYBACK_LIMIT, apexShard, waybackQuery } from "../vendor/wayback-query.js";
import { docFromReplay, type ExtractLimits } from "../clone/extract.js";
import type { WbItem } from "../clone/plan.js";
import { PartWriter, type PartCheckpoint } from "./partWriter.js";
import { HOME_STOP_MS, attemptPart, type ArchiveJob, type Outcome } from "./jobs.js";
import { CDX_5XX_IN_A_ROW, CDX_PER_DAY, CDX_PER_JOB, CDX_WINDOW, CDX_WINDOW_5XX, unlimitedBudget, windowAfter, type CdxBudget } from "./budget.js";
import { toldOf, type Ask, type ArchiveKind, type Pacer } from "./pacer.js";
import { ocrCallMs, ocrName, OCR_PAGE_MS, type OcrRead } from "./ocrCommand.js";
import { fetchPrimary, type PrimaryGet, type PrimaryResult } from "./primary.js";
import type { RobotsCache } from "./robots.js";
import { maskedRefusal, readRefusal } from "./said.js";
import { countWords, MIN_WORDS, tsToIso } from "../vendor/extract.js";
import { redactUrl } from "../vendor/pageIdentity.js";
import type { BatchDoc } from "../vendor/clone-parts.js";
import type { Skip } from "../clone/extract.js";

type GetOpts = { timeoutMs?: number; paceKey?: string; raw?: boolean; redirect?: "manual"; signal?: AbortSignal; gapMs?: number; once?: boolean };
export type Get = (url: string, opts: GetOpts) => Promise<Response>;

export interface RunnerDeps {
  store: ObjectStore;
  /** web.archive.org, through the vendored client (ARCHIVE_UA, never rotated); a fake in tests. */
  get?: Get;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Save a checkpoint with the lease; false when the job is no longer this worker's (stop at once). */
  checkpoint(ck: unknown): Promise<boolean>;
  /** The next part number of a wayback-list job (the gate's counter); null when the job is lost. */
  allocate(): Promise<number | null>;
  /** True to go on; false while memory is short (the runner waits, asking again). */
  memoryOk(): boolean;
  /** True once the process is asked to stop: the job is given back at its last checkpoint. */
  stopping(): boolean;
  limits: ExtractLimits;
  shardBytes: number;
  /** Starts at least this far apart: replay, and the CDX index. */
  replayGapMs: number;
  cdxGapMs: number;
  version: string;
  log(msg: string, data?: Record<string, unknown>): void;
  /** The day's CDX requests from this address (`budget.ts`); none given means no day limit (the cloud). */
  cdxBudget?: CdxBudget;
  /** onebrowser's pacing channel (pacer.ts), when the worker runs as its child: asked before every Archive request. */
  pacer?: Pacer;
  /** The node's OCR command (ocrCommand.ts), for a replayed PDF with no text layer. */
  ocr?(pdf: Buffer, timeoutMs: number): Promise<OcrRead>;
  /** The node's time a page (contract §9.4a), when the child must have ended its last OCR call (no `endAt`, no such limit), and `cutAt` when that is because its request ends then. */
  ocrTime?: { pageMs: number; endAt?: number; cutAt?: number };
  /** Counts for the child's `end` report. */
  tally?: Record<string, number>;
  /** The publisher's own hosts (home-fetch §10): robots.txt as last read, kept between children. With a pacer, an item's `primary` addresses are tried. */
  robots?: RobotsCache;
  /** The publisher's host, direct; a fake in tests. */
  primaryGet?: PrimaryGet;
}

/** onebrowser said wait (pacer.ts): the claim is closed and the job given back until `ask.until`. */
export class PacedOut extends Error {
  constructor(readonly ask: Extract<Ask, { go: false }>) {
    super(`onebrowser: ${ask.why}`);
  }
}

/**
 * A request asked for first (contract home-fetch §9.3): before it, onebrowser's go; after it, how it
 * went. A wait throws `PacedOut`. Under the pacer no redirect is followed by the client: a hop would be
 * a request not asked for (replay never follows one anyway; the CDX index does not redirect).
 */
export function paced(get: Get, kind: ArchiveKind, pacer: Pacer | undefined): Get {
  if (!pacer) return get;
  return async (url, opts) => {
    const a = await pacer.ask(kind);
    if (!a.go) throw new PacedOut(a);
    try {
      const res = await get(url, { ...opts, redirect: "manual" });
      pacer.told(kind, res.status);
      return res;
    } catch (e) {
      pacer.told(kind, toldOf(e));
      throw e;
    }
  };
}

/** A replayed PDF that the cloner's reader gave up on and the node's OCR command may read. */
export function replayWantsOcr(s: Skip, headers: Record<string, string>, body: Buffer): boolean {
  const pdf = /application\/pdf/i.test(headers["content-type"] ?? "") || body.subarray(0, 1024).includes("%PDF");
  if (!pdf) return false;
  if (s.kind === "no-text-layer") return true;
  if (s.kind === "broken") return /the PDF could not be read/.test(s.reason);
  // Over the PDF size pdf.js may read in the worker's heap, or too slow for it; the command has no such limit.
  return s.kind === "too-large" && /PDF/.test(s.reason) && !/body of/.test(s.reason);
}

/** A replayed PDF's document from the OCR command's pages: as `docFromReplay` makes one, `engine` "ocr". */
export function docFromOcrPages(it: { url: string; ts: string; original: string }, mementoAt: string | null, pages: string[], by?: string): BatchDoc | { reason: string } {
  const text = pages.join("\n\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const words = countWords(text);
  if (words < MIN_WORDS) return { reason: `wayback OCR: ${words} words of text` };
  const title = text.split("\n").find((l) => l.trim().length > 3)?.trim().slice(0, 160) ?? "";
  return { source: "wayback", url: it.url, capturedUrl: redactUrl(it.original), title, text, capturedAt: mementoAt ?? tsToIso(it.ts), crawl: "", words, engine: "ocr", ...(ocrName(by) ? { ocr: ocrName(by)! } : {}) };
}

/** Thrown out of the replay's own retries the moment a connection is refused or dropped. */
class StopForHour extends Error {}
/**
 * A stop that came while a capture waited to retry (a 5xx's backoff): the capture is given up, not
 * failed, and its page is asked for again by the next attempt. Without it a stop ended the backoff
 * early and the retry went out at the pace gap (the googlong manager's review, 2026-11-30).
 */
class StoppedMidCapture extends Error {}
/** A scan whose OCR would not end inside the time this child has left: given back, not failed; the next child starts with it. */
class NoTimeForOcr extends Error {}

/** A CDX answer's rows, as the stage will read them; null when it is not CDX JSON. */
function cdxRows(text: string): { rows: number; resume: boolean } | null {
  if (!text.trim()) return { rows: 0, resume: false };
  if (text.trimStart().startsWith("<")) return null;
  try {
    const j: unknown = JSON.parse(text);
    // A bare number or string is JSON, and not an answer of rows (the page count's "3").
    if (!Array.isArray(j)) return null;
    const p = parseWaybackJson(j);
    return { rows: p.rows.length, resume: p.resume !== null };
  } catch {
    return null;
  }
}

/**
 * One log line per request to web.archive.org (the onebrowser manager, 2026-11-30): its kind, status
 * and milliseconds, never its URL, so the pace can be read on the mini; for the CDX index also the
 * answer's bytes and rows. The line's own time is when it ended. An answer that failed says its
 * status when it had one.
 *
 * **A listing's answer is never held whole** (2026-12-03: a 21 MB answer, held here as text, parsed
 * here for its row count, then read and parsed again by the stage, ran the worker out of its 128 MB
 * heap). With `streamed`, the body is handed on as a stream that counts its bytes, nothing is parsed
 * here, and `streamed.done` is told the status, the time and the bytes when the body ends; the caller
 * writes the line once the stage has said how many rows it read. A body that breaks part-way is
 * logged here as a failure and `streamed.broke` is told. Without `streamed` (a probe: five rows) the
 * body is read here as before.
 */
export interface CdxTally {
  status: number;
  ms: number;
  bytes: number;
}
function logged(get: Get, kind: "replay" | "cdx", log: RunnerDeps["log"], streamed?: { done(t: CdxTally): void; broke(): void; limit?(): number }): Get {
  const failed = (t0: number, e: unknown) =>
    log("request", {
      to: kind,
      // The rows asked for, on a listing's failed line too: a smaller page that fails is read from these (the onebrowser manager, 2026-12-03).
      ...(streamed?.limit ? { limit: streamed.limit() } : {}),
      status: e instanceof ArchiveError ? e.status : null,
      ms: Date.now() - t0,
      // The answer's Retry-After, in seconds (an HTTP date read as the seconds left), when it gave one:
      // whether the Archive's 503s ask for a wait (the onebrowser manager, 2026-12-01).
      ...(e instanceof ArchiveError && e.retryAfter !== null ? { retryAfter: e.retryAfter } : {}),
      error: (e instanceof Error ? e.message : String(e)).replace(/https?:\/\/\S+/g, "<url>").slice(0, 120),
      // What the Archive's 429 said, masked (said.ts); `said` is already cut at 300 characters, so its last word may be half of one.
      ...(e instanceof ArchiveError && e.status === 429 && e.said ? { said: maskedRefusal(e.said, e.said.length >= 300) } : {}),
    });
  return async (url, opts) => {
    const t0 = Date.now();
    let res: Response;
    try {
      res = await get(url, opts);
    } catch (e) {
      failed(t0, e);
      throw e;
    }
    if (kind !== "cdx") {
      // A refusal's Retry-After as the Archive sent it (raw, or absent): which stage of its block we are
      // in, 429s or the firewall's hour, sets how far apart block tests go (the onebrowser manager, 2026-12-22).
      const ra = res.status >= 400 ? res.headers.get("retry-after") : null;
      const line = { to: kind, status: res.status, ms: Date.now() - t0, ...(res.status >= 400 ? { retryAfter: ra === null ? "absent" : ra.slice(0, 60) } : {}) };
      // The Archive's own 429 (a captured one has a Memento-Datetime): its first words, masked, to this log only. The stage
      // reads a 429 by its status and headers, so it is handed on without the body.
      if (res.status === 429 && !res.headers.get("memento-datetime")) {
        log("request", { ...line, said: await readRefusal(res) });
        return new Response(null, { status: res.status, headers: res.headers });
      }
      log("request", line);
      return res;
    }
    if (streamed) {
      const source = res.body?.getReader();
      if (!source) {
        streamed.done({ status: res.status, ms: Date.now() - t0, bytes: 0 });
        return res;
      }
      let bytes = 0;
      let told = false;
      const end = () => {
        if (!told) streamed.done({ status: res.status, ms: Date.now() - t0, bytes });
        told = true;
      };
      // Pulled, never pushed: the reader's pace is the socket's, so no more than a chunk waits here.
      const body = new ReadableStream<Uint8Array>({
        async pull(ctl) {
          try {
            const c = await source.read();
            if (c.done) {
              end();
              ctl.close();
            } else {
              bytes += c.value.byteLength;
              ctl.enqueue(c.value);
            }
          } catch (e) {
            // The stage's own words for a body that broke after connecting.
            const err = new ArchiveError(`web.archive.org: the answer stopped part-way (${e instanceof Error ? e.message.slice(0, 80) : String(e)})`, null);
            if (!told) {
              failed(t0, err);
              streamed.broke();
            }
            told = true;
            ctl.error(err);
          }
        },
        async cancel(reason) {
          // The reader had enough (an HTML page past its bound): the answer is still one request.
          end();
          await source.cancel(reason).catch(() => undefined);
        },
      });
      return new Response(body, { status: res.status, headers: res.headers });
    }
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      // The stage's own words for a body that broke after connecting.
      const err = new ArchiveError(`web.archive.org: the answer stopped part-way (${e instanceof Error ? e.message.slice(0, 80) : String(e)})`, null);
      failed(t0, err);
      throw err;
    }
    const c = cdxRows(text);
    log("request", { to: kind, status: res.status, ms: Date.now() - t0, bytes: Buffer.byteLength(text), rows: c?.rows ?? null, ...(c?.resume ? { resume: true } : {}), ...(c ? {} : { json: false }) });
    return new Response(text, { status: res.status, headers: res.headers });
  };
}

/**
 * A part's rows as gzipped JSON lines, the text `writeJsonl` writes, without that text: the lines go
 * into the gzip a few hundred at a time, so what is held beside the rows is the compressed part
 * (an answer of 25,000 distinct long addresses was 60 MB as lines, and again as bytes, before it was
 * compressed; 2026-12-03).
 */
async function writeRows(store: RunnerDeps["store"], path: string, rows: readonly unknown[]): Promise<void> {
  const gz = createGzip();
  const chunks: Buffer[] = [];
  gz.on("data", (c: Buffer) => chunks.push(c));
  const ended = new Promise<void>((resolve, reject) => {
    gz.on("end", resolve);
    gz.on("error", reject);
  });
  for (let i = 0; i < rows.length; i += 200) {
    let text = "";
    for (let k = i; k < rows.length && k < i + 200; k++) text += `${JSON.stringify(rows[k])}\n`;
    if (!gz.write(text)) await once(gz, "drain");
  }
  gz.end();
  await ended;
  await store.write(path, Buffer.concat(chunks), "application/gzip");
}

const HOME_REPLAY_KEY = "web.archive.org#home-replay";
const HOME_CDX_KEY = "web.archive.org#home-cdx";
/** How long a job whose repaired resume key was not taken stays waiting: until someone repairs it, in practice. */
const KEY_MISSED_WAIT_MS = 30 * 86_400_000;

export interface ReplayCheckpoint {
  /** The next item to replay. */
  cursor: number;
  /** The attempt whose part `part` describes. */
  attempt: number;
  /** The shards an attempt uploaded and has not yet closed into a part; null once closed. */
  part: PartCheckpoint | null;
  /** The parts earlier attempts closed (a clean stop closes its own; the gate closes a dead one's). */
  parts: { part: string; docs: number; failed: number }[];
  failed: number;
  reasons: Record<string, number>;
  /**
   * Items passed over because nothing could be asked for them now: the Archive stopped and every one of
   * their publisher's hosts stopped or busy (home-fetch §10). Tried first at the next claim. Absent: none.
   */
  deferred?: number[];
  /**
   * Items only the Archive may still have: it was stopped, and no publisher's address served them (gone,
   * refused by robots.txt, a host not paced, or none given). Their publisher is not asked again. Tried last,
   * and only while the Archive is asked; until then the job waits. Absent: none.
   */
  archiveOnly?: number[];
}

const reasonKey = (r: string) => r.replace(/\b\d+ words\b/, "n words").replace(/\d{4,}/g, "n").slice(0, 80);

async function memoryWait(d: RunnerDeps): Promise<void> {
  let said = false;
  while (!d.memoryOk() && !d.stopping()) {
    if (!said) d.log("memory short: waiting before the next capture");
    said = true;
    await d.sleep(30_000);
  }
}

export async function runReplay(job: ArchiveJob, d: RunnerDeps): Promise<Outcome | null> {
  const raw = await d.store.read(job.input.path!);
  if (!raw) return { error: `the job's input ${job.input.path} is not there` };
  const text = gunzipSync(raw).toString("utf8");
  const items = (text ? text.split("\n").map((l) => JSON.parse(l)) : []) as WbItem[];
  const attempt = job.claim!.attempt;
  const ck = (job.checkpoint as ReplayCheckpoint | null) ?? { cursor: 0, attempt, part: null, parts: [], failed: 0, reasons: {} };
  if (ck.part && ck.attempt !== attempt) return { error: `attempt ${ck.attempt}'s part was left open and not settled at the claim` };
  const partName = attemptPart(job, attempt);
  const w = new PartWriter(d.store, job.domain, partName, d.shardBytes, ck.part);
  let failed = ck.failed;
  const reasons = { ...ck.reasons };
  let stop: string | null = null;
  let pacedOut: PacedOut | null = null;
  const base = paced(logged(d.get ?? (archiveGet as Get), "replay", d.log), "replay", d.pacer);
  const get: Get = async (url, opts) => {
    try {
      return await base(url, { ...opts, paceKey: HOME_REPLAY_KEY, gapMs: d.replayGapMs });
    } catch (e) {
      if (e instanceof PacedOut) {
        pacedOut = e;
        throw e;
      }
      if (e instanceof ArchiveError && e.unreachable) {
        stop = `web.archive.org: no connection from home (${e.message.slice(0, 80)})`;
        throw new StopForHour(stop);
      }
      throw e;
    }
  };
  const sleep = async (ms: number) => {
    if (pacedOut) throw pacedOut;
    if (stop) throw new StopForHour(stop);
    if (d.stopping()) throw new StoppedMidCapture();
    await d.sleep(ms);
    if (d.stopping()) throw new StoppedMidCapture();
  };
  // The order of this claim: items deferred by an earlier one first, then from the cursor on.
  const oldDeferred = ck.deferred ?? [];
  const wasArchiveOnly = new Set(ck.archiveOnly ?? []);
  const todo = [...oldDeferred, ...Array.from({ length: Math.max(0, items.length - ck.cursor) }, (_, k) => ck.cursor + k), ...wasArchiveOnly];
  const deferred: number[] = [];
  const archiveOnly: number[] = [];
  let deferUntil = Infinity;
  /** Where the claim stands with position `p` of `todo` still to do: the cursor, and the deferred items (this claim's and the earlier ones not yet tried). */
  const standing = (p: number) => {
    const rest = todo.slice(p);
    const left = [...deferred, ...rest.filter((i) => i < ck.cursor && !wasArchiveOnly.has(i))].sort((a, b) => a - b);
    const wait = [...archiveOnly, ...rest.filter((i) => wasArchiveOnly.has(i))].sort((a, b) => a - b);
    return { cursor: rest.find((i) => i >= ck.cursor) ?? items.length, ...(left.length ? { deferred: left } : {}), ...(wait.length ? { archiveOnly: wait } : {}) };
  };
  /** A clean stop at position `p` of `todo`: this attempt's part closed (nothing of it left open), the rest still to do. */
  const close = async (p: number) => {
    const parts = [...ck.parts];
    if (w.pages > 0) parts.push({ part: partName, docs: (await w.finish()).pages, failed: 0 });
    return d.checkpoint({ ...standing(p), attempt, part: null, parts, failed, reasons: { ...reasons } } satisfies ReplayCheckpoint);
  };
  /** A document added at position `p`; when that uploaded a shard, the checkpoint names it (a death loses at most the shard being filled). False: stop at once. */
  const added = async (p: number, doc: BatchDoc) => !(await w.add(doc)) || d.checkpoint({ ...standing(p), attempt, part: w.state(), parts: ck.parts, failed, reasons: { ...reasons } } satisfies ReplayCheckpoint);
  const failItem = (reason: string) => {
    failed++;
    const k = reasonKey(reason);
    reasons[k] = (reasons[k] ?? 0) + 1;
  };
  /** The position being read: a child with its whole time never gives back its claim's first item, or a slow enough node would never get past it. */
  let reading = 0;
  const count = (k: string) => {
    if (d.tally) d.tally[k] = (d.tally[k] ?? 0) + 1;
  };
  /** A fetched body as a document: the reader, then the OCR command for a scan. */
  const docOf = async (it: { url: string; ts: string; original: string }, cap: { status: number; headers: Record<string, string>; body: Buffer; mementoAt: string | null }): Promise<{ doc: BatchDoc } | Skip> => {
    let got: { doc: BatchDoc } | Skip = await docFromReplay(it, cap, d.limits);
    // A scan, read by the node's OCR command (contract home-fetch §9.4), outside this process's heap.
    if (!("doc" in got) && d.ocr && cap.status === 200 && replayWantsOcr(got, cap.headers, cap.body)) {
      const need = ocrCallMs(got.pages, d.ocrTime?.pageMs ?? OCR_PAGE_MS);
      const left = (d.ocrTime?.endAt ?? Infinity) - d.now();
      if (need > left && (reading > 0 || left <= 0 || d.ocrTime?.cutAt)) throw new NoTimeForOcr(`a scan of ${got.pages ?? "unknown"} pages`);
      const o = await d.ocr(cap.body, Math.min(need, left));
      if ("pages" in o) {
        const doc = docFromOcrPages(it, cap.mementoAt, o.pages, o.engine);
        got = "reason" in doc ? { kind: "too-few-words", reason: doc.reason } : { doc };
        if (d.tally) {
          d.tally.ocr_pages = (d.tally.ocr_pages ?? 0) + o.pages.length;
          if ("doc" in got) d.tally.ocr_docs = (d.tally.ocr_docs ?? 0) + 1;
        }
      } else {
        got = { kind: got.kind, reason: `wayback ${o.error}` };
      }
    }
    return got;
  };
  // The Archive's stop, once met in this claim: no more Archive asks; items with publisher addresses go on (§10).
  let archiveOff: { until: number; why: string } | null = null;
  const primaryOn = !!(d.pacer && d.robots);
  /** Hosts whose day's requests are used up, until when: not asked again in this claim. */
  const dayOut = new Map<string, number>();
  /** The publisher's addresses, in order: a document, or every one gone, or some not askable now. */
  const tryPrimary = async (it: WbItem): Promise<{ doc: BatchDoc } | { gone: string; denied: boolean } | { blocked: number; why: string }> => {
    let gone: string | null = null;
    let denied = false;
    let blocked: { until: number; why: string } | null = null;
    for (const cand of it.primary ?? []) {
      const host = URL.canParse(cand) ? new URL(cand).hostname : "";
      const out = dayOut.get(host);
      if (out !== undefined && out > d.now()) {
        if (!blocked || out < blocked.until) blocked = { until: out, why: "host_day_cap" };
        break;
      }
      const r: PrimaryResult = await fetchPrimary({ pacer: d.pacer!, get: d.primaryGet, robots: d.robots!, now: d.now, maxBytes: d.limits.replayMaxBytes, log: d.log }, cand);
      if ("ok" in r) {
        const at = new Date(r.at).toISOString();
        const got = await docOf({ url: r.url, ts: at.replace(/\D/g, "").slice(0, 14), original: r.url }, { status: r.status, headers: r.headers, body: r.body, mementoAt: at });
        if ("doc" in got) {
          const { capturedUrl: _drop, ...doc } = got.doc;
          return { doc: { ...doc, source: "origin", url: r.url, capturedAt: at, crawl: "" } };
        }
        gone ??= `publisher ${got.reason.replace(/^wayback /, "")}`;
        continue;
      }
      if ("gone" in r) {
        gone ??= `publisher: ${r.gone}`;
        denied ||= !!r.denied;
        continue;
      }
      if (!blocked || r.until < blocked.until) blocked = { until: r.until, why: r.blocked };
      // Its day's requests are used up: the item waits for that host rather than spend another host's on a lesser address.
      if (/\bhost_day_cap\b/.test(r.blocked)) {
        // The host that answered, which after a redirect is not the one the address names.
        dayOut.set(r.blocked.slice(0, r.blocked.indexOf(":")), r.until);
        break;
      }
    }
    if (blocked) return { blocked: blocked.until, why: blocked.why };
    return { gone: gone ?? "no publisher address", denied };
  };
  /** An item while the Archive is stopped: its publisher's addresses; deferred while one of them cannot be asked now; else left for the Archive. Returns false to stop the claim. */
  const viaPrimary = async (p: number, i: number, it: WbItem): Promise<boolean> => {
    const forArchive = () => {
      archiveOnly.push(i);
      count("left_for_archive");
      return true;
    };
    if (!it.primary?.length) return forArchive();
    const r = await tryPrimary(it);
    if ("doc" in r) {
      count("primary_ok");
      count("fallback_archive_to_primary");
      return added(p, r.doc);
    }
    if ("blocked" in r) {
      deferred.push(i);
      deferUntil = Math.min(deferUntil, r.blocked, archiveOff?.until ?? Infinity);
      return true;
    }
    count(r.denied ? "primary_denied" : "primary_gone");
    // Never failed here: the Archive was not asked for it.
    return forArchive();
  };
  /** One item, at position `p`: an outcome (null: stop at once), "again" for the same item, or "next". */
  const one = async (p: number): Promise<Outcome | null | "again" | "next"> => {
    if (d.stopping()) return (await close(p)) ? { release: "the worker is stopping" } : null;
    const i = todo[p];
    const it = items[i];
    if (archiveOff) {
      // Nothing left that a publisher could serve: give the rest back until the Archive's stop ends.
      if (!primaryOn || !todo.slice(p).some((k) => items[k].primary?.length && !wasArchiveOnly.has(k))) {
        return (await close(p)) ? { waiting: archiveOff.why, retryAt: Math.min(deferUntil, archiveOff.until), ...(primaryOn ? { more: true as const } : {}) } : null;
      }
      return (await viaPrimary(p, i, it)) ? "next" : null;
    }
    let r;
    try {
      r = await replay(it.ts, it.original, { get, sleep, maxBytes: d.limits.replayMaxBytes });
    } catch (e) {
      if (e instanceof PacedOut) {
        pacedOut = null;
        archiveOff = { until: e.ask.until, why: e.message };
      } else if (e instanceof StopForHour) {
        stop = null;
        archiveOff = { until: d.now() + HOME_STOP_MS, why: `${e.message}; stopped for an hour` };
      } else if (e instanceof StoppedMidCapture) {
        return (await close(p)) ? { release: "the worker is stopping" } : null;
      } else throw e;
      return "again";
    }
    if (r.kind === "rate-limited") {
      archiveOff = { until: d.now() + HOME_STOP_MS, why: "web.archive.org answered 429 (too many requests) to the home address; stopped for an hour" };
      return "again";
    }
    const got: { doc: BatchDoc } | Skip =
      r.kind === "capture"
        ? await docOf({ url: it.url, ts: it.ts, original: it.original }, { status: r.status, headers: r.headers, body: r.body, mementoAt: mementoIso(r.mementoAt) })
        : { kind: "status" as const, reason: `wayback ${r.reason}` };
    if ("doc" in got) {
      if (!(await added(p, got.doc))) return null;
    } else if (primaryOn && it.primary?.length && !wasArchiveOnly.has(i)) {
      // The Archive answered but had no usable copy: the publisher's addresses, then the Archive's reason.
      const pr = await tryPrimary(it);
      if ("doc" in pr) {
        count("primary_ok");
        count("fallback_archive_to_primary");
        if (!(await added(p, pr.doc))) return null;
      } else if ("blocked" in pr) {
        deferred.push(i);
        deferUntil = Math.min(deferUntil, pr.blocked);
      } else {
        count(pr.denied ? "primary_denied" : "primary_gone");
        failItem(got.reason);
      }
    } else {
      failItem(got.reason);
    }
    return "next";
  };
  for (let p = 0; p < todo.length; ) {
    await memoryWait(d);
    reading = p;
    let r: Awaited<ReturnType<typeof one>>;
    try {
      r = await one(p);
    } catch (e) {
      if (!(e instanceof NoTimeForOcr)) throw e;
      d.log("no time left for a scan's OCR: given back", { of: e.message });
      if (!(await close(p))) return null;
      // Cut short by its request's end: a later child of the same request has less time still, so the job waits for the next.
      const cut = d.ocrTime?.cutAt;
      return cut ? { waiting: "the request ends before a scan could be read", retryAt: Math.max(cut, d.now()) } : { release: "the child's time is short for a scan's OCR" };
    }
    if (r === "next") p++;
    else if (r !== "again") return r;
  }
  if (deferred.length || archiveOnly.length) {
    // Only waiting items remain: closed with them, given back until the soonest of their waits. Another job of the run may have work now.
    const until = Math.min(deferUntil, archiveOnly.length ? (archiveOff as { until: number } | null)?.until ?? Infinity : Infinity);
    return (await close(todo.length)) ? { waiting: `${deferred.length} items wait for their publisher's host, ${archiveOnly.length} for the Archive`, retryAt: Number.isFinite(until) ? until : d.now() + HOME_STOP_MS, more: true } : null;
  }
  const parts = [...ck.parts];
  if (w.pages > 0) parts.push({ part: partName, docs: (await w.finish()).pages, failed: 0 });
  // The run's count of failures rides on the last entry.
  const out = parts.length ? parts.map((p, k) => ({ ...p, failed: k === parts.length - 1 ? failed : 0 })) : [{ part: partName, docs: 0, failed }];
  return { done: { parts: out, reasons, build: d.version } };
}

export interface ListCheckpoint {
  ck: WaybackCheckpoint;
  /** The last CDX attempts of this job, oldest first ("x" a 5xx or gateway timeout): `windowAfter`. Absent before 2026-12-01. */
  recent?: string;
}

export async function runWaybackList(job: ArchiveJob, d: RunnerDeps): Promise<Outcome | null> {
  let ck = (job.checkpoint as ListCheckpoint | null)?.ck ?? (job.input.checkpoint as WaybackCheckpoint);
  let recent = (job.checkpoint as ListCheckpoint | null)?.recent ?? "";
  let next = job.nextPart ?? job.input.partsFrom ?? 0;
  // The last request's outcome, set by `get` (an object, so it is read after the stage's await), and
  // what its body came to when it ended whole (`answered`).
  const seen: { last: "ok" | "bad" | "other"; answered: CdxTally | null } = { last: "other", answered: null };
  const base = logged(d.get ?? (archiveGet as Get), "cdx", d.log, {
    done: (t) => (seen.answered = t),
    // A body that broke after its headers is a wait that ran out after connecting: "bad", as when it was read whole.
    broke: () => (seen.last = "bad"),
    limit: () => ck.limit ?? WAYBACK_LIMIT,
  });
  const budget = d.cdxBudget ?? unlimitedBudget;
  // The contract's limits (budget.ts): requests this claim, and 5xx answers or gateway timeouts in a row.
  let made = 0;
  let bad = 0;
  // The step's request was asked for before the step; a second in the same step (none is made today) asks again.
  let granted = false;
  const pacedBase: Get = d.pacer
    ? async (url, opts) => {
        if (!granted) {
          const a = await d.pacer!.ask("cdx");
          if (!a.go) throw new ArchiveError(`onebrowser: ${a.why}`, null);
        }
        granted = false;
        try {
          const res = await base(url, { ...opts, redirect: "manual" });
          d.pacer!.told("cdx", res.status);
          return res;
        } catch (e) {
          d.pacer!.told("cdx", toldOf(e));
          throw e;
        }
      }
    : base;
  const get = async (url: string, opts: GetOpts) => {
    try {
      const res = await pacedBase(url, { ...opts, paceKey: HOME_CDX_KEY, gapMs: d.cdxGapMs, once: true });
      seen.last = "ok";
      return res;
    } catch (e) {
      // A 5xx, or a wait that ran out after connecting (the gateway's or ours): "bad". A 4xx is an
      // answer, and breaks the row as a 200 does. A 429 or no connection stops for an hour by the
      // stage's own rule, and counts neither way.
      const status = e instanceof ArchiveError ? e.status : null;
      const unreachable = e instanceof ArchiveError && e.unreachable;
      seen.last = (status !== null && status >= 500) || (status === null && !unreachable) ? "bad" : status !== null && status !== 429 ? "ok" : "other";
      throw e;
    }
  };
  for (;;) {
    await memoryWait(d);
    if (d.stopping()) return (await d.checkpoint({ ck, recent } satisfies ListCheckpoint)) ? { release: "the worker is stopping" } : null;
    // A repaired resume key the Archive did not take (the stage's `keyMissed`): not one request more
    // until the checkpoint is repaired again. Waiting, not failed: a failed job would be retried.
    if (ck.keyMissed) return { waiting: ck.note ?? "the repaired resume key was not taken; nothing is asked until it is repaired", retryAt: d.now() + KEY_MISSED_WAIT_MS };
    if (made >= CDX_PER_JOB) {
      // Given back at its checkpoint (saved after every request): the next claim carries on from its resume key.
      d.log("cdx part done", { requests: made, total: ck.requests });
      return { release: `${CDX_PER_JOB} CDX requests in this claim (the contract's limit a job); the next claim carries on from the checkpoint` };
    }
    if (!budget.take()) {
      d.log("cdx day full", { used: budget.used() });
      return { waiting: `${CDX_PER_DAY.toLocaleString("en-US")} CDX requests today from the home address (the contract's limit a day); carrying on the next local day`, retryAt: budget.nextDay() };
    }
    // Asked before the step's one request (contract home-fetch §9.3), outside the stage, so a wait is
    // never counted by the stage as a failed request.
    if (d.pacer) {
      const a = await d.pacer.ask("cdx");
      if (!a.go) {
        if (!(await d.checkpoint({ ck, recent } satisfies ListCheckpoint))) return null;
        return a.why === "cdx_per_claim" ? { release: "onebrowser: 120 CDX requests in this claim; the next claim carries on from the checkpoint" } : { waiting: `onebrowser: ${a.why}`, retryAt: a.until };
      }
      granted = true;
    }
    made++;
    seen.last = "other" as typeof seen.last;
    seen.answered = null as CdxTally | null;
    const s = await waybackStep(job.domain, ck, WB_ROW_BOUND, get, true);
    // The request's line, now that the stage has read the answer: its rows are the stage's own count.
    // An answer the stage could not take as rows (HTML, text that is not JSON) says so, as before.
    if (seen.answered) {
      const taken = s.ck.requests > ck.requests;
      // Not taken and nothing in it: the empty answer right after a failure, which is JSON with no rows.
      const empty = !taken && seen.answered.bytes <= 2;
      d.log("request", { to: "cdx", ...seen.answered, limit: ck.limit ?? WAYBACK_LIMIT, rows: taken ? s.ck.rows - ck.rows : empty ? 0 : null, ...(taken && s.ck.resume ? { resume: true } : {}), ...(taken || empty ? {} : { json: false }) });
    }
    d.log("cdx step", { requests: s.ck.requests, rows: s.rows.length, state: s.ck.state, errors: s.ck.errors });
    if (s.rows.length) {
      // A number never handed out before: a request asked again after a death writes a new part, never over an old one.
      const n = await d.allocate();
      if (n === null) return null;
      await writeRows(d.store, stagePart(job.input.dir!, "wb", n), s.rows);
      next = n + 1;
    }
    const limited = (s.ck.limited ?? 0) > (ck.limited ?? 0);
    const unreached = (s.ck.unreached ?? 0) > (ck.unreached ?? 0);
    ck = s.ck;
    bad = seen.last === "bad" ? bad + 1 : seen.last === "ok" ? 0 : bad;
    const win = windowAfter(recent, seen.last === "bad");
    const stop: Outcome | null =
      limited || unreached
        ? { waiting: `${limited ? "web.archive.org answered 429 (too many requests)" : "web.archive.org could not be reached"} from the home address; stopped for an hour`, retryAt: d.now() + HOME_STOP_MS }
        : bad >= CDX_5XX_IN_A_ROW
          ? { waiting: `web.archive.org answered ${bad} server errors or gateway timeouts in a row from the home address; stopped for an hour`, retryAt: d.now() + HOME_STOP_MS }
          : win.stop
            ? { waiting: `web.archive.org answered ${win.failures} server errors or gateway timeouts among the last ${CDX_WINDOW} CDX requests from the home address (the contract's limit is ${CDX_WINDOW_5XX}); stopped for an hour`, retryAt: d.now() + HOME_STOP_MS }
            : null;
    // A stop of an hour starts the window again (the contract); otherwise it carries on into the next part.
    recent = stop ? "" : win.recent;
    if (!(await d.checkpoint({ ck, recent } satisfies ListCheckpoint))) return null;
    if (TERMINAL.has(ck.state)) return { done: { ck, parts: next, partsFrom: job.input.partsFrom ?? 0, build: d.version } };
    if (stop) return stop;
    if (s.waitSeconds > 0) await d.sleep(s.waitSeconds * 1000);
  }
}

/**
 * The retired first request (S14): the listing's query until 2026-11-30, `collapse=urlkey` (and
 * `sort=reverse` when `reverse`), which the Archive's gateway answered with a 504 at 60 s for
 * paulgraham.com. Kept as a probe so the two shapes can be measured again, from the same worker;
 * built from the current query's own url, filter and limit, so only what was retired differs.
 */
function collapsedQuery(domain: string, reverse: boolean): string {
  const q = new URL(waybackQuery(domain, null)).searchParams;
  const p = new URLSearchParams({ url: q.get("url")!, matchType: q.get("matchType")!, output: "json", fl: "original,timestamp,statuscode,mimetype,length,digest", collapse: "urlkey", filter: q.get("filter")! });
  if (reverse) p.set("sort", "reverse");
  p.set("limit", q.get("limit")!);
  p.set("showResumeKey", "true");
  return `https://web.archive.org/cdx/search/cdx?${p}`;
}

/**
 * The probe's queries, built here from the job's domain and a name (and, for `year`, the clock), never
 * a URL the job carries: a probe can make the mini ask the CDX index only these, for one domain. Each
 * is one request.
 * - `plain` is the smallest whole-domain question (no collapse, no filter, no sort, five rows);
 * - `stage` is the listing's own first request of the whole domain, exactly as `waybackStep` makes it:
 *   since S14 the plain index stream (2xx filter, `urlkey` in `fl`, no collapse, no sort, limit
 *   25,000, `showResumeKey`), which `waybackQuery` builds, so this name moves with the listing;
 * - `year` is the stage's query for the newest full calendar year (`from`/`to`), as a year shard asks;
 * - `pages` is `showNumPages=true`, the CDX server's own page count for the domain (a number, not rows);
 * - `collapsed` and `unsorted` are the retired shape (collapse by urlkey, with and without
 *   `sort=reverse`), to measure again against `stage`. (`raw`, the shape S14 chose, was measured under
 *   that name before it became the stage's.)
 */
export const PROBE_QUERIES = {
  plain: (domain: string, _now?: number) => `https://web.archive.org/cdx/search/cdx?${new URLSearchParams({ url: domain, matchType: "domain", output: "json", limit: "5" })}`,
  stage: (domain: string, _now?: number) => waybackQuery(domain, null),
  // The listing's own query for two rows: its answer ends with a resume key, which the report's `tail` shows
  // (2026-12-03: no real key had ever been seen, and one made from the documentation was refused).
  key: (domain: string, _now?: number) => waybackQuery(domain, null, 2),
  year: (domain: string, now: number = Date.now()) => {
    const y = new Date(now).getUTCFullYear() - 1;
    return waybackQuery(domain, null, WAYBACK_LIMIT, { ...apexShard(domain), split: "year", from: `${y}0101`, to: `${y}1231` });
  },
  pages: (domain: string, _now?: number) => `https://web.archive.org/cdx/search/cdx?${new URLSearchParams({ url: domain, matchType: "domain", showNumPages: "true" })}`,
  collapsed: (domain: string, _now?: number) => collapsedQuery(domain, true),
  unsorted: (domain: string, _now?: number) => collapsedQuery(domain, false),
} as const;
export type ProbeName = keyof typeof PROBE_QUERIES;
/** The answer's first characters the report carries (to the gate, never a log on the mini). */
export const PROBE_HEAD_CHARS = 300;

/**
 * `wayback-probe` (the onebrowser manager's ruling, 2026-11-30: controls go through the worker, paced
 * and logged, never by hand): one CDX request, through the same pacer and log line as the listing's,
 * and its answer reported as found — status, milliseconds, bytes, rows, whether a resume key came,
 * and the first `PROBE_HEAD_CHARS` characters. A failed answer is the probe's result, not an error to
 * retry; a 429 or a connection refused or dropped stops for an hour, as every home-address job does.
 */
export async function runProbe(job: ArchiveJob, d: RunnerDeps): Promise<Outcome> {
  const name = (job.input as { probe?: unknown }).probe;
  if (typeof name !== "string" || !Object.hasOwn(PROBE_QUERIES, name)) return { error: `no probe named ${String(name).slice(0, 40)}` };
  await memoryWait(d);
  if (d.stopping()) return { release: "the worker is stopping" };
  const budget = d.cdxBudget ?? unlimitedBudget;
  if (!budget.take()) return { waiting: `${CDX_PER_DAY.toLocaleString("en-US")} CDX requests today from the home address (the contract's limit a day); asking the next local day`, retryAt: budget.nextDay() };
  const get = paced(logged(d.get ?? (archiveGet as Get), "cdx", d.log), "cdx", d.pacer);
  const t0 = d.now();
  try {
    const res = await get(PROBE_QUERIES[name as ProbeName](job.domain, d.now()), { timeoutMs: WAYBACK_TIMEOUT_MS, paceKey: HOME_CDX_KEY, gapMs: d.cdxGapMs, once: true });
    const text = await res.text();
    const c = cdxRows(text);
    return { done: { probe: name, status: res.status, ms: d.now() - t0, bytes: Buffer.byteLength(text), rows: c?.rows ?? null, resume: c?.resume ?? false, json: c !== null, head: text.slice(0, PROBE_HEAD_CHARS), ...(text.length > PROBE_HEAD_CHARS ? { tail: text.slice(-PROBE_HEAD_CHARS) } : {}), build: d.version } };
  } catch (e) {
    if (e instanceof PacedOut) return { waiting: e.message, retryAt: e.ask.until };
    const status = e instanceof ArchiveError ? e.status : null;
    if (status === 429 || (e instanceof ArchiveError && e.unreachable)) {
      return { waiting: `${status === 429 ? "web.archive.org answered 429 (too many requests)" : "web.archive.org could not be reached"} from the home address; stopped for an hour`, retryAt: d.now() + HOME_STOP_MS };
    }
    return { done: { probe: name, status, ms: d.now() - t0, failed: (e instanceof Error ? e.message : String(e)).replace(/https?:\/\/\S+/g, "<url>").slice(0, 200), build: d.version } };
  }
}
