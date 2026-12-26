/**
 * The clone joined into a large listing's cubes (PLAN, "Step 4c"), after a publish, without
 * re-merging: the map of a listing too large for its URL list can then draw CLONED, LENGTH and
 * tokens, as the small map does.
 *
 * **The same join as the small map's.** The small map is `joinPages(lines, manifest)`, the manifest in
 * publish order (`readManifest`). `joinPages` gives each document a page: its own identity when the
 * listing holds it; else, for a query variant, its bare page when the listing holds that, or when an
 * earlier document created it; else a page of its own, cloned and not listed. Two documents of one
 * page keep the newer month's, the earlier among equals. Here that decision is made for every
 * document at once, in DuckDB (`target`, `listed`, the winner by month then publish order), so each
 * chunk of files is handed only its own pages' winning documents, and `joinPages` itself makes the
 * rows: one document a page, which it joins exactly as it would have.
 *
 * **Bounded memory.** The manifest is read a chunk at a time into a DuckDB table (spilling to the
 * work directory), never whole in memory; the files stream as the merge's cube build streams them.
 *
 * **Written beside, switched last.** The joined cubes are written under the version's own names
 * (`cube-c{N}.parquet`, `cube-time-c{N}.parquet`), then index.json names them and records the version
 * (`mapRows.clone`). A reader that opened the previous cubes keeps reading them; they are removed one
 * join later. A join older than the one index.json already records is dropped.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { MergeStore } from "./store.js";
import { buildCubes, CUBES, type CloneSource, type CubeEntry, type ManifestRow } from "./cube.js";
import { joinPages } from "../vendor/map-rows.js";
import { readChunk, readLines, readMeta, versionBase, type Chunk, type Reader } from "../vendor/corpusLayout.js";
import { bareIdentity, canonicalUrl, pageIdentity } from "../vendor/pageIdentity.js";
import { pathOfUrl } from "../vendor/scope.js";
import type { ManifestLine } from "../vendor/clone-parts.js";

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
/** Pages not listed, handed to `joinPages` this many at a time. */
const UNLISTED_BATCH = 10_000;

/**
 * What index.json says of a joined clone: its version, and where its documents are for a
 * drill-down (`files`): one sidecar a file of files/ (`{files}{basename}`: the winning document of
 * each page that file lists, by identity) and `{files}unlisted.parquet` (the pages no file lists, in
 * the order joinPages creates them).
 */
export interface CloneIndex {
  version: number;
  builtAt: string | null;
  joinedAt: string;
  files: string;
}

export interface JoinIndex {
  files: { name: string; first: string; last: string }[];
  cubes?: (CubeEntry & { answers?: string })[];
  mapRows?: { joinPages: string; clone: CloneIndex | null };
  artifact: number;
}

/** A version's documents into `man`, a chunk at a time: identity, bare identity, publish order, and what joinPages reads. */
export async function loadManifest(c: DuckDBConnection, r: Reader, domain: string, version: number): Promise<{ rows: number; builtAt: string | null }> {
  await c.run(`CREATE OR REPLACE TABLE man (key VARCHAR, bare VARCHAR, seq BIGINT, url VARCHAR, cap VARCHAR, words BIGINT, tokens BIGINT, src VARCHAR)`);
  const meta = await readMeta(r, domain, version);
  let n = 0;
  const add = async (rows: (ManifestLine & { seq?: number })[], seqFrom: number) => {
    const app = await c.createAppender("man");
    rows.forEach((x, i) => {
      // As joinPages reads a document: its canonical URL's identity, and none when it has no path.
      const u = canonicalUrl(x.url);
      if (pathOfUrl(u) === null) return;
      const key = pageIdentity(u);
      app.appendVarchar(key);
      if (key.includes("?")) app.appendVarchar(bareIdentity(key));
      else app.appendNull();
      app.appendBigInt(BigInt(typeof x.seq === "number" ? x.seq : seqFrom + i));
      app.appendVarchar(x.url);
      app.appendVarchar(x.capturedAt);
      app.appendBigInt(BigInt(x.words));
      if (typeof x.tokensEst === "number") app.appendBigInt(BigInt(x.tokensEst));
      else app.appendNull();
      if (x.source) app.appendVarchar(x.source);
      else app.appendNull();
      app.endRow();
      n++;
    });
    app.closeSync();
  };
  if (meta && (meta.layout === 2 || meta.layout === 3)) {
    for (const ch of meta.chunks as Chunk[]) await add(await readChunk<ManifestLine & { seq: number }>(r, ch), 0);
  } else {
    const lines = await readLines(r, `${versionBase(domain, version)}/manifest.jsonl.gz`);
    if (!lines) throw new Error(`version ${version} of ${domain} has no manifest`);
    for (let i = 0; i < lines.length; i += 20_000) await add(lines.slice(i, i + 20_000).map((l) => JSON.parse(l) as ManifestLine), i);
  }
  return { rows: n, builtAt: meta ? (meta as { builtAt?: string }).builtAt ?? null : null };
}

