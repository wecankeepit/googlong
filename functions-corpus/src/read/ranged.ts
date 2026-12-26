/**
 * An index segment read by range (PLAN, "The index read by range"): the parts of its files a query needs,
 * fetched from the bucket into a local file that is otherwise a hole.
 *
 * The search function kept every segment whole on its disk, which is memory: 678 MB for fda.gov at version
 * 153, and several times that with the rest of the domain. The files were always laid out to be read by
 * range (segment.ts: sorted by key, small row groups), so here:
 * - `mountSegment` makes each file at its full length (segment.json has the sizes) with only its footer in it;
 * - `needTail` fetches what stands between the last row group and the footer, before DuckDB's first query: DuckDB writes
 *   the groups' Bloom filters there, and a filter read as zeros says "not here", which would lose matches in
 *   silence;
 * - `need` fetches the row groups whose keys meet the ranges asked for, once each, before DuckDB reads them.
 * DuckDB then reads the file as any local one. It must never touch a row group that is not there: zeros where
 * a page should be are an error, not an empty answer, so a mistake here is loud. A query over a mounted file
 * therefore bounds its key by one contiguous run of fetched groups (`runsOf`), which is what DuckDB prunes by.
 *
 * A file that is not mounted is whole, and `need` has nothing to do.
 */
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { RangeObjectStore } from "../clone/store.js";
import { segmentBase } from "./tiers.js";

export interface RowGroup {
  /** The first column's least and greatest value (`boundGroups`). */
  min: string;
  max: string;
  /** The file does not say them (a very long key): the neighbours bound it, and every query reads it, as DuckDB must. */
  open?: boolean;
  bytes: number;
  /** Where its bytes are. */
  at: number;
  end: number;
  rows: number;
}

interface Mounted {
  fetch(off: number, len: number): Promise<Buffer>;
  fd: number;
  size: number;
  have: Set<number>;
  whole: boolean;
  /** Everything from here to the end is fetched. */
  tail: number;
}
const mounted = new Map<string, Mounted>();
/** What fetching has cost this process, for a caller's own account. */
export const fetchedByRange = { bytes: 0, requests: 0 };

export const isMounted = (file: string) => mounted.has(file);

/** UTF-8 byte order, as Parquet's statistics compare strings. */
export const cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
const TOP = "\u{10FFFF}";

/** Groups in key order, one without statistics given what the nearest ones with them say (a sorted file's: from the last's greatest to the next's least). */
export function boundGroups(groups: readonly (Omit<RowGroup, "min" | "max"> & { min: string | null; max: string | null })[]): RowGroup[] {
  const out = groups.map((g) => ({ ...g })) as RowGroup[];
  // The greatest key said so far: of two such groups in a row, the second begins no later than that either.
  let known = "";
  groups.forEach((g, i) => {
    if (g.min !== null && g.max !== null) return void (known = g.max);
    out[i] = { ...g, min: known, max: groups.slice(i + 1).find((x) => x.min !== null)?.min ?? TOP, open: true };
  });
  return out;
}

/** The groups that may hold a key in [lo, hi]: a run of them, since they are in key order. */
export function groupsMeeting(groups: readonly RowGroup[], lo: string, hi: string): number[] {
  let a = 0;
  let b = groups.length;
  while (a < b) {
    const m = (a + b) >> 1;
    if (cmp(groups[m].max, lo) < 0) a = m + 1;
    else b = m;
  }
  const out: number[] = [];
  for (let i = a; i < groups.length && cmp(groups[i].min, hi) <= 0; i++) out.push(i);
  return out;
}

/** Queries over one file for one condition, at most. */
const RUNS_MAX = 24;
/**
 * Keys, cut into runs that are each one bounded query: neighbours whose groups touch or nearly touch go
 * together, then the closest are joined until there are at most `RUNS_MAX`. Every group between a run's
 * first key and its last is part of it, wanted or not, since the bound cannot leave it out.
 */
