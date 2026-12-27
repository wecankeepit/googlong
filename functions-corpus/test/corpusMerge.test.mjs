// corpusMerge's own rules: what it may read and write, how it is gated, and the room it is given.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { artifactRun, mergePaths, LAST_START_MS } from "../lib/corpusMerge.js";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}
const SRC = readFileSync(new URL("../src/corpusMerge.ts", import.meta.url), "utf8");
const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

t("defaults: the listing's parts in, the domain's archive prefix out", () => {
  assert.deepEqual(mergePaths({ domain: "fda.gov", runId: "abc-1" }), { domain: "fda.gov", runId: "abc-1", input: "runs/fda.gov/list-abc-1/", output: "corpora/fda.gov/archive/abc-1/" });
});

t("confined: nothing read outside runs/{domain}/ or scratch/, nothing written outside corpora/{domain}/archive/ or scratch/", () => {
  assert.match(String(mergePaths({ domain: "fda.gov", runId: "x", input: "runs/other.org/list-x/" })), /input must be/);
  assert.match(String(mergePaths({ domain: "fda.gov", runId: "x", output: "corpora/fda.gov/v1/" })), /output must be/);
  assert.match(String(mergePaths({ domain: "fda.gov", runId: "x", output: "scratch/../corpora/x/" })), /output must be/);
  assert.equal(typeof mergePaths({ domain: "fda.gov", runId: "x", input: "scratch/merge-trial/a/parts/", output: "scratch/merge-trial/a/out/" }), "object");
  assert.equal(mergePaths({ domain: "not a domain", runId: "x" }), "domain required");
  assert.equal(mergePaths({ domain: "fda.gov", runId: "../x" }), "runId required");
});

t("gated as domainProbe is: a task-queue function, no invoker loosened", () => {
  assert.match(SRC, /export const corpusMerge = onTaskDispatched/);
  assert.ok(!/invoker/.test(code));
});

t("the room: 16 GiB, 4 vCPU, one merge an instance, 1,800 s, three attempts with the budget halved each time", () => {
  assert.match(SRC, /memory: "16GiB"/);
  assert.match(SRC, /cpu: 4/);
  assert.match(SRC, /concurrency: 1/);
  assert.match(SRC, /timeoutSeconds: 1800/);
  assert.match(SRC, /maxAttempts: 3/);
  assert.match(code, /\/ 2 \*\* attempt/);
});

t("a listing waiting on the merge is told at once: notify enqueues its next batch on the listing's worker", () => {
  assert.match(code, /if \(req\.data\.notify === "list"\)/);
  assert.match(code, /taskQueue\("locations\/us-central1\/functions\/domainCloneWorker"\)\.enqueue\(\{ domain, runId, kind: "list" \}/);
  // After the index is written (runMerge returns only then), and best effort: the run's own look is the backstop.
  assert.ok(code.indexOf("await runMerge(") < code.indexOf("notifyListing(paths.domain, paths.runId)"));
  assert.match(code, /notifyListing\(paths\.domain, paths\.runId\)\.catch\(/);
});

t("carries on: pieces kept beside the parts, none begun in the last minutes, and a retry of a merge that ended does nothing", () => {
  assert.match(code, /keep: `\$\{paths\.input\}merge\/`/);
  assert.match(code, /until: t0 \+ LAST_START_MS/);
  assert.ok(LAST_START_MS <= 1_500_000);
  assert.ok(code.indexOf("attempt > 0 && (await artifactRun(store, paths.output)) === paths.runId") < code.indexOf("await runMerge("));
});

const at = (text) => ({ size: async () => (text === null ? null : text.length), open: async () => Readable.from([Buffer.from(text)]) });
const runs = [await artifactRun(at(JSON.stringify({ runId: "r1", rows: 1 })), "out/"), await artifactRun(at(null), "out/"), await artifactRun(at("{half"), "out/")];
t("the artifact's run is its index's; none without a whole index", () => assert.deepEqual(runs, ["r1", null, null]));

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
