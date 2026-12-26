/**
 * An index segment as local files on the instance (PLAN, "Step 6d"): fetched once from the bucket
 * into the instance's disk (which is memory) and kept for the instance's life, and one DuckDB
 * connection shared by the requests an instance answers. Used by `corpusAgent` and
 * `corpusKeywordSearch`.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DuckDBConnection } from "@duckdb/node-api";
import type { ObjectStore } from "../vendor/objectStore.js";
import { OPTIONAL_FILES, SEGMENT_FILES, segmentBase } from "./tiers.js";

export const SEGMENT_CACHE = "/tmp/corpus-segments";

/** Segments being fetched now: requests an instance answers at once share one download, not one each. */
const going = new Map<string, Promise<string>>();

/** A segment as a local directory: fetched if this instance has not got it. `fetched.bytes` is what this call downloaded. */
export function localSegment(st: ObjectStore, domain: string, name: string, cache: string, fetched?: { bytes: number; requests: number }): Promise<string> {
  const dir = join(cache, domain, name);
  if (existsSync(join(dir, "segment.json"))) return Promise.resolve(dir);
  const now = going.get(dir);
  if (now) return now;
  const p = (async () => {
    mkdirSync(dir, { recursive: true });
    // In turn: a file is held whole in memory until it is written. segment.json is last.
    for (const f of [...OPTIONAL_FILES, ...SEGMENT_FILES]) {
      const b = await st.read(`${segmentBase(domain, name)}/${f}`);
      if (b) {
        writeFileSync(join(dir, f), b);
        if (fetched) {
          fetched.bytes += b.length;
          fetched.requests++;
        }
      } else if (!(OPTIONAL_FILES as readonly string[]).includes(f)) throw new Error(`segment ${name} of ${domain} is not whole: ${f} is missing`);
    }
    return dir;
  })().finally(() => going.delete(dir));
  going.set(dir, p);
  return p;
}

let duck: Promise<DuckDBConnection> | null = null;
/** This instance's one DuckDB connection (2 threads, 2 GB). */
export const connection = () =>
  (duck ??= (async () => {
    const { DuckDBInstance } = await import("@duckdb/node-api");
    // No cache of file blocks: a file read by range (ranged.ts) has holes that are filled later, and one must not be remembered.
    return (await DuckDBInstance.create(":memory:", { threads: "2", memory_limit: "2GB", enable_external_file_cache: "false" })).connect();
  })());