/**
 * Each document's page and each page's winner, as joinPages decides them: `win` holds one document a
 * page (`target`), `listed` when a file holds that page.
 */
export async function decide(c: DuckDBConnection, files: string[]): Promise<void> {
  await c.run(`CREATE OR REPLACE TABLE ids AS SELECT id FROM read_parquet([${files.map(lit).join(", ")}])`);
  await c.run(`CREATE OR REPLACE TABLE first_seq AS SELECT key, min(seq) AS seq FROM man GROUP BY key`);
  await c.run(`CREATE OR REPLACE TABLE t AS
    SELECT m.*,
      CASE WHEN li.id IS NOT NULL THEN m.key
           WHEN m.bare IS NOT NULL AND lb.id IS NOT NULL THEN m.bare
           WHEN m.bare IS NOT NULL AND fb.seq IS NOT NULL AND fb.seq < m.seq THEN m.bare
           ELSE m.key END AS target,
      (li.id IS NOT NULL OR (m.bare IS NOT NULL AND lb.id IS NOT NULL)) AS listed
    FROM man m
    LEFT JOIN ids li ON li.id = m.key
    LEFT JOIN ids lb ON lb.id = m.bare
    LEFT JOIN first_seq fb ON fb.key = m.bare`);
  await c.run(`CREATE OR REPLACE TABLE win AS
    SELECT target, listed, url, cap, words, tokens, src FROM (
      SELECT *, row_number() OVER (PARTITION BY target ORDER BY substr(cap, 1, 7) DESC, seq ASC) AS rn FROM t
    ) WHERE rn = 1 ORDER BY target`);
  await c.run(`DROP TABLE t`);
}

const docOf = (r: unknown[], url: string): ManifestRow => ({
  url,
  capturedAt: String(r[1]),
  words: Number(r[2]),
  ...(r[3] === null ? {} : { tokensEst: Number(r[3]) }),
  ...(r[4] === null ? {} : { source: String(r[4]) as ManifestLine["source"] }),
});

/** The clone, for buildCubes: each range's winning documents, then the pages no file lists, in the order joinPages creates them. */
export function cloneSource(c: DuckDBConnection): CloneSource {
  return {
    async forRange(lo, hi) {
      const res = await c.runAndReadAll(`SELECT url, cap, words, tokens, src FROM win WHERE listed AND target >= ${lit(lo)} AND target <= ${lit(hi)}`);
      return res.getRows().map((r) => docOf(r, String(r[0])));
    },
    async *unlisted() {
      // A page not listed is created by its first document (its own identity), and carries its winner's text.
      const res = await c.stream(`SELECT w.url, w.cap, w.words, w.tokens, w.src, f.url AS curl FROM win w
        JOIN (SELECT key, arg_min(url, seq) AS url, min(seq) AS seq FROM man GROUP BY key) f ON f.key = w.target
        WHERE NOT w.listed ORDER BY f.seq`);
      let batch: ManifestRow[] = [];
      for (;;) {
        const chunk = await res.fetchChunk();
        if (!chunk || chunk.rowCount === 0) break;
        for (const r of chunk.getRows()) {
          batch.push(docOf(r, String(r[5])));
          if (batch.length >= UNLISTED_BATCH) {
            yield joinPages([], batch);
            batch = [];
          }
        }
      }
      if (batch.length) yield joinPages([], batch);
    },
  };
}

export interface JoinResult {
  skipped?: string;
  version: number;
  documents?: number;
  cubes?: CubeEntry[];
  seconds?: Record<string, number>;
}

/**
 * Join `version` of the domain's corpus into the cubes of the listing at `corpora/{domain}/archive/{listing}/`.
 * `corpus` reads the version (the same bucket in the cloud); `store` reads and writes the listing.
 */
