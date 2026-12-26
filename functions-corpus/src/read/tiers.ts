/**
 * The full-text index written at publish, merged in tiers (PLAN, "Step 6c").
 *
 * **A segment a part, at publish.** The corpus cloner publishes its own parts and the mini's replay
 * parts; after each publish `indexVersion` builds the new part's segment (segment.ts), and any
 * segment a part of the version lacks (a default cloner's part, a publish whose indexing failed), into
 * `corpora/{domain}/index/{part}/`. A segment is whole when its `segment.json` exists (written last).
 *
 * **Merged in tiers, by the version's part order.** A version's parts list only grows (oldest first),
 * so it is cut into consecutive groups: every complete group of 100 parts is one tier-2 segment,
 * every complete group of 10 in what is left one tier-1 segment, and each part after that its own.
 * A tier-2 segment is merged from its ten tier-1 segments, a tier-1 from its ten parts'. The groups
 * are fixed by position, so a merge is made once, when its group completes, and never again.
 *
 * **A merged segment** is named by its parts (`m{tier}-{sha1 of the part names}`), so a rewrite would
 * be the same object. Its documents are `ordinal × 2^32 + shard × 65536 + line`, the ordinal being the
 * part's place in its `parts`; a part's own segment has ordinal 0, so its documents are as before.
 *
 * **Which segments a version reads:** `index/v{n}.json`, written once after the version's segments
 * exist and never rewritten. It names the segments that cover the version's parts. An old version's
 * file names segments that are never deleted (the collector never touches `index/`, "Keep every
 * version"), so every version's index stays what it was. A version with no file (published before
 * this, or its indexing failed) is read through its parts' own segments.
 *
 * A layout-1 version's text carried as `@v{n}` has no part directory and no segment: its rows are
 * decided by reading their text (search.ts), and the version's file says so (`unindexed`).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import { isParts, readMeta, type Reader } from "../vendor/corpusLayout.js";
import type { ObjectStore } from "../vendor/objectStore.js";
import { indexPart } from "./build.js";
import { buildCopies, copiesName } from "./copies.js";
import { POSTINGS_ROW_GROUP, SEGMENT_RULE } from "./segment.js";

/** Group sizes, smallest tier first. */
export const TIERS = [10, 100] as const;
export const SEGMENT_FILES = ["postings.parquet", "dict.parquet", "rdict.parquet", "segment.json"] as const;
/** Written since S11 (whose line each document is); a segment built before has none, and readers fall back. */
export const OPTIONAL_FILES = ["lines.parquet"] as const;
const ORD = 4_294_967_296;

export interface SegmentRef {
  name: string;
  /** 0: one part's; 1, 2: merged. */
  tier: number;
  /** In ordinal order. */
  parts: string[];
}

export interface VersionIndex {
  version: number;
  builtAt: string;
  rule: string;
  tiers: number[];
  segments: SegmentRef[];
  /** Parts with no segment: a layout-1 version's carried text (`@v{n}`). */
  unindexed: string[];
}

export const segmentBase = (domain: string, name: string) => `corpora/${domain}/index/${name}`;
export const versionIndexPath = (domain: string, version: number) => `corpora/${domain}/index/v${version}.json`;
export const mergedName = (tier: number, parts: readonly string[]) => `m${tier}-${createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 16)}`;
const indexable = (p: string) => !p.startsWith("@v");

/** The segments that cover these parts (a version's, oldest first), by the fixed groups. */
export function coverOf(parts: readonly string[], tiers: readonly number[] = TIERS): SegmentRef[] {
  const list = parts.filter(indexable);
  const out: SegmentRef[] = [];
  let i = 0;
  for (let t = tiers.length; t >= 1; t--) {
    const size = tiers[t - 1];
    while (list.length - i >= size && i % size === 0) {
      const group = list.slice(i, i + size);
      out.push({ name: mergedName(t, group), tier: t, parts: group });
      i += size;
    }
  }
  for (; i < list.length; i++) out.push({ name: list[i], tier: 0, parts: [list[i]] });
  return out;
}

