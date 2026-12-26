// The page summary's instruction is the whole behaviour of that function: nothing else decides
// what the reader is told about a hit. A prompt edited away would pass every other test here.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  NAMING_RULE,
  SUMMARY_INSTRUCTION,
  TITLE_TRANSLATION,
  countingRewrite,
  priorSummary,
  summaryKey,
} from "../lib/enrich.js";

// The other five prompts are built inside their own functions and are not exported, so the only
// way to assert anything about ALL of them is to read the module. That is worth doing here: the
// bug being fixed was one sentence repeated six times, and a fix that reaches five of the six
// leaves the sixth quietly producing "the programme discusses the query".
const MODULE = readFileSync(new URL("../lib/enrich.js", import.meta.url), "utf8");
// Comments are stripped before the module is searched. The question these tests ask is what
// the PROMPTS say, and the comment explaining why the old ban was removed necessarily quotes
// it — without this, the fix's own documentation would fail the test that checks the fix.
// Line comments only when `//` opens a line, so a URL inside a prompt survives.
const PROMPTS = MODULE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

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

t("summary: asks for the thing to be named concretely, not categorised", () => {
  assert.match(SUMMARY_INSTRUCTION, /what kind of work, from which outlet or author/i);
  assert.match(SUMMARY_INSTRUCTION, /involving whom, dated when/i);
});

t("summary: forbids inventing a name or a date", () => {
  assert.match(SUMMARY_INSTRUCTION, /never invent a name or a date/i);
});

t("summary: asks for what bears on the search, not the topic restated", () => {
  assert.match(SUMMARY_INSTRUCTION, /specific claims, facts, names, numbers/i);
  assert.match(SUMMARY_INSTRUCTION, /Not the topic restated/i);
});

t("summary: still says plainly when only a teaser was visible", () => {
  assert.match(SUMMARY_INSTRUCTION, /only a teaser is visible/i);
});

t("naming: the subject is named, not talked around", () => {
  // The rule this replaced said "never restate the search query", and the model obeyed it by
  // refusing to name the subject at all: "the former president", "this individual", "a
  // particular political figure", and at worst "the programme discusses the query". A summary
  // that will not say who it is about is not a summary.
  assert.match(NAMING_RULE, /Name people, works, places and terms plainly/i);
  assert.match(NAMING_RULE, /including any that appear in the search/i);
  assert.ok(SUMMARY_INSTRUCTION.includes(NAMING_RULE), "the page prompt dropped the naming rule");
});

t("naming: padding about relevance is still banned, which is what was worth banning", () => {
  assert.match(NAMING_RULE, /relevant to the query/i);
  assert.match(NAMING_RULE, /a good resource/i);
  assert.match(NAMING_RULE, /worth reading/i);
});

t("naming: no prompt anywhere still forbids restating the query", () => {
  // Six prompts carried the old sentence. Asserting on the exported one alone would pass while
  // five others went on producing circumlocutions, so this asks the whole module.
  assert.doesNotMatch(PROMPTS, /never restate/i);
});

t("naming: every summarising prompt uses the one shared rule", () => {
  const uses = PROMPTS.split("NAMING_RULE").length - 1;
  assert.ok(uses >= 7, `NAMING_RULE appears ${uses} times; expected a declaration and six uses`);
});

t("naming: the honesty clauses on partial evidence survived the rewrite", () => {
  // tv, video and podcast often see fragments rather than the work. Losing these would turn a
  // caption match into a confident description of a programme nobody read.
  assert.match(PROMPTS, /Say only what the fragments support/);
  assert.match(PROMPTS, /Say only what the given text supports/);
  assert.match(PROMPTS, /Say only what the title supports/);
});

t("summary: one or two sentences at sixty words", () => {
  assert.match(SUMMARY_INSTRUCTION, /at most 60 words/i);
});

t("cache: the prompt version changes the key, so old summaries retire lazily", () => {
  const a = summaryKey("15", "en", "", "https://example.org/x", "rag");
  const b = summaryKey("16", "en", "", "https://example.org/x", "rag");
  assert.notEqual(a, b);
});

