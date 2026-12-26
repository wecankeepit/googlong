// The build's version (PLAN, "Step 5c" item 5): the sha1 of the sources that decide what an Archive
// job writes — the worker, its runners, the extraction and everything vendored — written to
// lib/build.json. A job carries the version of the build that made it, and a worker on another build
// refuses it, so a stale checkout on the mini never writes parts with old extraction.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildVersion } from "../lib/archive/jobs.js";

const here = fileURLToPath(new URL("..", import.meta.url));
export function versionSources() {
  const files = [];
  for (const dir of ["src/archive", "src/vendor"]) for (const f of readdirSync(join(here, dir)).filter((n) => n.endsWith(".ts")).sort()) files.push(`${dir}/${f}`);
  files.push("src/clone/extract.ts", "package-lock.json");
  return files.map((name) => ({ name, text: readFileSync(resolve(here, name), "utf8") }));
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const version = buildVersion(versionSources());
  writeFileSync(join(here, "lib/build.json"), JSON.stringify({ version }) + "\n");
  console.log(`build ${version}`);
}
