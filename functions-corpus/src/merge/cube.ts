/**
 * The map's cubes (PLAN, "Step 4b"): a listing's files pre-aggregated to facets.ts `cubeKey` at each
 * cut in `CUBES`, so the map answers from a few hundred thousand rows instead of millions.
 *
 * **Built by the reference, not beside it.** Each file of `files/` is read in its own order (by id),
 * turned back into its line and into the map's row (`rowsOfFiles`: domainMap.ts `joinPages`,
 * vendored), and added to `cubeBuilder` — the same code `cubeRows` is, so the cube equals it by
 * construction, and a large listing's map and a small one's are the same rows. A SQL GROUP BY would be
 * a second copy of contentClass, canHoldText, the length bands and the MIME facet's values; the merge
 * already runs contentClass in JS as it folds, for the same reason.
 *
 * **What the cubes answer** is in index.json (`cubes`), with each one's cut: a reader knows from it
 * which URL and time levels it can answer exactly, and asks the files (a drill-down) for the rest.
 *
 * **The clone** (PLAN, "Step 4c"): the merge builds the cubes from the files alone, every file "not
 * cloned"; after a publish, cubeJoin.ts builds them again with a version's manifest joined (`clone`),
 * the same `joinPages` the small map runs, fed each file chunk's own documents.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { statSync } from "node:fs";
import { join } from "node:path";
import { CUBE_COLUMNS, cubeBuilder, cubeRecord, type CubeCut } from "../vendor/facets.js";
import { LINE_COLUMNS, lineOfFile, rowsOfFiles, type FileRow } from "../facets/rows.js";
import { joinPages } from "../vendor/map-rows.js";
import type { FacetRow } from "../vendor/facets.js";

/**
 * A version's documents for the cubes, by identity range (cubeJoin.ts): for a chunk of files from
 * `lo` to `hi`, the documents `joinPages` would join to those files; after every file, the pages the
 * clone holds that no file lists.
 */
/** A document as `joinPages` takes it (domainMap.ts `ManifestRow`, not exported there). */
export type ManifestRow = Parameters<typeof joinPages>[1][number];

export interface CloneSource {
  forRange(lo: string, hi: string): Promise<ManifestRow[]>;
  unlisted(): AsyncIterable<FacetRow[]>;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

export interface CubeSpec {
  name: string;
  cut: CubeCut;
}

/**
 * The cut (PLAN, "Step 4b", from Cloud Run's costs): a URL cube of one path level by year, which
 * answers the default view and every non-time facet, and a time cube of no path by month, which
 * answers the months wherever no URL level is drawn. URL by month, and anything deeper, is a drill-down.
 */
export const CUBES: CubeSpec[] = [
  { name: "cube.parquet", cut: { path: 1, time: 1 } },
  { name: "cube-time.parquet", cut: { path: 0, time: 2 } },
];

export interface CubeEntry extends CubeSpec {
  rows: number;
  files: number;
  bytes: number;
}

/** The key columns, the order the file is sorted in: two runs over the same files write the same bytes. */
const ORDER = "h, p, m, src, mime, cl, tx, ts, band";

export async function buildCubes(c: DuckDBConnection, w: DuckDBConnection, files: string[], outDir: string, specs: CubeSpec[] = CUBES, clone?: CloneSource): Promise<CubeEntry[]> {
  const builders = specs.map((s) => cubeBuilder(s.cut));
  let n = 0;
  for (const file of files) {
    // With a clone, each chunk is a range of identities, so its documents are read by that range.
    const res = await c.stream(`SELECT ${LINE_COLUMNS.join(", ")} FROM read_parquet(${lit(file)})${clone ? " ORDER BY id" : ""}`);
    for (;;) {
      const chunk = await res.fetchChunk();
      if (!chunk || chunk.rowCount === 0) break;
      const files = chunk.getRows().map((r) => Object.fromEntries(LINE_COLUMNS.map((k, i) => [k, r[i]])) as FileRow);
      const rows = clone ? joinPages(files.map(lineOfFile), await clone.forRange(String(files[0].id), String(files[files.length - 1].id))) : rowsOfFiles(files);
      for (const r of rows) for (const b of builders) b.add(r);
      n += rows.length;
    }
  }
  if (clone) {
    for await (const rows of clone.unlisted()) {
      for (const r of rows) for (const b of builders) b.add(r);
      n += rows.length;
    }
  }
  const out: CubeEntry[] = [];
  for (let k = 0; k < specs.length; k++) {
    const rows = builders[k].rows();
    await w.run(`DROP TABLE IF EXISTS cube_rows`);
    await w.run(`CREATE TABLE cube_rows (${CUBE_COLUMNS.map(([name, type]) => `${name} ${type === "VARCHAR" ? "VARCHAR" : type === "DOUBLE" ? "DOUBLE" : "BIGINT"}`).join(", ")})`);
    const app = await w.createAppender("cube_rows");
    for (const r of rows) {
      const rec = cubeRecord(r) as unknown as Record<string, unknown>;
      for (const [name, type] of CUBE_COLUMNS) {
        const v = rec[name];
        if (v === null || v === undefined) app.appendNull();
        else if (type === "VARCHAR") app.appendVarchar(String(v));
        else if (type === "DOUBLE") app.appendDouble(Number(v));
        else app.appendBigInt(BigInt(v as number));
      }
      app.endRow();
    }
    app.closeSync();
    const local = join(outDir, specs[k].name);
    await w.run(`COPY (SELECT ${CUBE_COLUMNS.map(([name, type]) => `${name}::${type} AS ${name}`).join(", ")} FROM cube_rows ORDER BY ${ORDER})
      TO ${lit(local)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`);
    await w.run(`DROP TABLE cube_rows`);
    out.push({ ...specs[k], rows: rows.length, files: n, bytes: statSync(local).size });
  }
  return out;
}
