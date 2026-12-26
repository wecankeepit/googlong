// Hit-level length lookups (src/lengthLookup.ts): the identity step, the catalogue adapters on
// fixtures cut from real public catalogue answers (test/fixtures/lengths/, captured 2026-11-25),
// and the honest, paced network. Offline. Every "must not" has a positive control beside it.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import {
  ADAPTERS, LENGTH_UA, PACE_MS, apple, crossref, identify, norm, openLibrary, openalex, pacedNet, pagesFromRange, titleMatch, wikidata,
} from "../lib/lengthLookup.js";

let failures = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
const SRC = readFileSync(new URL("../src/lengthLookup.ts", import.meta.url), "utf8");
const FX = Object.fromEntries(
  readdirSync(new URL("./fixtures/lengths/", import.meta.url)).map((f) => [f.replace(/\.json$/, ""), JSON.parse(readFileSync(new URL(`./fixtures/lengths/${f}`, import.meta.url), "utf8"))])
);

/** A Net answering from the fixtures by host and path; the query is the adapter's to get right, or not checked. */
function fixtureNet(byExactUrl = true) {
  const table = new Map();
  for (const fx of Object.values(FX)) {
    table.set(fx.url, fx.response.search ? fx.response.search : fx.response);
    if (fx.response.entitiesUrl) table.set(fx.response.entitiesUrl, fx.response.entities);
  }
  const loose = new Map();
  for (const fx of Object.values(FX)) loose.set(new URL(fx.url).origin + new URL(fx.url).pathname, fx.response);
  const net = {
    urls: [],
    async getJson(url) {
      net.urls.push(url);
      if (byExactUrl) return table.get(url) ?? null;
      return loose.get(new URL(url).origin + new URL(url).pathname) ?? null;
    },
  };
  return net;
}

// ---------- what a hit is ----------

t("identity from the fields a hit carries", () => {
  assert.deepEqual(identify({ kind: "podcast", title: "Stuff You Should Know - How Area 51 Works", show: "Stuff You Should Know", publishedDate: "2019-06-13" }), {
    type: "podcast-episode", show: "Stuff You Should Know", episode: "How Area 51 Works", date: "2019-06-13",
  }, "the show prefix is not part of the episode's title");
  // Scholar "papers" that are books, and one that is a talk.
  assert.equal(identify({ kind: "paper", title: "The Great Gatsby: a novel", url: "https://books.google.com/books?id=abc", author: "FS Fitzgerald" }).type, "book");
  assert.deepEqual(identify({ kind: "paper", title: "The Great Gatsby: a novel", url: "https://books.google.com/books?id=abc", author: "FS Fitzgerald" }), { type: "book", title: "The Great Gatsby", author: "Fitzgerald", year: null });
  assert.equal(identify({ kind: "paper", title: "Your body language may shape who you are", venue: "Filmed June 2012" }).type, "talk");
  assert.equal(identify({ source: "marginalia", title: "x", url: "https://www.ted.com/talks/x" }).type, "talk");
  // Positive control: an ordinary Scholar paper is an article, with the DOI read from its URL.
  assert.deepEqual(identify({ kind: "paper", title: "Molecular structure of nucleic acids", url: "https://www.nature.com/articles/10.1038/171737a0", year: 1953 }), {
    type: "article", title: "Molecular structure of nucleic acids", doi: "10.1038/171737a0", year: 1953,
  });
  // Film and TV, with "(YYYY)" taken off a title.
  assert.deepEqual(identify({ kind: "film", title: "Hitch (2005)", film: { title: "Hitch (2005)", year: null } }), { type: "film", title: "Hitch", year: 2005, wikidata: null });
  assert.deepEqual(identify({ kind: "film", title: "Grey's Anatomy — S3E22", film: { title: "Grey's Anatomy", year: 2005, season: 3, episode: 22, wikidata: "Q438406" } }), {
    type: "tv-episode", series: "Grey's Anatomy", year: 2005, season: 3, episode: 22, wikidata: "Q438406",
  });
  assert.equal(identify({ source: "marginalia", title: "A page", url: "https://example.org/a" }).type, "web-page");
});

