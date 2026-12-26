/**
 * The map of a large listing (PLAN, "Step 4b"): `domainFacets`'s request and answer, from the
 * listing's artifact instead of a URL list.
 *
 * **One engine.** Every answer is facets.ts `facetTree` or `facetUrls`, over one of:
 * 1. the URL cube (`cube.parquet`, one path level by year): the default view and most of what a
 *    reader asks;
 * 2. the time cube (`cube-time.parquet`, no path, by month): the months, wherever no URL level is drawn;
 * 3. the files (a drill-down), for what both cubes refuse (`NeedsFiles`): URL levels past the cut,
 *    zooms past it, months under a URL, and the "urls" list.
 *    - What is read is facets.ts `drillRead`: the zoom's files, and every host's paths under the
 *      zoom's directory (what an exact mark counts).
 *    - They are made into the map's rows exactly as the cubes were (`rowsOfFiles`) and answered by
 *      `drillDataset`, which takes the hoist, the hosts and the domain's counts from the URL cube.
 *    So the hoist, folding and exact marks exist once.
 *
 * **Bounded before anything is read.** A drill-down reads at most `DRILL_ROWS` files' rows and
 * `DRILL_PATHS` paths. The cube gives an upper bound for free; past it, DuckDB counts exactly (the id
 * column only, pruned by the files' ranges). Past the bound, the answer is a refusal that says to
 * zoom in first.
 *
 * **The clone is not drawn yet.** The cubes are the listing's files with no clone's manifest joined
 * (that is its own step). An answer says `clone: "not joined"`. CLONED, LENGTH and tokens are
 * refused, with the reason, and marked unavailable, rather than drawn as "not cloned".
 */
import { DuckDBInstance, type DuckDBConnection } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as F from "../vendor/facets.js";
import { canonicalUrl } from "../vendor/pageIdentity.js";
import { pathOfUrl } from "../vendor/scope.js";
import type { MergeStore } from "../merge/store.js";
import { LINE_COLUMNS, lineOfFile, rowsOfFiles, type FileRow } from "./rows.js";
import { joinPages } from "../vendor/map-rows.js";

/**
 * The most files a drill-down reads into rows. The row engine answers 500,000 rows in 0.26–1.6 s on
 * a Mac (Step 4a), which is 2–14 s at Cloud Run's measured 8.5×, plus the read; fda.gov's largest
 * first-level directory (482,000 files) fits.
 */
export const DRILL_ROWS = 500_000;
/** The most paths (strings only) a drill-down reads for the exact marks. */
export const DRILL_PATHS = 2_000_000;

const CLONE_NOTE = "this listing's map is drawn from its files alone: the clone is not joined into its cubes yet (it is after the next publish: PLAN \"Step 4c\")";

interface CubeIndex {
  name: string;
  cut: F.CubeCut;
}
interface ArtifactIndex {
  artifact: number;
  domain: string;
  runId: string;
  rows: number;
  files: { name: string; first: string; last: string; rows: number; bytes: number }[];
  cubes?: CubeIndex[];
  /** `clone`: the corpus version the cubes carry, joined after a publish (merge/cubeJoin.ts); null for cubes from the files alone. */
  mapRows?: { joinPages: string; clone: { version: number; builtAt: string | null; joinedAt: string; files: string } | null };
}

export interface Artifact {
  dir: string;
  index: ArtifactIndex;
  local: string;
  cubes: { cut: F.CubeCut; ds: F.Dataset }[];
  /** The URL cube's dataset: the domain's hoist, hosts, counts and the bound's upper estimate. */
  domain: F.Dataset;
  urlCut: F.CubeCut;
  c: DuckDBConnection;
  have: Set<string>;
  cloneJoined: boolean;
}

export interface Timing {
  openMs?: number;
  cubeMs?: number;
  drill?: { rows: number; paths: number; readMs: number; engineMs: number; files: number; counted: boolean };
  source?: "url cube" | "time cube" | "files";
}

/** An artifact with nothing the map can read: said to the reader, not thrown at them. */
export class NoCubes extends Error {}

const cache = new Map<string, Promise<Artifact>>();
/** Artifacts kept per instance; the oldest goes first. */
const KEEP = 2;
let duck: Promise<DuckDBInstance> | null = null;

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** UTF-8 byte order, as DuckDB compares VARCHAR. */
const cmp = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));

