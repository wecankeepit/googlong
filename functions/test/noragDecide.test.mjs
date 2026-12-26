// The decision reader (src/noragDecide.ts) and its wire (src/decide.ts), offline: a corpus on disk and
// a strict stand-in for bloomwinnow's §15.24. Tested: what would fail silently.
import { strict as assert } from "node:assert";
import { mkdtempSync, mkdirSync, writeFileSync, createReadStream, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { bwDecider, codeOf, readAnswer, DecideError } from "../lib/decide.js";
import {
  runDecide, windowsOf, tokensOf, statesOf, letterOf, unsure, secondPool, passagesOf, evidenceAsk, estimateDecide,
  decideKey, judgeQuestions, incomplete, LaneClosed, LEVELS, WINDOW_TOKENS, PASSAGES_MAX, SECOND_MAX,
} from "../lib/noragDecide.js";
import { readerNow, unlessHeld, fitting, shapeDecision, shardPath, scopeTally } from "../lib/noragsearch.js";
import { standin } from "./decide-standin.mjs";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack ?? e.message}`);
  }
}

/** docs: {url?, title?, text, missing?}[] in layout 1, `perShard` to a shard. */
function corpus(docs, perShard = 20) {
  const dir = mkdtempSync(join(tmpdir(), "decide-"));
  mkdirSync(join(dir, "text"));
  const rows = [];
  const shards = new Map();
  docs.forEach((d, i) => {
    const id = d.id ?? `d${String(i).padStart(4, "0")}`;
    const url = d.url ?? `https://example.test/p/${i}`;
    const shard = Math.floor(i / perShard);
    rows.push({ id, url, title: d.title ?? `Page ${i}`, words: d.text.split(/\s+/).filter(Boolean).length, tokensEst: Math.ceil(d.text.length / 4), shard, line: i % perShard });
    if (!shards.has(shard)) shards.set(shard, []);
    if (!d.missing) shards.get(shard).push({ id, url, title: d.title ?? `Page ${i}`, text: d.text });
  });
  writeFileSync(join(dir, "manifest.jsonl.gz"), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n")));
  for (const [s, lines] of shards) writeFileSync(join(dir, shardPath(s)), gzipSync(lines.map((l) => JSON.stringify(l)).join("\n")));
  return { open: async (p) => createReadStream(join(dir, p)) };
}

const A = { grade: [0, 0, 0, 0.05, 0.95], answers: 0.98, sense: 0.99 };
const F = { grade: [0.97, 0.03, 0, 0, 0], answers: 0.01, sense: 0.02 };
/** Planted: ANSWER is the answer, NAMESAKE shares the words, DOUBT is a coin toss for the first model and a B for the second. */
const judge = (state, model, questions) => {
  if (questions.passage) {
    const hit = /\[(p\d+)\][^\n]*ANSWER/.exec(state);
    return { passage: hit ? hit[1] : "none" };
  }
  if (/FORBIDDEN/.test(state)) return "refuse";
  if (/HALF/.test(state)) return model.startsWith("jev") ? "refuse" : /UNSURE/.test(state) ? { grade: [0, 0, 0.45, 0.5, 0.05], answers: 0.6, sense: 0.9 } : A;
  if (/ANSWER/.test(state)) return A;
  if (/NAMESAKE/.test(state)) return model.startsWith("jev") ? { grade: [0.1, 0.1, 0.1, 0.4, 0.3], answers: 0.4, sense: 0.05 } : F;
  if (/DOUBT/.test(state)) return model.startsWith("jev") ? { grade: [0, 0.1, 0.42, 0.4, 0.08], answers: 0.5, sense: 0.9 } : { grade: [0, 0, 0.1, 0.85, 0.05], answers: 0.9, sense: 0.95 };
  return F;
};

const run = (source, s, o = {}) =>
  runDecide(source, {
    query: "how do I descale an espresso machine", decider: bwDecider({ fetch: s.fetch, key: () => "bw_test" }),
    prices: { first: 0.021, second: 0.1 }, ceilingUsd: 1, deadlineAt: Date.now() + 60_000, concurrency: { start: 4, max: 8 }, sleep: async () => {}, ...o,
  });
const whole = (r, n) => {
  assert.equal(r.graded.size + r.ungraded.length, n, "every page graded or named");
  assert.equal(Object.values(r.spread).reduce((a, b) => a + b, 0), n);
  assert.equal(new Set([...r.graded.keys(), ...r.ungraded.map((u) => u.id)]).size, n);
};
const filler = (n) => Array.from({ length: n }, (_, i) => ({ text: `Unrelated prose number ${i}. `.repeat(20) }));