export function runsOf(groups: readonly RowGroup[], keys: readonly string[], max = RUNS_MAX): { keys: string[]; groups: [number, number] }[] {
  const runs: { keys: string[]; groups: [number, number] }[] = [];
  for (const k of [...new Set(keys)].sort(cmp)) {
    const gs = groupsMeeting(groups, k, k);
    if (!gs.length) continue;
    const last = runs.at(-1);
    if (last && gs[0] <= last.groups[1] + 1) {
      last.keys.push(k);
      last.groups[1] = Math.max(last.groups[1], gs.at(-1)!);
    } else runs.push({ keys: [k], groups: [gs[0], gs.at(-1)!] });
  }
  if (runs.length <= max) return runs;
  const gaps = runs.slice(1).map((r, i) => ({ i: i + 1, gap: r.groups[0] - runs[i].groups[1] })).sort((a, b) => b.gap - a.gap);
  const cuts = new Set(gaps.slice(0, max - 1).map((g) => g.i));
  const out: typeof runs = [];
  runs.forEach((r, i) => {
    if (i === 0 || cuts.has(i)) out.push({ keys: [...r.keys], groups: [...r.groups] });
    else {
      const l = out.at(-1)!;
      for (const k of r.keys) l.keys.push(k);
      l.groups[1] = Math.max(l.groups[1], r.groups[1]);
    }
  });
  return out;
}

/** One request at most this long, and at most this many at once. */
const REQUEST_MAX = 8 * 1024 * 1024;
const AT_ONCE = 16;

/** Fetch these groups of a mounted file, those not fetched yet; neighbours in one request. */
export async function needGroups(file: string, groups: readonly RowGroup[], wanted: Iterable<number>): Promise<void> {
  const m = mounted.get(file);
  if (!m || m.whole) return;
  const spans: { at: number; end: number; ids: number[] }[] = [];
  const open = groups.flatMap((g, i) => (g.open ? [i] : []));
  for (const i of [...new Set([...wanted, ...open])].filter((x) => !m.have.has(x)).sort((a, b) => a - b)) {
    const g = groups[i];
    const last = spans.at(-1);
    if (last && g.at === last.end && g.end - last.at <= REQUEST_MAX) {
      last.end = g.end;
      last.ids.push(i);
    } else spans.push({ at: g.at, end: g.end, ids: [i] });
  }
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, spans.length) }, async () => {
      for (let s = spans[next++]; s; s = spans[next++]) {
        const b = await m.fetch(s.at, s.end - s.at);
        writeSync(m.fd, b, 0, b.length, s.at);
        for (const i of s.ids) m.have.add(i);
      }
    })
  );
}

/** What stands after the last row group, up to the footer: the Bloom filters. Before DuckDB is first asked of the file; reading the groups ourselves (postings.ts) needs none. */
export async function needTail(file: string, from: number): Promise<void> {
  const m = mounted.get(file);
  if (!m || m.whole || m.tail <= from) return;
  const b = await m.fetch(from, m.tail - from);
  writeSync(m.fd, b, 0, b.length, from);
  m.tail = from;
}

/** The whole of a mounted file (a term looked for inside words reads every key). */
export async function needWhole(file: string): Promise<void> {
  const m = mounted.get(file);
  if (!m || m.whole) return;
  const starts = Array.from({ length: Math.ceil(m.size / REQUEST_MAX) }, (_, i) => i * REQUEST_MAX);
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let i = next++; i < starts.length; i = next++) {
        const b = await m.fetch(starts[i], Math.min(REQUEST_MAX, m.size - starts[i]));
        writeSync(m.fd, b, 0, b.length, starts[i]);
      }
    })
  );
  m.whole = true;
}

/** The footer is asked for with a guess at its length; a longer one takes a second request. */
const TAIL = Number(process.env.INDEX_TAIL_BYTES ?? 256 * 1024);

