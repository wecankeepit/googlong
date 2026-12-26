/**
 * A listing's files as the map's rows (PLAN, "Step 4b"). A large listing's map is made of the same
 * rows a small one's is: each file is turned back into the `ArchiveLine` the merge wrote it from, and
 * the lines go through `joinPages` (domainMap.ts, vendored verbatim), exactly as the small map reads
 * `urls.jsonl.gz`. So the two maps cannot disagree about a file; test/facetsRows.test.mjs holds the
 * files against urls.jsonl.gz line for line.
 */
import type { ArchiveLine } from "../vendor/merge-sources.js";
import { joinPages } from "../vendor/map-rows.js";
import type { FacetRow } from "../vendor/facets.js";

/** The columns of files/*.parquet a line needs. */
export const LINE_COLUMNS = ["id", "url", "cc", "crawl", "wb", "wb_at", "wb_url", "wb_mime", "wb_len", "in_sm", "sm_lastmod", "v", "mime", "len", "dg"] as const;
export type FileRow = Record<(typeof LINE_COLUMNS)[number], unknown>;

const str = (x: unknown) => (x === null || x === undefined ? undefined : String(x));
const num = (x: unknown) => (x === null || x === undefined ? undefined : Number(x));

/**
 * The line a file was written from (merge.ts `foldPartition` is the forward direction). A field the
 * line did not have is absent, not null: `joinPages` reads `mime ?? wbMime` and `len ?? wbLen`, and a
 * null would stop the fallback where an absent field does not.
 */
export function lineOfFile(f: FileRow): ArchiveLine {
  const l: Record<string, unknown> = { url: String(f.url), cc: str(f.cc) ?? null, crawl: str(f.crawl) ?? null, wb: str(f.wb) ?? null };
  const set = (k: string, v: unknown) => {
    if (v !== undefined) l[k] = v;
  };
  set("wbAt", str(f.wb_at));
  set("wbUrl", str(f.wb_url));
  set("wbMime", str(f.wb_mime));
  set("wbLen", num(f.wb_len));
  l.sm = f.in_sm ? (str(f.sm_lastmod) ?? true) : null;
  const v = num(f.v);
  if (v) l.v = v;
  set("mime", str(f.mime));
  set("len", num(f.len));
  set("dg", str(f.dg));
  return l as unknown as ArchiveLine;
}

/** Files to the map's rows, with no clone joined (the cube after a clone is its own step). */
export function rowsOfFiles(files: FileRow[]): FacetRow[] {
  return joinPages(files.map(lineOfFile), []);
}
