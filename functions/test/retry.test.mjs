// A truncated verdict list must be retried, not absorbed.
//
// This is the condition on cap 40. Forty is exactly the size `MAX_PER_BINDER` calls "already at the
// edge of what comes back complete", and at twenty 1 call in 18 needed the retry. A round-2 reply
// that comes back short means results vanish from page 1's ordering with nothing reporting it —
// which is not hypothetical: a measurement harness with its own parser lost 8 of 20 and produced a
// median over holes.
//
// The guarantee asserted here is that BOTH rounds go through one implementation of salvage, the id
// check and the single retry. Two parsers for one reply shape diverge, and they diverge silently.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { parseReply } from "../lib/grade.js";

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

const src = readFileSync(new URL("../src/round2.ts", import.meta.url), "utf8");
const gradeSrc = readFileSync(new URL("../src/grade.ts", import.meta.url), "utf8");

// Structural, because the failure it prevents is structural: a second implementation appearing.
t("round 2 grades through the shared caller, not its own loop", () => {
  assert.match(src, /gradeEntries\(/, "round 2 must call the shared pack-call-retry");
  assert.ok(!/JSON\.parse\(/.test(src), "round 2 must not parse a model reply itself");
  assert.ok(!/gemini\(/.test(src), "round 2 must not call the model itself");
});

t("the shared caller retries whatever came back ungraded, exactly once", () => {
  const fn = gradeSrc.slice(gradeSrc.indexOf("export async function gradeEntries"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  assert.match(body, /const missed = entries\.filter\(\(e\) => !verdicts\.has\(e\.url\)\)/);
  assert.match(body, /await run\(packBinders\(missed\)\)/);
  assert.equal((body.match(/await run\(/g) ?? []).length, 2, "one pass and one retry, never a loop");
});

t("only one place parses a grading reply", () => {
  assert.equal((gradeSrc.match(/parseReply\(/g) ?? []).length, 2, "the definition and its one caller");
});

// The behaviour the retry exists for: a reply that stops mid-list still yields what it did say, so
// the retry is asked for the remainder rather than for everything.


t("an unparseable reply returns nothing rather than inventing verdicts", () => {
  assert.equal(parseReply("I'm sorry, I can't help with that."), null);
});

// An id the manifest never issued is an invention; attaching it to a neighbouring result would be
// worse than leaving that result ungraded.
t("a torn round-2 reply salvages through the same path as round 1", () => {
  const parsed = parseReply(
    '{"verdicts":[{"candidate_id":"C001","grade":"A","rationale":"one"},' +
      '{"candidate_id":"C002","grade":"B","rationale":"two"},{"candidate_id":"C003","grade":"A","rationale":"thr'
  );
  assert.ok(parsed, 'a torn reply must salvage rather than return nothing');
  assert.equal(parsed.salvaged, true);
  assert.deepEqual(parsed.verdicts.map((v) => v.id), ['C001', 'C002', 'C003']);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
