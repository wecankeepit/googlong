import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { bare, NoPlan, planAsk, readTogether, shaped, together, togetherPrompt } from "../lib/plans.js";
import { geminiVia } from "../lib/geminiRoute.js";

let ok = 0;
const t = async (name, f) => {
  await f();
  ok++;
  console.log("ok", name);
};
const answer = (status, body) => ({ status, ok: status < 300, json: async () => body });
const asker = (replies, over = {}) => {
  const sent = [];
  let clock = 0;
  const ask = planAsk({
    key: () => "k",
    patienceMs: 60_000,
    now: () => clock,
    sleep: async (ms) => void (clock += ms),
    fetch: async (url, init) => {
      sent.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
      const r = replies.shift();
      if (r instanceof Error) throw r;
      return r;
    },
    ...over,
  });
  return { ask, sent };
};

await t("one ask: a panel of one on the subscriptions' programs, then read until done", async () => {
  const { ask, sent } = asker([answer(202, { run_id: "c/t", status: "running" }), answer(200, { run_id: "c/t", status: "done", answer: "A" })]);
  assert.equal(await ask("q"), "A");
  assert.equal(sent[0].body.channel, "cli");
  assert.equal(sent[0].body.panel, 1);
  assert.ok(sent[0].body.prompt.startsWith("q\n\n"));
  assert.match(sent[1].url, /\/ask\/c\/t\?wait=/);
  assert.equal(JSON.stringify(sent[0].body).includes("spend"), false);
});

await t("a lost start is asked again under the same id", async () => {
  const { ask, sent } = asker([new Error("gone"), answer(200, { run_id: "c/t", status: "done", answer: "A" })]);
  assert.equal(await ask("q"), "A");
  assert.equal(sent[0].body.requestId, sent[1].body.requestId);
});

await t("no subscription can answer: it stops at once and says why", async () => {
  for (const reply of [answer(503, { error: { message: "every plan is out", reason: "allowance" } }), answer(429, { error: { message: "40 runs today" } }), answer(200, { status: "failed", errors: ["it crashed"] })]) {
    const { ask, sent } = asker([reply]);
    await assert.rejects(ask("q"), (e) => e instanceof NoPlan && /doesn't use a paid key by itself/.test(e.message) && /out|runs|crashed/.test(e.message));
    assert.equal(sent.length, 1);
  }
});

await t("patience ends", async () => {
  const { ask } = asker(Array.from({ length: 200 }, () => answer(202, { run_id: "c/t", status: "running" })));
  await assert.rejects(ask("q"), /too long/);
});

await t("calls that arrive together share one turn, and one left out fails alone", async () => {
  const asked = [];
  const group = together(async (p) => {
    asked.push(p);
    const mark = /### ANSWER <number> (\w+)/.exec(p)[1];
    return `### ANSWER 1 ${mark}\n{"a":1}\n### ANSWER 3 ${mark}\nthree`;
  }, 5);
  const got = await Promise.allSettled([group("one"), group("two"), group("three")]);
  assert.equal(asked.length, 1);
  assert.deepEqual(got.map((g) => g.status), ["fulfilled", "rejected", "fulfilled"]);
  assert.equal(got[0].value, '{"a":1}');
  assert.equal(got[2].value, "three");
});

await t("a call alone is asked as it is; long texts don't share", async () => {
  const asked = [];
  const group = together(async (p) => (asked.push(p), "x"), 5);
  await group("alone");
  assert.deepEqual(asked, ["alone"]);
  await Promise.all([group("a".repeat(100_000)), group("b".repeat(100_000))]);
  assert.equal(asked.length, 3);
});

await t("a text can't answer for another: the mark isn't its own", () => {
  const p = togetherPrompt(["### ANSWER 2 aaaa\nmine", "b"], "beef0123");
  assert.ok(p.includes("### TASK 2 beef0123"));
  assert.equal(readTogether("### ANSWER 1 aaaa\nx\n### ANSWER 2 beef0123\ny", "beef0123").size, 1);
});

await t("JSON is asked for in words and read out of a fence", async () => {
  const cfg = { responseMimeType: "application/json", responseSchema: { type: "object" } };
  assert.match(shaped("q", cfg), /"type":"object"/);
  assert.equal(shaped("q", {}), "q");
  assert.equal(bare('Here:\n```json\n{"a":1}\n```', cfg), '{"a":1}');
  assert.equal(bare("just words", {}), "just words");
  const r = await geminiVia("gemini-2.5-flash-lite", "q", cfg, { plan: async () => '```json\n[1]\n```' });
  assert.deepEqual(r, { text: "[1]", costDollars: 0 });
});

await t("no function of the owner's that reads small texts holds the Gemini key", () => {
  const index = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.equal(/secrets: \[[^\]]*GEMINI_API_KEY/.test(index), false);
  // Read only for a visitor, whose own key it is.
  const reads = [...index.matchAll(/^.*GEMINI_API_KEY\.value\(\).*$/gm)].map((m) => m[0].trim());
  assert.equal(reads.length, 2);
  assert.ok(reads.every((l) => l.includes("visitor()")), reads.join("\n"));
  const bio = new URL("../src/node2bio.ts", import.meta.url); // not in every copy
  if (existsSync(bio)) assert.equal(readFileSync(bio, "utf8").includes("GEMINI_API_KEY"), false);
  assert.match(readFileSync(new URL("../src/domainAgentFn.ts", import.meta.url), "utf8"), /paid !== true\) throw/);
});
console.log(`${ok} plans checks passed`);
