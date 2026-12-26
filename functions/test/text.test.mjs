// The junk guard decides whether a page has usable text at all: it gates reading time,
// summaries and everything downstream. It once rejected every Chinese and Japanese page.
import { strict as assert } from "node:assert";
import {
  proseShare,
  WORDLIKE_SHARE_MIN,
  looksLikeJunkText,
  countWords,
  sliceToBytes,
  textForStorage,
  MAX_TEXT_BYTES,
  MAX_TEXT_CHARS,
} from "../lib/common.js";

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

const ZH = "在对话里造应用、借记忆读需求：Macaron AI如何用记忆与小工具重新定义AI陪伴？这是一篇关于人工智能产品的分析文章。作者认为，记忆是智能体的关键。";
const JA = "これは人工知能に関する記事です。著者は、記憶が重要だと考えています。";
const EN = "This is an ordinary English paragraph about a subject, written in plain prose with several sentences.";
const DE = "Das Bundesverfassungsgericht hat entschieden, dass Teile des Klimaschutzgesetzes mit dem Grundgesetz unvereinbar sind.";
const JUNK = '<div class="x"><script>var a=1;</script></div> {} [] || && function() {}';
const MARKUP = '<html><head><meta/></head><body><div id="a"><span></span></div></body></html>';

t("prose: a language written without spaces is prose", () => {
  // Split on whitespace this scored 0.00, because a whole Chinese clause is one token and its
  // internal punctuation fails an all-letters test. Every CJK page was discarded as junk.
  assert.ok(proseShare(ZH) > 0.7, `chinese scored ${proseShare(ZH)}`);
  assert.ok(proseShare(JA) > 0.7, `japanese scored ${proseShare(JA)}`);
  assert.equal(looksLikeJunkText(ZH), false);
  assert.equal(looksLikeJunkText(JA), false);
});

t("prose: spaced languages are unaffected", () => {
  assert.ok(proseShare(EN) > 0.7);
  assert.ok(proseShare(DE) > 0.7);
  assert.equal(looksLikeJunkText(EN), false);
  assert.equal(looksLikeJunkText(DE), false);
});

t("prose: markup and script are still rejected", () => {
  assert.ok(proseShare(JUNK) < 0.7, `junk scored ${proseShare(JUNK)}`);
  assert.ok(proseShare(MARKUP) < 0.7, `markup scored ${proseShare(MARKUP)}`);
  assert.equal(looksLikeJunkText(JUNK), true);
  assert.equal(looksLikeJunkText(MARKUP), true);
});

// 2026-12-01: at a floor of 0.7 the guard threw away whole articles and papers (0.633 to 0.705),
// because every comma, bracket and citation mark is a token of its own. An article with citations
// and Markdown must read as prose; commented source code, the most prose-like junk measured
// (116 files, at most 0.563), must not.
const ARTICLE = `# Reading the room: what posture tells a listener
Most of what a listener takes from a speaker arrives before a word is said (Mehrabian, 1972; Knapp et al., 2013). Posture, distance and the angle of the shoulders all signal interest, or its absence – and listeners read them quickly, often within a second [1, 4].
## Why it matters
- **Openness.** Uncrossed arms, a forward lean and a steady gaze read as engagement (Burgoon, 1994).
- **Distance.** Too close feels like pressure; too far, like indifference (Hall, 1966, pp. 110–120).
- **Mirroring.** Partners who match each other’s posture report more rapport, though the effect is small (r ≈ 0.2).
See also: [Eye contact](#eye-contact), [Tone of voice](#tone) and “Gestures”, below.`;
const COMMENTED_CODE = `/**
 * Returns the cached client for this project, creating it on first use.
 * The client is shared by every request in this instance.
 */
export function clientFor(projectId) {
  if (!cache.has(projectId)) {
    // A new client reads its credentials from the environment.
    cache.set(projectId, new Client({ projectId, retries: 3 }));
  }
  return cache.get(projectId);
}`;

t("prose: an article with citations and Markdown is prose, not junk", () => {
  const s = proseShare(ARTICLE);
  assert.ok(s > WORDLIKE_SHARE_MIN && s < 0.7, `the fixture must sit in the band the old floor rejected: ${s}`);
  assert.equal(looksLikeJunkText(ARTICLE), false);
});

