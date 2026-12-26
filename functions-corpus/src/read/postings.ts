/**
 * The documents of a few keys, read straight from a segment's `postings.parquet` (PLAN, "Matching without DuckDB").
 *
 * A word's documents stand in one or a few row groups whose places are known (segment.ts `groupsOf`). Asked for them, DuckDB
 * reads the file's whole list of groups again, for every word and every segment: about 0.1 s a question for the largest, whatever the answer.
 * Here only the groups that may hold the key are unpacked.
 *
 * This reads what DuckDB writes for these two columns and nothing else: a key (byte array) and a document (32 or 64 bits), none missing,
 * version 1 data pages, zstd, values plain or by dictionary. Everything is checked as it is read: lengths must come out exactly, counts must
 * agree. Whatever is not so throws `NotRead`, and the caller asks DuckDB. test/postings.test.mjs holds it to DuckDB's answer.
 */
import * as zlib from "node:zlib";

export class NotRead extends Error {}
const bad = (why: string): never => {
  throw new NotRead(why);
};

/** Node has zstd from 22.15 on. */
const unzstd = (zlib as { zstdDecompressSync?: (b: Buffer, o?: { maxOutputLength?: number }) => Buffer }).zstdDecompressSync;

// ---------- a page's header (Thrift's compact protocol) ----------

interface At {
  b: Buffer;
  i: number;
}
function varint(a: At): number {
  let x = 0;
  let by = 1;
  for (;;) {
    if (a.i >= a.b.length || by > 2 ** 42) bad("a number runs past its end");
    const c = a.b[a.i++];
    x += (c & 127) * by;
    if (c < 128) return x;
    by *= 128;
  }
}
const zigzag = (x: number) => (x % 2 ? -(x + 1) / 2 : x / 2);
type Struct = Map<number, number | Struct | null>;
/** Numbers and structs by field; other kinds are passed over (null). */
function struct(a: At, deep = 0): Struct {
  const out: Struct = new Map();
  let id = 0;
  for (;;) {
    if (a.i >= a.b.length || deep > 4) bad("a page header runs past its end");
    const h = a.b[a.i++];
    if (h === 0) return out;
    const type = h & 15;
    id = h >> 4 ? id + (h >> 4) : zigzag(varint(a));
    if (type === 1 || type === 2) out.set(id, type === 1 ? 1 : 0);
    else if (type === 3) out.set(id, a.b[a.i++]);
    else if (type >= 4 && type <= 6) out.set(id, zigzag(varint(a)));
    else if (type === 7) (a.i += 8), out.set(id, null);
    else if (type === 8) {
      const n = varint(a);
      a.i += n;
      out.set(id, null);
    } else if (type === 12) out.set(id, struct(a, deep + 1));
    else bad(`a page header has a field of type ${type}`);
  }
}
const num = (s: Struct | undefined, id: number): number => {
  const x = s?.get(id);
  return typeof x === "number" ? x : bad(`a page header has no field ${id}`);
};

interface Page {
  dictionary: boolean;
  n: number;
  /** 0 plain; 2 and 8 by dictionary. */
  encoding: number;
  body: Buffer;
}
function page(a: At): Page {
  const h = struct(a);
  const [type, raw, packed] = [num(h, 1), num(h, 2), num(h, 3)];
  const at = a.i;
  a.i += packed;
  if (packed < 0 || raw < 0 || a.i > a.b.length) bad("a page runs past its group");
  if (type !== 0 && type !== 2) bad(`a page of type ${type}`);
  const s = h.get(type === 2 ? 7 : 5) as Struct | undefined;
  const body = raw ? unzstd!(a.b.subarray(at, a.i), { maxOutputLength: raw }) : Buffer.alloc(0);
  if (body.length !== raw) bad(`a page of ${body.length} bytes, not ${raw}`);
  return { dictionary: type === 2, n: num(s, 1), encoding: num(s, 2), body };
}

// ---------- its values ----------

/** Runs of one value and of packed ones; `each(value, from, to)` for every stretch of `n` values. Ends where they end. */
function hybrid(a: At, width: number, n: number, each: (value: number, from: number, to: number) => void): void {
  if (width > 24) bad(`values of ${width} bits`);
  const bytes = (width + 7) >> 3;
  let at = 0;
  while (at < n) {
    const h = varint(a);
    if (h & 1) {
      const size = (h >> 1) * width;
      const end = a.i + size;
      if (end > a.b.length || !h) bad("packed values run past their page");
      let bits = 0;
      let have = 0;
      const mask = (1 << width) - 1;
      const to = Math.min(n, at + (h >> 1) * 8);
      for (; at < to; at++) {
        while (have < width) {
          bits |= a.b[a.i++] << have;
          have += 8;
        }
        each(bits & mask, at, at + 1);
        bits >>>= width;
        have -= width;
      }
      a.i = end;
    } else {
      const run = h / 2;
      if (!run || at + run > n || a.i + bytes > a.b.length) bad("a run of values is not whole");
      let v = 0;
      for (let k = 0; k < bytes; k++) v |= a.b[a.i++] << (8 * k);
      each(v, at, at + run);
      at += run;
    }
  }
}

