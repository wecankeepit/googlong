/**
 * A cloned corpus as norag search reads it, shared by its two engines: noragsearch.ts (one call over
 * forty pages, graded together) and noragDecide.ts (one page a call, judged alone). Where the bytes
 * are, the manifest's rows, a scope's share of them, and the concurrency limiter.
 */
import { createGunzip } from "node:zlib";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { getStorage } from "firebase-admin/storage";
import { inScope, parseScope, type Scope } from "./scope.js";
import { isParts, readChunk, readManifest, readMeta, type Reader } from "./corpusLayout.js";

export const CORPUS_BUCKET = "domain-corpora-000000000000";

// ---------- the corpus ----------

export interface CorpusMeta {
  layout: number;
  domain: string;
  version: number;
  builtAt: number | string;
  docs: number;
  words: number;
  tokensEst: number;
  sources?: unknown;
  crawls?: unknown;
  capped?: unknown;
}

export interface ManifestRow {
  id: string;
  url: string;
  title: string;
  capturedAt?: string | number;
  source?: string;
  crawl?: string;
  words: number;
  tokensEst: number;
  shard: number | string;
  line: number;
}

export interface DocLine {
  id: string;
  url: string;
  title: string;
  text: string;
}

/** `domains/{domain}.corpus`: the live version. */
export interface CorpusPointer {
  version: number;
  docs: number;
  words: number;
  tokensEst: number;
  builtAt: number | string;
  path: string;
}

/** Where the bytes come from: GCS in production, a directory in tests and scripts. */
export interface CorpusSource {
  /** A readable stream of the object at `path`, relative to the corpus root (`meta.json`, …). */
  open(path: string): Promise<Readable>;
  /**
   * An object by its path in the bucket, whole (null when absent): a layout-2 version's manifest
   * chunks and its parts' shards are outside the version's folder (corpusLayout.ts).
   */
  read?(path: string): Promise<Buffer | null>;
}

