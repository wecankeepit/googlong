/**
 * The full-text index as published files (PLAN, "Step 6a"): one segment a clone part, written once,
 * beside the part, never rewritten.
 *
 *   corpora/{domain}/index/{part}/postings.parquet   (key VARCHAR, doc UINTEGER), sorted by key, doc
 *   corpora/{domain}/index/{part}/dict.parquet       (key VARCHAR, n UINTEGER): the distinct keys, sorted
 *   corpora/{domain}/index/{part}/rdict.parquet      (rkey VARCHAR, key VARCHAR): the keys reversed, sorted
 *   corpora/{domain}/index/{part}/segment.json       what the segment is: part, docs, keys, postings, key rule
 *
 * **A document is its address in the part:** `doc = shard × 65536 + line`, as the part's manifest and
 * every version's manifest name it. A version's held pages map straight onto a segment's postings:
 * no table between, and a page a later part superseded is simply not in the version's set.
 *
 * **It grows with the clone.** A part is published once and never changes, so its segment is built
 * once. A version is the parts it names; its index is their segments, filtered by its own manifest.
 * An old version's index therefore stays valid as long as its parts' segments are kept ("Keep every
 * version"), and nothing is ever rebuilt.
 *
 * **Read by range.** Postings are sorted by key in small row groups, so a reader asking for a key
 * fetches the file's footer and the row groups whose key range holds it: DuckDB over HTTP does
 * exactly this, and so can any Parquet reader. `rangeCost` counts those bytes and requests from the
 * file's own metadata, which is what a remote reader would fetch.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { docKeys, type Cond } from "./keys.js";
import { pageIdentity } from "../vendor/pageIdentity.js";
import { docsInGroup, NotRead, Wanted, type Shape } from "./postings.js";
import { boundGroups, groupsMeeting, isMounted, needGroups, needTail, needWhole, runsOf, type RowGroup } from "./ranged.js";

export const SEGMENT_RULE = "keys: query.ts evidenceOf({title, url, text}).stems, plus space-free characters and bigrams (\\u0001-marked); doc = shard*65536+line";
/** Rows a postings row group holds: small, so a lookup fetches little. */
export const POSTINGS_ROW_GROUP = 16_384;

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
export const docOf = (shard: number, line: number) => shard * 65_536 + line;

export interface SegmentInfo {
  part: string;
  docs: number;
  keys: number;
  postings: number;
  bytes: { postings: number; dict: number; rdict: number };
  seconds: number;
  rule: string;
}

