// What the read tests share: the hand-made documents, the fixed queries, and `same`, which asks the index and the
// brute-force scan the same query and wants the same pages (see read.test.mjs). No tests are here.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts, heldTexts } from "../lib/vendor/publish.js";
import { docId } from "../lib/vendor/clone-parts.js";
import { searchSelection, scanSelection } from "../lib/read/search.js";

let failures = 0;
export async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack ?? e.message}`);
  }
}

export const D = "e.gov";
export const doc = (path, text, title = "t", capturedAt = "2025-01-01T00:00:00Z") => ({ url: `https://www.e.gov${path}`, title, text, capturedAt, crawl: "CC-MAIN-2025-05", words: text.split(/\s+/).length, source: "cc" });

// Every rule of the gate, by hand.
export const HAND1 = [
  doc("/a/boxes", "We packed the boxes and the pages. The university library."),
  doc("/a/universe", "The universe is large. A box of pages."),
  doc("/a/phrase", "Food safety rules are strict; xfood safety is not a word."),
  doc("/a/sep", "food, safety apart: not a phrase here"),
  doc("/a/gpt", "The GPT-4 model and covid-19 data."),
  doc("/a/gpt4o", "The GPT-4o model is another."),
  doc("/a/cafe", "Un café à Zürich, naïve résumé."),
  doc("/b/zh", "我们研究记忆的形成和学习的过程。"),
  doc("/b/ja", "ひらがなとカタカナの記憶について"),
  doc("/b/th", "ภาษาไทยเป็นภาษาที่สวยงาม"),
  doc("/b/old", "This page will be replaced by a newer capture about rockets."),
  doc("/b/dup", "The same text twice."),
  doc("/b/dup2", "The same text twice."),
  // Layout 3: one text, stored once; this address's title is its own (the segment has the line's).
  doc("/b/dup3", "The same text twice.", "zebra stripes"),
];
export const HAND2 = [
  doc("/b/old", "The newer capture is about submarines, not the earlier subject.", "t", "2025-06-01T00:00:00Z"),
  doc("/c/new", "A new section on food safety and machine learning, with GPT-4 notes."),
  doc("/c/boxing", "Boxing and boxed lunches; the box."),
  // A text part 1 stores: this row points there, with its own URL and title.
  doc("/c/lent", "The same text twice.", "okapi"),
];
export const QUERIES = [
  "boxes", "box", "pages", "universe", "university", "\"food safety\"", "\"ood safe\"", "\"safety rules\"", "food safety", "gpt-4", "covid-19", "gpt-4o",
  "cafe", "zurich", "naive resume", "记忆", "记", "学习 过程", "記憶", "ภาษาไทย", "rockets", "submarines", "box -boxes", "box OR rockets", "\"food safety\" -xfood",
  "pages -\"box of\"", "same text", "zebra", "okapi", "lent", "dup2", "zebra -okapi", "same -zebra", "twice -lent", "\"same text\" okapi", "nothing-like-this", "site:e.gov box", "site:other.gov box", "-box", "\"s\"", "\"model\"", "e.gov", "www", "https",
];

const db = await DuckDBInstance.create(":memory:");
export const c = await db.connect();

export async function corpus(parts) {
  const root = mkdtempSync(join(tmpdir(), "read-"));
  const st = objectStoreOf(dirStore(root));
  const versions = [];
  let prev = null;
  for (const [k, docs] of parts.entries()) {
    await writePart(st, { domain: D, part: `p${k}`, docs, shardBytes: 4_000, held: await heldTexts(st, D, prev, docs.map((d) => docId(d.text))) });
    prev = (await publishParts(st, { domain: D, previous: prev, part: `p${k}`, capped: false, scope: [], chunkRows: 7 })).version;
    versions.push(prev);
  }
  return { root, st, versions, indexDir: (p) => join(root, `corpora/${D}/index/${p}`) };
}

export const same = async (f, version, query, selection = {}, at = "") => {
  const got = await searchSelection({ c, reader: f.st, indexDir: f.indexDir, domain: D, version, selection, query });
  const want = await scanSelection({ reader: f.st, domain: D, version, selection, query });
  assert.deepEqual(got.rows.map((r) => r.url), want.rows.map((r) => r.url), `${at} v${version} ${JSON.stringify(selection)} [${query}]`);
  return got;
};

/** Called last in every file that uses `t`: a failure ends the process with 1. */
export function done() {
  if (failures) {
    console.error(`\n${failures} failing`);
    process.exit(1);
  }
}
