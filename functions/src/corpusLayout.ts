/**
 * A domain's corpus as its readers see it, in either layout (PLAN, "Step 5b"): one reading layer, so
 * the cloner's `heldCaptures`, the map's join (domainMap.ts), the agent's index (domainCorpus.ts) and
 * the full read (noragsearch.ts) do not each know where the bytes are.
 *
 * **Layout 1** (every version up to Step 5b): `corpora/{domain}/v{n}/` holds `meta.json`,
 * `manifest.jsonl.gz` and `text/NNNNN.jsonl.gz`. A publish copied every earlier document.
 *
 * **Layout 2** (from Step 5b): a version grows by parts and copies no text.
 * - `corpora/{domain}/parts/{part}/`: one clone run's pages as fetched — `text/NNNNN.jsonl.gz` (the
 *   agreed `{id, url, title, text}` lines), `manifest.jsonl.gz` (a `ManifestLine` a page, `shard` and
 *   `line` within the part), and `part.json` last.
 * - `corpora/{domain}/manifest/{hash}.jsonl.gz`: the version manifest in chunks of rows **sorted by
 *   identity** (`key`, `pageIdentity` of the url), each row a `ManifestLine` with its `key`, its `seq`
 *   (its place in publish order) and its `part`. A chunk is named by its content, so it is never
 *   rewritten: a publish writes new chunks only for the ranges its run touched and reuses the rest.
 *   **These chunks are the version manifest's single source of truth**; a Parquet copy for the public
 *   artifact, if one is made, is derived from them by the corpus codebase and tested equal.
 * - The text-id index, for the one-document-per-text rule (who holds a text), in three objects under
 *   `corpora/{domain}/manifest/` (S5c):
 *   - `ids-{hash}.jsonl.gz`: base chunks of `[id, key]` sorted by id, rewritten only at a compaction;
 *   - `ids-delta-{hash}.jsonl.gz`: every change since (`[id, key]` held, `[id, null]` no longer held);
 *   - `ids-bloom-{hash}.bin`: a Bloom filter of every id held since the last compaction. A publish
 *     asks it first: "no" is certain, so nothing is read; "maybe" reads the one base chunk that would
 *     hold the id, and that read decides. A false positive costs a read, never a wrong answer.
 * - `corpora/{domain}/v{n}/meta.json`: the counts publishVersion writes, plus the parts, the chunk
 *   index (`chunks`, `ids`: path, first and last key, rows) and the running counts the next publish
 *   updates (`nextSeq`, `crawlCounts`, `monthCounts`).
 * A row whose `part` is `@v{n}` is a document of a layout-1 version `n`, carried into layout 2 by
 * its manifest alone: its text stays in `v{n}/text/`.
 *
 * **Layout 3** (Step 6b): layout 2's files, with three changes, all written by the one path in clone.ts:
 * - **A text is stored once, and every address that has it keeps its row.** A manifest row's `part`,
 *   `shard` and `line` are where its text is, which may be another part's; two addresses of one text
 *   point at the same place. The id index becomes text → `[address, holders]`.
 * - **A document is one gzip member.** A shard is the concatenation of one gzip member a line (still
 *   one valid gzip stream for a whole-shard reader), and a row carries its member's byte range
 *   (`off`, `len`), so one document is one range request.
 * - **The held-set index** (`held`): for each part, the addresses of it the version holds and the
 *   identity at each, so "which documents does version n hold" never needs the whole manifest.
 * A layout-1 or layout-2 version is carried into layout 3 by its manifest; its rows have no
 * `off`/`len`, and their readers read the whole shard, as before. Every version keeps its own files.
 *
 * Pure: zlib and crypto, and types only from clone.ts, so a reader imports no Firebase setup.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import type { ManifestLine, VersionMeta } from "./clone.js";

/** What every reader can do: read a whole object by its path in the bucket (null when absent). */
export interface Reader {
  read(path: string): Promise<Buffer | null>;
}
export interface Writer extends Reader {
  write(path: string, data: Buffer, contentType?: string): Promise<void>;
}

/** A manifest chunk (or an id chunk): its object, its first and last key, and its rows. */
export interface Chunk {
  path: string;
  first: string;
  last: string;
  rows: number;
}

