// The display cap on a source's own snippet.
//
// Tapesearch returns the whole episode description, so an uncapped card printed a couple of
// hundred words of sponsor reads and Patreon tiers and buried every result under it. The CJK
// case has its own test because a whitespace split counts a Chinese paragraph as one word and
// would cap nothing at all — the same shape of bug that once scored Chinese prose 0.00 and
// discarded every CJK page in the app.
import { strict as assert } from "node:assert";
import { clampSnippet } from "../src/snippet.ts";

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

t("a short snippet is returned untouched, with no ellipsis", () => {
  const s = "A short description of the episode.";
  assert.equal(clampSnippet(s), s);
});

t("a long snippet is cut to fifty words and says it was cut", () => {
  const out = clampSnippet(Array.from({ length: 200 }, (_, i) => `word${i}`).join(" "));
  assert.equal(out.split(/\s+/).length, 50);
  assert.ok(out.endsWith("…"), "a truncated snippet must show that it is truncated");
  assert.ok(out.startsWith("word0 word1"));
});

t("Chinese is capped by characters, since it has no spaces to count", () => {
  // The whole point: this is one "word" to a whitespace split, so the word cap does nothing
  // and the character cap has to carry it.
  const cjk = "字".repeat(1200);
  const out = clampSnippet(cjk);
  assert.ok(out.length < 450, `Chinese snippet was not capped: ${out.length} chars`);
  assert.ok(out.endsWith("…"));
});

t("a long snippet of short words is still capped by characters", () => {
  // Fifty very long words would otherwise pass the word cap and still overrun the card.
  const out = clampSnippet(Array.from({ length: 50 }, () => "x".repeat(40)).join(" "));
  assert.ok(out.length <= 401, `expected the character cap to bite, got ${out.length}`);
});

t("empty and whitespace-only snippets do not become a lone ellipsis", () => {
  assert.equal(clampSnippet(""), "");
  assert.equal(clampSnippet("   "), "");
  assert.equal(clampSnippet(undefined), "");
});

t("a snippet exactly at the limit is not marked as truncated", () => {
  const s = Array.from({ length: 50 }, (_, i) => `w${i}`).join(" ");
  assert.equal(clampSnippet(s), s);
  assert.ok(!clampSnippet(s).endsWith("…"));
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
