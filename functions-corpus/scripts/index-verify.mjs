// A live index against its own text (PLAN, "Step 6d"): a fixed and a generated set of queries through
// the version's index and through a brute-force scan of the version's text; equal, document for
// document, or exit 1 naming the query. Offline, over a read-only mirror of the bucket:
//
//   gcloud storage cp -r gs://BUCKET/corpora/DOMAIN ROOT/corpora/
//   node scripts/index-verify.mjs DOMAIN VERSION --root ROOT [--seed N] [--generated N]
//
// Prints at most ten lines. Writes nothing.
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { verifyIndex, verdictLines } from "../lib/read/verifyIndex.js";

const [domain, version] = process.argv.slice(2);
const opt = (k) => {
  const i = process.argv.indexOf(`--${k}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const root = opt("root");
if (!domain || !Number(version) || !root) {
  console.error("usage: node scripts/index-verify.mjs DOMAIN VERSION --root MIRROR [--seed N] [--generated N]");
  process.exit(2);
}
const db = await DuckDBInstance.create(":memory:", { threads: "2" });
const c = await db.connect();
const v = await verifyIndex({
  c, reader: objectStoreOf(dirStore(root)), indexDir: (name) => join(root, `corpora/${domain}/index/${name}`), domain, version: Number(version),
  seed: Number(opt("seed") ?? 1), generated: Number(opt("generated") ?? 40),
});
for (const l of verdictLines(v)) console.log(l);
process.exit(v.differences.length ? 1 : 0);
