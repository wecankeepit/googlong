/** One of the merge's folding threads: `foldPartition` with a DuckDB of its own (merge.ts `folderPool`). */
import { parentPort, workerData } from "node:worker_threads";
import { DuckDBInstance } from "@duckdb/node-api";
import { foldPartition, type Partition } from "./merge.js";

const o = workerData as { stageGlob: string; memoryGb: number; threads: number; spill: string };
const db = await DuckDBInstance.create(":memory:");
const c = await db.connect();
const w = await db.connect();
await c.run(`PRAGMA memory_limit='${o.memoryGb}GB'`);
await c.run(`PRAGMA threads=${o.threads}`);
await c.run(`PRAGMA temp_directory='${o.spill.replace(/'/g, "''")}'`);
await c.run(`PRAGMA preserve_insertion_order=true`);

parentPort!.on("message", async (m: { p: Partition; file: string }) => {
  const drift = { n: 0 };
  try {
    const rows = await foldPartition(c, w, o.stageGlob, m.p, m.file, drift);
    parentPort!.postMessage({ rows, drift: drift.n });
  } catch (e) {
    await w.run(`DROP TABLE IF EXISTS outp`).catch(() => {});
    parentPort!.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
});
parentPort!.postMessage({ ready: true });
