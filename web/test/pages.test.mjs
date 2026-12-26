// Chunking a sorted list into pages of ten.
//
// Everything about *which* ten go together now lives in the sort key, so this file is small: it
// asserts that chunking is a chunk — the given order, kept, with nothing dropped and nothing
// chosen. The dispersion rule that used to live here, and the eight tests of it, went with the
// bug they could not see: `paginate` picked each page by maximin spread over minutes, which was
// correct while a page was one grade tier and became the whole ordering when it stopped being one.
import { strict as assert } from "node:assert";
import { PAGE_SIZE, chunk } from "../src/pages.ts";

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

t("a page is ten", () => {
  assert.equal(PAGE_SIZE, 10);
});

t("plain chunking preserves the given order exactly", () => {
  const items = [...Array(23).keys()];
  const pages = chunk(items);
  assert.deepEqual(pages.map((p) => p.length), [10, 10, 3]);
  assert.deepEqual(pages.flat(), items);
});

// The shape that let dispersion lose thirteen rows: a page selected by value rather than taken in
// sequence removed every item of that length at once. A chunk cannot do it, which is the point.
t("equal values are not deduplicated away", () => {
  const pages = chunk(Array.from({ length: 23 }, () => 7));
  assert.deepEqual(pages.map((p) => p.length), [10, 10, 3]);
  assert.equal(pages.flat().length, 23);
});

t("a list shorter than a page is one page, and an empty list is no pages", () => {
  assert.deepEqual(chunk([5, 1, 9]), [[5, 1, 9]]);
  assert.deepEqual(chunk([]), []);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