t("cache: language, kind, url and query each change the key", () => {
  const base = summaryKey("16", "en", "", "https://example.org/x", "rag");
  assert.notEqual(base, summaryKey("16", "de", "", "https://example.org/x", "rag"));
  assert.notEqual(base, summaryKey("16", "en", "book", "https://example.org/x", "rag"));
  assert.notEqual(base, summaryKey("16", "en", "", "https://example.org/y", "rag"));
  assert.notEqual(base, summaryKey("16", "en", "", "https://example.org/x", "other"));
});

t("cache: the same inputs give the same key", () => {
  assert.equal(
    summaryKey("16", "en", "", "https://example.org/x", "rag"),
    summaryKey("16", "en", "", "https://example.org/x", "rag")
  );
});

t("broadcast: the prompt never calls the search terms \"the query\"", () => {
  // Removing the ban was not enough. The broadcast prompt's own prose said "each moment the
  // query was said" and "where the query appears", which handed the model the phrase — and it
  // used it: 'The query "Donald Trump" was repeated multiple times during a discussion'.
  const broadcast = PROMPTS.slice(PROMPTS.indexOf("This result is a TV BROADCAST"));
  const body = broadcast.slice(0, broadcast.indexOf("`;"));
  assert.doesNotMatch(body, /the query/i);
});

t("broadcast: describing the match is banned, not just paraphrased", () => {
  // "Donald Trump was mentioned repeatedly" is a fact about the search, not the programme, and
  // the reader already knows the words were said or the result would not be on the page.
  assert.match(PROMPTS, /Describe the PROGRAMME, never the search/);
  assert.match(PROMPTS, /Never write that a name or phrase was mentioned, said, repeated, or appears/);
});

// ---- titles in the reader's language ----

t("title: every prompt that returns one asks for its language and translation", () => {
  // Six prompts return a title — page, snippet-only, book, video, podcast, broadcast — and a
  // fix that reaches five of them leaves one source rendering Cyrillic to an English reader.
  const asks = PROMPTS.split("${TITLE_TRANSLATION}").length - 1;
  const titleLines = PROMPTS.split('- "title": ').length - 1;
  assert.equal(asks, titleLines, `${titleLines} prompts return a title but ${asks} ask for the translation`);
  assert.ok(titleLines >= 6, `expected at least six title prompts, found ${titleLines}`);
});

t("title: every response schema declares both fields, and requires them", () => {
  // Without the schema entry the model may simply omit them, and the card silently goes back to
  // showing the published title — a regression with no error anywhere.
  const declared = PROMPTS.split('title: { type: "STRING" },').length - 1;
  const lang = PROMPTS.split('titleLang: { type: "STRING" },').length - 1;
  const translated = PROMPTS.split('titleTranslated: { type: "STRING" },').length - 1;
  assert.equal(lang, declared, "a schema declares title without titleLang");
  assert.equal(translated, declared, "a schema declares title without titleTranslated");
  const required = PROMPTS.split('required: ["title",').length - 1;
  const requiredBoth = PROMPTS.split('required: ["title", "titleLang", "titleTranslated",').length - 1;
  assert.equal(requiredBoth, required, "a required list names title without the two new fields");
});