async function mountFile(st: RangeObjectStore, path: string, file: string, size: number): Promise<void> {
  const fetch = async (off: number, len: number) => {
    const b = await st.readRange(path, off, len);
    if (!b) throw new Error(`index file ${path} is missing`);
    if (b.length !== len) throw new Error(`index file ${path} @${off}+${len}: ${b.length} bytes came back`);
    fetchedByRange.bytes += len;
    fetchedByRange.requests++;
    return b;
  };
  const first = Math.min(TAIL, size);
  let tail = await fetch(size - first, first);
  if (tail.subarray(-4).toString("latin1") !== "PAR1") throw new Error(`index file ${path} does not end as a Parquet file does: is it ${size} bytes?`);
  const footer = tail.readUInt32LE(tail.length - 8) + 8;
  if (footer > tail.length) tail = Buffer.concat([await fetch(size - footer, footer - tail.length), tail]);
  const fd = openSync(file, "w+");
  ftruncateSync(fd, size);
  writeSync(fd, Buffer.from("PAR1"), 0, 4, 0);
  writeSync(fd, tail, 0, tail.length, size - tail.length);
  const before = mounted.get(file);
  if (before) closeSync(before.fd);
  mounted.set(file, { fetch, fd, size, have: new Set(), whole: tail.length === size, tail: size - tail.length });
}

const going = new Map<string, Promise<string>>();

/** A segment's `lines.parquet`, whole, in its directory; one built before S11 has none. */
function wholeLines(st: RangeObjectStore, domain: string, name: string, dir: string, fetched?: { bytes: number; requests: number }): Promise<string> {
  const file = join(dir, "lines.parquet");
  if (existsSync(file)) return Promise.resolve(file);
  const now = going.get(file);
  if (now) return now.catch(() => wholeLines(st, domain, name, dir, fetched));
  const p = (async () => {
    const b = await st.read(`${segmentBase(domain, name)}/lines.parquet`);
    if (b && fetched) {
      fetched.bytes += b.length;
      fetched.requests++;
    }
    if (b) writeFileSync(file, b);
    return file;
  })().finally(() => going.delete(file));
  going.set(file, p);
  return p;
}

/**
 * A segment as a local directory whose large files are read by range; once an instance, for requests at once too. Without `lines`, its
 * `lines.parquet` is left out: a version with a held file (heldFile.ts) needs none, and a later mount with it fetches it alone.
 */
export async function mountSegment(st: RangeObjectStore, domain: string, name: string, cache: string, fetched?: { bytes: number; requests: number }, lines = true): Promise<string> {
  // The mount first: beginning one removes what another process left.
  const [dir] = await Promise.all([mountFiles(st, domain, name, cache, fetched), lines ? wholeLines(st, domain, name, join(cache, domain, name), fetched) : null]);
  return dir;
}
function mountFiles(st: RangeObjectStore, domain: string, name: string, cache: string, fetched?: { bytes: number; requests: number }): Promise<string> {
  const dir = join(cache, domain, name);
  // Files another process left are full of holes this one knows nothing of: they are made again.
  if (isMounted(join(dir, "postings.parquet")) && existsSync(join(dir, "segment.json"))) return Promise.resolve(dir);
  const now = going.get(dir);
  // Another caller's: waited for, and asked for again only if it failed, so one's failure is not the other's.
  if (now) return now.catch(() => mountFiles(st, domain, name, cache, fetched));
  mkdirSync(dir, { recursive: true });
  rmSync(join(dir, "lines.parquet"), { force: true });
  const p = (async () => {
    const base = segmentBase(domain, name);
    const whole = async (f: string) => {
      const b = await st.read(`${base}/${f}`);
      if (b && fetched) {
        fetched.bytes += b.length;
        fetched.requests++;
      }
      return b;
    };
    const info = await whole("segment.json");
    if (!info) throw new Error(`segment ${name} of ${domain} is not whole: segment.json is missing`);
    const { bytes } = JSON.parse(info.toString("utf8")) as { bytes: { postings: number; dict: number; rdict: number } };
    await Promise.all((["postings", "dict", "rdict"] as const).map((k) => mountFile(st, `${base}/${k}.parquet`, join(dir, `${k}.parquet`), bytes[k])));
    writeFileSync(join(dir, "segment.json"), info);
    return dir;
  })().finally(() => going.delete(dir));
  going.set(dir, p);
  return p;
}