/** A row of a layout-2 version manifest: the document, its identity, its place in publish order and its part. */
export interface HeldRow extends ManifestLine {
  key: string;
  seq: number;
  part: string;
  /** Layout 3: the text's gzip member in its shard, by byte offset and length. Absent on a row carried from layout 1 or 2. */
  off?: number;
  len?: number;
  /**
   * Layout 3: the stored line was written for another address (a text stored once), so the line's
   * `url` and `title` are not this row's. Absent: they are this row's. A reader that matches on url
   * or title takes them from the row; the full-text segments index the stored line's, so search reads
   * a borrowed row's text and applies the gate to the row's own url and title.
   */
  borrowed?: true;
}

/** Where a text is: its part, shard and line, and (layout 3) its gzip member's byte range. */
export type TextAddress = [part: string, shard: number, line: number, off: number | null, len: number | null];

/** A part's held addresses for a version: `[shard * 65536 + line, key]` sorted by address then key. */
export interface HeldRef {
  part: string;
  path: string;
  n: number;
}

/** The Bloom filter's object: its size in bits, its hash count, the ids it was built for, and how many it holds. */
export interface BloomRef {
  path: string;
  bits: number;
  hashes: number;
  capacity: number;
  n: number;
}

/** The id delta's object and how many ids it changes. */
export interface DeltaRef {
  path: string;
  ops: number;
}

export interface VersionMeta2 extends Omit<VersionMeta, "layout"> {
  layout: 2;
  /** The parts this version's documents are in, oldest first (`@v{n}`: a layout-1 version carried). */
  parts: string[];
  chunks: Chunk[];
  ids: Chunk[];
  /** The next document's `seq`, and the counts a publish updates instead of recounting. */
  nextSeq: number;
  crawlCounts: Record<string, number>;
  monthCounts: Record<string, number>;
  /** The text-id index's delta since its base chunks were written, and its Bloom filter (S5c; absent before). */
  idDelta?: DeltaRef | null;
  idBloom?: BloomRef | null;
}

/**
 * Layout 3's meta: layout 2's, plus what a text stored once needs said. `docs` is the addresses that
 * hold text (each its own row); `texts` the distinct texts among them; `textTokensEst` their tokens
 * counted once (what reading every text costs). `ids` and `idDelta` hold `[id, address, holders]`.
 */
export interface VersionMeta3 extends Omit<VersionMeta2, "layout"> {
  layout: 3;
  texts: number;
  textTokensEst: number;
  /** The held-set index: one object a part that the version holds anything of. */
  held: HeldRef[];
}

// ---------- the Bloom filter of held text ids ----------

/** Bits and hashes for `capacity` ids at false-positive rate `p` (the textbook sizes). */
export function bloomSize(capacity: number, p = 0.001): { bits: number; hashes: number } {
  const bits = Math.max(64, Math.ceil((-capacity * Math.log(p)) / Math.LN2 ** 2));
  return { bits, hashes: Math.max(1, Math.round((bits / capacity) * Math.LN2)) };
}

/** The filter's bit positions for an id: two 32-bit halves of the id (itself a hash) combined, as double hashing does. */
function* bloomBits(id: string, bits: number, hashes: number): Generator<number> {
  const h1 = Number.parseInt(id.slice(0, 8), 16) >>> 0;
  const h2 = (Number.parseInt(id.slice(8, 16), 16) | 1) >>> 0;
  for (let i = 0; i < hashes; i++) yield (h1 + i * h2) % bits;
}

export function bloomAdd(data: Uint8Array, bits: number, hashes: number, id: string): void {
  for (const b of bloomBits(id, bits, hashes)) data[b >> 3] |= 1 << (b & 7);
}

/** False: the id is certainly not in the filter. True: it may be. */
export function bloomMay(data: Uint8Array, bits: number, hashes: number, id: string): boolean {
  for (const b of bloomBits(id, bits, hashes)) if (!(data[b >> 3] & (1 << (b & 7)))) return false;
  return true;
}

