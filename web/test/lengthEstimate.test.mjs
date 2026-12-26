// Every hit gets a length (src/lengthEstimate.ts): the estimate on the minutes axis, the range rule
// for the slider, and the class figure. Invented hits only. Each "must not" has a control beside it.
import { strict as assert } from "node:assert";
import {
  BOOK_WORDS_PER_PAGE, CLASS_MIN, PAPER_WORDS_PER_PAGE, UNKNOWN_MINUTES,
  answerMinutes, catalogueLabel, classFigure, hitFields, lengthOutside, lengthRows, outsideWindow,
} from "../src/lengthEstimate.ts";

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

const WPM = 250;
const answer = (over = {}) => ({
  unit: "minutes", value: 46, low: 43.7, high: 64.4,
  evidence: { source: "Apple Podcasts search", what: "trackTimeMillis 2760000 (46.0 min)", url: "https://podcasts.apple.com/x" },
  matchedTitle: "Show — Episode", tier: "catalogue", ...over,
});
const hit = (url, over = {}) => ({ url, title: url, kind: undefined, source: "web", author: null, publishedDate: null, ...over });

// ---------- the estimate on the minutes axis ----------

t("minutes as given; the range rounded outwards", () => {
  const e = answerMinutes(answer(), "podcast", WPM);
  assert.equal(e.m, 46);
  assert.equal(e.low, 43);
  assert.equal(e.high, 65);
  assert.equal(e.label, "Apple Podcasts", "the catalogue, not its endpoint");
  assert.equal(e.url, "https://podcasts.apple.com/x");
  assert.equal(e.pages, null);
});

t("pages through the book or the paper constant, then wpm; words through wpm", () => {
  const book = answerMinutes(answer({ unit: "pages", value: 400, low: 360, high: 440 }), "book", WPM);
  assert.equal(book.m, Math.round((400 * BOOK_WORDS_PER_PAGE) / WPM));
  assert.equal(book.pages, 400);
  const paper = answerMinutes(answer({ unit: "pages", value: 20, low: 20, high: 20 }), "paper", WPM);
  assert.equal(paper.m, Math.round((20 * PAPER_WORDS_PER_PAGE) / WPM));
  const words = answerMinutes(answer({ unit: "words", value: 5000, low: 5000, high: 5000 }), "paper", WPM);
  assert.equal(words.m, 20);
  // control: the reader's wpm moves a page estimate and leaves minutes alone
  assert.notEqual(answerMinutes(answer({ unit: "pages", value: 400, low: 400, high: 400 }), "book", 125).m, book.m);
  assert.equal(answerMinutes(answer(), "podcast", 125).m, 46);
});

t("a stated duration keeps its source's name; a link only when the evidence is a URL", () => {
  const s = answerMinutes(answer({ tier: "stated", value: 52, low: 52, high: 52, evidence: { source: "Tapesearch", what: "stated", url: "" } }), "podcast", WPM);
  assert.equal(s.tier, "stated");
  assert.equal(s.label, "Tapesearch");
  assert.equal(s.url, null);
  assert.equal(catalogueLabel("Open Library"), "Open Library");
});

// ---------- effectiveMinutes's place: an estimate only where there is no length ----------

const rowsOf = (results, own, estimates = {}, pending = () => false) =>
  lengthRows(results, { minutesOf: (r) => own[r.url] ?? null, wordsOf: () => 0, estimates, pending, wpm: WPM });

t("a measurement is never replaced by an estimate", () => {
  const r = hit("measured", { kind: "podcast" });
  const [row] = rowsOf([r], { measured: 30 }, { measured: { status: "done", answer: answer() } });
  assert.equal(row.m, 30);
  assert.equal(row.est, null);
  // control: the same answer is taken when there is no measurement
  const [row2] = rowsOf([r], {}, { measured: { status: "done", answer: answer() } });
  assert.equal(row2.m, 46);
  assert.equal(row2.est.tier, "catalogue");
});

t("no length, no answer: unknown, sorted as -1", () => {
  const [row] = rowsOf([hit("x")], {}, { x: { status: "done", answer: null } });
  assert.equal(row.m, UNKNOWN_MINUTES);
  assert.equal(row.est, null);
});

// ---------- the range rule ----------

