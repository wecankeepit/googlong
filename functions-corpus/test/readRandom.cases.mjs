// The thousand random queries of the read tests, asked in `RANDOM_FILES` files that can run side by side: they took
// 67 of read.test.mjs's 84 seconds. read.test.mjs checks that the shares are the whole thousand, once each.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { indexPart } from "../lib/read/build.js";
import { genDocs, rng, FUNCTION_WORDS, PHRASES } from "../scripts/read-corpus-gen.mjs";
import { c, corpus, D, same, t } from "./read.shared.mjs";

export const RANDOM_QUERIES = 1_000;
export const RANDOM_FILES = 6;

/** Queries `[from, to)` of the thousand that file `k` of `RANDOM_FILES` asks. */
export const shareOf = (k) => [Math.floor((RANDOM_QUERIES * (k - 1)) / RANDOM_FILES), Math.floor((RANDOM_QUERIES * k) / RANDOM_FILES)];

/** One file's share. Every file builds the same corpus and draws the same thousand queries; only which it asks differs. */
export const randomCases = (k) => t(`random corpora, share ${k} of ${RANDOM_FILES}: hundreds of documents over two parts, a thousand generated queries, every answer equal to the scan`, async () => {
  const vocab = [...FUNCTION_WORDS, ...Array.from({ length: 3_000 }, (_, i) => `w${i.toString(36)}`), "boxes", "box", "pages"];
  const docs = [...genDocs({ n: 400, seed: 11, vocab, meanWords: 120, sigma: 0.8, cjk: 0.05, sections: 12 })].map((d) => ({ ...d, crawl: "CC-MAIN-2025-05", source: "cc" }));
  // Part 2 re-captures a fifth of part 1's pages with new text, and adds its own.
  const again = docs.slice(0, 40).map((d, i) => ({ ...d, text: `${d.text} recaptured ${i}`, capturedAt: "2026-01-01T00:00:00Z" }));
  const f = await corpus([docs.slice(0, 250), [...docs.slice(250), ...again]]);
  for (const p of ["p0", "p1"]) await indexPart(c, f.st, D, p, f.indexDir(p));
  const r = rng(5);
  const words = (d) => d.text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const any = () => docs[Math.floor(r() * docs.length)];
  const qs = [];
  for (let i = 0; i < 250; i++) {
    const w = words(any());
    const a = w[Math.floor(r() * w.length)] ?? "x";
    const b = w[Math.floor(r() * w.length)] ?? "y";
    const at = Math.floor(r() * w.length);
    const phrase = w.slice(at, at + 2 + Math.floor(r() * 2)).join(" ");
    const cut = phrase.slice(1, -1);
    qs.push(a, `${a} ${b}`, `"${phrase}"`, `"${cut}"`, `${a} OR ${b} -${vocab[Math.floor(r() * 40)]}`, `"${PHRASES[i % PHRASES.length]}" ${a}`);
  }
  const sels = [{}, { prefixes: ["synth.gov/s0/"] }, { prefixes: ["synth.gov/s1/", "synth.gov/s3/t1"] }];
  assert.ok(qs.length >= RANDOM_QUERIES);
  const [from, to] = shareOf(k);
  for (let n = from; n < to; n++) for (const v of f.versions) await same(f, v, qs[n], sels[n % sels.length], `#${n}`);
});
