/**
 * The listing's merge at scale: every part a listing wrote, merged into one file a row, by googlong's
 * own rules, and written as the artifact (PLAN.md, "Step 2b").
 *
 * **The rules are `mergeSources`'s, run by `mergeSources` itself.** listing.ts's merge is
 * order-dependent in ways a SQL rewrite cannot be shown to match: a tie goes to the first row read,
 * and a bare file that lacks a capture takes one from the first variant that has it, which can change
 * whether a later variant shares its digest. So DuckDB does the heavy part and nothing that decides:
 *
 * 1. **Stage.** Every part is streamed once from the store in the listing's own order (Common Crawl
 *    parts, then Wayback's, then the sitemap's, each by number, each line in order), numbered
 *    (`ord`), and written as compact Parquet with the few columns DuckDB needs and the line itself.
 * 2. **Plan.** Rows are counted per identity, families (a bare identity and its `?query` variants)
 *    are grouped into blocks of identity order that no family crosses, and blocks are cut into
 *    partitions of at most `budgetRows` rows. One partition is the whole merge.
 * 3. **Reduce (DuckDB, per partition).** For each identity, only the rows that can matter to
 *    `mergeSources`: its first row (which orders it among its family), the first row with Common
 *    Crawl's newest month (crawl and file facts), with Wayback's newest month (file facts), with
 *    Wayback's newest replayable timestamp (the capture), the first with the sitemap's newest lastmod
 *    (or its first row), and its first https row. The URL it publishes is the first row with its
 *    newest month overall, which is always one of these: that source's own winner, or the first row.
 *    Every other row loses every comparison `mergeSources` makes, so dropping it changes nothing
 *    (test/merge.test.mjs proves the outcome equal to `mergeSources` over every row, and each rule
 *    here fails it when taken out). With them: first capture and captures seen.
 * 4. **Fold (Node).** Each family's kept rows, in their original order, go to the vendored
 *    `mergeSources` — listing.ts's own code, verified byte for byte by test/vendor.test.mjs.
 * 5. **Write.** Lines are written sorted by identity; partitions are identity ranges in order, so the
 *    files need no global sort. Then `cube.parquet` (cube.ts), `index.json`, and `urls.jsonl.gz` for a
 *    listing of at most 500,000 files.
 *
 * **Out of memory is never the end state.** A partition that fails with DuckDB's out-of-memory error
 * is split in two and retried, down to one block. A process the platform kills cannot catch anything:
 * the task's retry runs again with half the budget (corpusMerge.ts).
 */
import { gunzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { mkdirSync, rmSync, statSync, existsSync, readdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID, createHash } from "node:crypto";
import type { DuckDBConnection } from "@duckdb/node-api";
import { mergeSources, countSources, type ArchiveLine, type BySource, type CcRow, type WbRow, type SmRow } from "../vendor/merge-sources.js";
import { pageIdentity } from "../vendor/pageIdentity.js";
import { contentClass } from "../vendor/contentClass.js";
import type { MergeStore } from "./store.js";
import { keeper, type Piece, type Staged } from "./keep.js";

/** Bump when the artifact's columns or rules change; it is written into index.json. */
export const ARTIFACT_VERSION = 3;
/** Rows a file of `files/`: about 25 MB at fda.gov's synthetic shape (27 columns, zstd); a reader fetches only the columns and row groups it needs, and index.json says which files hold an identity range. */
export const FILE_ROWS = 500_000;
export const ROW_GROUP = 100_000;
/** Today's cloner and map read `urls.jsonl.gz`; it is written for a listing up to this many files. */
export const URLS_JSONL_MAX = 500_000;
const STAGE_FLUSH = 1_000_000;
const KINDS = ["cc", "wb", "sm"] as const;

export interface MergeOpts {
  /** Where the listing's parts are: `{input}{cc|wb|sm}/NNNNN.jsonl.gz`. */
  input: string;
  /** Where the artifact goes. */
  output: string;
  domain: string;
  runId: string;
  /** mergeSources' cap: past it, Common Crawl's files are kept first, then Wayback's, then the sitemap's. */
  cap?: number;
  /** Staged rows one partition may hold. The whole merge when the listing has no more. */
  budgetRows?: number;
  /** DuckDB's memory_limit, in GB (a hint: step 1 measured the process going 1–2.6 GB over it). */
  memoryGb?: number;
  threads?: number;
  /** Partitions folded at once, each on a thread with a DuckDB of its own and its share of `memoryGb`. One, by default, folds here. */
  folders?: number;
  /** Where finished pieces are kept for a later attempt (keep.ts), ending in `/`; nothing is kept when unset. */
  keep?: string;
  /** No partition is begun after this time (ms since the epoch): the merge throws, its pieces kept. */
  until?: number;
  /** Local scratch (on Cloud Run this is memory). */
  workDir?: string;
  /** Provenance: what made it. */
  codeVersion?: string;
  log?: (msg: string, fields?: Record<string, unknown>) => void;
  /** Test seam: say true to make this partition fail as DuckDB's out-of-memory error does. */
  injectOom?: (p: Partition) => boolean;
}

export interface MergeResult {
  files: { name: string; first: string; last: string; rows: number; bytes: number }[];
  rows: number;
  bySource: BySource;
  capped: boolean;
  variants: number;
  waybackReplay: number;
  partitions: number;
  splits: number;
  /** Partitions an earlier attempt had finished. */
  carried: number;
  stagedRows: number;
  stagedBytes: number;
  identityDrift: number;
  urlsJsonl: boolean;
  seconds: Record<string, number>;
  peakTempBytes: number;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

function dirBytes(d: string): number {
  if (!existsSync(d)) return 0;
  let n = 0;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    try {
      n += e.isDirectory() ? dirBytes(join(d, e.name)) : statSync(join(d, e.name)).size;
    } catch {
      // removed while counted
    }
  }
  return n;
}

export const isOom = (e: unknown) => /out of memory|could not allocate/i.test(e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------- 1. stage

/** The listing's part names for one kind, in the order the listing reads them (`readParts`). */
export async function partNames(store: MergeStore, input: string, kind: string): Promise<string[]> {
  const base = `${input.replace(/\/+$/, "")}/${kind}/`;
  return (await store.list(base)).filter((n) => /\/\d{5}\.jsonl\.gz$/.test(n)).sort();
}

/** Part files read and unzipped ahead of the one being staged: a listing has a thousand, each a request to the store. */
const READ_AHEAD = 6;
const unzip = promisify(gunzip);

/** Each part's lines, in the order given, the next few already on their way. */
async function* partLines(store: MergeStore, names: string[]): AsyncGenerator<Buffer> {
  const get = async (name: string) => {
    const chunks: Buffer[] = [];
    for await (const b of await store.open(name)) chunks.push(b as Buffer);
    return unzip(Buffer.concat(chunks));
  };
  const ahead: Promise<Buffer>[] = [];
  try {
    for (let k = 0; k < names.length || ahead.length; ) {
      while (k < names.length && ahead.length < READ_AHEAD) {
        const p = get(names[k++]);
        // Its failure is thrown where it is awaited; until then it must not count as unhandled.
        p.catch(() => {});
        ahead.push(p);
      }
      yield await ahead.shift()!;
    }
  } finally {
    await Promise.allSettled(ahead);
  }
}

async function stage(c: DuckDBConnection, store: MergeStore, input: string, dir: string): Promise<Staged> {
  mkdirSync(dir, { recursive: true });
  const fresh = async () => {
    await c.run(`DROP TABLE IF EXISTS stg`);
    await c.run(`CREATE TABLE stg (ord BIGINT, src UTINYINT, id VARCHAR, https BOOLEAN, amon VARCHAR, capts VARCHAR, crawl VARCHAR, raw VARCHAR)`);
    return c.createAppender("stg");
  };
  let app = await fresh();
  let ord = 0;
  let inTable = 0;
  let chunk = 0;
  let parts = 0;
  const crawls = new Set<string>();
  const flush = async () => {
    app.flushSync();
    app.closeSync();
    if (inTable > 0) await c.run(`COPY stg TO ${lit(join(dir, `${String(chunk++).padStart(5, "0")}.parquet`))} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${ROW_GROUP})`);
    inTable = 0;
    app = await fresh();
  };
  for (const [src, kind] of KINDS.entries()) {
    for await (const text of partLines(store, await partNames(store, input, kind))) {
      parts++;
      for (let from = 0, to = 0; from < text.length; from = to + 1) {
        to = text.indexOf(10, from);
        if (to < 0) to = text.length;
        const line = text.toString("utf8", from, to > from && text[to - 1] === 13 ? to - 1 : to);
        if (!line) continue;
        const r = JSON.parse(line) as unknown[];
        const id = String(r[0]);
        const url = typeof r[1] === "string" ? r[1] : "";
        app.appendBigInt(BigInt(ord++));
        app.appendUTinyInt(src);
        app.appendVarchar(id);
        app.appendBoolean(url.startsWith("https:"));
        if (typeof r[2] === "string") app.appendVarchar(r[2]);
        else app.appendNull();
        // mergeSources' own test for a replayable capture: `r.length > 3 && r[3] && r[4]`.
        if (src === 1 && r.length > 3 && r[3] && r[4]) app.appendVarchar(String(r[3]));
        else app.appendNull();
        if (src === 0 && typeof r[3] === "string") {
          app.appendVarchar(r[3]);
          crawls.add(r[3]);
        } else app.appendNull();
        app.appendVarchar(line);
        app.endRow();
        if (++inTable >= STAGE_FLUSH) await flush();
      }
    }
  }
  await flush();
  app.closeSync();
  await c.run(`DROP TABLE IF EXISTS stg`);
  return { rows: ord, parts, crawls: [...crawls].filter(Boolean).sort() };
}

// ---------------------------------------------------------------- 2. plan

export interface Partition {
  lo: string;
  hi: string;
  rows: number;
}

/**
 * Identity ranges of at most `budget` staged rows, cut only between blocks: a block is a run of
 * families whose spans [bare, its largest variant] overlap, so no family is ever split.
 */
async function plan(c: DuckDBConnection, stageGlob: string, budget: number, range?: { lo: string; hi: string }): Promise<Partition[]> {
  const where = range ? `WHERE id >= ${lit(range.lo)} AND id <= ${lit(range.hi)}` : "";
  const r = await c.runAndReadAll(`
    WITH ids AS (SELECT id, split_part(id, '?', 1) fam, COUNT(*) n FROM read_parquet(${lit(stageGlob)}) ${where} GROUP BY id),
    f AS (SELECT fam lo, MAX(id) hi, SUM(n) n FROM ids GROUP BY fam),
    s AS (SELECT lo, hi, n, MAX(hi) OVER (ORDER BY lo ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) prev FROM f),
    b AS (SELECT lo, hi, n, SUM(CASE WHEN prev IS NULL OR lo > prev THEN 1 ELSE 0 END) OVER (ORDER BY lo ROWS UNBOUNDED PRECEDING) blk FROM s),
    blocks AS (SELECT blk, MIN(lo) lo, MAX(hi) hi, SUM(n) n FROM b GROUP BY blk),
    cum AS (SELECT lo, hi, n, SUM(n) OVER (ORDER BY lo ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) before FROM blocks)
    SELECT FLOOR(COALESCE(before, 0) / ${Math.max(1, Math.floor(budget))})::BIGINT p, MIN(lo) lo, MAX(hi) hi, SUM(n)::BIGINT rows
    FROM cum GROUP BY p ORDER BY lo`);
  return r.getRows().map((x) => ({ lo: String(x[1]), hi: String(x[2]), rows: Number(x[3]) }));
}

// ---------------------------------------------------------------- 3 and 4. reduce and fold

const STAT_COLS = ["cc_first", "cc_seen", "wb_first", "wb_seen", "first_ord"] as const;

interface OutRow {
  line: ArchiveLine;
  id: string;
  firstOrd: number;
  ccFirst: string | null;
  ccSeen: number;
  wbFirst: string | null;
  wbSeen: number;
  /** Where the newest Common Crawl capture is: its WARC file, offset and record length (rows from S6 on). */
  loc?: { file: string; offset: number; length: number | null } | null;
}

/**
 * The newest Common Crawl capture's location, for a line: of the family's Common Crawl rows that
 * carry one, those of the line's own month and crawl (what mergeSources took as its newest), the
 * file's own before a folded variant's, a 200 before another 2xx, then the first read. Outside
 * mergeSources, so urls.jsonl.gz's lines are what they were.
 */
export function locatorOf(line: ArchiveLine, id: string, cc: { id: string; row: CcRow }[]): OutRow["loc"] {
  return locators(cc)(line, id);
}

/**
 * The same for every line of one family, with one pass over its rows: they are kept by month and crawl, and within
 * those by file. Searching all of them for every line took time as the square of the family, and fda.gov has pages
 * with 95,000 `?query` variants and more (PLAN, "The merge that could not end", 2026-12-27).
 */
export function locators(cc: { id: string; row: CcRow }[]): (line: ArchiveLine, id: string) => OutRow["loc"] {
  type Best = { ok: boolean; row: CcRow };
  type At = { any: Best; own: Map<string, Best> };
  const better = (a: Best | undefined, b: Best) => (!a || (b.ok && !a.ok) ? b : a);
  let at: Map<string, At> | null = null;
  const key = (month: string, crawl: string | null) => `${month} ${crawl}`;
  const index = () => {
    const m = new Map<string, At>();
    for (const { id, row } of cc) {
      if (row.length < 10) continue;
      const b: Best = { ok: row[5] === "200", row };
      const k = key(row[2], row[3]);
      const e = m.get(k);
      if (!e) m.set(k, { any: b, own: new Map([[id, b]]) });
      else {
        e.any = better(e.any, b);
        e.own.set(id, better(e.own.get(id), b));
      }
    }
    return m;
  };
  return (line, id) => {
    if (line.cc === null) return null;
    const e = (at ??= index()).get(key(line.cc, line.crawl));
    if (!e) return null;
    const r = (e.own.get(id) ?? e.any).row as [string, string, string, string, string, string, number | null, string, string, number];
    return { file: r[8], offset: r[9], length: r[6] };
  };
}

function reduceSql(stageGlob: string, p: Partition): string {
  return `
    WITH p AS (SELECT * FROM read_parquet(${lit(stageGlob)}) WHERE id >= ${lit(p.lo)} AND id <= ${lit(p.hi)}),
    g AS (
      SELECT id,
        MIN(ord) first_ord,
        ARG_MAX(ord, (amon, -ord)) FILTER (WHERE src = 0) cc_win,
        ARG_MAX(ord, (amon, -ord)) FILTER (WHERE src = 1) wb_win,
        ARG_MAX(ord, (capts, -ord)) FILTER (WHERE src = 1 AND capts IS NOT NULL) cap_win,
        ARG_MAX(ord, (amon, -ord)) FILTER (WHERE src = 2 AND amon <> '') sm_win,
        MIN(ord) FILTER (WHERE src = 2) sm_first,
        MIN(ord) FILTER (WHERE https) https_first,
        MIN(NULLIF(amon, '')) FILTER (WHERE src = 0) cc_first, COUNT(*) FILTER (WHERE src = 0) cc_seen,
        MIN(NULLIF(amon, '')) FILTER (WHERE src = 1) wb_first, COUNT(*) FILTER (WHERE src = 1) wb_seen
      FROM p GROUP BY id
    ),
    keep AS (
      SELECT DISTINCT id, k AS ord FROM (
        SELECT id, UNNEST([first_ord, cc_win, wb_win, cap_win, COALESCE(sm_win, sm_first), https_first]) k FROM g
      ) WHERE k IS NOT NULL
    )
    SELECT split_part(p.id, '?', 1) fam, p.id, p.ord, p.src, p.raw,
      g.cc_first, g.cc_seen, g.wb_first, g.wb_seen, g.first_ord
    FROM keep JOIN p ON p.ord = keep.ord JOIN g ON g.id = p.id
    ORDER BY fam, p.ord`;
}

/** One family's kept rows, in their original order, through listing.ts's own mergeSources. */
function foldFamily(rows: unknown[][], drift: { n: number }): OutRow[] {
  const cc: CcRow[] = [];
  const wb: WbRow[] = [];
  const sm: SmRow[] = [];
  const stats = new Map<string, { ccFirst: string | null; ccSeen: number; wbFirst: string | null; wbSeen: number; firstOrd: number }>();
  const ccById: { id: string; row: CcRow }[] = [];
  for (const r of rows) {
    const [, id, , src, raw, ccFirst, ccSeen, wbFirst, wbSeen, firstOrd] = r as [string, string, bigint, number, string, string | null, bigint, string | null, bigint, bigint];
    const t = JSON.parse(raw);
    if (src === 0) ccById.push({ id, row: t });
    if (src === 0) cc.push(t);
    else if (src === 1) wb.push(t);
    else sm.push(t);
    if (!stats.has(id)) stats.set(id, { ccFirst, ccSeen: Number(ccSeen), wbFirst, wbSeen: Number(wbSeen), firstOrd: Number(firstOrd) });
  }
  const { lines } = mergeSources(cc, wb, Number.POSITIVE_INFINITY, sm);
  const fam = String(rows[0][0]);
  const loc = locators(ccById);
  if (stats.size === 1 && lines.length === 1) {
    const [id, s] = [...stats][0];
    return [{ line: lines[0], id, ...s, loc: loc(lines[0], id) }];
  }
  const out: OutRow[] = [];
  const survivors = new Set<string>();
  for (const line of lines) {
    let id = pageIdentity(line.url);
    if (!stats.has(id)) {
      // The parts' identity column and today's pageIdentity disagree: rows written by another version.
      drift.n++;
      id = [...stats.keys()].find((k) => !survivors.has(k)) ?? id;
    }
    survivors.add(id);
    const s = stats.get(id) ?? { ccFirst: null, ccSeen: 0, wbFirst: null, wbSeen: 0, firstOrd: Number.MAX_SAFE_INTEGER };
    out.push({ line, id, ...s, loc: loc(line, id) });
  }
  // A variant that folded went into its bare file: its captures count there.
  const bare = out.find((o) => o.id === fam);
  if (bare) {
    for (const [id, s] of stats) {
      if (survivors.has(id)) continue;
      bare.ccSeen += s.ccSeen;
      bare.wbSeen += s.wbSeen;
      if (s.ccFirst && (!bare.ccFirst || s.ccFirst < bare.ccFirst)) bare.ccFirst = s.ccFirst;
      if (s.wbFirst && (!bare.wbFirst || s.wbFirst < bare.wbFirst)) bare.wbFirst = s.wbFirst;
    }
  }
  return out;
}

const OUT_COLS = `id VARCHAR, url VARCHAR, cc VARCHAR, crawl VARCHAR, cc_first VARCHAR, cc_seen INTEGER,
  wb VARCHAR, wb_first VARCHAR, wb_seen INTEGER, wb_at VARCHAR, wb_url VARCHAR, wb_mime VARCHAR, wb_len BIGINT,
  in_sm BOOLEAN, sm_lastmod VARCHAR, v INTEGER, mime VARCHAR, len BIGINT, dg VARCHAR, cls VARCHAR, cls_guess BOOLEAN, cc_file VARCHAR, cc_offset BIGINT, cc_length BIGINT,
  first_ord BIGINT, line VARCHAR`;

/**
 * The reduction streams on one connection while the fold appends on another: DuckDB refuses an append
 * on a connection with an open result (it held at test sizes, where the result was already read, and
 * failed at fda.gov's).
 */
export async function foldPartition(c: DuckDBConnection, w: DuckDBConnection, stageGlob: string, p: Partition, outFile: string, drift: { n: number }): Promise<number> {
  await w.run(`DROP TABLE IF EXISTS outp`);
  await w.run(`CREATE TABLE outp (${OUT_COLS})`);
  const app = await w.createAppender("outp");
  let fam: string | null = null;
  let buf: unknown[][] = [];
  let n = 0;
  const res = await c.stream(reduceSql(stageGlob, p));
  try {
  const v = (x: string | null | undefined) => (x === null || x === undefined ? app.appendNull() : app.appendVarchar(x));
  const i = (x: number | null | undefined) => (x === null || x === undefined ? app.appendNull() : app.appendInteger(x));
  const b = (x: number | null | undefined) => (x === null || x === undefined ? app.appendNull() : app.appendBigInt(BigInt(x)));
  const emit = () => {
    for (const o of foldFamily(buf, drift)) {
      const l = o.line;
      const cls = contentClass(l.mime, l.url);
      v(o.id); v(l.url); v(l.cc); v(l.crawl); v(o.ccFirst); i(o.ccSeen);
      v(l.wb); v(o.wbFirst); i(o.wbSeen); v(l.wbAt); v(l.wbUrl); v(l.wbMime); b(l.wbLen);
      app.appendBoolean(l.sm !== null && l.sm !== undefined); v(typeof l.sm === "string" ? l.sm : null);
      i(l.v ?? 0); v(l.mime); b(l.len); v(l.dg); v(cls.cls); app.appendBoolean(cls.guessed);
      v(o.loc?.file); b(o.loc?.offset); b(o.loc?.length);
      b(o.firstOrd); v(JSON.stringify(l));
      app.endRow();
      n++;
    }
  };
  for (;;) {
    const chunk = await res.fetchChunk();
    if (!chunk || chunk.rowCount === 0) break;
    for (const row of chunk.getRows()) {
      const f = String(row[0]);
      if (fam !== null && f !== fam) {
        emit();
        buf = [];
      }
      fam = f;
      buf.push(row as unknown[]);
    }
  }
  if (buf.length) emit();
  } finally {
    // An open result or appender would refuse every later query, the retry after a split included.
    try {
      res.closeSync();
    } catch {
      // closed
    }
    try {
      app.flushSync();
      app.closeSync();
    } catch {
      // closed
    }
  }
  await w.run(`COPY (SELECT * FROM outp ORDER BY id) TO ${lit(outFile)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${ROW_GROUP})`);
  await w.run(`DROP TABLE outp`);
  return n;
}

type Folder = { fold(p: Partition, file: string): Promise<Piece>; close(): Promise<unknown> };

/** Heap a folding thread may use, in MB: a family is held whole while it is folded. */
const FOLDER_HEAP_MB = 4_096;

/** `n` threads that each fold one partition at a time (foldWorker.ts). One that dies, of memory say, is replaced at its next partition. */
function folderPool(n: number, o: { stageGlob: string; memoryGb: number; threads: number; spill: string }): Folder[] {
  return Array.from({ length: n }, (_, k): Folder => {
    const spill = join(o.spill, `f${k}`);
    mkdirSync(spill, { recursive: true });
    let w: Worker | null = null;
    type Said = { ready?: true; rows?: number; drift?: number; error?: string };
    const answer = (from: Worker) =>
      new Promise<Said>((resolve, reject) => {
        // Only these three come off: a Worker's own listeners must stay, or its messages stop.
        const off = () => void (from.off("message", said), from.off("error", broke), from.off("exit", left));
        const dead = (e: Error) => {
          off();
          w = null;
          from.on("error", () => {});
          reject(e);
        };
        const said = (m: Said) => (off(), resolve(m));
        const broke = (e: Error) => dead(e);
        const left = (code: number) => dead(new Error(`a folding thread ended with ${code}`));
        from.on("message", said);
        from.on("error", broke);
        from.on("exit", left);
      });
    return {
      async fold(p, file) {
        if (!w) {
          w = new Worker(new URL("./foldWorker.js", import.meta.url), {
            workerData: { ...o, spill, memoryGb: Math.max(1, Math.floor(o.memoryGb / n)), threads: Math.max(1, Math.floor(o.threads / n)) },
            resourceLimits: { maxOldGenerationSizeMb: FOLDER_HEAP_MB },
          });
          await answer(w);
        }
        const got = answer(w);
        w.postMessage({ p, file });
        const m = await got;
        if (m.error !== undefined) throw new Error(m.error);
        return { rows: m.rows!, drift: m.drift! };
      },
      close: async () => w?.terminate(),
    };
  });
}

// ---------------------------------------------------------------- 5. write

/** The columns of files/*.parquet, in order, each with its one sentence (index.json carries them). */
export const SCHEMA: { name: string; type: string; about: string }[] = [
  { name: "id", type: "VARCHAR", about: "googlong's identity of the file (pageIdentity: host without www., path, sorted query); the files are sorted by it." },
  { name: "url", type: "VARCHAR", about: "a real address of the file: the newest listing's host variant, on https when any source listed https." },
  { name: "host", type: "VARCHAR", about: "the identity's host." },
  { name: "path1", type: "VARCHAR", about: "the first directory of the path, empty for a file at the root." },
  { name: "path2", type: "VARCHAR", about: "the second directory of the path, empty when there is none." },
  { name: "month", type: "VARCHAR", about: "the newest month any archive captured it (YYYY-MM), else the sitemap's lastmod, else empty." },
  { name: "year", type: "VARCHAR", about: "the first four characters of month." },
  { name: "cls", type: "VARCHAR", about: "content class (contentClass): page, document, text, data, feed, image, audio, video, code, font, archive, binary or unknown." },
  { name: "cls_guess", type: "BOOLEAN", about: "true when the class was guessed from the address because no source gave a type (a file only a sitemap names)." },
  { name: "mime", type: "VARCHAR", about: "the best-known type: the first that names one of the replay capture's, Wayback's newest, Common Crawl's newest." },
  { name: "len", type: "BIGINT", about: "record length in bytes: the replay capture's, else Wayback's newest, else Common Crawl's newest; null when none gave one." },
  { name: "dg", type: "VARCHAR", about: "payload digest (base-32 SHA-1) from the same precedence as len." },
  { name: "src", type: "UTINYINT", about: "which sources list it, as bits: 1 Common Crawl, 2 Wayback, 4 the site's sitemap." },
  { name: "cc", type: "VARCHAR", about: "Common Crawl: the newest month it was captured (YYYY-MM), null when Common Crawl does not list it." },
  { name: "crawl", type: "VARCHAR", about: "Common Crawl: the crawl that newest capture is from." },
  { name: "cc_first", type: "VARCHAR", about: "Common Crawl: the oldest month among the capture rows the listing read for it and its folded variants." },
  { name: "cc_seen", type: "INTEGER", about: "Common Crawl: how many capture rows the listing read for it and its folded variants (every 2xx capture in every crawl it walked, so one file can count several times in one crawl)." },
  { name: "cc_file", type: "VARCHAR", about: "Common Crawl: the WARC file holding the newest capture (the one cc and crawl name), the file's own before a folded variant's and a 200 before another 2xx; null for a listing's rows written before 2026-11-25 (S6), which did not keep it." },
  { name: "cc_offset", type: "BIGINT", about: "Common Crawl: that capture's record offset in cc_file; null as cc_file is." },
  { name: "cc_length", type: "BIGINT", about: "Common Crawl: that capture's record length in bytes (with cc_file and cc_offset, the range a clone reads); null as cc_file is." },
  { name: "wb", type: "VARCHAR", about: "Wayback Machine: the newest month of the rows its collapsed index returned, null when Wayback does not list it." },
  { name: "wb_first", type: "VARCHAR", about: "Wayback Machine: the oldest such month." },
  { name: "wb_seen", type: "INTEGER", about: "Wayback Machine: how many index rows the listing kept for it and its folded variants." },
  { name: "wb_at", type: "VARCHAR", about: "the Wayback capture replay fetches: its 14-digit timestamp (web.archive.org/web/{wb_at}id_/{wb_url})." },
  { name: "wb_url", type: "VARCHAR", about: "that capture's original URL as captured, credentials redacted." },
  { name: "wb_mime", type: "VARCHAR", about: "that capture's type as the Archive gave it (unk included)." },
  { name: "wb_len", type: "BIGINT", about: "that capture's record length." },
  { name: "in_sm", type: "BOOLEAN", about: "true when the site's own sitemap lists it." },
  { name: "sm_lastmod", type: "VARCHAR", about: "the sitemap's newest lastmod month, null when it gives none." },
  { name: "v", type: "INTEGER", about: "query variants folded into this file because the archives give them the same digest (or give none)." },
];

const FILE_SELECT = `id, url,
  split_part(id, '/', 1) AS host,
  CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 2 THEN string_split(split_part(id, '?', 1), '/')[2] ELSE '' END AS path1,
  CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 3 THEN string_split(split_part(id, '?', 1), '/')[3] ELSE '' END AS path2,
  COALESCE(GREATEST(cc, wb), cc, wb, sm_lastmod, '') AS month,
  substr(COALESCE(GREATEST(cc, wb), cc, wb, sm_lastmod, ''), 1, 4) AS year,
  cls, cls_guess, mime, len, dg,
  ((CASE WHEN cc IS NOT NULL THEN 1 ELSE 0 END) + (CASE WHEN wb IS NOT NULL THEN 2 ELSE 0 END) + (CASE WHEN in_sm THEN 4 ELSE 0 END))::UTINYINT AS src,
  cc, crawl, cc_first, cc_seen, cc_file, cc_offset, cc_length, wb, wb_first, wb_seen, wb_at, wb_url, wb_mime, wb_len, in_sm, sm_lastmod, v`;

/** The identity and fold rules, as index.json states them. */
export const RULES = {
  identity: "pageIdentity: the canonical URL (tracking and credential parameters dropped) without scheme, host lower-cased with one leading www. dropped, ports 80 and 443 dropped, query parameters sorted.",
  fold: "A ?query variant folds into its bare identity when the bare one is listed and one of the variant's digests (Wayback capture, Wayback newest, Common Crawl newest) is one of the bare file's; a variant with no digest at all folds as before; any other stays its own file.",
  ties: "Within an identity the first row read wins every tie: Common Crawl's parts, then Wayback's, then the sitemap's, each in part and line order.",
  precedence: "Type: the first that names a type of the replay capture's, Wayback's newest, Common Crawl's newest. Length and digest: the replay capture's, else Wayback's newest, else Common Crawl's newest, a missing one from the other.",
};

export async function runMerge(store: MergeStore, o: MergeOpts): Promise<MergeResult> {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const log = o.log ?? (() => {});
  const cap = o.cap ?? Number.POSITIVE_INFINITY;
  const work = o.workDir ?? join(tmpdir(), `corpus-merge-${randomUUID()}`);
  const stageDir = join(work, "stage");
  const partDir = join(work, "parts");
  const outDir = join(work, "out");
  const spill = join(work, "spill");
  for (const d of [stageDir, partDir, outDir, spill]) mkdirSync(d, { recursive: true });
  const out = o.output.replace(/\/+$/, "") + "/";
  const t: Record<string, number> = {};
  let peakTemp = 0;
  const poll = setInterval(() => {
    peakTemp = Math.max(peakTemp, dirBytes(work));
  }, 250);
  const lap = (k: string, t0: number) => (t[k] = +((Date.now() - t0) / 1000).toFixed(2));
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const w = await db.connect();
  try {
    await c.run(`PRAGMA memory_limit='${o.memoryGb ?? 8}GB'`);
    await c.run(`PRAGMA threads=${o.threads ?? 4}`);
    await c.run(`PRAGMA temp_directory=${lit(spill)}`);
    await c.run(`PRAGMA preserve_insertion_order=true`);

    let t0 = Date.now();
    const names = (await Promise.all(KINDS.map((k) => partNames(store, o.input, k)))).flat();
    const code = ["./merge.js", "../vendor/merge-sources.js"].map((f) => readFileSync(new URL(f, import.meta.url)));
    const key = createHash("sha1").update(Buffer.concat([...code, Buffer.from(names.join("\n"))])).digest("hex");
    const keeping = keeper(store, o.keep ?? null, key);
    const budget = o.budgetRows ?? Number.POSITIVE_INFINITY;
    const stageGlob = join(stageDir, "*.parquet");
    const before = await keeping.plan();
    let st: Staged;
    let chunks: string[];
    let parts: Partition[];
    if (before) {
      ({ staged: st, chunks, partitions: parts } = before);
      await keeping.fetchStage(chunks, stageDir);
      lap("stage", t0);
      log("carried on", { rows: st.rows, partitions: parts.length });
    } else {
      // A database of its own, closed after: what staging held (6 GB at fda.gov's size) is given back before the folders ask for theirs.
      const own = await DuckDBInstance.create(":memory:");
      const sc = await own.connect();
      try {
        await sc.run(`PRAGMA memory_limit='${Math.min(4, o.memoryGb ?? 8)}GB'`);
        await sc.run(`PRAGMA threads=${o.threads ?? 4}`);
        await sc.run(`PRAGMA temp_directory=${lit(spill)}`);
        await sc.run(`PRAGMA preserve_insertion_order=true`);
        st = await stage(sc, store, o.input, stageDir);
      } finally {
        sc.closeSync();
        own.closeSync();
      }
      chunks = readdirSync(stageDir).sort();
      lap("stage", t0);
    }
    const stagedBytes = dirBytes(stageDir);
    log("staged", { rows: st.rows, parts: st.parts, stagedBytes });

    t0 = Date.now();
    if (!before) {
      parts = st.rows === 0 ? [] : st.rows <= budget ? [{ lo: "", hi: "\u{10FFFF}", rows: st.rows }] : await plan(c, stageGlob, budget);
      await keeping.saveStage(stageDir, st, chunks, parts);
    }
    lap("plan", t0);
    log("planned", { partitions: parts!.length, budget: Number.isFinite(budget) ? budget : null });

    // The partitions in identity order. One is folded where a folder is free; a split puts its halves in its place.
    t0 = Date.now();
    type Slot = { p: Partition; file: string; got: Piece | null; busy: boolean };
    let made = 0;
    const slot = (p: Partition): Slot => ({ p, file: join(partDir, `${String(made++).padStart(5, "0")}.parquet`), got: null, busy: false });
    let slots = parts!.map(slot);
    let splits = 0;
    let carried = 0;
    /** Never the end state: the range is cut in pieces of at most `rows`, folded in order in its place. */
    const cutNow = async (s: Slot, rows: number): Promise<boolean> => {
      const pieces = await plan(c, stageGlob, Math.max(1, Math.floor(rows)), s.p);
      if (pieces.length < 2) return false;
      slots = slots.flatMap((x) => (x === s ? pieces.map(slot) : [x]));
      await keeping.savePlan(st, chunks, slots.map((x) => x.p));
      return true;
    };
    // One at a time: two folders may ask at once, and `c` is one connection.
    let cutting: Promise<unknown> = Promise.resolve();
    const cut = (s: Slot, rows: number): Promise<boolean> => {
      const p = cutting.then(() => cutNow(s, rows));
      cutting = p.catch(() => {});
      return p;
    };
    if (before) {
      for (const s of slots) if ((s.got = await keeping.piece(s.p, s.file))) carried++;
      // A retry's smaller budget, for what is left.
      for (const s of slots.filter((x) => !x.got && x.p.rows > budget)) await cut(s, budget);
    }
    const here: Folder = {
      async fold(p, file) {
        const drift = { n: 0 };
        try {
          return { rows: await foldPartition(c, w, stageGlob, p, file, drift), drift: drift.n };
        } catch (e) {
          await w.run(`DROP TABLE IF EXISTS outp`).catch(() => {});
          throw e;
        }
      },
      close: async () => {},
    };
    const left = slots.filter((s) => !s.got).length;
    const many = Math.min(o.folders ?? 1, left);
    const free = many > 1 ? folderPool(many, { stageGlob, memoryGb: o.memoryGb ?? 8, threads: o.threads ?? 4, spill }) : [here];
    const all = [...free];
    const running = new Set<Promise<void>>();
    let failed: unknown = null;
    const foldSlot = async (s: Slot, f: Folder) => {
      try {
        if (o.injectOom?.(s.p)) throw new Error("Out of Memory Error: could not allocate block (injected by a test)");
        const got = await f.fold(s.p, s.file);
        await keeping.savePiece(s.p, s.file, got);
        s.got = got;
      } catch (e) {
        if (!isOom(e)) throw e;
        if (!(await cut(s, s.p.rows / 2))) throw new Error(`out of memory on one block of ${s.p.rows} rows (${s.p.lo} … ${s.p.hi}), which cannot be split without splitting a family: ${e instanceof Error ? e.message : e}`);
        splits++;
        log("split", { lo: s.p.lo, hi: s.p.hi, rows: s.p.rows });
      }
    };
    try {
      while (slots.some((s) => !s.got)) {
        const s = slots.find((x) => !x.got && !x.busy);
        const late = o.until !== undefined && Date.now() > o.until;
        if (s && free.length && failed === null && !late) {
          const f = free.shift()!;
          s.busy = true;
          const p: Promise<void> = foldSlot(s, f)
            .catch((e) => void (failed ??= e))
            .finally(() => (running.delete(p), free.push(f), (s.busy = false)));
          running.add(p);
          continue;
        }
        if (!running.size) throw failed ?? new Error(`out of time with ${slots.filter((x) => x.got).length} of ${slots.length} partitions folded${o.keep ? "; they are kept, and the next attempt carries on from them" : ""}`);
        await Promise.race(running);
      }
    } finally {
      await Promise.allSettled(running);
      await Promise.all(all.map((f) => f.close()));
    }
    const done = slots.map((s) => ({ p: s.p, file: s.file, rows: s.got!.rows }));
    const drift = { n: slots.reduce((a, s) => a + s.got!.drift, 0) };
    lap("fold", t0);

    // The cap, as mergeSources applies it: Common Crawl's first, then Wayback's, then the sitemap's,
    // in the order each file was first read. Past it, each partition is rewritten without the dropped.
    t0 = Date.now();
    const total = done.reduce((a, d) => a + d.rows, 0);
    const capped = total > cap;
    if (capped) {
      const all = `read_parquet([${done.map((d) => lit(d.file)).join(", ")}])`;
      await c.run(`CREATE TABLE dropped AS SELECT id FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY (CASE WHEN cc IS NOT NULL THEN 0 WHEN wb IS NOT NULL THEN 1 ELSE 2 END), first_ord) rn FROM ${all}) WHERE rn > ${cap}`);
      for (const d of done) {
        const kept = d.file.replace(/\.parquet$/, ".kept.parquet");
        await c.run(`COPY (SELECT * FROM read_parquet(${lit(d.file)}) WHERE id NOT IN (SELECT id FROM dropped) ORDER BY id) TO ${lit(kept)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${ROW_GROUP})`);
        rmSync(d.file);
        d.file = kept;
        d.rows = Number((await c.runAndReadAll(`SELECT COUNT(*) FROM read_parquet(${lit(kept)})`)).getRows()[0][0]);
      }
    }
    const live = done.filter((d) => d.rows > 0);
    const lines = live.length ? `read_parquet([${live.map((d) => lit(d.file)).join(", ")}])` : "";

    // files/NNNNN.parquet: partitions are identity ranges in order, each sorted by identity, so the
    // global order is (partition, row) and a file is a slice of it, taken as row ranges of the
    // partition files with no global sort.
    const kept = live.reduce((a, d) => a + d.rows, 0);
    const offsets: number[] = [];
    live.reduce((a, d) => (offsets.push(a), a + d.rows), 0);
    const files: MergeResult["files"] = [];
    mkdirSync(join(outDir, "files"), { recursive: true });
    for (let k = 0; k * FILE_ROWS < kept; k++) {
      const lo = k * FILE_ROWS;
      const hi = Math.min(kept, lo + FILE_ROWS);
      const pieces = live
        .map((d, j) => ({ d, j, a: Math.max(lo, offsets[j]) - offsets[j], b: Math.min(hi, offsets[j] + d.rows) - offsets[j] }))
        .filter((x) => x.b > x.a)
        .map((x) => `SELECT ${x.j} AS pj, file_row_number AS fr, ${FILE_SELECT} FROM read_parquet(${lit(x.d.file)}, file_row_number = true) WHERE file_row_number >= ${x.a} AND file_row_number < ${x.b}`);
      const name = `files/${String(k).padStart(5, "0")}.parquet`;
      const local = join(outDir, name);
      await c.run(`COPY (SELECT * EXCLUDE (pj, fr) FROM (${pieces.join(" UNION ALL ")}) ORDER BY pj, fr)
        TO ${lit(local)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE ${ROW_GROUP})`);
      const m = (await c.runAndReadAll(`SELECT MIN(id), MAX(id), COUNT(*) FROM read_parquet(${lit(local)})`)).getRows()[0];
      files.push({ name, first: String(m[0]), last: String(m[1]), rows: Number(m[2]), bytes: statSync(local).size });
    }
    lap("files", t0);

    // The counts mergeSources returns, over the lines it would keep.
    t0 = Date.now();
    const bs = (await c.runAndReadAll(`SELECT
        COUNT(*) FILTER (WHERE cc IS NOT NULL AND wb IS NULL) cc_, COUNT(*) FILTER (WHERE cc IS NULL AND wb IS NOT NULL) wayback,
        COUNT(*) FILTER (WHERE cc IS NOT NULL AND wb IS NOT NULL) both_, COUNT(*) FILTER (WHERE cc IS NULL AND wb IS NULL) sitemapOnly,
        COUNT(cc) inCc, COUNT(wb) inWayback, COUNT(*) FILTER (WHERE in_sm) inSitemap, COUNT(*) distinct_, COUNT(*) FILTER (WHERE cls = 'page') pages,
        COALESCE(SUM(v), 0) variants, COUNT(wb_at) replay
      FROM ${lines || "(SELECT NULL cc, NULL wb, NULL in_sm, NULL cls, 0 v, NULL wb_at WHERE FALSE)"}`)).getRows()[0].map(Number);
    const bySource: BySource = { cc: bs[0], wayback: bs[1], both: bs[2], sitemapOnly: bs[3], inCc: bs[4], inWayback: bs[5], inSitemap: bs[6], distinct: bs[7], pages: bs[8] };

    // urls.jsonl.gz, byte for byte as writeArchive writes it (sorted by url as mergeSources sorts).
    let urlsJsonl = false;
    if (kept <= URLS_JSONL_MAX && kept > 0) {
      const rows = (await c.runAndReadAll(`SELECT url, line FROM ${lines}`)).getRows().map((r) => [String(r[0]), String(r[1])] as const);
      rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      writeFileSync(join(outDir, "urls.jsonl.gz"), gzipSync(Buffer.from(rows.length ? `${rows.map((r) => r[1]).join("\n")}\n` : "", "utf8")));
      urlsJsonl = true;
    }
    lap("counts", t0);

    // The cubes, from the files alone (cube.ts), so a clone can rebuild them without re-merging.
    t0 = Date.now();
    const { buildCubes } = await import("./cube.js");
    const cubes = await buildCubes(c, w, files.map((f) => join(outDir, f.name)), outDir);
    lap("cube", t0);

    // index.json, last: the artifact is whole when it exists and names its files.
    const index = {
      artifact: ARTIFACT_VERSION,
      domain: o.domain,
      runId: o.runId,
      rows: kept,
      files,
      // Each cube, its cut, and what that lets a reader answer without the files (facets.ts `prepare`).
      cubes: cubes.map((x) => ({ ...x, answers: `URL levels to ${x.cut.path} on a hoisted host and ${x.cut.path + 1} on others; time to the ${x.cut.time === 1 ? "year" : "month"}; every other facet and measure; not "urls"` })),
      // The rows the cubes are made of: domainMap.ts joinPages over each file's line, no clone joined.
      mapRows: { joinPages: createHash("sha1").update(readFileSync(new URL("../vendor/map-rows.js", import.meta.url))).digest("hex"), clone: null },
      urls: urlsJsonl ? "urls.jsonl.gz" : null,
      sortedBy: "id",
      fileRows: FILE_ROWS,
      rowGroup: ROW_GROUP,
      schema: SCHEMA,
      counts: { bySource, capped, cap: Number.isFinite(cap) ? cap : null, variants: bs[9], waybackReplay: bs[10] },
      provenance: {
        crawls: st.crawls,
        parts: st.parts,
        stagedRows: st.rows,
        cdxQuery: (await import("../vendor/wayback-query.js")).waybackQuery(o.domain, null),
        code: o.codeVersion ?? "local",
        rules: RULES,
        rulesSource: createHash("sha1").update(readFileSync(new URL("../vendor/merge-sources.js", import.meta.url))).digest("hex"),
        identityDrift: drift.n,
      },
    };
    writeFileSync(join(outDir, "index.json"), JSON.stringify(index, null, 2) + "\n");

    // Upload, index.json last; then remove what an earlier attempt left under this prefix that this
    // one did not write (files beyond the new count, a urls.jsonl.gz no longer due). Nothing outside
    // the artifact's own names is touched.
    t0 = Date.now();
    const written = [...files.map((f) => f.name), ...cubes.map((x) => x.name), ...(urlsJsonl ? ["urls.jsonl.gz"] : [])];
    for (const name of written) await store.upload(join(outDir, name), out + name, name.endsWith(".gz") ? "application/gzip" : "application/vnd.apache.parquet");
    const mine = /^(files\/\d{5}\.parquet|cube(-[a-z]+)?\.parquet|urls\.jsonl\.gz|index\.json)$/;
    for (const name of await store.list(out)) {
      const rel = name.slice(out.length);
      if (mine.test(rel) && rel !== "index.json" && !written.includes(rel)) await store.remove(name);
    }
    await store.upload(join(outDir, "index.json"), out + "index.json", "application/json");
    await keeping.clear();
    lap("upload", t0);

    return {
      files, rows: kept, bySource, capped, variants: bs[9], waybackReplay: bs[10], partitions: done.length, splits, carried,
      stagedRows: st.rows, stagedBytes, identityDrift: drift.n, urlsJsonl, seconds: t, peakTempBytes: Math.max(peakTemp, dirBytes(work)),
    };
  } finally {
    clearInterval(poll);
    for (const x of [w, c]) {
      try {
        x.closeSync();
      } catch {
        // closed
      }
    }
    rmSync(work, { recursive: true, force: true });
  }
}

export const _internal = { foldFamily, reduceSql, plan, STAT_COLS };