/** A data page's values: from its start where the column is required, else after its definition levels, which must say that every value is there. */
function values(p: Page, optional: boolean): At {
  if (!optional) return { b: p.body, i: 0 };
  if (p.body.length < 4) bad("a data page without levels");
  const len = p.body.readUInt32LE(0);
  if (4 + len > p.body.length) bad("levels run past their page");
  const levels = { b: p.body.subarray(4, 4 + len), i: 0 };
  hybrid(levels, 1, p.n, (v) => {
    if (v !== 1) bad("a value is missing");
  });
  if (levels.i !== len) bad("levels are longer than their page's values");
  return { b: p.body, i: 4 + len };
}
const byDictionary = (p: Page) => p.encoding === 2 || p.encoding === 8;
const done = (a: At) => a.i === a.b.length || bad(`${a.b.length - a.i} bytes are left over in a page`);

/** The values of a page of indices. */
function indices(p: Page, optional: boolean, each: (value: number, from: number, to: number) => void): void {
  const a = values(p, optional);
  const width = a.b[a.i++];
  if (width === undefined) bad("a page of indices has no width");
  hybrid(a, width, p.n, each);
  done(a);
}
/** Byte arrays, each as where it stands. */
function strings(a: At, n: number, each: (i: number, from: number, to: number) => void): void {
  for (let i = 0; i < n; i++) {
    if (a.i + 4 > a.b.length) bad("a key runs past its page");
    const len = a.b.readUInt32LE(a.i);
    const from = a.i + 4;
    a.i = from + len;
    if (a.i > a.b.length) bad("a key runs past its page");
    each(i, from, a.i);
  }
  done(a);
}

/** The pages of one column of `rows` rows: its dictionary if it has one, then its values. */
function* column(a: At, rows: number): Generator<{ page: Page; from: number }> {
  let from = 0;
  while (from < rows) {
    const p = page(a);
    if (p.dictionary && from) bad("a dictionary after the values");
    yield { page: p, from };
    if (!p.dictionary) from += p.n;
    if (!p.dictionary && !p.n) bad("a page of no values");
  }
  if (from !== rows) bad(`a column has ${from} values, its group ${rows} rows`);
}

/** How a postings file is written: the bytes a document takes, and whether each column may say a value is missing. */
export interface Shape {
  width: 4 | 8;
  keyOptional: boolean;
  docOptional: boolean;
}

/** The documents of the keys in one row group, given its bytes, in the group's order: `each` for every row of a wanted key. */
export function docsInGroup(group: Buffer, rows: number, { width, keyOptional, docOptional }: Shape, wanted: Wanted, each: (doc: number) => void): void {
  if (!unzstd) bad("this Node has no zstd");
  const a: At = { b: group, i: 0 };
  // The rows that hold a wanted key, as stretches.
  const spans: [number, number][] = [];
  const add = (from: number, to: number) => {
    const last = spans.at(-1);
    if (last && last[1] === from) last[1] = to;
    else spans.push([from, to]);
  };
  let is: Uint8Array | null = null;
  for (const { page: p, from } of column(a, rows)) {
    if (p.dictionary) {
      const d = new Uint8Array(p.n);
      strings({ b: p.body, i: 0 }, p.n, (i, x, y) => {
        if (wanted.has(p.body, x, y)) d[i] = 1;
      });
      is = d;
    } else if (byDictionary(p)) {
      const d = is ?? bad("indices without a dictionary");
      indices(p, keyOptional, (v, x, y) => {
        if (v >= d.length) bad("an index outside its dictionary");
        if (d[v]) add(from + x, from + y);
      });
    } else if (p.encoding === 0) {
      const v = values(p, keyOptional);
      strings(v, p.n, (i, x, y) => {
        if (wanted.has(p.body, x, y)) add(from + i, from + i + 1);
      });
    } else bad(`keys in encoding ${p.encoding}`);
  }
  if (!spans.length) return;
  const read = (b: Buffer, at: number) => (width === 4 ? b.readUInt32LE(at) : b.readUInt32LE(at) + b.readUInt32LE(at + 4) * 2 ** 32);
  let dict: number[] | null = null;
  for (const { page: p, from } of column(a, rows)) {
    if (p.dictionary) {
      if (p.body.length !== p.n * width) bad("a dictionary of documents is not whole");
      dict = Array.from({ length: p.n }, (_, i) => read(p.body, i * width));
      continue;
    }
    const mine = spans.flatMap(([x, y]) => (x < from + p.n && y > from ? [[Math.max(x, from) - from, Math.min(y, from + p.n) - from]] : []));
    if (byDictionary(p)) {
      const d = dict ?? bad("indices without a dictionary");
      const all = new Uint32Array(p.n);
      indices(p, docOptional, (v, x, y) => {
        if (v >= d.length) bad("an index outside its dictionary");
        all.fill(v, x, y);
      });
      for (const [x, y] of mine) for (let i = x; i < y; i++) each(d[all[i]]);
    } else if (p.encoding === 0) {
      const v = values(p, docOptional);
      if (v.b.length - v.i !== p.n * width) bad("a page of documents is not whole");
      for (const [x, y] of mine) for (let i = x; i < y; i++) each(read(v.b, v.i + i * width));
    } else bad(`documents in encoding ${p.encoding}`);
  }
  if (a.i !== group.length) bad(`${group.length - a.i} bytes are left over in a group`);
}

/** The keys looked for, asked by their bytes. */
export class Wanted {
  private readonly byLength = new Map<number, Set<string>>();
  constructor(keys: readonly string[]) {
    for (const k of keys) {
      const b = Buffer.from(k, "utf8");
      this.byLength.set(b.length, (this.byLength.get(b.length) ?? new Set()).add(b.toString("latin1")));
    }
  }
  has(b: Buffer, from: number, to: number): boolean {
    const of = this.byLength.get(to - from);
    return !!of && of.has(b.toString("latin1", from, to));
  }
}