/** The groups a merged segment is made of: its tier-below segments (tier 1: its parts'). */
export function sourcesOf(ref: SegmentRef, tiers: readonly number[] = TIERS): SegmentRef[] {
  if (ref.tier === 0) return [];
  if (ref.tier === 1) return ref.parts.map((p) => ({ name: p, tier: 0, parts: [p] }));
  const size = tiers[ref.tier - 2];
  const out: SegmentRef[] = [];
  for (let i = 0; i < ref.parts.length; i += size) {
    const g = ref.parts.slice(i, i + size);
    out.push({ name: mergedName(ref.tier - 1, g), tier: ref.tier - 1, parts: g });
  }
  return out;
}

export async function readVersionIndex(r: Reader, domain: string, version: number): Promise<VersionIndex | null> {
  const b = await r.read(versionIndexPath(domain, version));
  return b ? (JSON.parse(b.toString("utf8")) as VersionIndex) : null;
}

/** How many versions back a search looks for one that is indexed. */
export const LOOK_BACK = 200;

/**
 * The version a search reads: the newest, unless its index is still being made and it is too large to
 * read whole (`scanMax` pages); then the newest before it whose index and copies are there. A publish
 * is minutes ahead of its index, and a run publishes part after part, so without this a large domain
 * could not be searched for most of a run. `newest` is set when an older version answers.
 */
export async function searchableVersion(r: Reader, domain: string, newest: number, scanMax: number): Promise<{ version: number; docs?: number; newest?: { version: number; docs: number } }> {
  const has = async (path: string) => !!(await r.read(path));
  const docsOf = async (v: number) => {
    const m = await r.read(`corpora/${domain}/v${v}/meta.json`);
    return m ? (JSON.parse(m.toString("utf8")) as { docs?: number; layout?: number }) : null;
  };
  /** 2: all a search needs; 1: indexed, its copies not stored (they may be on their way); 0: no index. */
  const state = async (v: number) => {
    const [index, copies] = await Promise.all([has(versionIndexPath(domain, v)), has(`${segmentBase(domain, copiesName(v).own)}/segment.json`)]);
    if (!index) return 0;
    return copies || (await docsOf(v))?.layout !== 3 ? 2 : 1;
  };
  const first = await state(newest);
  if (first === 2) return { version: newest };
  const meta = await docsOf(newest);
  if ((meta?.docs ?? 0) <= scanMax) return { version: newest };
  let second = first === 1 ? newest : 0;
  for (let top = newest - 1; top >= Math.max(1, newest - LOOK_BACK); top -= 8) {
    const vs = Array.from({ length: 8 }, (_, i) => top - i).filter((v) => v >= 1);
    const got = await Promise.all(vs.map(state));
    const at = got.indexOf(2);
    if (!second) second = vs[got.findIndex((x) => x === 1)] ?? 0;
    if (at >= 0) return { version: vs[at], docs: (await docsOf(vs[at]))?.docs, newest: { version: newest, docs: meta?.docs ?? 0 } };
  }
  if (!second || second === newest) return { version: newest };
  return { version: second, docs: (await docsOf(second))?.docs, newest: { version: newest, docs: meta?.docs ?? 0 } };
}

/**
 * The segments a reader uses for a version: its `v{n}.json`, else each part's own segment. A part a
 * segment holds maps to its ordinal there.
 */
export async function segmentsFor(r: Reader, domain: string, version: number, parts: readonly string[]): Promise<{ segments: SegmentRef[]; where: Map<string, { name: string; ord: number }>; fromFile: boolean }> {
  const vi = await readVersionIndex(r, domain, version);
  const segments = vi ? vi.segments : parts.filter(indexable).map((p) => ({ name: p, tier: 0, parts: [p] }));
  const where = new Map<string, { name: string; ord: number }>();
  for (const s of segments) s.parts.forEach((p, ord) => where.set(p, { name: s.name, ord }));
  return { segments, where, fromFile: !!vi };
}