await t("every page is judged alone, once, and comes back graded or named", async () => {
  const docs = filler(95);
  docs[7] = { text: "ANSWER: run citric acid through it. " + "More. ".repeat(50) };
  docs[11].missing = true;
  docs[12] = { text: "   " };
  const s = standin({ judge });
  const r = await run(corpus(docs), s);
  whole(r, 95);
  assert.deepEqual(r.ungraded.map((u) => [u.id, u.reason]).sort(), [["d0011", "not found in its text shard"], ["d0012", "it holds no text"]]);
  assert.equal(r.graded.get("d0007").grade, "A");
  assert.equal(r.spread.A, 1);
  const judged = s.st.posts.filter((p) => p.questions.grade);
  assert.equal(judged.length, 93, "one request a page");
  for (const p of judged) assert.equal((p.state.match(/https:\/\/example\.test\/p\//g) ?? []).length, 1, "one page in a request");
  assert.ok(judged.every((p) => p.model === "jev-1.16"));
  assert.ok(s.st.peak <= 8);
  assert.equal(r.stats.costUsd, 0);
  assert.ok(r.stats.listUsd > 0);
});

await t("the page's own words, copied exactly, and only for pages that are shown", async () => {
  const docs = filler(5);
  docs[2] = { text: "Welcome to the site.\nANSWER: run citric acid through it, then rinse twice.\nCopyright notice." };
  const s = standin({ judge });
  const r = await run(corpus(docs), s);
  const q = r.graded.get("d0002").quote;
  assert.match(q, /ANSWER: run citric acid through it, then rinse twice\./);
  assert.ok(docs[2].text.replace(/\s+/g, " ").includes(q), "word for word");
  assert.equal([...r.graded.values()].filter((x) => x.quote).length, 1);
  assert.equal(s.st.posts.filter((p) => p.questions.passage).length, 1);
});

await t("unsure pages go to the second model, both letters kept; a namesake is not demoted by one answer", async () => {
  const docs = filler(30);
  docs[3] = { text: "DOUBT about scale." };
  docs[4] = { text: "NAMESAKE: Espresso Machine, the band." };
  docs[5] = { text: "ANSWER." };
  const s = standin({ judge });
  const r = await run(corpus(docs), s);
  assert.deepEqual([r.graded.get("d0003").grade, r.graded.get("d0003").grade2], ["C", "B"]);
  assert.deepEqual([r.graded.get("d0004").grade, r.graded.get("d0004").grade2], ["B", "F"]);
  assert.equal(r.graded.get("d0005").grade2, undefined, "a sure page is not asked twice");
  assert.deepEqual(r.second, { model: "gemini-decision-2", pool: 2, judged: 2, changed: 2 });
  assert.equal(s.st.posts.filter((p) => p.model === "gemini-decision-2").length, 2);
  const none = await run(corpus(docs), standin({ judge }), { secondModel: null });
  assert.equal(none.graded.get("d0004").grade, "B", "without a second model the page stays as judged");
});

await t("a long page is read whole, in parts, and its best part counts", async () => {
  const long = "Plain filler sentence here. ".repeat(9000) + "ANSWER at the very end.";
  const s = standin({ judge });
  const r = await run(corpus([{ text: long }, ...filler(2)]), s);
  whole(r, 3);
  assert.equal(r.graded.get("d0000").grade, "A");
  assert.match(r.graded.get("d0000").quote, /ANSWER at the very end/);
  const parts = s.st.posts.filter((p) => p.questions.grade && /This is part \d+ of/.test(p.state));
  assert.equal(parts.length, windowsOf(long).length);
  assert.ok(parts.length >= 3);
});

await t("too large for the model's own counting: halved until it fits, never dropped", async () => {
  const text = "1 2 3 4 5 6 7 8 9 ".repeat(5000) + "ANSWER";
  const s = standin({ judge, answer: ({ state }) => (state.length > 30_000 ? { status: 413, code: "too_large" } : null) });
  const r = await run(corpus([{ text }]), s);
  assert.equal(r.graded.get("d0000").grade, "A");
});

await t("a refusal goes to the other model; refused by both is a page named, not a failed search", async () => {
  const docs = filler(6);
  docs[1] = { text: "HALF refused." };
  docs[2] = { text: "FORBIDDEN to both." };
  const s = standin({ judge });
  const r = await run(corpus(docs), s);
  whole(r, 6);
  assert.equal(r.graded.get("d0001").grade, "A");
  assert.deepEqual(r.ungraded.map((u) => u.reason), ["the model's provider refused to judge it"]);
  assert.equal(s.st.posts.filter((p) => /FORBIDDEN/.test(p.state)).length, 2, "asked of each once, never again");
  assert.equal(incomplete(r), false, "a refusal is final, so the answer may be kept");
});

await t("a page only the second model would judge is not asked of it twice, and gets its passage from it", async () => {
  const s = standin({ judge });
  const r = await run(corpus([{ text: "HALF UNSURE." }, ...filler(2)]), s);
  assert.equal(r.graded.get("d0000").grade, "B");
  assert.equal(r.graded.get("d0000").grade2, undefined);
  assert.deepEqual(s.st.posts.filter((p) => /HALF/.test(p.state)).map((p) => [p.model, Object.keys(p.questions)[0]]), [["jev-1.16", "grade"], ["gemini-decision-2", "grade"], ["gemini-decision-2", "passage"]]);
});

await t("too fast: waits as told, slows down, loses nothing", async () => {
  const waits = [];
  const s = standin({ judge, answer: ({ nth }) => (nth <= 5 ? { status: 429, code: "rate_limited", more: { retryAfterMs: 1234 } } : null) });
  const r = await run(corpus(filler(40)), s, { sleep: async (ms) => void waits.push(ms) });
  whole(r, 40);
  assert.equal(r.graded.size, 40);
  assert.equal(r.stats.rateLimited, 5);
  assert.deepEqual([...new Set(waits)], [1234]);
});

await t("the allowance runs out part way: nothing more is sent, what was read is kept, and when it returns is said", async () => {
  const s = standin({ judge, answer: ({ nth }) => (nth > 20 ? { status: 402, code: "allowance_out", more: { resetsAt: "2026-12-28T00:00:00.000Z" } } : null) });
  const r = await run(corpus(filler(200)), s);
  whole(r, 200);
  assert.equal(r.stopped, "allowance");
  assert.equal(r.resetsAt, "2026-12-28T00:00:00.000Z");
  assert.equal(r.graded.size, 20);
  assert.ok(s.st.posts.length <= 28, `${s.st.posts.length} sent: at most those already in flight`);
  assert.equal(incomplete(r), true);
});

await t("the ceiling holds against calls in flight, in list price", async () => {
  const s = standin({ judge, latency: 3 });
  const r = await run(corpus(filler(300)), s, { ceilingUsd: 0.0005, concurrency: { start: 8, max: 8 } });
  whole(r, 300);
  assert.equal(r.stopped, "ceiling");
  assert.ok(r.stats.listUsd <= 0.0005, String(r.stats.listUsd));
  assert.ok(r.graded.size > 5);
});

await t("past the deadline nothing is sent", async () => {
  const s = standin({ judge });
  const r = await run(corpus(filler(10)), s, { deadlineAt: Date.now() - 1 });
  whole(r, 10);
  assert.equal(s.st.posts.length, 0);
  assert.equal(r.stopped, "deadline");
});

await t("switched off or a dead key: the search fails at once; closed part way: it ends with what it has", async () => {
  await assert.rejects(run(corpus(filler(50)), standin({ judge, off: true })), LaneClosed);
  const s = standin({ judge, answer: ({ nth }) => (nth > 15 ? { status: 503, code: "not_switched_on" } : null) });
  const r = await run(corpus(filler(60)), s);
  whole(r, 60);
  assert.equal(r.stopped, "closed");
  assert.equal(r.graded.size, 15);
  assert.equal(incomplete(r), true);
});

await t("a dead provider ends the read instead of trying every page six times", async () => {
  const s = standin({ judge, answer: () => ({ status: 502, code: "unavailable" }) });
  await assert.rejects(run(corpus(filler(500)), s), LaneClosed);
  assert.ok(s.st.posts.length < 120, `${s.st.posts.length} sent`);
});

/** A clock that only `sleep` moves. */
const clock = () => {
  let at = Date.now();
  const waits = [];
  return { waits, now: () => at, sleep: async (ms) => void (waits.push(ms), (at += ms), await new Promise((r) => setTimeout(r, 1))) };
};

await t("the plan's key unreadable: a passing fault costs nothing, a lasting one ends the read", async () => {
  // Every call in flight fails together, once: one fault, not forty-eight.
  let until = 0;
  const c = clock();
  const blip = standin({ judge, latency: 2, answer: ({ nth }) => (nth === 60 && (until = c.now() + 3000), c.now() < until ? { status: 503, code: "key_unavailable" } : null) });
  const r = await run(corpus(filler(300)), blip, { ...c, deadlineAt: c.now() + 3_600_000, concurrency: { start: 48, max: 48 } });
  assert.equal(r.stopped, null);
  assert.equal(r.graded.size, 300);
  const c2 = clock();
  const dead = standin({ judge, answer: ({ nth }) => (nth > 10 ? { status: 503, code: "key_unavailable" } : null) });
  const r2 = await run(corpus(filler(100)), dead, { ...c2, deadlineAt: c2.now() + 3_600_000 });
  whole(r2, 100);
  assert.equal(r2.stopped, "closed");
  assert.equal(r2.graded.size, 10);
  assert.ok(c2.waits.every((ms) => ms >= 4000));
});

const settle = () => new Promise((r) => setTimeout(r, 60));

await t("a call that may have been counted is taken as counted: the ceiling holds through timeouts", async () => {
  let billed = 0;
  const s = standin({ judge, answer: ({ state, questions, nth }) => ((billed += (state.length + JSON.stringify(questions).length) / 4 * 0.021e-6), nth % 5 ? { status: 504, code: "timeout" } : null) });
  const r = await run(corpus(filler(400)), s, { ceilingUsd: 0.004 });
  whole(r, 400);
  assert.equal(r.stopped, "ceiling");
  assert.ok(billed <= 0.004, `${billed} taken`);
});

/** `corpus` with some shards that throw: at once, or partway through the bytes. */
const breaking = (src, bad, how) => ({
  open: async (p) => {
    if (!bad(p)) return src.open(p);
    if (how === "open") throw new Error("storage says no");
    const { Readable } = await import("node:stream");
    const whole = Buffer.concat(await (await src.open(p)).toArray());
    return Readable.from((async function* () { yield whole.subarray(0, 40); throw new Error("connection lost"); })(), { objectMode: false });
  },
});
for (const how of ["open", "midway"]) {
  await t(`a text shard that fails (${how}) costs its own pages, named, and nothing else`, async () => {
    const s = standin({ judge });
    const r = await run(breaking(corpus(filler(100)), (p) => p.endsWith("00002.jsonl.gz"), how), s);
    whole(r, 100);
    assert.equal(r.graded.size, 80);
    assert.ok(r.ungraded.every((u) => u.reason === "its text shard could not be read"));
    assert.equal(incomplete(r), true);
  });
}

await t("one window's refusal settles the page: the others are not sent, then or later", async () => {
  const s = standin({ judge, latency: 1, answer: ({ state }) => (/part 1 of/.test(state) ? { status: 422, code: "content_refused" } : null) });
  const r = await run(corpus([{ text: "Plain filler sentence here. ".repeat(30_000) }]), s, { secondModel: null, windowTokens: 4000, concurrency: { start: 3, max: 3 } });
  const sent = s.st.posts.length;
  await settle();
  assert.equal(s.st.posts.length, sent, "nothing sent after the answer");
  assert.ok(sent <= 4, `${sent} of ${windowsOf("Plain filler sentence here. ".repeat(30_000), 4000).length} windows sent`);
  assert.equal(r.stats.calls + 1, sent, "and all of them counted");
});

await t("the lane closed on the first call: no other page is sent after it", async () => {
  const s = standin({ judge, latency: 1, answer: ({ nth }) => (nth === 1 ? { status: 503, code: "not_switched_on" } : null) });
  const r = await run(corpus(filler(200)), s).catch((e) => e);
  const sent = s.st.posts.length;
  await settle();
  assert.equal(s.st.posts.length, sent);
  assert.ok(sent <= 8, String(sent));
  if (!(r instanceof Error)) assert.equal(r.graded.size, sent - 1, "answers already on their way are kept");
});

await t("after a stop no more shards are opened", async () => {
  const src = corpus(filler(4000));
  const opened = [];
  const s = standin({ judge, answer: ({ nth }) => (nth > 30 ? { status: 402, code: "allowance_out", more: { resetsAt: null } } : null) });
  const r = await run({ open: async (p) => (opened.push(p), src.open(p)) }, s);
  whole(r, 4000);
  assert.ok(opened.filter((p) => p.startsWith("text/")).length <= 3, String(opened.length));
  assert.ok(r.ungraded.every((u) => /allowance ran out/.test(u.reason)));
});

await t("a page whose passages do not fit has none, and the answer may still be kept", async () => {
  const s = standin({ judge, answer: ({ questions }) => (questions.passage ? { status: 413, code: "too_large" } : null) });
  const r = await run(corpus([{ text: "ANSWER." }, ...filler(3)]), s);
  assert.equal(r.graded.get("d0000").quote, undefined);
  assert.equal(incomplete(r), false);
});

await t("losing only the second model costs its opinions, not the read", async () => {
  const docs = filler(60);
  docs[2] = { text: "HALF refused." };
  docs[9] = { text: "DOUBT." };
  const s = standin({ judge, answer: ({ model }) => (model.startsWith("gemini") ? { status: 409, code: "model_not_served" } : null) });
  const r = await run(corpus(docs), s);
  whole(r, 60);
  assert.equal(r.stopped, null);
  assert.equal(r.graded.size, 59);
  assert.equal(incomplete(r), true);
});

await t("one bad call is resent; a page that keeps failing is named and the answer is not kept", async () => {
  let once = true;
  const s = standin({ judge, answer: ({ state }) => (/number 3\./.test(state) ? { status: 502, code: "unavailable" } : /number 5\./.test(state) && once ? ((once = false), { status: 504, code: "timeout" }) : null) });
  const r = await run(corpus(filler(9)), s);
  whole(r, 9);
  assert.equal(r.graded.size, 8);
  assert.match(r.ungraded[0].reason, /^the call failed 6 times/);
  assert.equal(incomplete(r), true);
});

await t("only the branch asked for is read", async () => {
  const docs = [{ url: "https://example.test/a/1", text: "ANSWER one." }, { url: "https://example.test/b/1", text: "ANSWER two." }];
  const s = standin({ judge });
  const src = corpus(docs);
  const r = await run(src, s, { scope: { prefixes: ["/a/"] } });
  whole(r, 1);
  assert.ok(s.st.posts.every((p) => !/two/.test(p.state)));
});

await t("the letter is the best one at least half the probability stands at or above", () => {
  assert.equal(letterOf([0, 0, 0, 0.5, 0.5]), "A");
  assert.equal(letterOf([0, 0, 0.3, 0.3, 0.4]), "B");
  assert.equal(letterOf([0.45, 0.05, 0.5, 0, 0]), "C");
  assert.equal(letterOf([0.6, 0.4, 0, 0, 0]), "F");
  assert.equal(LEVELS.length, 5);
  assert.ok(LEVELS.every((l) => !/^[A-F] — /.test(l)));
});

await t("unsure means near the line; far from it, being unsure changes nothing", () => {
  const j = (o) => ({ grade: "F", score: 0.2, confidence: 0.95, answers: 0, sense: 0, model: "m", ...o });
  assert.equal(unsure(j({})), false);
  assert.equal(unsure(j({ confidence: 0.5, score: 0.5 })), false);
  assert.equal(unsure(j({ grade: "C", confidence: 0.5, score: 2.4 })), true);
  assert.equal(unsure(j({ grade: "A", score: 3.9, answers: 0.9, sense: 0.9 })), false);
  assert.equal(unsure(j({ grade: "A", score: 3.9, answers: 0.9, sense: 0.2 })), true);
  const many = Array.from({ length: 500 }, (_, i) => ({ id: String(i), j: j({ grade: "C", confidence: 0.5, score: 1.5 + (i % 200) / 100 }) }));
  const pool = secondPool(many);
  assert.equal(pool.length, SECOND_MAX);
  assert.ok(Math.abs(pool[0].j.score - 2.5) <= Math.abs(pool.at(-1).j.score - 2.5));
});

await t("windows cover the text, stay under the limit, and never split a character", () => {
  for (const text of [
    Array.from({ length: 50_000 }, (_, i) => `word${i}`).join(" "),
    Array.from({ length: 9_000 }, (_, i) => `漢字${i}かな。`).join(""),
    Array.from({ length: 12_000 }, (_, i) => `😀😀😀${i}`).join(""),
    Array.from({ length: 60_000 }, (_, i) => String(i)).join(""),
  ]) {
    const ws = windowsOf(text);
    assert.ok(ws.length > 1);
    let at = 0;
    for (const w of ws) {
      assert.ok(tokensOf(w) <= WINDOW_TOKENS + 1);
      assert.ok(w.isWellFormed(), "no half character");
      const i = text.indexOf(w);
      assert.ok(i >= 0 && i <= at, "no gap");
      at = Math.max(at, i + w.length);
    }
    assert.equal(at, text.length);
  }
  assert.deepEqual(windowsOf("short"), ["short"]);
  assert.equal(statesOf({ id: "x", url: "u", title: "t", words: 1 }, "short").length, 1);
});

await t("passages: whole text, few enough to be options, on every shape of page", () => {
  for (const text of ["One. Two. Three.", "line\n".repeat(5000), "x".repeat(90_000), "A sentence of some length goes here. ".repeat(2500), "漢字です。".repeat(4000)]) {
    const ps = passagesOf(text);
    assert.ok(ps.length >= 1 && ps.length <= PASSAGES_MAX, String(ps.length));
    assert.equal(ps.join("").replace(/\s/g, "").length, text.replace(/\s/g, "").length, "nothing dropped");
    const n = Object.keys(evidenceAsk("q", "t", ps).questions.passage.options).length;
    assert.ok(n >= 2 && n <= 255);
  }
});

await t("an answer that is not what was asked for is unreadable, never a low grade", () => {
  const q = judgeQuestions("q");
  assert.equal(readAnswer(q.grade, { type: "score", probabilities: { 0: 1 } }), null);
  assert.equal(readAnswer(q.grade, { type: "score", probabilities: { 0: 0, 1: 0, 2: 0, 3: 0, 4: 0 } }), null);
  assert.equal(readAnswer(q.grade, { type: "noul", noul: 1 }), null);
  assert.equal(readAnswer(q.sense, { type: "noul", noul: null }), null);
  assert.equal(readAnswer({ type: "choice", instructions: "", options: { none: "x" } }, { type: "choice", choice: "toString" }), null);
  assert.equal(readAnswer(q.sense, { type: "noul", noul: 0.4, confidence: null }).p, 0.4);
});

await t("every code of §15.24 is acted on as its row says", () => {
  const want = {
    not_switched_on: "off", unauthenticated: "off", key_not_allowed: "off", bad_request: "bad", paid_not_available: "bad", model_not_served: "off",
    too_large: "too_large", content_refused: "refused", allowance_out: "allowance", rate_limited: "rate", overloaded: "rate", unavailable: "transient", timeout: "transient", key_unavailable: "key",
  };
  for (const [c, w] of Object.entries(want)) assert.equal(codeOf(503, c), w, c);
  assert.equal(codeOf(404, ""), "off", "an address not there yet");
  assert.equal(codeOf(500, ""), "transient");
});

await t("who reads: the plan when it can; the grader, with the reason, when it cannot", async () => {
  const who = (o, key = "bw_test") => readerNow(bwDecider({ fetch: standin({ judge, ...o }).fetch, key: () => key }));
  assert.deepEqual(await who({}), { kind: "decision", plan: "opencode", prices: { first: 0.021, second: 0.1 }, second: "gemini-decision-2", leftUsd: null });
  assert.deepEqual(await who({ out: true }), { kind: "grader", why: "out", resetsAt: "2026-12-28T00:00:00.000Z" });
  assert.equal((await who({ off: true })).kind, "grader");
  assert.equal((await who({}, "bw_dead")).kind, "grader");
  assert.equal((await who({}, "")).kind, "grader");
  assert.equal((await who({ unlisted: ["jev-1.16"] })).kind, "grader", "never the dear model for every page unasked");
  assert.equal((await who({ unlisted: ["gemini-decision-2"] })).second, null);
  const dead = await readerNow(bwDecider({ fetch: async () => { throw new Error("no network"); }, key: () => "bw_test" }));
  assert.equal(dead.kind, "grader");
});

await t("the hold: no ordinary read uses the plan unless DECISION_READS is exactly on", async () => {
  const who = (o) => readerNow(bwDecider({ fetch: standin({ judge, ...o }).fetch, key: () => "bw_test" }));
  const can = await who({});
  assert.deepEqual(unlessHeld(can, "on"), can, "the switch opens it");
  for (const v of [undefined, "", "off", "true", "ON", "on "]) assert.deepEqual(unlessHeld(can, v), { kind: "grader", why: "held", resetsAt: null }, String(v));
  const out = await who({ out: true });
  assert.deepEqual(unlessHeld(out, undefined), out, "the reason already there is kept");
  // Every place that asks who reads goes through the hold.
  const src = readFileSync(new URL("../src/noragsearch.ts", import.meta.url), "utf8");
  const asks = src.match(/await readerNow\(/g).length;
  assert.equal(asks, 2);
  assert.equal(src.match(/unlessHeld\(await readerNow\([^;]*process\.env\.DECISION_READS\)/g).length, asks);
});

await t("a read that what is left would not cover is not started on the plan", async () => {
  const who = (left) => readerNow(bwDecider({ fetch: standin({ judge, left }).fetch, key: () => "bw_test" }));
  const tally = { docs: 1000, tokensEst: 1_700_000 };
  const est = estimateDecide(tally, 0.021, 0.1, "q").listUsd;
  assert.equal(fitting(await who(est * 1.12), tally, "q").kind, "decision");
  assert.deepEqual(fitting(await who(est - 0.01), tally, "q"), { kind: "grader", why: "short", resetsAt: null, leftUsd: est - 0.01, wouldTakeUsd: est });
  assert.equal(fitting(await who(est * 1.05), tally, "q").kind, "grader", "a little room is kept");
  assert.equal(fitting(await who(undefined), tally, "q").kind, "decision", "not said is unknown, not nought");
  assert.equal(fitting(await who(0), tally, "q").kind, "grader");
});

await t("the estimate is an upper bound on what a read takes", async () => {
  const docs = [...filler(120), { text: "Plain filler sentence here. ".repeat(9000) }];
  for (let i = 0; i < 12; i++) docs[i] = { text: "DOUBT. " + "Words follow here. ".repeat(60) };
  const src = corpus(docs);
  const query = "how do I descale an espresso machine ".repeat(14).trim();
  const est = estimateDecide(await scopeTally(src, { prefixes: [] }), 0.021, 0.1, query);
  const r = await run(src, standin({ judge }), { query });
  assert.equal(r.stopped, null);
  assert.ok(r.stats.listUsd <= est.listUsd, `${r.stats.listUsd} > ${est.listUsd}`);
  assert.ok(est.listUsd < r.stats.listUsd * 3, `${est.listUsd} is far over ${r.stats.listUsd}`);
});

await t("the page's shape: either model's A or B, whole counts, money nought", async () => {
  const docs = filler(30);
  docs[3] = { text: "DOUBT." };
  docs[5] = { text: "ANSWER." };
  const r = await run(corpus(docs), standin({ judge }));
  const x = shapeDecision(r, { domain: "example.test", version: 3, query: "q", language: "en", estimateUsd: 0.1, ceilingUsd: 0.5, corpusDocs: 30 });
  assert.equal(x.reader, "decision");
  assert.deepEqual(x.rows.map((y) => y.id).sort(), ["d0003", "d0005"]);
  assert.equal(x.costUsd, 0);
  assert.equal(x.decision.listUsd, r.stats.listUsd);
  assert.equal(JSON.stringify(x).includes("undefined"), false);
  const undef = (o) => o && typeof o === "object" ? Object.values(o).some((v) => v === undefined || undef(v)) : false;
  assert.equal(undef(x), false, "Firestore refuses undefined");
});

await t("an answer's key follows what changes it, and not the interface language", () => {
  const k = (...a) => decideKey(...a);
  const base = k("q", "a.test", 1, "jev-1.16", "gemini-decision-2");
  assert.equal(base, k("Q", "a.test", 1, "jev-1.16", "gemini-decision-2"));
  assert.notEqual(base, k("q", "a.test", 2, "jev-1.16", "gemini-decision-2"));
  assert.notEqual(base, k("q", "a.test", 1, "jev-1.16", null));
  assert.notEqual(base, k("q", "a.test", 1, "jev-1.16", "gemini-decision-2", { prefixes: ["/x/"] }));
});

await t("nothing here can reach a model but through bloomwinnow, or ask it to spend money", () => {
  for (const f of ["decide.ts", "noragDecide.ts", "noragCorpus.ts"]) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /generativelanguage|openrouter\.ai|opencode\.ai|from "\.\/gemini/, f);
    assert.doesNotMatch(src, /allowPaid: true/, f);
  }
  assert.ok(new DecideError("off", "x") instanceof Error);
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
