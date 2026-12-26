/**
 * A version's tree by directory for a listing too large to sort in memory (PLAN, "The tree by
 * directory"). The same entries, the same fold and the same builder as text/treeBuild.ts; only the
 * sort differs: every listed line and every row of the version goes into a DuckDB table with its
 * tree key, DuckDB sorts it (spilling to the work directory), and the sorted stream is folded an
 * address at a time into the builder. Memory is DuckDB's limit and the builder's open directories.
 *
 * The listing is read from its files (`files/*.parquet`, as the cube join reads them), turned back
 * into the lines they were written from (`lineOfFile`), so a large listing's tree and a small one's
 * are made of the same entries: test/treeFeed.test.mjs holds the two builds byte for byte.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { MergeStore } from "./store.js";
import { LINE_COLUMNS, lineOfFile, type FileRow } from "../facets/rows.js";
import { isParts, readChunk, readManifest, readMeta, type HeldRow, type Reader, type Writer } from "../vendor/corpusLayout.js";
import { segsOf, type TreeEntry, type TreeIndex } from "../text/tree.js";
import { treeBuilder } from "../text/treeWrite.js";
import { entryOfLine, entryOfRow, fold, type Row } from "../text/treeBuild.js";

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** The tree key as the table holds it: U+0001 between segments (a text column keeps no U+0000); the order is the same. */
const dbKey = (key: string) => segsOf(key).join("\u0001");

export interface FeedResult {
  index: TreeIndex;
  listed: number;
  rows: number;
  seconds: Record<string, number>;
}

/**
 * Builds the tree of `version` over the listing at `corpora/{domain}/archive/{listing}/` and writes
 * it through `out`. `store` reads the listing; `corpus` reads the version.
 */
export async function feedTree(o: {
  store: MergeStore;
  corpus: Reader;
  out: Writer;
  domain: string;
  listing: string;
  version: number;
  workDir?: string;
  memoryGb?: number;
  threads?: number;
  now?: Date;
}): Promise<FeedResult> {
  const dir = `corpora/${o.domain}/archive/${o.listing}/`;
  const work = o.workDir ?? join(tmpdir(), `tree-feed-${randomUUID()}`);
  const t: Record<string, number> = {};
  const lap = (k: string, t0: number) => (t[k] = +((Date.now() - t0) / 1000).toFixed(2));
  mkdirSync(join(work, "files"), { recursive: true });
  mkdirSync(join(work, "spill"), { recursive: true });
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const w = await db.connect();
  try {
    await c.run(`SET temp_directory = ${lit(join(work, "spill"))}`);
    await c.run(`SET memory_limit = '${o.memoryGb ?? 2}GB'`);
    await c.run(`SET threads = ${o.threads ?? 2}`);
    await c.run(`CREATE TABLE ent (sk VARCHAR, key VARCHAR, src UTINYINT, seq BIGINT, j VARCHAR)`);
    let seq = 0;
    const put = async (entries: (TreeEntry | null)[], src: 0 | 1): Promise<number> => {
      const app = await w.createAppender("ent");
      let n = 0;
      for (const e of entries) {
        if (!e) continue;
        app.appendVarchar(dbKey(e.key));
        app.appendVarchar(e.key);
        app.appendUTinyInt(src);
        app.appendBigInt(BigInt(seq++));
        app.appendVarchar(JSON.stringify(e));
        app.endRow();
        n++;
      }
      app.closeSync();
      return n;
    };

    let t0 = Date.now();
    await o.store.download(`${dir}index.json`, join(work, "index.json"));
    const index = JSON.parse(readFileSync(join(work, "index.json"), "utf8")) as { files: { name: string }[]; rows?: number };
    let listed = 0;
    for (const f of index.files) {
      const p = join(work, "files", f.name.split("/").pop()!);
      await o.store.download(`${dir}${f.name}`, p);
      const res = await c.stream(`SELECT ${LINE_COLUMNS.join(", ")} FROM read_parquet(${lit(p)})`);
      for (;;) {
        const chunk = await res.fetchChunk();
        if (!chunk || chunk.rowCount === 0) break;
        const files = chunk.getRows().map((r) => Object.fromEntries(LINE_COLUMNS.map((k, i) => [k, r[i]])) as FileRow);
        listed += files.length;
        await put(files.map((x) => entryOfLine(lineOfFile(x))), 0);
      }
      rmSync(p, { force: true });
    }
    lap("listing", t0);

    t0 = Date.now();
    const meta = await readMeta(o.corpus, o.domain, o.version);
    if (!meta) throw new Error(`${o.domain} has no readable version ${o.version}`);
    let rows = 0;
    if (isParts(meta)) {
      for (const ch of meta.chunks) rows += await put((await readChunk<HeldRow>(o.corpus, ch)).map((x) => entryOfRow(x as Row)), 1);
    } else rows += await put((await readManifest(o.corpus, o.domain, o.version)).rows.map((x) => entryOfRow(x as Row)), 1);
    lap("manifest", t0);

    t0 = Date.now();
    const builtAt = (o.now ?? new Date()).toISOString();
    const b = treeBuilder(o.out, o.domain, o.version, `corpora/${o.domain}/tree/v${o.version}-${builtAt.replace(/\D/g, "").slice(0, 14)}`);
    // Listed lines before the version's rows, and each in the order it was read: the fold's contract.
    const res = await c.stream(`SELECT j FROM ent ORDER BY sk, key, src, seq`);
    let cur: TreeEntry | null = null;
    for (;;) {
      const chunk = await res.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      for (const r of chunk.getRows()) {
        const e = JSON.parse(String(r[0])) as TreeEntry;
        if (cur && cur.key === e.key) fold(cur, e);
        else {
          if (cur) await b.add(cur);
          cur = e;
        }
      }
    }
    if (cur) await b.add(cur);
    const m = await o.store.size(`${dir}meta.json`);
    let listedAt: string | null = null;
    if (m !== null) {
      await o.store.download(`${dir}meta.json`, join(work, "meta.json"));
      const lm = JSON.parse(readFileSync(join(work, "meta.json"), "utf8")) as { listedAt?: string; finishedAt?: string; at?: string };
      listedAt = lm.listedAt ?? lm.finishedAt ?? lm.at ?? null;
    }
    const ix = await b.finish({ builtAt, listing: { runId: o.listing, listedAt, rows: listed } });
    lap("tree", t0);
    return { index: ix, listed, rows, seconds: t };
  } finally {
    c.closeSync();
    w.closeSync();
    if (!o.workDir) rmSync(work, { recursive: true, force: true });
  }
}