/** A segment's global document: its part's ordinal in it, then the part's own address. */
export const segmentDoc = (ord: number, doc: number) => ord * ORD + doc;

/**
 * Merge segments (each a local directory, in order) into `outDir`: postings re-numbered by each
 * source's offset in the parts list, the dictionary's counts summed. Sorted as a part's segment is.
 *
 * A large merge is sorted a slice of the alphabet at a time (at most about `sliceRows` postings each), and the slices are
 * then written after one another as one file: fda.gov's second hundred parts, 543 million postings, ran out of 10 GB
 * when they were sorted at once (26 December 2026), and the cloud's index function gives DuckDB 5.
 */
export const SLICE_ROWS = 20_000_000;
export async function mergeSegments(c: DuckDBConnection, sources: { dir: string; parts: string[] }[], outDir: string, ref: SegmentRef, sliceRows = SLICE_ROWS): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  mkdirSync(outDir, { recursive: true });
  const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
  let offset = 0;
  const sel: string[] = [];
  for (const s of sources) {
    sel.push(`SELECT key, (doc::UBIGINT + ${offset}::UBIGINT * ${ORD}::UBIGINT) AS doc FROM read_parquet(${lit(`${s.dir}/postings.parquet`)})`);
    offset += s.parts.length;
  }
  if (offset !== ref.parts.length) throw new Error(`segment ${ref.name}: its sources hold ${offset} parts, not ${ref.parts.length}`);
  const dicts = sources.map((s) => `SELECT key, n FROM read_parquet(${lit(`${s.dir}/dict.parquet`)})`).join(" UNION ALL ");
  if (sources.every((s) => existsSync(`${s.dir}/lines.parquet`))) {
    let off = 0;
    const ls: string[] = [];
    for (const s of sources) {
      ls.push(`SELECT (doc::UBIGINT + ${off}::UBIGINT * ${ORD}::UBIGINT) AS doc, key FROM read_parquet(${lit(`${s.dir}/lines.parquet`)})`);
      off += s.parts.length;
    }
    await c.run(`COPY (SELECT doc, key FROM (${ls.join(" UNION ALL ")}) ORDER BY doc) TO ${lit(`${outDir}/lines.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  }
  await c.run(`COPY (SELECT key, sum(n)::UINTEGER AS n FROM (${dicts}) GROUP BY key ORDER BY key) TO ${lit(`${outDir}/dict.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  // Where each slice begins: the first key past every `sliceRows` postings, among plain keys, which stand in SQL as they are.
  const cuts = (await c.runAndReadAll(`SELECT min(key) FROM (SELECT key, (sum(n) OVER (ORDER BY key ROWS UNBOUNDED PRECEDING) // ${sliceRows}) AS slice FROM read_parquet(${lit(`${outDir}/dict.parquet`)})) WHERE slice > 0 AND regexp_full_match(key, '[ -~]+') GROUP BY slice ORDER BY 1`)).getRows().map(([k]) => String(k));
  const sorted = (where: string, file: string) => c.run(`COPY (SELECT key, doc FROM (${sel.join(" UNION ALL ")}) ${where} ORDER BY key, doc) TO ${lit(file)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  if (!cuts.length) await sorted("", `${outDir}/postings.parquet`);
  else {
    const slices: string[] = [];
    for (let i = 0; i <= cuts.length; i++) {
      const f = `${outDir}/slice-${i}.parquet`;
      const from = i > 0 ? `key >= ${lit(cuts[i - 1])}` : null;
      const to = i < cuts.length ? `key < ${lit(cuts[i])}` : null;
      await sorted(`WHERE ${[from, to].filter(Boolean).join(" AND ")}`, f);
      slices.push(f);
    }
    // Read in the order named and written in the order read (DuckDB's preserve_insertion_order, on unless set off).
    await c.run(`COPY (SELECT key, doc FROM read_parquet([${slices.map(lit).join(", ")}])) TO ${lit(`${outDir}/postings.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
    for (const f of slices) rmSync(f);
  }
  const [[rows]] = (await c.runAndReadAll(`SELECT count(*) FROM read_parquet(${lit(`${outDir}/postings.parquet`)})`)).getRows();
  await c.run(`COPY (SELECT reverse(key) AS rkey, key FROM read_parquet(${lit(`${outDir}/dict.parquet`)}) ORDER BY rkey) TO ${lit(`${outDir}/rdict.parquet`)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${POSTINGS_ROW_GROUP})`);
  const [[keys, postings]] = (await c.runAndReadAll(`SELECT (SELECT count(*) FROM read_parquet(${lit(`${outDir}/dict.parquet`)})), (SELECT sum(n) FROM read_parquet(${lit(`${outDir}/dict.parquet`)}))`)).getRows();
  if (Number(rows) !== Number(postings)) throw new Error(`segment ${ref.name}: ${rows} postings written, its dictionary counts ${postings}`);
  const docs = sources.reduce((a, s) => a + Number((JSON.parse(readFileSync(`${s.dir}/segment.json`, "utf8")) as { docs: number }).docs), 0);
  const info = {
    name: ref.name, tier: ref.tier, parts: ref.parts, docs, keys: Number(keys), postings: Number(postings),
    bytes: { postings: statSync(`${outDir}/postings.parquet`).size, dict: statSync(`${outDir}/dict.parquet`).size, rdict: statSync(`${outDir}/rdict.parquet`).size },
    seconds: +((Date.now() - t0) / 1000).toFixed(2), rule: `${SEGMENT_RULE}; merged: doc = ordinal*2^32 + doc, the ordinal a part's place in parts`,
  };
  writeFileSync(`${outDir}/segment.json`, JSON.stringify(info, null, 1));
  return info;
}

export interface IndexReport {
  version: number;
  built: string[];
  merged: string[];
  reused: number;
  index: VersionIndex | null;
  seconds: number;
  /** The version's copies, when their segments were made now (copies.ts). */
  copies?: number;
  /** The held file's size, when it was made now, or why it could not be (heldFile.ts). */
  heldBytes?: number;
  heldError?: string;
}

/**
 * The version's two copies segments (copies.ts), made and uploaded if missing: `line` first, so `own`
 * whole means both are. Null: they were there, or the version has no parts. A reader without them makes
 * its own, slowly, so only the version being searched needs them.
 */
export async function ensureCopies(o: { c: DuckDBConnection; st: ObjectStore; domain: string; version: number; tmp: string }): Promise<number | null> {
  const names = copiesName(o.version);
  if (await o.st.read(`${segmentBase(o.domain, names.own)}/segment.json`)) return null;
  const meta = await readMeta(o.st, o.domain, o.version);
  if (!isParts(meta) || meta.layout !== 3) return null;
  try {
    const dirs = { own: join(o.tmp, names.own), line: join(o.tmp, names.line) };
    const n = await buildCopies(o.c, o.st, meta.chunks, dirs, `v${o.version}`);
    for (const k of ["line", "own"] as const)
      for (const f of [...OPTIONAL_FILES, ...SEGMENT_FILES]) await o.st.write(`${segmentBase(o.domain, names[k])}/${f}`, readFileSync(join(dirs[k], f)), f.endsWith(".json") ? "application/json" : "application/octet-stream");
    return n;
  } finally {
    rmSync(o.tmp, { recursive: true, force: true });
  }
}

/**
 * After a publish: every segment version `version` needs, built or merged if missing and uploaded,
 * then its `v{n}.json`. Idempotent: what exists is reused, and an existing `v{n}.json` is returned
 * as it is. `tmp` is a scratch directory, removed after.
 *
 * `asIs` makes no new merge above tier 1: where a tier-2 segment is not there yet, the tier-1 segments it would be
 * made of stand in its place, and a later version makes it. For a slow line: such a merge is one file of over 1 GB.
 */
export async function indexVersion(o: { c: DuckDBConnection; st: ObjectStore; domain: string; version: number; tmp: string; tiers?: readonly number[]; asIs?: boolean; now?: () => number }): Promise<IndexReport> {
  const t0 = Date.now();
  const tiers = o.tiers ?? TIERS;
  const report: IndexReport = { version: o.version, built: [], merged: [], reused: 0, index: null, seconds: 0 };
  const done = (index: VersionIndex | null) => ({ ...report, index, seconds: +((Date.now() - t0) / 1000).toFixed(2) });
  const existing = await readVersionIndex(o.st, o.domain, o.version);
  if (existing) return done(existing);
  const meta = await readMeta(o.st, o.domain, o.version);
  if (!isParts(meta)) return done(null);
  mkdirSync(o.tmp, { recursive: true });
  try {
    const whole = async (name: string) => !!(await o.st.read(`${segmentBase(o.domain, name)}/segment.json`));
    const upload = async (name: string, dir: string) => {
      // segment.json last: the optional files first, then the rest in order.
      for (const f of OPTIONAL_FILES) if (existsSync(join(dir, f))) await o.st.write(`${segmentBase(o.domain, name)}/${f}`, readFileSync(join(dir, f)), "application/octet-stream");
      for (const f of SEGMENT_FILES) await o.st.write(`${segmentBase(o.domain, name)}/${f}`, readFileSync(join(dir, f)), f.endsWith(".json") ? "application/json" : "application/octet-stream");
    };
    /** A segment as a local directory: made here, or fetched from the store. */
    const local = async (ref: SegmentRef): Promise<string> => {
      const dir = join(o.tmp, ref.name);
      if (existsSync(join(dir, "segment.json"))) return dir;
      if (await whole(ref.name)) {
        mkdirSync(dir, { recursive: true });
        for (const f of SEGMENT_FILES) writeFileSync(join(dir, f), (await o.st.read(`${segmentBase(o.domain, ref.name)}/${f}`))!);
        for (const f of OPTIONAL_FILES) {
          const b = await o.st.read(`${segmentBase(o.domain, ref.name)}/${f}`);
          if (b) writeFileSync(join(dir, f), b);
        }
        return dir;
      }
      if (ref.tier === 0) {
        await indexPart(o.c, o.st, o.domain, ref.name, dir);
        report.built.push(ref.name);
      } else {
        const srcs = sourcesOf(ref, tiers);
        const dirs = [];
        for (const s of srcs) dirs.push({ dir: await local(s), parts: s.parts });
        await mergeSegments(o.c, dirs, dir, ref);
        report.merged.push(ref.name);
      }
      await upload(ref.name, dir);
      return dir;
    };
    const parts = meta.parts;
    // Every part's own segment exists (an older version, or a future merge, may read it), then the cover.
    for (const p of parts.filter(indexable)) {
      if (await whole(p)) report.reused++;
      else await local({ name: p, tier: 0, parts: [p] });
    }
    const segments: SegmentRef[] = [];
    for (const s of coverOf(parts, tiers)) segments.push(...(o.asIs && s.tier > 1 && !(await whole(s.name)) ? sourcesOf(s, tiers) : [s]));
    for (const s of segments) if (s.tier > 0 && !(await whole(s.name))) await local(s);
    const index: VersionIndex = {
      version: o.version, builtAt: new Date(o.now?.() ?? Date.now()).toISOString(), rule: SEGMENT_RULE, tiers: [...tiers], segments,
      unindexed: parts.filter((p) => !indexable(p)),
    };
    // Last: a version's index is whole when this exists, and it is never written over.
    await o.st.write(versionIndexPath(o.domain, o.version), JSON.stringify(index, null, 1), "application/json");
    return done(index);
  } finally {
    rmSync(o.tmp, { recursive: true, force: true });
  }
}
