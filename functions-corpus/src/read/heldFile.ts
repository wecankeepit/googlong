/**
 * What a version holds, made when it is indexed (PLAN, "The held file"): one small file a version, so that the first
 * search of an instance does not read every part's addresses and identities and every segment's lines.
 *
 *   corpora/{domain}/index/v{n}-held.gz
 *
 * **A page is its row in the version's manifest.** The manifest's chunks are in key order and say how many rows each
 * has, so a row's number says which chunk and which line of it: identities, URLs and titles are read for the pages shown, not
 * for all. For each row the file has the part and the address of its text; for each copy (a page whose text is stored
 * for another, copies.ts) its number in the copies' segments and whether the version holds the line's owner. Where each
 * host and first folder begins (branches.ts) says which rows a branch or a `site:` has.
 *
 * **It is made from what the search reads without it** (exactIndex.ts `readBase`), so it says the same; nothing stored
 * is changed. A version without the file, or whose file is not whole or of another format, is read as before.
 *
 * The bytes, inside gzip: the header's length (4 bytes, little-endian), the header (JSON), then the columns, each number
 * least byte first, a column's first bytes together, then its second ones (`planes`: they pack smaller so).
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { Chunk, HeldRef, Reader } from "../vendor/corpusLayout.js";
import type { ObjectStore } from "../vendor/objectStore.js";
import { runsOfKeys, type Run } from "./branches.js";
import { ahead, copiesName } from "./copies.js";
import { listOf, readBase, type Base } from "./exactIndex.js";
import { readVersionIndex, segmentBase } from "./tiers.js";

/** 1 had no `runs`; no file of it was ever stored. */
export const HELD_FORMAT = 2;
export const heldPath = (domain: string, version: number) => `corpora/${domain}/index/v${version}-held.gz`;

export interface HeldRows {
  docs: number;
  /** The parts, as `part` numbers them. */
  parts: string[];
  /** By row: its part, and its text's address there. */
  part: Uint16Array;
  addr: Uint32Array;
  /** The copies: each one's row, its number in the copies' segments and 1 (0: it is not there), and whether the version holds the line's owner. */
  copyRow: Uint32Array;
  copyN: Uint32Array;
  copyOwner: Uint8Array;
  /** By row: its place in the order answers are in (identities by their bytes). Null: the row itself; the manifest's own order differs only for some rare characters. */
  rank: Uint32Array | null;
  /** Where each host and first folder begins (branches.ts). */
  runs: Run[];
}

interface Header {
  format: number;
  domain: string;
  version: number;
  docs: number;
  copies: number;
  ranked: boolean;
  parts: string[];
  runs: Run[];
}

const planes = (a: Uint16Array | Uint32Array | Uint8Array): Buffer => {
  const n = a.length;
  const w = a.BYTES_PER_ELEMENT;
  const out = Buffer.allocUnsafe(n * w);
  for (let b = 0; b < w; b++) for (let i = 0, at = b * n, s = 8 * b; i < n; i++) out[at + i] = (a[i] >>> s) & 255;
  return out;
};