export async function joinClone(o: {
  store: MergeStore;
  corpus: Reader;
  domain: string;
  listing: string;
  version: number;
  workDir?: string;
  memoryGb?: number;
  threads?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}): Promise<JoinResult> {
  const log = o.log ?? (() => {});
  const dir = `corpora/${o.domain}/archive/${o.listing}/`;
  const work = o.workDir ?? join(tmpdir(), `cube-join-${randomUUID()}`);
  const t: Record<string, number> = {};
  const lap = (k: string, t0: number) => (t[k] = +((Date.now() - t0) / 1000).toFixed(2));
  mkdirSync(join(work, "files"), { recursive: true });
  mkdirSync(join(work, "out"), { recursive: true });
  mkdirSync(join(work, "spill"), { recursive: true });
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const db = await DuckDBInstance.create(":memory:");
  const c = await db.connect();
  const w = await db.connect();
  // The clone's range queries run while the files stream on `c`: a connection of their own.
  const q = await db.connect();
  try {
    await c.run(`SET temp_directory = ${lit(join(work, "spill"))}`);
    await c.run(`SET memory_limit = '${o.memoryGb ?? 2}GB'`);
    await c.run(`SET threads = ${o.threads ?? 2}`);
    await c.run(`SET preserve_insertion_order = false`);
    let t0 = Date.now();
    await o.store.download(`${dir}index.json`, join(work, "index.json"));
    const index = JSON.parse(readFileSync(join(work, "index.json"), "utf8")) as JoinIndex;
    if (!(index.artifact >= 2) || !index.cubes?.length) return { skipped: "this listing has no cubes (an artifact before version 2): nothing to join into", version: o.version };
    const had = index.mapRows?.clone?.version ?? null;
    if (had !== null && had >= o.version) return { skipped: `the cubes already carry version ${had}`, version: o.version };
    const local: string[] = [];
    for (const f of index.files) {
      const p = join(work, "files", f.name.split("/").pop()!);
      await o.store.download(`${dir}${f.name}`, p);
      local.push(p);
    }
    lap("download", t0);
    t0 = Date.now();
    const m = await loadManifest(c, o.corpus, o.domain, o.version);
    lap("manifest", t0);
    log("cubeJoin: manifest loaded", { documents: m.rows });
    t0 = Date.now();
    await decide(c, local);
    lap("decide", t0);
    t0 = Date.now();
    const specs = CUBES.map((s) => ({ ...s, name: s.name.replace(/\.parquet$/, `-c${o.version}.parquet`) }));
    const cubes = await buildCubes(c, w, local, join(work, "out"), specs, cloneSource(q));
    lap("cubes", t0);
    t0 = Date.now();
    // The drill-down's documents: one sidecar a file, the same identity range, and the unlisted pages.
    const side = `clone-c${o.version}/`;
    mkdirSync(join(work, "out", side), { recursive: true });
    const sidecars: string[] = [];
    for (const f of index.files) {
      const name = `${side}${f.name.split("/").pop()}`;
      await c.run(`COPY (SELECT target, url, cap, words, tokens, src FROM win WHERE listed AND target >= ${lit(f.first)} AND target <= ${lit(f.last)} ORDER BY target)
        TO ${lit(join(work, "out", name))} (FORMAT PARQUET, COMPRESSION 'zstd')`);
      sidecars.push(name);
    }
    await c.run(`COPY (SELECT w.target, f.url, w.cap, w.words, w.tokens, w.src, f.seq FROM win w
        JOIN (SELECT key, arg_min(url, seq) AS url, min(seq) AS seq FROM man GROUP BY key) f ON f.key = w.target
        WHERE NOT w.listed ORDER BY f.seq)
      TO ${lit(join(work, "out", `${side}unlisted.parquet`))} (FORMAT PARQUET, COMPRESSION 'zstd')`);
    sidecars.push(`${side}unlisted.parquet`);
    lap("sidecars", t0);
    t0 = Date.now();
    for (const name of sidecars) await o.store.upload(join(work, "out", name), `${dir}${name}`, "application/vnd.apache.parquet");
    for (const x of cubes) await o.store.upload(join(work, "out", x.name), `${dir}${x.name}`, "application/vnd.apache.parquet");
    // index.json last, read again first: a newer join that finished meanwhile wins.
    await o.store.download(`${dir}index.json`, join(work, "index-now.json"));
    const now = JSON.parse(readFileSync(join(work, "index-now.json"), "utf8")) as JoinIndex;
    const nowHad = now.mapRows?.clone?.version ?? null;
    if (nowHad !== null && nowHad >= o.version) return { skipped: `a join of version ${nowHad} finished first`, version: o.version };
    const previous = new Set((now.cubes ?? []).map((x) => x.name));
    const previousSide = now.mapRows?.clone?.files ?? null;
    const next: JoinIndex = {
      ...now,
      cubes: cubes.map((x, k) => ({ ...x, answers: now.cubes?.[k]?.answers ?? "" })),
      mapRows: {
        joinPages: now.mapRows?.joinPages ?? createHash("sha1").update(readFileSync(new URL("../vendor/map-rows.js", import.meta.url))).digest("hex"),
        clone: { version: o.version, builtAt: m.builtAt, joinedAt: new Date().toISOString(), files: side },
      },
    };
    writeFileSync(join(work, "index-next.json"), JSON.stringify(next, null, 2) + "\n");
    await o.store.write(`${dir}index.json`, readFileSync(join(work, "index-next.json")), "application/json");
    // The cubes of joins before the previous one: no reader can have opened them since.
    for (const name of await o.store.list(dir)) {
      const base = name.slice(dir.length);
      if (/^cube(-time)?-c\d+\.parquet$/.test(base) && !previous.has(base) && !cubes.some((x) => x.name === base)) await o.store.remove(name);
      const sd = /^(clone-c\d+\/)/.exec(base)?.[1];
      if (sd && sd !== side && sd !== previousSide) await o.store.remove(name);
    }
    lap("publish", t0);
    log("cubeJoin: joined", { version: o.version, documents: m.rows, seconds: t });
    return { version: o.version, documents: m.rows, cubes, seconds: t };
  } finally {
    q.closeSync();
    w.closeSync();
    c.closeSync();
    db.closeSync?.();
    if (!o.workDir) rmSync(work, { recursive: true, force: true });
  }
}