/** Every (id, identity) pair the version's id index holds: its base chunks with its delta applied. */
/** Layout 3's id index: text → where it is and how many addresses hold it. */
export async function readIdIndex3(r: Reader, meta: VersionMeta3): Promise<Map<string, { addr: TextAddress; holders: number }>> {
  const out = new Map<string, { addr: TextAddress; holders: number }>();
  for (const c of meta.ids) for (const [id, addr, holders] of await readChunk<[string, TextAddress, number]>(r, c)) out.set(id, { addr, holders });
  if (meta.idDelta) {
    const lines = await readLines(r, meta.idDelta.path);
    if (!lines) throw new Error(`the id delta ${meta.idDelta.path} is missing`);
    for (const l of lines) {
      const [id, addr, holders] = JSON.parse(l) as [string, TextAddress | null, number];
      if (addr === null) out.delete(id);
      else out.set(id, { addr, holders });
    }
  }
  return out;
}

/** A part's held addresses in a layout-3 version: `[address, key]`, address = shard * 65536 + line. */
export async function readHeld(r: Reader, ref: HeldRef): Promise<[number, string][]> {
  return readChunk<[number, string]>(r, { path: ref.path, first: "", last: "", rows: ref.n });
}

export async function readIdIndex(r: Reader, meta: VersionMeta2): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const c of meta.ids) for (const [id, key] of await readChunk<[string, string]>(r, c)) out.set(id, key);
  if (meta.idDelta) {
    const lines = await readLines(r, meta.idDelta.path);
    if (!lines) throw new Error(`the id delta ${meta.idDelta.path} is missing`);
    for (const l of lines) {
      const [id, key] = JSON.parse(l) as [string, string | null];
      if (key === null) out.delete(id);
      else out.set(id, key);
    }
  }
  return out;
}

export type AnyMeta = (VersionMeta & { layout: 1 }) | VersionMeta2 | VersionMeta3;
/** A version of parts, layout 2 or 3: the shapes they share. */
export type PartsMeta = VersionMeta2 | VersionMeta3;
export const isParts = (m: AnyMeta | null): m is PartsMeta => !!m && (m.layout === 2 || m.layout === 3);

export const versionBase = (domain: string, version: number) => `corpora/${domain}/v${version}`;
export const partBase = (domain: string, part: string) => `corpora/${domain}/parts/${part}`;
export const shardName = (n: number) => `text/${String(n).padStart(5, "0")}.jsonl.gz`;
/** Rows a manifest chunk holds at most: about 2 MB of JSON, so a publish rewrites little and a reader's index stays small. */
export const CHUNK_ROWS = 20_000;

/** The object holding a row's text, in either layout. */
export function textPath(domain: string, version: number, row: Pick<ManifestLine, "shard"> & { part?: string }): string {
  const part = row.part;
  if (!part) return `${versionBase(domain, version)}/${shardName(row.shard)}`;
  if (part.startsWith("@v")) return `${versionBase(domain, Number(part.slice(2)))}/${shardName(row.shard)}`;
  return `${partBase(domain, part)}/${shardName(row.shard)}`;
}

export async function readLines(r: Reader, path: string): Promise<string[] | null> {
  const b = await r.read(path);
  return b ? gunzipSync(b).toString("utf8").split("\n").filter(Boolean) : null;
}

export async function readMeta(r: Reader, domain: string, version: number): Promise<AnyMeta | null> {
  const b = await r.read(`${versionBase(domain, version)}/meta.json`);
  return b ? (JSON.parse(b.toString("utf8")) as AnyMeta) : null;
}

/** A chunk's rows. */
export async function readChunk<T>(r: Reader, c: Chunk): Promise<T[]> {
  const lines = await readLines(r, c.path);
  if (!lines) throw new Error(`manifest chunk ${c.path} is missing`);
  return lines.map((l) => JSON.parse(l) as T);
}