t("an estimate straddling a window edge stays; one wholly outside goes", () => {
  // window 30–60 minutes
  assert.equal(outsideWindow(20, 35, 30, 60), false, "straddles the floor");
  assert.equal(outsideWindow(55, 90, 30, 60), false, "straddles the ceiling");
  assert.equal(outsideWindow(10, 29, 30, 60), true, "wholly below");
  assert.equal(outsideWindow(61, 90, 30, 60), true, "wholly above");
  assert.equal(outsideWindow(10, 29, null, null), false, "no window hides nothing");
});

t("a measurement behaves as before: its minutes alone decide", () => {
  const est = answerMinutes(answer({ value: 25, low: 20, high: 35 }), "podcast", WPM);
  assert.equal(lengthOutside({ m: 25, est: null }, 30, 60), true, "a measured 25 is outside 30–60");
  assert.equal(lengthOutside({ m: 25, est }, 30, 60), false, "an estimated 25 whose range reaches 35 is not");
  assert.equal(lengthOutside({ m: 30, est: null }, 30, 60), false, "the edge is inside");
  assert.equal(lengthOutside({ m: 61, est: null }, 30, 60), true);
});

t("unknown length is never hidden by the slider", () => {
  assert.equal(lengthOutside({ m: UNKNOWN_MINUTES, est: null }, 30, 60), false);
  assert.equal(lengthOutside({ m: UNKNOWN_MINUTES, est: null }, null, 0), false);
});

// ---------- the class figure ----------

t("class figure: 4 measured gives none; 5 gives the median with p10/p90", () => {
  assert.equal(CLASS_MIN, 5);
  assert.equal(classFigure([10, 20, 30, 40]), null);
  assert.deepEqual(classFigure([10, 20, 30, 40, 50]), { m: 30, low: 14, high: 46 });
  // order does not matter
  assert.deepEqual(classFigure([50, 10, 40, 20, 30]), { m: 30, low: 14, high: 46 });
});

t("in a result set: 4 measured podcasts leave the fifth unknown; 5 give the sixth a class figure", () => {
  const pods = (n) => Array.from({ length: n }, (_, i) => hit(`p${i}`, { kind: "podcast" }));
  const own = { p0: 10, p1: 20, p2: 30, p3: 40, p4: 50 };
  const four = rowsOf([...pods(4), hit("q", { kind: "podcast" })], own);
  assert.equal(four.at(-1).m, UNKNOWN_MINUTES);
  const five = rowsOf([...pods(5), hit("q", { kind: "podcast" })], own);
  const q = five.at(-1);
  assert.equal(q.est.tier, "class");
  assert.equal(q.m, 30);
  assert.equal(q.est.low, 14);
  assert.equal(q.est.high, 46);
  assert.equal(q.est.label, "typical podcast");
});

t("class figures are per kind, drawn from lengths of their own, and wait while the hit is pending", () => {
  const own = { p0: 10, p1: 20, p2: 30, p3: 40, p4: 50 };
  const results = [...Object.keys(own).map((u) => hit(u, { kind: "podcast" })), hit("page")];
  assert.equal(rowsOf(results, own).at(-1).m, UNKNOWN_MINUTES, "five podcasts say nothing about a page");
  const withQ = [...results.slice(0, 5), hit("q", { kind: "podcast" })];
  assert.equal(rowsOf(withQ, own, {}, (r) => r.url === "q").at(-1).m, UNKNOWN_MINUTES, "pending: no class figure yet");
  // a catalogue answer outranks the class figure
  const got = rowsOf(withQ, own, { q: { status: "done", answer: answer({ value: 90, low: 85, high: 120 }) } }).at(-1);
  assert.equal(got.est.tier, "catalogue");
  assert.equal(got.m, 90);
  // estimates do not feed the class figure: four measured plus one estimated is still under five
  const mixed = [
    ...["p0", "p1", "p2", "p3"].map((u) => hit(u, { kind: "podcast" })),
    hit("e", { kind: "podcast" }),
    hit("z", { kind: "podcast" }),
  ];
  const rows = rowsOf(mixed, { p0: 10, p1: 20, p2: 30, p3: 40 }, { e: { status: "done", answer: answer() } });
  assert.equal(rows.at(-1).m, UNKNOWN_MINUTES);
});

// ---------- what the server is sent ----------

t("hitFields carries what identify reads and nothing else", () => {
  const f = hitFields(hit("https://ep.example/1", { kind: "podcast", show: "Show", snippet: "long text", words: 10 }));
  assert.deepEqual(Object.keys(f).sort(), ["author", "doi", "film", "kind", "publishedDate", "show", "source", "title", "url", "venue", "year"]);
  assert.equal(f.show, "Show");
  assert.equal(f.film, null);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