t("title matching: equal after normalising, a Scholar title cut with … still matches, a different title does not", () => {
  assert.equal(norm("Episode 1,222: Body-Language!"), "episode 1 222 body language");
  assert.equal(titleMatch("How Area 51 Works", "how area 51 works"), 1);
  assert.ok(titleMatch("Molecular structure of nucleic acids: a structure for…", "Molecular Structure of Nucleic Acids: A Structure for Deoxyribose Nucleic Acid") >= 0.9, "truncated");
  assert.ok(titleMatch("How Area 51 Works", "How Bras Work") < 0.5, "another episode of the same show");
  assert.ok(titleMatch("Molecular Structure of Nucleic Acids", "Molecular Structure of Nucleic Acids: A Structure for Deoxyribose Nucleic Acid") < 0.9, "a short title is not the long one");
});

t("page ranges", () => {
  assert.equal(pagesFromRange("737-738"), 2);
  assert.equal(pagesFromRange("e123-e130"), 8);
  assert.equal(pagesFromRange("1123-45"), 23, "written short");
  assert.equal(pagesFromRange("96", "98"), 3);
  for (const bad of ["765-765", "1966", "", "abc", "10-5000"]) assert.equal(pagesFromRange(bad), null, bad);
});

// ---------- the adapters, on real answers ----------

const AREA51 = { kind: "podcast", title: "Stuff You Should Know - How Area 51 Works", show: "Stuff You Should Know", publishedDate: "2019-06-13" };

t("Apple: the episode, not its 'Selects:' rerun; a date far off is null", async () => {
  const e = await apple.lookup(identify(AREA51), fixtureNet());
  assert.ok(e, "positive control: the original is found");
  assert.equal(e.unit, "minutes");
  assert.equal(Math.round(e.value * 10) / 10, 50.8);
  assert.equal(e.matchedTitle, "Stuff You Should Know — How Area 51 Works", "must not: the Selects rerun");
  assert.ok(e.low < e.value && e.high > e.value * 1.3, "the range allows for inserted ads");
  assert.equal(e.evidence.source, "Apple Podcasts search");
  assert.match(e.evidence.what, /trackTimeMillis \d+/);
  // A hit that IS the rerun matches the rerun.
  const rerun = await apple.lookup(identify({ ...AREA51, title: "Stuff You Should Know - Selects: How Area 51 Works", publishedDate: "2025-09-27" }), fixtureNet(false));
  assert.equal(rerun?.matchedTitle, "Stuff You Should Know — Selects: How Area 51 Works");
  // Doubtful: dated years away from any candidate → null, not the nearest.
  assert.equal(await apple.lookup(identify({ ...AREA51, publishedDate: "2015-01-01" }), fixtureNet()), null);
  // Another episode of the same show is never taken.
  assert.equal(await apple.lookup(identify({ ...AREA51, title: "Stuff You Should Know - How Bras Work", publishedDate: null }), fixtureNet(false)), null);
});

const DNA = { kind: "paper", title: "Molecular structure of nucleic acids: a structure for deoxyribose nucleic acid", year: 1953 };

t("Crossref: by DOI, and by a query that must match title and year", async () => {
  const byDoi = await crossref.lookup({ type: "article", title: "x", doi: "10.1038/171737a0", year: null }, fixtureNet());
  assert.deepEqual([byDoi.unit, byDoi.value, byDoi.evidence.url], ["pages", 2, "https://doi.org/10.1038/171737a0"]);
  const byQuery = await crossref.lookup(identify(DNA), fixtureNet());
  assert.equal(byQuery?.value, 2, "positive control: the 1953 paper's 737-738");
  // Must not: the same title in the wrong year takes a reprint's pages.
  assert.equal(await crossref.lookup(identify({ ...DNA, year: 1990 }), fixtureNet(false)), null);
});

t("OpenAlex: biblio pages, title and year matched", async () => {
  const e = await openalex.lookup(identify(DNA), fixtureNet());
  assert.deepEqual([e?.value, e?.evidence.source], [2, "OpenAlex"]);
  assert.equal(await openalex.lookup(identify({ ...DNA, year: 1980 }), fixtureNet(false)), null, "no edition near 1980");
});