/** The chunk a key belongs in: the last whose first key is at or before it (the first chunk when none is). */
export function chunkFor(chunks: readonly Chunk[], key: string): number {
  let lo = 0;
  let hi = chunks.length - 1;
  let at = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (chunks[mid].first <= key) {
      at = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return at;
}

/** Rows (sorted by `keyOf`) as content-named chunks of at most `max` rows, written; returns their index. */
export async function writeChunks<T>(w: Writer, dir: string, rows: T[], keyOf: (x: T) => string, max = CHUNK_ROWS, prefix = ""): Promise<Chunk[]> {
  const out: Chunk[] = [];
  for (let i = 0; i < rows.length; i += max) {
    const piece = rows.slice(i, i + max);
    const body = gzipSync(Buffer.from(`${piece.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8"));
    const path = `${dir}/${prefix}${createHash("sha1").update(body).digest("hex").slice(0, 20)}.jsonl.gz`;
    await w.write(path, body, "application/gzip");
    out.push({ path, first: keyOf(piece[0]), last: keyOf(piece[piece.length - 1]), rows: piece.length });
  }
  return out;
}

/** A row's place in publish order: rows of layout 1 have none and keep the manifest's order. */
const bySeq = (a: { seq?: number }, b: { seq?: number }) => (a.seq ?? 0) - (b.seq ?? 0);

/**
 * Every document a version holds, in publish order (publishVersion's manifest order), with where its
 * text is (`part`; absent for layout 1). Optionally only the chunks that can hold keys in
 * [low, high): a reader of one directory reads only its chunks.
 */
export async function readManifest(r: Reader, domain: string, version: number, range?: { low: string; high: string }): Promise<{ meta: AnyMeta; rows: (ManifestLine & { part?: string; key?: string; seq?: number })[] }> {
  const meta = await readMeta(r, domain, version);
  if (!isParts(meta)) {
    // Layout 1 (or a manifest written without its meta, as some tests and old fixtures are).
    const lines = await readLines(r, `${versionBase(domain, version)}/manifest.jsonl.gz`);
    if (!lines) throw new Error(`version ${version} of ${domain} has no manifest`);
    return { meta: meta ?? ({ layout: 1, domain, version } as AnyMeta), rows: lines.map((l) => JSON.parse(l) as ManifestLine) };
  }
  const want = range ? meta.chunks.filter((c) => c.last >= range.low && c.first < range.high) : meta.chunks;
  const rows: HeldRow[] = [];
  for (const c of want) for (const x of await readChunk<HeldRow>(r, c)) if (!range || (x.key >= range.low && x.key < range.high)) rows.push(x);
  return { meta, rows: rows.sort(bySeq) };
}

/** A reader that can also read a byte range of an object (one request a document in layout 3). */
export interface RangeReader extends Reader {
  readRange(path: string, off: number, len: number): Promise<Buffer | null>;
}
const canRange = (r: Reader): r is RangeReader => typeof (r as Partial<RangeReader>).readRange === "function";

/**
 * The texts of these rows, by id: each shard they sit in read once, every line checked against its
 * row. In layout 3, with a reader that reads ranges, a row with its member's range is read alone.
 * The url returned is the stored line's (the first address that wrote the text); a row's own url is
 * the row's.
 */
export async function readTexts(r: Reader, domain: string, version: number, rows: readonly (ManifestLine & { part?: string; off?: number; len?: number })[]): Promise<Map<string, { title: string; text: string; url: string }>> {
  const out = new Map<string, { title: string; text: string; url: string }>();
  const byPath = new Map<string, (ManifestLine & { part?: string })[]>();
  for (const x of rows) {
    if (out.has(x.id)) continue;
    if (canRange(r) && typeof x.off === "number" && typeof x.len === "number") {
      const b = await r.readRange(textPath(domain, version, x), x.off, x.len);
      if (!b) throw new Error(`text member ${textPath(domain, version, x)} @${x.off}+${x.len} is missing`);
      const d = JSON.parse(gunzipSync(b).toString("utf8")) as { id: string; url: string; title?: string; text: string };
      if (d.id !== x.id) throw new Error(`${textPath(domain, version, x)} @${x.off} is not document ${x.id}`);
      out.set(x.id, { title: d.title ?? x.title, text: d.text, url: d.url });
      continue;
    }
    const p = textPath(domain, version, x);
    const list = byPath.get(p);
    if (list) list.push(x);
    else byPath.set(p, [x]);
  }
  for (const [p, list] of byPath) {
    const lines = await readLines(r, p);
    if (!lines) throw new Error(`text shard ${p} is missing`);
    for (const x of list) {
      const d = JSON.parse(lines[x.line] ?? "null") as { id: string; url: string; title?: string; text: string } | null;
      if (!d || d.id !== x.id) throw new Error(`${p} line ${x.line} is not document ${x.id}`);
      out.set(x.id, { title: d.title ?? x.title, text: d.text, url: d.url });
    }
  }
  return out;
}