export function packHeld(domain: string, version: number, h: HeldRows): Buffer {
  const head: Header = { format: HELD_FORMAT, domain, version, docs: h.docs, copies: h.copyRow.length, ranked: !!h.rank, parts: h.parts, runs: h.runs };
  const json = Buffer.from(JSON.stringify(head), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32LE(json.length);
  return gzipSync(Buffer.concat([len, json, planes(h.part), planes(h.addr), planes(h.copyRow), planes(h.copyN), planes(h.copyOwner), ...(h.rank ? [planes(h.rank)] : [])]));
}

/** The file's content; throws where it is not whole, of another format, or another version's (gzip's own checksum covers the bytes). */
export function unpackHeld(packed: Buffer, want: { domain: string; version: number; docs: number }): HeldRows {
  const b = gunzipSync(packed);
  const at0 = 4 + b.readUInt32LE(0);
  if (at0 > b.length) throw new Error("its header is not whole");
  const head = JSON.parse(b.toString("utf8", 4, at0)) as Header;
  if (head.format !== HELD_FORMAT) throw new Error(`its format is ${head.format}, not ${HELD_FORMAT}`);
  if (head.domain !== want.domain || head.version !== want.version || head.docs !== want.docs) throw new Error(`it is of ${head.domain} version ${head.version}, ${head.docs} pages; not ${want.domain} version ${want.version}, ${want.docs}`);
  const { docs, copies } = head;
  const size = at0 + docs * 6 + copies * 9 + (head.ranked ? docs * 4 : 0);
  if (b.length !== size) throw new Error(`it has ${b.length} bytes, not ${size}`);
  let at = at0;
  const column = <A extends Uint8Array | Uint16Array | Uint32Array>(a: A): A => {
    const n = a.length;
    for (let p = 0; p < a.BYTES_PER_ELEMENT; p++, at += n) for (let i = 0, s = 8 * p; i < n; i++) a[i] |= b[at + i] << s;
    return a;
  };
  const h: HeldRows = {
    docs, parts: head.parts, runs: head.runs, part: column(new Uint16Array(docs)), addr: column(new Uint32Array(docs)),
    copyRow: column(new Uint32Array(copies)), copyN: column(new Uint32Array(copies)), copyOwner: column(new Uint8Array(copies)),
    rank: head.ranked ? column(new Uint32Array(docs)) : null,
  };
  if (h.part.some((p) => p >= h.parts.length) || h.copyRow.some((r) => r >= docs) || h.rank?.some((r) => r >= docs)) throw new Error("it names a part or a row that is not there");
  if (docs && (h.runs[0]?.[1] !== 0 || h.runs.some(([p, r], i) => typeof p !== "string" || !(r < (h.runs[i + 1]?.[1] ?? docs))))) throw new Error("its hosts and folders are not in order");
  return h;
}

/** The rows of a version from what it holds and its identities in the manifest's order. Throws where the two do not say the same. */
export function heldRows(base: Pick<Base, "held" | "copies" | "copied" | "docCount">, keys: readonly string[]): HeldRows {
  const docs = keys.length;
  if (docs !== base.docCount) throw new Error(`the manifest names ${docs} pages, the held files ${base.docCount}`);
  const rowOf = new Map<string, number>();
  keys.forEach((k, i) => rowOf.set(k, i));
  if (rowOf.size !== docs) throw new Error("the manifest names a page twice");
  const parts = [...base.held.keys()];
  if (parts.length > 65_535) throw new Error(`${parts.length} parts are more than the file can number`);
  const part = new Uint16Array(docs);
  const addr = new Uint32Array(docs);
  const row = (k: string) => {
    const r = rowOf.get(k);
    if (r === undefined) throw new Error("a held page is not in the manifest");
    return r;
  };
  let seen = 0;
  parts.forEach((p, i) => {
    for (const [a, ks] of base.held.get(p)!) {
      let own = 0;
      for (const k of listOf(ks)) {
        const r = row(k);
        part[r] = i;
        addr[r] = a;
        seen++;
        if (!base.copied.has(k)) own++;
      }
      if (own > 1) throw new Error(`the text at ${p} ${a} was written for one page, and ${own} are not its copies`);
    }
  });
  if (seen !== docs) throw new Error(`${seen} addresses for ${docs} pages`);
  const copies = [...base.copies.values()].flat();
  if (copies.length !== base.copied.size) throw new Error("a copy is named twice");
  const by = copies.map((x) => ({ r: row(x.key), x })).sort((a, b) => a.r - b.r);
  const order = Uint32Array.from(keys, (_, i) => i);
  const bytes = keys.map((k) => Buffer.from(k));
  let rank: Uint32Array | null = null;
  for (let i = 1; i < docs && !rank; i++) if (Buffer.compare(bytes[i - 1], bytes[i]) > 0) rank = new Uint32Array(docs);
  if (rank) order.sort((a, b) => Buffer.compare(bytes[a], bytes[b])).forEach((r, i) => (rank![r] = i));
  return {
    docs, parts, part, addr, rank, runs: runsOfKeys(keys),
    copyRow: Uint32Array.from(by, (c) => c.r), copyN: Uint32Array.from(by, (c) => (c.x.n === undefined ? 0 : c.x.n + 1)), copyOwner: Uint8Array.from(by, (c) => (c.x.owner ? 1 : 0)),
  };
}

/**
 * The version's file, made and written if it is not there. Its size, or null: it was there, or this version is not one
 * that has it (its index or copies are not made, or part of it is in no segment).
 */
export async function ensureHeld(o: { c: DuckDBConnection; st: ObjectStore; domain: string; version: number; tmp: string }): Promise<number | null> {
  const path = heldPath(o.domain, o.version);
  if (await o.st.read(path)) return null;
  const metaBuf = await o.st.read(`corpora/${o.domain}/v${o.version}/meta.json`);
  const meta = metaBuf && (JSON.parse(metaBuf.toString("utf8")) as { layout: number; docs: number; chunks: Chunk[]; held?: HeldRef[] });
  const vi = await readVersionIndex(o.st, o.domain, o.version);
  if (!meta || meta.layout !== 3 || !meta.held || !vi || vi.unindexed.length) return null;
  try {
    const names = copiesName(o.version);
    for (const n of [...vi.segments.map((s) => s.name), names.line, names.own]) {
      const dir = join(o.tmp, n);
      mkdirSync(dir, { recursive: true });
      for (const f of ["lines.parquet", "segment.json"]) {
        const b = await o.st.read(`${segmentBase(o.domain, n)}/${f}`);
        if (!b) return null;
        writeFileSync(join(dir, f), b);
      }
    }
    const base = await readBase({ c: o.c, reader: o.st, indexDir: (n) => join(o.tmp, n), version: o.version }, { held: meta.held, chunks: meta.chunks }, vi.segments);
    const keys: string[] = [];
    for await (const { ch, b } of ahead(meta.chunks, 4, async (ch) => ({ ch, b: await o.st.read(ch.path) }))) {
      if (!b) throw new Error(`manifest chunk ${ch.path} is missing`);
      const from = keys.length;
      for (const l of gunzipSync(b).toString("utf8").split("\n")) if (l) keys.push((JSON.parse(l) as { key: string }).key);
      if (keys.length - from !== ch.rows) throw new Error(`manifest chunk ${ch.path} has ${keys.length - from} rows, not ${ch.rows}`);
    }
    const packed = packHeld(o.domain, o.version, heldRows(base, keys));
    unpackHeld(packed, { domain: o.domain, version: o.version, docs: meta.docs });
    await o.st.write(path, packed, "application/octet-stream");
    return packed.length;
  } finally {
    rmSync(o.tmp, { recursive: true, force: true });
  }
}

/** Kept files, by domain and version; the caller's, for its process's life. */
export type HeldCache = Map<string, Promise<HeldTable | null>>;
const KEPT = 2;
export const heldId = (domain: string, version: number) => JSON.stringify([domain, version]);

/** The rows, with what a search looks up in them. */
export interface HeldTable extends HeldRows {
  /** The file's bytes. */
  bytes: number;
  partNo: Map<string, number>;
  /** The page a stored line was written for, by the line's place among all the version's: its row and 1; 0 where the version does not hold it. */
  rowAt: Uint32Array;
  /** By part and shard: the place of the shard's first line, and how many lines it has. */
  shards: { from: Uint32Array; lines: Uint32Array }[];
  /** By part: its copies, as places in `copyRow`. */
  copiesOf: Uint32Array[];
  /** The rows of the branches asked for lately, by their prefixes: 1 for each row in them, and how many. */
  branches: Map<string, { mask: Uint8Array; docs: number }>;
}

export function tableOf(h: HeldRows, bytes = 0): HeldTable {
  const lines: number[][] = h.parts.map(() => []);
  for (let r = 0; r < h.docs; r++) {
    const l = lines[h.part[r]];
    const s = Math.floor(h.addr[r] / 65_536);
    const n = (h.addr[r] % 65_536) + 1;
    if (!(l[s] >= n)) l[s] = n;
  }
  let at = 0;
  const shards = lines.map((l) => {
    const from = new Uint32Array(l.length);
    const count = new Uint32Array(l.length);
    for (let s = 0; s < l.length; s++) {
      from[s] = at;
      at += count[s] = l[s] ?? 0;
    }
    return { from, lines: count };
  });
  const isCopy = new Uint8Array(h.docs);
  const per = new Uint32Array(h.parts.length);
  for (const r of h.copyRow) {
    isCopy[r] = 1;
    per[h.part[r]]++;
  }
  const rowAt = new Uint32Array(at);
  for (let r = 0; r < h.docs; r++) if (!isCopy[r]) rowAt[shards[h.part[r]].from[Math.floor(h.addr[r] / 65_536)] + (h.addr[r] % 65_536)] = r + 1;
  const copiesOf = Array.from(per, (n) => new Uint32Array(n));
  per.fill(0);
  h.copyRow.forEach((r, i) => {
    const p = h.part[r];
    copiesOf[p][per[p]++] = i;
  });
  return { ...h, bytes, partNo: new Map(h.parts.map((p, i) => [p, i])), rowAt, shards, copiesOf, branches: new Map() };
}

/**
 * The version's table, read once for all who ask at once, and kept. Null: it has no file, or one that cannot be used
 * (`note` is told why), and the version is read as before.
 */
export function heldTable(r: Reader, domain: string, version: number, docs: number, cache?: HeldCache, note?: (why: string) => void): Promise<HeldTable | null> {
  const id = heldId(domain, version);
  const kept = cache?.get(id);
  if (kept) {
    cache!.delete(id); // set again: the least lately used goes first
    cache!.set(id, kept);
    return kept;
  }
  const p = (async () => {
    try {
      const b = await r.read(heldPath(domain, version));
      return b ? tableOf(unpackHeld(b, { domain, version, docs }), b.length) : null;
    } catch (e) {
      note?.(`the held file of ${domain} version ${version} cannot be used: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  })();
  if (cache) {
    cache.set(id, p);
    for (const k of cache.keys()) if (cache.size > KEPT) cache.delete(k);
    // Not there now is not never: it is looked for again by the next search.
    void p.then((t) => t || cache.get(id) !== p || cache.delete(id));
  }
  return p;
}