t("title: the instruction keeps names and code untranslated", () => {
  // "Qwen3.5-4B" IS the search; a translated version of it would be a different string.
  assert.match(TITLE_TRANSLATION, /Leave product names, proper nouns, model names, version numbers and code exactly as they are/);
  assert.match(TITLE_TRANSLATION, /Qwen3\.5-4B" is never translated/);
});

t("title: publisher suffixes are translated, not left as decoration", () => {
  // The actual failing row: the Cyrillic tail is the part that says whose site it is.
  assert.match(TITLE_TRANSLATION, /including a site or publisher suffix/);
  assert.match(TITLE_TRANSLATION, /Bulgarian Badminton Federation/);
});

t("title: an already-translated title comes back unchanged, so no parenthetical is shown", () => {
  assert.match(TITLE_TRANSLATION, /return it unchanged, character for character/);
});

t("title: \"und\" is offered for a language the model cannot place", () => {
  assert.match(TITLE_TRANSLATION, /Use "und" if you genuinely cannot tell/);
});

t("title: the published title still stays as published", () => {
  // It is the citation form and the link's hover text; only the DISPLAY changes.
  assert.match(PROMPTS, /stays in the work's own language exactly as published/);
  assert.match(PROMPTS, /"titleTranslated" is where the reader's version goes/);
});

t("title: the prompt version moved, so old summaries regenerate on view", () => {
  // Titles in the reader's language shipped at 20; a revert below that would silently serve
  // cached summaries with no translation in them.
  const m = /const PROMPT_VERSION = "(\d+)"/.exec(MODULE);
  assert.ok(m, "PROMPT_VERSION not found");
  assert.ok(Number(m[1]) >= 20, `PROMPT_VERSION is ${m[1]}, below the version that added titles`);
});


// ---------- the re-pay counter ----------
//
// The instrument the `summaries` measurement asked for and could not find. Both `summaries` and
// `searches` overwrite in place with no counter, and `createdAt` is the LAST write — so nothing
// stored separated a first purchase from a re-purchase, and the re-pay rate was underivable. The
// tell was an oldest document of 12 days in a 4312-document collection: a fact about rewriting
// wearing the shape of a fact about age.

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_700_000_000_000;
const doc = (over = {}) => ({ page: {}, createdAt: NOW - 2 * DAY, ...over });

t("a first write carries no counter at all, so it cannot be read as a re-pay", () => {
  const written = countingRewrite({ page: {} }, priorSummary(undefined, NOW, DAY), NOW);
  assert.equal("rewrites" in written, false);
  assert.equal(written.createdAt, NOW);
});

t("written once, then rewritten past the window, counts one", () => {
  const prior = priorSummary(doc(), NOW, DAY);
  assert.deepEqual({ fresh: prior.fresh, stale: prior.stale }, { fresh: false, stale: true });
  assert.equal(countingRewrite({ page: {} }, prior, NOW).rewrites, 1);
});

t("written once, then read inside the window, never reaches a write", () => {
  const prior = priorSummary(doc({ createdAt: NOW - DAY / 2 }), NOW, DAY);
  assert.equal(prior.fresh, true);
  assert.equal(prior.stale, false);
  // And if one were forced anyway, a fresh prior is not a re-pay.
  assert.equal("rewrites" in countingRewrite({ page: {} }, prior, NOW), false);
});

// **The assertion the measurement actually needed.** The whole reason the rate was underivable is
// that `createdAt` cannot answer the question: it is the last write, so a document bought once and
// a document bought five times look identical through it.
t("a re-paid document and a first-bought one differ in the document alone, without createdAt", () => {
  const first = countingRewrite({ page: {} }, priorSummary(undefined, NOW, DAY), NOW);
  const repaid = countingRewrite({ page: {} }, priorSummary(doc(), NOW, DAY), NOW);
  assert.equal(first.createdAt, repaid.createdAt, "createdAt cannot tell them apart — that is the defect");
  assert.notEqual(first.rewrites ?? 0, repaid.rewrites, "the counter can");
});

t("the count accumulates across re-pays rather than resetting to one", () => {
  assert.equal(countingRewrite({}, priorSummary(doc({ rewrites: 4 }), NOW, DAY), NOW).rewrites, 5);
});

t("a version bump is not a re-pay, and needs no special case to avoid being one", () => {
  // `summaryKey` leads with PROMPT_VERSION, so a bump lands on a DIFFERENT key with no prior
  // document — a first write by construction. This asserts the property the counter leans on.
  const a = summaryKey("20", "en", "", "https://x.test/p", "q");
  const b = summaryKey("21", "en", "", "https://x.test/p", "q");
  assert.notEqual(a, b, "if these ever collide the counter silently starts counting bumps");
  assert.equal("rewrites" in countingRewrite({}, priorSummary(undefined, NOW, DAY), NOW), false);
});

t("a document with no usable createdAt is neither fresh nor a counted re-pay", () => {
  // The old `at`-vs-`createdAt` bug wrote documents this read cannot date. Counting them would put
  // that defect into the statistics dressed as reader behaviour.
  const prior = priorSummary({ page: {} }, NOW, DAY);
  assert.deepEqual({ fresh: prior.fresh, stale: prior.stale }, { fresh: false, stale: false });
  assert.equal("rewrites" in countingRewrite({}, prior, NOW), false);
});

// ---------- the window widened to 30 days (2026-09-18) ----------

t("a document written under the 24-hour regime is servable under the new window", () => {
  // The whole point of the change: 4,179 paid summaries become readable again with nothing
  // rewritten — the same `createdAt`, read against a wider window. If this ever fails, the change
  // bought nothing and the collection is still 97% dead.
  const TEN_DAYS = 10 * 24 * 60 * 60 * 1000;
  const written = NOW - TEN_DAYS;
  assert.equal(priorSummary({ page: {}, createdAt: written }, NOW, 24 * 60 * 60 * 1000).fresh, false, "dead at 24h");
  assert.equal(priorSummary({ page: {}, createdAt: written }, NOW, 30 * 24 * 60 * 60 * 1000).fresh, true, "servable at 30d");
});

t("the shipped window is 30 days, and the comment carries the decision", () => {
  const src = readFileSync(new URL("../src/enrich.ts", import.meta.url), "utf8");
  assert.match(src, /const SUMMARY_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000;/);
  // The decision, its date, the ceiling with its population, and the trade — so the next person to
  // look at the constant finds why it is 30 and not a number someone liked.
  const doc = src.slice(0, src.indexOf("const SUMMARY_TTL_MS"));
  assert.match(doc, /2026-09-18/, "the date");
  assert.match(doc, /4,179 of 4,312/, "the population the ceiling rests on");
  assert.match(doc, /12% of the \$20\s+\*?\s*cap/, "the ceiling");  // the comment wraps mid-phrase
  assert.match(doc, /described by the old summary for up to a month/, "the staleness trade, named");
});

t("the read window and the re-pay counter cannot disagree, because there is one constant", () => {
  // `priorSummary` decides BOTH freshness and whether a regeneration counts as a re-pay. Two
  // numbers would agree until someone widened one: a counter keyed to 24h under a 30-day read would
  // count nothing, and the instrument would report zero re-pays for ever while looking healthy.
  const src = readFileSync(new URL("../src/enrich.ts", import.meta.url), "utf8");
  // Call sites only — `export function priorSummary(` matches the bare name and would inflate this
  // by one, the same way the countingRewrite count did.
  // `[^)]*` truncates on `snap.data()`'s own paren, so the call shape is matched whole.
  const calls = src.match(/= priorSummary\(snap\.data\(\), Date\.now\(\), (\w+)\)/g) ?? [];
  assert.equal(calls.length, 6, "six read sites");
  for (const c of calls) {
    assert.match(c, /SUMMARY_TTL_MS\)$/, `a read site with its own window: ${c}`);
  }
  assert.equal(
    /priorSummary\([^)]*\b\d{2,}\s*\*/.test(src),
    false,
    "no read site passes a literal duration instead of the constant"
  );
});

// A behaviour implemented per-caller is reassuringly untested: there are six summary writers, and a
// counter reaching five of them would under-report for ever with nothing to say so.
t("every summary write goes through the counter, not one of them by hand", () => {
  const src = readFileSync(new URL("../src/enrich.ts", import.meta.url), "utf8");
  const byHand = src
    .split("\n")
    .map((l, i) => [l, i + 1])
    .filter(([l]) => /\.set\(\{/.test(l) && /PAGE_MODEL/.test(l));
  assert.deepEqual(byHand, [], `summary writes bypassing countingRewrite: ${byHand.map(([, i]) => i).join(", ")}`);
  // Call sites only — the declaration matches the bare name and would inflate this by one.
  //
  // **Seven writes across six functions**, because `pageSummary` writes from two branches: the
  // page-text summary and the snippet fallback it drops to when a page yields no text. Counting
  // functions rather than writes would have left that fallback uncounted, which is the branch that
  // fires on exactly the walled and stub pages most likely to be re-fetched.
  assert.equal(
    (src.match(/\.set\(\s*\n?\s*countingRewrite\(/g) ?? []).length,
    7,
    "seven summary writes, seven counted"
  );
  // And the freshness test has one owner now, rather than five copies that agreed until one moved.
  assert.equal(/Date\.now\(\) - \(d\.createdAt as number\) < SUMMARY_TTL_MS/.test(src), false);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