t("Open Library: pages of the matching work by the hit's author; another author is null", async () => {
  const gatsby = { kind: "book", title: "The Great Gatsby", author: "F. Scott Fitzgerald" };
  const e = await openLibrary.lookup(identify(gatsby), fixtureNet());
  assert.deepEqual([e?.value, e?.matchedTitle], [185, "The Great Gatsby"]);
  assert.ok(e.low < 185 && e.high > 185, "editions differ");
  assert.equal(await openLibrary.lookup(identify({ ...gatsby, author: "Ernest Hemingway" }), fixtureNet(false)), null);
});

t("Wikidata: a film by title and year; '(YYYY)' taken off; a TV series without a stated duration is null", async () => {
  const idd = await wikidata.lookup(identify({ kind: "film", title: "Independence Day", film: { title: "Independence Day", year: 1996 } }), fixtureNet());
  assert.deepEqual([idd?.value, idd?.evidence.url], [144, "https://www.wikidata.org/wiki/Q105387"], "144 and 145 are both stated: within 10%, the first is taken");
  // Must not: the same label in another year (the 2016 sequel's label differs, and the 1996 film is out of year).
  assert.equal(await wikidata.lookup(identify({ kind: "film", title: "Independence Day", film: { title: "Independence Day", year: 2016 } }), fixtureNet()), null);
  // The hit's own id is wrong (a cached search resolved the 1996 film to Q6016025, a video game):
  // not trusted, the title-and-year search finds the film.
  const wrongId = await wikidata.lookup(identify({ kind: "film", title: "Independence Day (1996)", film: { title: "Independence Day", year: 1996, wikidata: "Q6016025" } }), fixtureNet());
  assert.equal(wrongId?.value, 144);
  assert.match(wrongId.evidence.what, /Q6016025 is not a film/);
  const hitch = await wikidata.lookup(identify({ kind: "film", title: "Hitch (2005)", film: { title: "Hitch (2005)", year: null } }), fixtureNet());
  assert.deepEqual([hitch?.value, hitch?.matchedTitle], [118, "Hitch"], "a bare label search on 'Hitch (2005)' finds nothing; without the year it does");
  assert.equal(await wikidata.lookup(identify({ kind: "film", title: "Grey's Anatomy — S3E22", film: { title: "Grey's Anatomy", year: 2005, season: 3, episode: 22 } }), fixtureNet()), null, "no stated duration: null, not a guess");
});

// ---------- honest and paced ----------

t("one fixed User-Agent with no email, a pace per host, one back-off on 429", async () => {
  assert.equal(LENGTH_UA, "googlong-lengths/1 (+https://your-project-id.web.app)");
  const code = SRC.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.ok(code.includes("api.crossref.org"), "positive control: the scan reads the adapters' code");
  assert.equal(/@|mailto/.test(code), false, "no email in any request, no Crossref mailto");
  assert.equal(PACE_MS["itunes.apple.com"], 3000);
  let clock = 0;
  const slept = [];
  const fakeClock = { now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; } };
  const seen = [];
  let n = 0;
  const net = pacedNet(async (url, init) => {
    seen.push(init.headers["User-Agent"]);
    n++;
    if (n === 3) return { status: 429, headers: { get: () => "5" }, json: async () => ({}) };
    return { status: 200, json: async () => ({ ok: n }) };
  }, fakeClock);
  await net.getJson("https://itunes.apple.com/search?a=1");
  await net.getJson("https://itunes.apple.com/search?a=2");
  assert.deepEqual(slept, [3000], "the second Apple call waited its 3 s");
  const r = await net.getJson("https://itunes.apple.com/search?a=3");
  assert.deepEqual(r, { ok: 4 }, "a 429 is waited out once (Retry-After 5 s) and asked again");
  assert.ok(slept.includes(5000));
  assert.ok(seen.every((ua) => ua === LENGTH_UA), "every call says who it is, the same way");
  // Never rotated: no browser User-Agent string in the module.
  assert.equal(/Mozilla|Chrome\/|Safari\//.test(SRC), false);
  assert.deepEqual(ADAPTERS.map((a) => a.name), ["apple", "crossref", "openalex", "openlibrary", "wikidata"]);
});

for (const [name, fn] of queue) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}
if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall length lookup tests pass");