t("prose: commented source code is still junk", () => {
  assert.ok(proseShare(COMMENTED_CODE) < WORDLIKE_SHARE_MIN, `code scored ${proseShare(COMMENTED_CODE)}`);
  assert.equal(looksLikeJunkText(COMMENTED_CODE), true);
});

t("prose: empty text is junk, not a division by zero", () => {
  assert.equal(proseShare(""), 0);
  assert.equal(looksLikeJunkText(""), true);
});

t("countWords and proseShare agree about what a word is", () => {
  // Both read the same segmenter, so a page cannot be counted and then thrown away.
  assert.ok(countWords(ZH) > 20);
  assert.equal(looksLikeJunkText(ZH), false);
});

// ---- the storage cap, in the unit Firestore actually counts ----
//
// Every test here is written in a script where a character is not a byte, because that is the
// whole point: the current code passes any test written in Latin.

t("a character count is not a byte count, and the cap is on bytes", () => {
  // The failure this prevents: a string whose LENGTH is inside the limit and whose SIZE is not.
  const zh = "在对话里造应用".repeat(1_000); // 7,000 chars, 21,000 bytes
  assert.equal(zh.length, 7_000);
  assert.equal(Buffer.byteLength(zh, "utf8"), 21_000);
  const cut = sliceToBytes(zh, 10_000);
  assert.ok(Buffer.byteLength(cut, "utf8") <= 10_000, "byte ceiling exceeded");
  assert.ok(cut.length < zh.length, "nothing was cut");
});

t("the ceiling holds for any input, which is what makes it safe by construction", () => {
  // The real guarantee: not that today's number happens to fit, but that the output cannot
  // exceed the ceiling whatever arrives — so raising the character cap for model input cannot
  // silently break a write.
  for (const unit of ["a", "é", "在", "👍", "ก"]) {
    const huge = unit.repeat(500_000);
    const out = textForStorage(huge);
    assert.ok(
      Buffer.byteLength(out, "utf8") <= MAX_TEXT_BYTES,
      `${unit}: ${Buffer.byteLength(out, "utf8")} bytes exceeds ${MAX_TEXT_BYTES}`
    );
    assert.ok(out.length <= MAX_TEXT_CHARS, `${unit}: character cap not applied`);
  }
});

t("raising the character cap cannot break the write", () => {
  // Stated as the scenario rather than the mechanism, because the scenario is what someone will
  // actually do: tune MAX_TEXT_CHARS up for long books, knowing nothing about Firestore.
  const asIfRaised = 400_000;
  const zh = "在".repeat(asIfRaised);
  assert.ok(Buffer.byteLength(zh, "utf8") > MAX_TEXT_BYTES, "fixture is not big enough to matter");
  assert.ok(Buffer.byteLength(sliceToBytes(zh, MAX_TEXT_BYTES), "utf8") <= MAX_TEXT_BYTES);
});

t("a multi-byte character is dropped whole, never halved", () => {
  // Slicing a Buffer instead would cut mid-sequence and store a replacement character — or a
  // lone surrogate, which Firestore rejects outright.
  const emoji = "👍".repeat(1_000); // 4 bytes each, two code units each
  const cut = sliceToBytes(emoji, 1_001); // deliberately not a multiple of 4
  assert.ok(Buffer.byteLength(cut, "utf8") <= 1_001);
  assert.equal(Buffer.byteLength(cut, "utf8") % 4, 0, "cut mid-character");
  assert.doesNotMatch(cut, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, "left a lone high surrogate");
  assert.doesNotMatch(cut, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, "left a lone low surrogate");
});

t("text that already fits is returned untouched", () => {
  // The cap must not rewrite or normalise anything on the ordinary path.
  const s = "A short English page about canal locks.";
  assert.equal(sliceToBytes(s, MAX_TEXT_BYTES), s);
  assert.equal(textForStorage(s), s);
  assert.equal(sliceToBytes("", 10), "");
});

t("the byte ceiling leaves room for the rest of the document", () => {
  // url, title, word count, flags and Firestore's own per-field overhead all share the 1 MiB.
  assert.ok(MAX_TEXT_BYTES < 1_048_576, "no headroom at all");
  assert.ok(1_048_576 - MAX_TEXT_BYTES > 100_000, "headroom is thinner than it looks");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
