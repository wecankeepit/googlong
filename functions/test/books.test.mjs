// Recognising a Google Books volume by its URL.
//
// Scholar returns these as ordinary results and their landing pages carry no readable text, so
// they sat unmeasured — no length, on a card whose whole point is length. The catalogue knows
// the page count; this is what decides whether to ask it.
//
// The negative cases matter more than the positive ones: a parser that is too eager would send
// a Books API call for every google.com URL in a SERP.
import { strict as assert } from "node:assert";
import { googleBooksVolumeId, wordsPerPage } from "../lib/adapters/books.js";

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

t("the volume id is read from a Google Books url", () => {
  // The observed hit: Scholar's first result for "Donald trump".
  assert.equal(
    googleBooksVolumeId("https://books.google.com/books?id=j3qODQAAQBAJ&printsec=frontcover"),
    "j3qODQAAQBAJ"
  );
  assert.equal(googleBooksVolumeId("https://books.google.co.uk/books?id=j3qODQAAQBAJ"), "j3qODQAAQBAJ");
  assert.equal(googleBooksVolumeId("https://www.google.com/books/edition/_/j3qODQAAQBAJ?id=j3qODQAAQBAJ"), "j3qODQAAQBAJ");
});

t("a Google url that is not a book is not treated as one", () => {
  // Otherwise every google.com result in a SERP buys a Books API call.
  assert.equal(googleBooksVolumeId("https://www.google.com/search?q=trump&id=abcdef"), null);
  assert.equal(googleBooksVolumeId("https://scholar.google.com/citations?id=abcdefgh"), null);
});

t("another site's books path is not Google's", () => {
  assert.equal(googleBooksVolumeId("https://books.example.org/books?id=j3qODQAAQBAJ"), null);
  assert.equal(googleBooksVolumeId("https://notgoogle.com/books?id=j3qODQAAQBAJ"), null);
  // A hostname that merely ends in something google-ish must not pass.
  assert.equal(googleBooksVolumeId("https://evilgoogle.com/books?id=j3qODQAAQBAJ"), null);
});

t("a books url with no id, or a malformed one, yields nothing", () => {
  assert.equal(googleBooksVolumeId("https://books.google.com/books?q=trump"), null);
  assert.equal(googleBooksVolumeId("https://books.google.com/books?id=short"), null);
  assert.equal(googleBooksVolumeId("https://books.google.com/books?id=has%20a%20space"), null);
  assert.equal(googleBooksVolumeId("not a url"), null);
  assert.equal(googleBooksVolumeId(""), null);
});

t("a measured volume uses the same words-per-page rule as the books source", () => {
  // The point of routing through wordsPerPage: a novel and a monograph do not read at the same
  // words per page, and a book that arrives via Scholar should not be measured differently
  // from the same book arriving via the books source.
  assert.equal(wordsPerPage(["Fiction"]), 340);
  assert.equal(wordsPerPage(["History"]), 300);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