async function readIndex(st: MergeStore, dir: string): Promise<ArtifactIndex> {
  const chunks: Buffer[] = [];
  for await (const c of await st.open(`${dir}index.json`)) chunks.push(c as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as ArtifactIndex;
}

async function open(st: MergeStore, dir: string, index: ArtifactIndex, key: string): Promise<Artifact> {
  const local = join(tmpdir(), "corpusFacets", createHash("sha1").update(key).digest("hex").slice(0, 16));
  rmSync(local, { recursive: true, force: true });
  mkdirSync(join(local, "files"), { recursive: true });
  if (!(index.artifact >= 2) || !index.cubes?.length) throw new NoCubes("this listing was merged before its map had cubes (an artifact before version 2); list the domain again, or resume the listing, to merge it with them");
  duck ??= DuckDBInstance.create(":memory:", { threads: "2" });
  const c = await (await duck).connect();
  const cubes: Artifact["cubes"] = [];
  for (const k of index.cubes) {
    const f = join(local, k.name);
    await st.download(`${dir}${k.name}`, f);
    const rows = (await c.runAndReadAll(`SELECT * FROM read_parquet(${lit(f)})`)).getRowObjects().map((r) => F.cubeRowOf(r as unknown as F.CubeRecord));
    cubes.push({ cut: k.cut, ds: F.prepare(rows, k.cut) });
  }
  // The URL cube answers first: the deepest path. The time cube after it.
  cubes.sort((a, b) => b.cut.path - a.cut.path || a.cut.time - b.cut.time);
  return { dir, index, local, cubes, domain: cubes[0].ds, urlCut: cubes[0].cut, c, have: new Set(), cloneJoined: !!index.mapRows?.clone };
}

/**
 * The artifact at `dir` (ending in "/"). Its index.json is read on every call (a small object), so a
 * join of the clone that finished since is seen at once; the cubes it names are opened once an
 * instance, kept by their names and the version they carry.
 */
export async function artifact(st: MergeStore, dir: string, t: Timing = {}): Promise<Artifact> {
  const index = await readIndex(st, dir);
  const key = `${dir}|${(index.cubes ?? []).map((c) => c.name).join(",")}|${index.mapRows?.clone?.version ?? "files"}`;
  let a = cache.get(key);
  if (!a) {
    const t0 = Date.now();
    a = open(st, dir, index, key);
    cache.set(key, a);
    a.catch(() => cache.delete(key));
    await a;
    t.openMs = Date.now() - t0;
    while (cache.size > KEEP) cache.delete(cache.keys().next().value!);
  }
  return a;
}

/**
 * The map's "as of" for an artifact: a joined clone's own version, and a sentence when the domain's
 * current version is newer than the one the cubes carry, so a stale share is never drawn as current.
 */
export function cloneAsOf(a: Pick<Artifact, "index">, asOf: F.FacetsAsOf): { asOf: F.FacetsAsOf; cloneNote?: string } {
  const joined = a.index.mapRows?.clone ?? null;
  if (!joined) return { asOf };
  const out = { ...asOf, corpusVersion: joined.version, corpusBuiltAt: joined.builtAt ?? asOf.corpusBuiltAt };
  if (asOf.corpusVersion !== null && asOf.corpusVersion > joined.version) {
    return { asOf: out, cloneNote: `The cloned figures are as of corpus version ${joined.version}; version ${asOf.corpusVersion} was published since and is not joined into this map yet.` };
  }
  return { asOf: out };
}

/** The files of the artifact whose identity range meets a prefix, downloaded once. */
export async function filesFor(st: MergeStore, a: Artifact, prefixes: string[] | null): Promise<string[]> {
  const want = a.index.files.filter((f) => !prefixes || prefixes.some((p) => cmp(f.last, p) >= 0 && cmp(f.first, `${p}￿`) <= 0));
  const out: string[] = [];
  for (const f of want) {
    const local = join(a.local, f.name);
    if (!a.have.has(f.name) || !existsSync(local)) {
      await st.download(`${a.dir}${f.name}`, local);
      a.have.add(f.name);
    }
    out.push(local);
  }
  return out;
}

const where = (prefixes: string[] | null) => (prefixes ? prefixes.map((p) => `starts_with(id, ${lit(p)})`).join(" OR ") : "TRUE");

/** The cube's upper bound on the files under these identity prefixes (host + path). */
function upperBound(a: Artifact, prefixes: { host: string; path: string }[]): number {
  let n = 0;
  for (const r of a.domain.rows) {
    if (prefixes.some((x) => r.h === x.host && r.p.startsWith(F.cubePath(x.path, a.urlCut.path)))) n += r.g!.n;
  }
  return n;
}

const split = (p: string) => ({ host: p.slice(0, p.indexOf("/")), path: p.slice(p.indexOf("/")) });

async function count(a: Artifact, files: string[], prefixes: string[] | null): Promise<number> {
  if (!files.length) return 0;
  const r = await a.c.runAndReadAll(`SELECT count(*) FROM read_parquet([${files.map(lit).join(", ")}]) WHERE ${where(prefixes)}`);
  return Number(r.getRows()[0][0]);
}

/** The rows and paths a drill-down needs, or the refusal past the bound. */
export interface Bounds {
  rows: number;
  paths: number;
}

async function drill(st: MergeStore, a: Artifact, within: F.WithinLayer[], t: Timing, bound: Bounds): Promise<{ ds: F.Dataset } | { refused: string }> {
  const t0 = Date.now();
  const read = F.drillRead(within);
  const rowPrefixes = read ? read.rows : null;
  // Every host with files under the zoom's directory, from the URL cube: their paths are read.
  const pathHosts = read ? [...new Set(a.domain.rows.filter((r) => r.p.startsWith(F.cubePath(read.paths, a.urlCut.path))).map((r) => r.h))] : null;
  const pathPrefixes = read ? pathHosts!.map((h) => `${h}${read.paths}`) : null;
  let counted = false;
  let rows = rowPrefixes ? upperBound(a, rowPrefixes.map(split)) : a.domain.files;
  let paths = pathPrefixes ? upperBound(a, pathPrefixes.map(split)) : a.domain.files;
  const rowFiles = await filesFor(st, a, rowPrefixes);
  // Reading every file, the rows are every path too.
  const pathFiles = pathPrefixes ? await filesFor(st, a, pathPrefixes) : [];
  if (rows > bound.rows) {
    rows = await count(a, rowFiles, rowPrefixes);
    counted = true;
  }
  if (pathPrefixes && paths > bound.paths) {
    paths = await count(a, pathFiles, pathPrefixes);
    counted = true;
  }
  if (rows > bound.rows || paths > bound.paths) {
    const what = rowPrefixes ? `the ${rows.toLocaleString("en-US")} files under ${rowPrefixes.length === 1 ? rowPrefixes[0] : `${rowPrefixes.length} tiles`}` : `all ${rows.toLocaleString("en-US")} files`;
    return { refused: `this question reads ${what} one by one, more than the map reads at once (${bound.rows.toLocaleString("en-US")}); zoom into a smaller part first` };
  }
  const got: F.FacetRow[] = [];
  const joined = a.index.mapRows?.clone ?? null;
  if (rowFiles.length) {
    const res = await a.c.stream(`SELECT ${LINE_COLUMNS.join(", ")} FROM read_parquet([${rowFiles.map(lit).join(", ")}]) WHERE ${where(rowPrefixes)}`);
    const lines: FileRow[] = [];
    for (;;) {
      const chunk = await res.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      const fs = chunk.getRows().map((x) => Object.fromEntries(LINE_COLUMNS.map((k, i) => [k, x[i]])) as FileRow);
      if (joined) lines.push(...fs);
      else for (const r of rowsOfFiles(fs)) got.push(r);
    }
    // A joined clone: the files' pages with their winning documents (cubeJoin.ts sidecars), as joinPages joins them.
    if (joined) got.push(...joinPages(lines.map(lineOfFile), await cloneDocs(st, a, joined.files, rowFiles, rowPrefixes, "target")));
  }
  // The pages the clone holds and no file lists, under the zoom: the small map draws them too.
  if (joined) got.push(...joinPages([], await cloneDocs(st, a, joined.files, null, rowPrefixes, "target")));
  // Paths only: a file's path as joinPages makes it (the canonical URL's path and query).
  const ps: string[] = pathPrefixes ? [] : got.map((r) => r.p);
  if (pathPrefixes && joined) for (const d of await cloneDocs(st, a, joined.files, null, pathPrefixes, "target")) {
    const p = pathOfUrl(canonicalUrl(d.url));
    if (p !== null) ps.push(p);
  }
  if (pathFiles.length) {
    const res = await a.c.stream(`SELECT url FROM read_parquet([${pathFiles.map(lit).join(", ")}]) WHERE ${where(pathPrefixes)}`);
    for (;;) {
      const chunk = await res.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      for (const [u] of chunk.getRows()) {
        const p = pathOfUrl(canonicalUrl(String(u)));
        if (p !== null) ps.push(p);
      }
    }
  }
  t.drill = { rows: got.length, paths: ps.length, readMs: Date.now() - t0, engineMs: 0, files: new Set([...rowFiles, ...pathFiles]).size, counted };
  return { ds: F.drillDataset(got, ps, a.domain) };
}

/**
 * A joined clone's documents for a drill-down: from the sidecars of `rowFiles` (the files read), or
 * from the unlisted pages' sidecar when `rowFiles` is null; under the prefixes, by the page they join.
 */
async function cloneDocs(st: MergeStore, a: Artifact, side: string, rowFiles: string[] | null, prefixes: string[] | null, col: string): Promise<Parameters<typeof joinPages>[1]> {
  const names = rowFiles ? rowFiles.map((f) => `${side}${f.split("/").pop()}`) : [`${side}unlisted.parquet`];
  const local: string[] = [];
  for (const n of names) {
    const p = join(a.local, n);
    if (!a.have.has(n) || !existsSync(p)) {
      mkdirSync(join(a.local, side), { recursive: true });
      await st.download(`${a.dir}${n}`, p);
      a.have.add(n);
    }
    local.push(p);
  }
  const w = prefixes ? prefixes.map((p) => `starts_with(${col}, ${lit(p)})`).join(" OR ") : "TRUE";
  const order = rowFiles ? "" : " ORDER BY seq";
  const rows = (await a.c.runAndReadAll(`SELECT url, cap, words, tokens, src FROM read_parquet([${local.map(lit).join(", ")}]) WHERE ${w}${order}`)).getRows();
  return rows.map((r) => ({
    url: String(r[0]),
    capturedAt: String(r[1]),
    words: Number(r[2]),
    ...(r[3] === null ? {} : { tokensEst: Number(r[3]) }),
    ...(r[4] === null ? {} : { source: String(r[4]) as "cc" | "wayback" | "origin" | "item" }),
  }));
}

/** What a map without the clone may not draw. */
function cloneRefusal(q: F.FacetQuestion): string | null {
  const kinds = q.path.filter((s) => s.kind === "text" || s.kind === "length").map((s) => F.KIND_LABEL[s.kind]);
  if (q.measure === "tokens") kinds.push("tokens");
  const inWithin = q.within.some((l) => l.some((p) => p.some((s) => s.k === "text" || s.k === "length")));
  if (!kinds.length && !inWithin) return null;
  return `${kinds.length ? kinds.join(" and ") : "a zoom by CLONED or LENGTH"} cannot be drawn here: ${CLONE_NOTE}`;
}

function withoutClone(ans: F.FacetAnswer): F.FacetAnswer {
  const off = { available: false, max: 1, note: CLONE_NOTE };
  return {
    ...ans,
    facets: { ...ans.facets, text: off, length: off },
    measures: { ...ans.measures, tokens: { available: false, withValue: 0, note: CLONE_NOTE } },
  };
}

/**
 * The answer for `domain` from the artifact at `dir`: the same shapes as domainFacets'
 * (facets.ts `FacetsResponse`, `FacetUrlsResponse`), or `{refused}` with its sentence.
 */
export async function corpusFacetsAnswer(
  st: MergeStore,
  dir: string,
  domain: string,
  asOf: F.FacetsAsOf,
  data: unknown,
  t: Timing = {},
  bound: Bounds = { rows: DRILL_ROWS, paths: DRILL_PATHS }
): Promise<F.FacetsResponse | F.FacetUrlsResponse | { refused: string }> {
  const q = F.parseFacetRequest(data);
  if ("refused" in q) return q;
  let a: Artifact;
  try {
    a = await artifact(st, dir, t);
  } catch (e) {
    if (e instanceof NoCubes) return { refused: e.message };
    throw e;
  }
  if (!a.cloneJoined) {
    const r = cloneRefusal(q);
    if (r) return { refused: r };
  }
  const j = cloneAsOf(a, asOf);
  asOf = j.asOf;
  const clone = a.cloneJoined ? (j.cloneNote ? { cloneNote: j.cloneNote } : {}) : { clone: "not joined" as const };
  if (q.mode === "urls") {
    const d = await drill(st, a, q.within, t, bound);
    if ("refused" in d) return d;
    const e0 = Date.now();
    const u = F.facetUrls(d.ds, q.within, q.limit);
    t.drill!.engineMs = Date.now() - e0;
    t.source = "files";
    return { domain, asOf, mode: "urls", ...u, limit: q.limit };
  }
  const c0 = Date.now();
  for (const [i, cube] of a.cubes.entries()) {
    try {
      const ans = F.facetTree(cube.ds, q.path, q.measure, q.within);
      t.cubeMs = Date.now() - c0;
      t.source = i === 0 ? "url cube" : "time cube";
      return { domain, asOf, denominator: "listed", mode: "tree", ...(a.cloneJoined ? ans : withoutClone(ans)), ...clone };
    } catch (e) {
      if (!(e instanceof F.NeedsFiles)) throw e;
    }
  }
  t.cubeMs = Date.now() - c0;
  const d = await drill(st, a, q.within, t, bound);
  if ("refused" in d) return d;
  const e0 = Date.now();
  const ans = F.facetTree(d.ds, q.path, q.measure, q.within);
  t.drill!.engineMs = Date.now() - e0;
  t.source = "files";
  return { domain, asOf, denominator: "listed", mode: "tree", ...(a.cloneJoined ? ans : withoutClone(ans)), ...clone };
}

/** For tests: forget every opened artifact. */
export function _forget() {
  cache.clear();
}