/** Build a part's segment from its documents (shard, line, title, url, text) into `dir`. */
export async function buildSegment(
  c: DuckDBConnection,
  part: string,
  docs: AsyncIterable<{ shard: number; line: number; title: string; url: string; text: string }>,
  dir: string
): Promise<SegmentInfo> {
  const t0 = Date.now();
  const table = `seg_${part.replace(/\W/g, "_")}`;
  await c.run(`CREATE OR REPLACE TABLE ${table} (key VARCHAR, doc UINTEGER)`);
  await c.run(`CREATE OR REPLACE TABLE ${table}_lines (doc UINTEGER, key VARCHAR)`);
  const app = await c.createAppender(table);
  const lines = await c.createAppender(`${table}_lines`);
  let n = 0;
  let rows = 0;
  for await (const d of docs) {
    const doc = docOf(d.shard, d.line);
    // Whose line it is: the identity the stored line was written for. A version's other holders of the
    // text (layout 3, borrowed) are told apart by it when the held-set index is the filter (exactIndex.ts).
    lines.appendUInteger(doc);
    lines.appendVarchar(pageIdentity(d.url));
    lines.endRow();
    for (const k of docKeys(d)) {
      app.appendVarchar(k);
      app.appendUInteger(doc);
      app.endRow();
      rows++;
    }
    n++;
  }
  app.closeSync();
  lines.closeSync();
  await c.run(`COPY (SELECT doc, key FROM ${table}_lines ORDER BY doc) TO ${lit(`${dir}/lines.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  await c.run(`DROP TABLE ${table}_lines`);
  await c.run(`COPY (SELECT key, doc FROM ${table} ORDER BY key, doc) TO ${lit(`${dir}/postings.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  await c.run(`COPY (SELECT key, count(*)::UINTEGER AS n FROM ${table} GROUP BY key ORDER BY key) TO ${lit(`${dir}/dict.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  await c.run(`COPY (SELECT reverse(key) AS rkey, key FROM (SELECT DISTINCT key FROM ${table}) ORDER BY rkey) TO ${lit(`${dir}/rdict.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  const keys = Number((await c.runAndReadAll(`SELECT count(DISTINCT key) FROM ${table}`)).getRows()[0][0]);
  await c.run(`DROP TABLE ${table}`);
  return {
    part, docs: n, keys, postings: rows,
    bytes: { postings: statSync(`${dir}/postings.parquet`).size, dict: statSync(`${dir}/dict.parquet`).size, rdict: statSync(`${dir}/rdict.parquet`).size },
    seconds: +((Date.now() - t0) / 1000).toFixed(2), rule: SEGMENT_RULE,
  };
}

// ---------- what a remote reader fetches ----------

export interface Cost {
  bytes: number;
  requests: number;
}
export const addCost = (a: Cost, b: Cost): Cost => ({ bytes: a.bytes + b.bytes, requests: a.requests + b.requests });

interface Groups {
  footer: number;
  groups: RowGroup[];
  /** How it is written, for postings.ts; null when it is not a key and a number. */
  shape: Shape | null;
}
const groupsCache = new Map<string, Groups>();

const shapeOf = ([key, doc, ...more]: string[][]): Shape | null =>
  more.length || key?.[0] !== "BYTE_ARRAY" || (doc?.[0] !== "INT32" && doc?.[0] !== "INT64") ? null : { width: doc[0] === "INT32" ? 4 : 8, keyOptional: key[1] !== "REQUIRED", docOptional: doc[1] !== "REQUIRED" };

/** A Parquet file's footer size and its row groups' first-column ranges, places and bytes, from its own metadata. */
async function groupsOf(c: DuckDBConnection, file: string): Promise<Groups> {
  const hit = groupsCache.get(file);
  if (hit) return hit;
  const fd = openSync(file, "r");
  const tail = Buffer.alloc(8);
  readSync(fd, tail, 0, 8, statSync(file).size - 8);
  closeSync(fd);
  const footer = tail.readUInt32LE(0) + 8;
  // A column's bytes begin at its dictionary page when it has one, else at its first data page.
  const at = "least(coalesce(nullif(dictionary_page_offset, 0), data_page_offset), data_page_offset)";
  const rows = (await c.runAndReadAll(
    `SELECT min(stats_min_value) FILTER (WHERE column_id = 0), min(stats_max_value) FILTER (WHERE column_id = 0), min(${at}), max(${at} + total_compressed_size), sum(total_compressed_size),
       min(row_group_num_rows)
     FROM parquet_metadata(${lit(file)}) GROUP BY row_group_id ORDER BY row_group_id`
  )).getRows();
  const out: Groups = {
    footer,
    groups: boundGroups(rows.map(([mn, mx, from, to, bytes, n]) => ({ min: mn === null ? null : String(mn), max: mx === null ? null : String(mx), at: Number(from), end: Number(to), bytes: Number(bytes), rows: Number(n) }))),
    shape: shapeOf((await c.runAndReadAll(`SELECT type, repetition_type FROM parquet_schema(${lit(file)}) WHERE type IS NOT NULL`)).getRows().map((r) => r.map(String))),
  };
  groupsCache.set(file, out);
  return out;
}

/** Before DuckDB is asked anything of a mounted file: what it reads besides the groups (ranged.ts `needTail`). */
const forDuck = async (file: string, groups: readonly RowGroup[]) => {
  if (isMounted(file)) await needTail(file, Math.max(4, ...groups.slice(-1).map((g) => g.end)));
};

/** A segment's list of groups, read ahead: every search needs it, and it is read once an instance. */
export const prepareSegment = async (c: DuckDBConnection, dir: string): Promise<void> => void (await groupsOf(c, `${dir}/postings.parquet`));

/**
 * What a range reader fetches to find keys in [lo, hi] (inclusive): the footer (two requests: its
 * length, then itself) and every row group whose range meets one of the ranges, one request each.
 */
async function rangeCost(c: DuckDBConnection, file: string, ranges: [string, string][], footerRead: Set<string>): Promise<Cost> {
  const { footer, groups } = await groupsOf(c, file);
  let cost: Cost = footerRead.has(file) ? { bytes: 0, requests: 0 } : { bytes: footer, requests: 2 };
  footerRead.add(file);
  const met = new Set(ranges.flatMap(([lo, hi]) => groupsMeeting(groups, lo, hi)));
  for (const i of met) cost = addCost(cost, { bytes: groups[i].bytes, requests: 1 });
  return cost;
}
const wholeCost = async (c: DuckDBConnection, file: string): Promise<Cost> => ({ bytes: statSync(file).size, requests: 1 });

// ---------- a segment's answer ----------

const TOP = "\u{10FFFF}";

/** How postings were read by this process: groups unpacked here, and questions DuckDB had to answer instead, with the last reason. */
export const postingsRead = { groups: 0, asked: 0, why: "" };

/** The documents of these keys, from the groups that may hold them (postings.ts); they are there. */
function unpack(file: string, { groups, shape }: Groups, keys: string[]): Set<number> {
  if (!shape) throw new NotRead("the documents are not numbers");
  const by = new Map<number, string[]>();
  for (const k of keys) for (const i of groupsMeeting(groups, k, k)) by.set(i, [...(by.get(i) ?? []), k]);
  const out = new Set<number>();
  const fd = openSync(file, "r");
  try {
    for (const [i, ks] of by) {
      const g = groups[i];
      const b = Buffer.allocUnsafe(g.end - g.at);
      if (readSync(fd, b, 0, b.length, g.at) !== b.length) throw new NotRead("a group runs past its file");
      docsInGroup(b, g.rows, shape, new Wanted(ks), (d) => out.add(d));
      postingsRead.groups++;
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** The documents of a segment that meet a condition, and what reading them cost. */
export async function evalCond(c: DuckDBConnection, dir: string, cond: Cond, footers: Set<string>): Promise<{ docs: Set<number> | "all"; cost: Cost }> {
  const postings = `${dir}/postings.parquet`;
  const docsFor = async (keys: string[]): Promise<Set<number>> => {
    const all = await groupsOf(c, postings);
    if (isMounted(postings)) await needGroups(postings, all.groups, runsOf(all.groups, keys).flatMap((x) => Array.from({ length: x.groups[1] - x.groups[0] + 1 }, (_, i) => x.groups[0] + i)));
    try {
      return unpack(postings, all, keys);
    } catch (e) {
      // Written in a way postings.ts does not know, or damaged: DuckDB says which, by its answer or its error.
      postingsRead.asked++;
      postingsRead.why = `${postings}: ${e instanceof Error ? e.message : String(e)}`;
    }
    return ask(keys, all.groups);
  };
  const ask = async (keys: string[], groups: readonly RowGroup[]): Promise<Set<number>> => {
    const out = new Set<number>();
    const one = async (where: string) => {
      for (const r of (await c.runAndReadAll(`SELECT DISTINCT doc FROM read_parquet(${lit(postings)}) WHERE ${where}`)).getRows()) out.add(Number(r[0]));
    };
    const among = (ks: string[]) => (ks.length <= 50 ? `key IN (${ks.map(lit).join(", ")})` : `key IN (SELECT unnest([${ks.map(lit).join(", ")}]))`);
    if (!isMounted(postings)) await one(among(keys));
    else {
      await forDuck(postings, groups);
      // Read by range: a query a run, bounded so that DuckDB opens only the groups that were fetched.
      for (const x of runsOf(groups, keys)) await one(`key >= ${lit(x.keys[0])} AND key <= ${lit(x.keys.at(-1)!)} AND ${among(x.keys)}`);
    }
    return out;
  };
  /** The groups of a dictionary that hold [lo, hi], there before it is asked. */
  const have = async (file: string, lo: string, hi: string) => {
    if (!isMounted(file)) return;
    const { groups } = await groupsOf(c, file);
    await forDuck(file, groups);
    await needGroups(file, groups, groupsMeeting(groups, lo, hi));
  };
  if ("every" in cond) return { docs: "all", cost: { bytes: 0, requests: 0 } };
  if ("exact" in cond) {
    const keys = [...new Set(cond.exact)];
    return { docs: await docsFor(keys), cost: await rangeCost(c, postings, keys.map((k) => [k, k]), footers) };
  }
  if ("prefix" in cond || "suffix" in cond || "infix" in cond) {
    // The keys from the dictionary, then their postings.
    let keys: string[];
    let cost: Cost;
    if ("prefix" in cond) {
      await have(`${dir}/dict.parquet`, cond.prefix, cond.prefix + TOP);
      keys = (await c.runAndReadAll(`SELECT key FROM read_parquet(${lit(`${dir}/dict.parquet`)}) WHERE key >= ${lit(cond.prefix)} AND key <= ${lit(cond.prefix + TOP)}`)).getRows().map((r) => String(r[0]));
      cost = await rangeCost(c, `${dir}/dict.parquet`, [[cond.prefix, cond.prefix + TOP]], footers);
    } else if ("suffix" in cond) {
      const r = [...cond.suffix].reverse().join("");
      await have(`${dir}/rdict.parquet`, r, r + TOP);
      keys = (await c.runAndReadAll(`SELECT key FROM read_parquet(${lit(`${dir}/rdict.parquet`)}) WHERE rkey >= ${lit(r)} AND rkey <= ${lit(r + TOP)}`)).getRows().map((x) => String(x[0]));
      cost = await rangeCost(c, `${dir}/rdict.parquet`, [[r, r + TOP]], footers);
    } else {
      await needWhole(`${dir}/dict.parquet`);
      keys = (await c.runAndReadAll(`SELECT key FROM read_parquet(${lit(`${dir}/dict.parquet`)}) WHERE contains(key, ${lit(cond.infix)})`)).getRows().map((r) => String(r[0]));
      cost = await wholeCost(c, `${dir}/dict.parquet`);
    }
    if (!keys.length) return { docs: new Set(), cost };
    const docs = await docsFor(keys);
    return { docs, cost: addCost(cost, await rangeCost(c, postings, keys.map((k) => [k, k]), footers)) };
  }
  // One connection: the conditions in turn.
  const parts: { docs: Set<number> | "all"; cost: Cost }[] = [];
  for (const x of "all" in cond ? cond.all : cond.any) parts.push(await evalCond(c, dir, x, footers));
  let cost: Cost = { bytes: 0, requests: 0 };
  for (const p of parts) cost = addCost(cost, p.cost);
  if ("all" in cond) {
    const sets = parts.map((p) => p.docs).filter((d): d is Set<number> => d !== "all");
    if (!sets.length) return { docs: "all", cost };
    const [first, ...rest] = sets;
    const acc = new Set<number>([...first].filter((d) => rest.every((x) => x.has(d))));
    return { docs: acc, cost };
  }
  if (parts.some((p) => p.docs === "all")) return { docs: "all", cost };
  const out = new Set<number>();
  for (const p of parts) for (const d of p.docs as Set<number>) out.add(d);
  return { docs: out, cost };
}