export function gcsSource(
  root: string,
  bucket: { file(path: string): { createReadStream(): Readable } } = getStorage().bucket(CORPUS_BUCKET)
): CorpusSource {
  const base = root.replace(/^gs:\/\/[^/]+\//, "").replace(/\/+$/, "");
  return {
    async open(path: string) {
      return bucket.file(`${base}/${path}`).createReadStream();
    },
    async read(path: string) {
      const chunks: Buffer[] = [];
      try {
        for await (const c of bucket.file(path).createReadStream()) chunks.push(c as Buffer);
      } catch (e) {
        if ((e as { code?: number }).code === 404) return null;
        throw e;
      }
      return Buffer.concat(chunks);
    },
  };
}

/**
 * The shard file a manifest row names. `text/NNNNN.jsonl.gz`, five digits; a row may carry the
 * number or the file name, and both are accepted rather than guessed between.
 */
export function shardPath(shard: number | string): string {
  const s = String(shard).trim();
  if (/^\d+$/.test(s)) return `text/${s.padStart(5, "0")}.jsonl.gz`;
  if (s.startsWith("text/")) return s;
  return `text/${s}`;
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/**
 * The bytes of a `.gz` object, decompressed — **if they are still compressed when they arrive.**
 *
 * An object uploaded with `Content-Encoding: gzip` is served decompressed (GCS "decompressive
 * transcoding"), so the same `.jsonl.gz` name can arrive as gzip or as plain JSONL depending on how
 * the cloner uploaded it. Sniffing the two magic bytes reads either; assuming one would fail on the
 * other with a zlib error about a header.
 */
export async function decoded(stream: Readable): Promise<Readable> {
  const it = stream[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) return Readable.from([], { objectMode: false });
  const head = Buffer.from(first.value as Buffer);
  const rest = Readable.from(
    (async function* () {
      yield head;
      for (;;) {
        const n = await it.next();
        if (n.done) return;
        yield n.value as Buffer;
      }
    })(),
    { objectMode: false }
  );
  if (head[0] !== 0x1f || head[1] !== 0x8b) return rest;
  const gunzip = createGunzip();
  // `pipe` forwards no errors: without this a stream broken midway is an uncaught exception, or a read that never ends.
  rest.on("error", (e) => gunzip.destroy(e));
  return rest.pipe(gunzip);
}

/** Lines of a JSONL object (gzipped or not), parsed, one at a time; a malformed line is counted, not thrown. */
/** The version's meta.json, or null when it cannot be read (a fixture written without one is layout 1). */
async function metaOf(source: CorpusSource): Promise<{ layout?: number; domain?: string; version?: number } | null> {
  try {
    const chunks: Buffer[] = [];
    for await (const c of await source.open("meta.json")) chunks.push(c as Buffer);
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

/** A layout-2 version through the reading layer (corpusLayout.ts), or null for layout 1. */
export async function partsVersion(source: CorpusSource): Promise<{ reader: Reader; domain: string; version: number } | null> {
  const meta = await metaOf(source);
  if (meta?.layout !== 2 && meta?.layout !== 3) return null;
  if (!source.read || !meta.domain || !meta.version) throw new Error("this corpus is a version of parts (layout 2): its reader must read objects outside the version's folder");
  return { reader: { read: source.read.bind(source) }, domain: meta.domain, version: meta.version };
}

/** The version's manifest rows, either layout; a layout-2 row carries its part. */
export async function* manifestRows(source: CorpusSource, bad: { n: number }, known?: Awaited<ReturnType<typeof partsVersion>>): AsyncGenerator<ManifestRow & { part?: string }> {
  const v2 = known === undefined ? await partsVersion(source) : known;
  if (v2) {
    for (const r of (await readManifest(v2.reader, v2.domain, v2.version)).rows) yield r as ManifestRow & { part?: string };
    return;
  }
  yield* jsonlGz<ManifestRow>(await source.open("manifest.jsonl.gz"), bad);
}

export async function* jsonlGz<T>(stream: Readable, bad: { n: number }): AsyncGenerator<T> {
  const rl = createInterface({ input: await decoded(stream), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      yield JSON.parse(line) as T;
    } catch {
      bad.n++;
    }
  }
}

/**
 * The version's manifest rows as they arrive, a few chunks at a time and in no promised order, so a
 * manifest of a million rows is never held whole. `manifestRows` keeps publish order and holds them all.
 */
export async function* manifestStream(source: CorpusSource, bad: { n: number }, known?: Awaited<ReturnType<typeof partsVersion>>): AsyncGenerator<ManifestRow & { part?: string }> {
  const v2 = known === undefined ? await partsVersion(source) : known;
  if (!v2) {
    yield* jsonlGz<ManifestRow>(await source.open("manifest.jsonl.gz"), bad);
    return;
  }
  const meta = await readMeta(v2.reader, v2.domain, v2.version);
  if (!isParts(meta)) throw new Error(`version ${v2.version} of ${v2.domain} has no manifest chunks`);
  const AHEAD = 4;
  const load = (i: number) => {
    const p = i < meta.chunks.length ? readChunk<ManifestRow & { part?: string }>(v2.reader, meta.chunks[i]) : null;
    // Owned at once: a chunk that fails while an earlier one is being used must not go unhandled.
    p?.catch(() => undefined);
    return p;
  };
  const ahead = Array.from({ length: AHEAD }, (_, i) => load(i));
  for (let i = 0; i < meta.chunks.length; i++) {
    const rows = await ahead.shift()!;
    ahead.push(load(i + AHEAD));
    for (const r of rows!) yield r;
  }
}

// ---------- a scope's share of the corpus ----------

/** What a scope selects: the figures the estimate, the ceiling and the capacity check are held to. */
export interface ScopeTally {
  docs: number;
  tokensEst: number;
  words: number;
}

/**
 * Read a scope that has arrived as data: the scope, normalised, or an Error carrying parseScope's
 * sentence. Never widened: a malformed scope that quietly became the whole corpus would spend a
 * whole-corpus read nobody asked for.
 */
export function checkedScope(raw: unknown): Scope {
  const s = parseScope(raw);
  if (typeof s === "string") throw new Error(s);
  return s;
}

interface TallyRow {
  id: string;
  url: string;
  tokensEst: number;
  words: number;
}
/** A manifest larger than this is streamed for every tally and never held: fda.gov has over a million rows. */
const TALLY_KEPT_ROWS = 100_000;
/**
 * The manifest cut to what a tally needs, per corpus version, for the last four versions seen. The
 * manifest is streamed once per version per instance; every scope after that is a scan of this array.
 */
const tallyRows = new Map<string, TallyRow[]>();

/**
 * The in-scope documents' own `tokensEst` and `words`, summed from the manifest — not the corpus
 * total scaled by a share of documents, which would misprice a branch of long essays or of stubs. A
 * text several in-scope addresses hold is counted once, because it is read once.
 * `cacheKey` names the corpus version (path and version); omit it to read the manifest afresh.
 */
export async function scopeTally(source: CorpusSource, rawScope: Scope, cacheKey?: string): Promise<ScopeTally> {
  const scope = checkedScope(rawScope);
  const t: ScopeTally = { docs: 0, tokensEst: 0, words: 0 };
  const seen = new Set<string>();
  const add = (r: TallyRow) => {
    if (!inScope(r.url, scope) || seen.has(r.id)) return;
    seen.add(r.id);
    t.docs++;
    t.tokensEst += r.tokensEst;
    t.words += r.words;
  };
  const kept = cacheKey ? tallyRows.get(cacheKey) : undefined;
  if (kept) {
    for (const r of kept) add(r);
    return t;
  }
  let keep: TallyRow[] | null = cacheKey ? [] : null;
  for await (const r of manifestStream(source, { n: 0 })) {
    if (!r || typeof r.id !== "string") continue;
    const words = typeof r.words === "number" ? r.words : 0;
    // A row without tokensEst is priced from its words, at the high end of English (1.4 a word).
    const row = { id: r.id, url: String(r.url ?? ""), tokensEst: typeof r.tokensEst === "number" ? r.tokensEst : Math.ceil(words * 1.4), words };
    add(row);
    if (keep && keep.push(row) > TALLY_KEPT_ROWS) keep = null;
  }
  if (cacheKey && keep) {
    if (tallyRows.size >= 4) tallyRows.delete(tallyRows.keys().next().value!);
    tallyRows.set(cacheKey, keep);
  }
  return t;
}

// ---------- the limiter ----------

/**
 * Concurrency that rises until the API pushes back: additive increase, multiplicative decrease.
 *
 * Every success raises the limit by one, up to `max`; a 429 halves it, down to `min`. With
 * `start === max` it is a fixed limit, which is how the measurement runs it. It records where the
 * API first pushed back, because that number is the answer to "how much bandwidth is there".
 */
export class Limiter {
  limit: number;
  active = 0;
  peak = 0;
  firstPushbackAt: number | null = null;
  pushbacks = 0;
  private waiters: (() => void)[] = [];

  constructor(start: number, readonly max: number, readonly min = 1) {
    this.limit = Math.max(min, Math.min(start, max));
  }

  async acquire(): Promise<void> {
    while (this.active >= this.limit) await new Promise<void>((r) => this.waiters.push(r));
    this.active++;
    if (this.active > this.peak) this.peak = this.active;
  }

  release(): void {
    this.active--;
    this.wake();
  }

  success(): void {
    if (this.limit < this.max) {
      this.limit++;
      this.wake();
    }
  }

  pushback(): void {
    this.pushbacks++;
    if (this.firstPushbackAt === null) this.firstPushbackAt = this.active;
    this.limit = Math.max(this.min, Math.floor(this.limit / 2));
  }

  private wake(): void {
    while (this.waiters.length > 0 && this.active < this.limit) this.waiters.shift()!();
  }
}
