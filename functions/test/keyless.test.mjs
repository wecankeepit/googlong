// The sources that ask for no key (src/adapters/keyless.ts), over answers in the shape each service documents.
import { strict as assert } from "node:assert";
import { applePodcasts, booksFromWorks, crossrefSearch, pagesIn, peertubeSearch, plainText, wikipediaSearch } from "../lib/adapters/keyless.js";

let asked;
const answer = (o, status = 200) => (globalThis.fetch = async (u, init) => ((asked = { url: new URL(String(u)), headers: init.headers }), new Response(JSON.stringify(o), { status })));

assert.equal(plainText('The <span class="searchmatch">Apollo</span> &amp; the&#39;s <jats:p>moon</jats:p>&#x2014;'), "The Apollo & the's moon —".replace(" —", " —"));
assert.equal(plainText(null), "");
assert.deepEqual(["123-145", "123-45", "1", "e12-e19", "9-3", "S1–S4", undefined].map(pagesIn), [23, 23, undefined, 8, undefined, 4, undefined]);

const books = booksFromWorks([{ key: "/works/OL1W", title: "Digital Apollo", author_name: ["David A. Mindell"], number_of_pages_median: 359, edition_count: 5, first_publish_year: 2008 }, { key: "/books/evil", title: "x" }, { key: "/works/OL2W" }], "digital apollo", 10);
assert.equal(books.length, 1);
assert.deepEqual([books[0].url, books[0].pageCount, books[0].pagesSource, books[0].workMatch, books[0].kind], ["https://openlibrary.org/works/OL1W", 359, "ol", true, "book"]);

answer({ message: { items: [
  { DOI: "10.1/abc(1)", title: ["Guidance <i>computers</i>"], type: "journal-article", author: [{ given: "A.", family: "Hall" }, { name: "MIT" }], issued: { "date-parts": [[1972, 5]] }, page: "10-19", abstract: "<jats:p>Abstract We built it.</jats:p>", "container-title": ["J. Guid."], "is-referenced-by-count": 0 },
  { DOI: "10.1/j", title: ["A whole journal"], type: "journal", issued: { "date-parts": [[null]] } },
  { DOI: "10.1/none", title: [], type: "journal-article" },
] } });
const papers = await crossrefSearch("guidance computer", 40, 2);
assert.equal(asked.url.searchParams.get("offset"), "40");
assert.match(asked.headers["user-agent"], /googlong/);
assert.ok(!/@/.test(JSON.stringify(asked.headers) + asked.url), "no address of a person goes along");
assert.equal(papers.length, 1);
assert.deepEqual([papers[0].url, papers[0].title, papers[0].author, papers[0].year, papers[0].pageCount, papers[0].snippet, papers[0].venue, papers[0].citedBy], ["https://doi.org/10.1/abc(1)", "Guidance computers", "A. Hall, MIT", 1972, 10, "We built it.", "J. Guid.", 0]);

answer({ results: [{ trackViewUrl: "https://podcasts.apple.com/us/podcast/x/id1?i=2&uo=4", trackName: "The computer", collectionName: "Moon", trackTimeMillis: 3_600_000, releaseDate: "2020-01-01T00:00:00Z", description: "About it", artworkUrl60: "https://img" }, { trackViewUrl: "https://evil.example/", trackName: "x" }] });
const eps = await applePodcasts("computer", 40);
assert.deepEqual([eps.length, eps[0].url, eps[0].durationSec, eps[0].show, eps[0].thumbnail], [1, "https://podcasts.apple.com/us/podcast/x/id1?i=2", 3600, "Moon", undefined]);

answer({ query: { search: [{ title: "Apollo Guidance Computer/AC", wordcount: 7001, snippet: "<b>a</b>", timestamp: "2026-01-01T00:00:00Z" }] } });
const w = await wikipediaSearch("agc", 10, "de-AT");
assert.equal(asked.url.hostname, "de.wikipedia.org");
assert.deepEqual([w[0].url, w[0].words], ["https://de.wikipedia.org/wiki/Apollo_Guidance_Computer/AC", 7001]);
await wikipediaSearch("agc", 10, "evil.example/x");
assert.equal(asked.url.hostname, "en.wikipedia.org", "a language cannot name another host");
answer({ error: { code: "maxlag" } });
await assert.rejects(wikipediaSearch("agc", 10, "en"), /maxlag/);
answer({}, 429);
await assert.rejects(crossrefSearch("agc", 10), /Crossref 429/);
let tries = 0;
globalThis.fetch = async () => (tries++ ? new Response(JSON.stringify({ message: { items: [] } })) : new Response("", { status: 429 }));
assert.deepEqual([await crossrefSearch("agc", 10), tries], [[], 2], "asked once more, a little later");

answer({ data: [{ url: "https://tube.example/videos/watch/1", name: "Weavers", duration: 55, nsfw: false, channel: { displayName: "Minute" }, thumbnailUrl: "https://tube.example/x.jpg" }, { url: "https://tube.example/2", name: "x", nsfw: true }, { url: "javascript:alert(1)", name: "x" }] });
const { said, calmly, startOf } = await import("../lib/adapters/tvnews.js");
assert.equal(said("<!DOCTYPE html> <html><head><title>Bad\n gateway</title></head>", 160), 'it answered with a web page instead of results ("Bad gateway")');
assert.equal(said(" Phrases are limited. ", 160), "Phrases are limited.");
assert.equal(calmly("EQUALED THE APOLLO GUIDANCE COMPUTER. WHICH WAS THIS"), "Equaled the apollo guidance computer. Which was this");
assert.equal(startOf("2d", Date.UTC(2026, 11, 31, 10)), "20261229100000");
assert.equal(startOf("ever", 0), null);
const { marginaliaSearch } = await import("../lib/adapters/marginalia.js");
const kept = globalThis.fetch;
globalThis.fetch = async () => new Response("QPM Limit Exceeded", { status: 429 });
await assert.rejects(marginaliaSearch("x", 5, "public"), /shared by everybody/);
await assert.rejects(marginaliaSearch("x", 5, "mine"), /Marginalia 429: QPM/);
globalThis.fetch = kept;

const v = await peertubeSearch("weavers", 40);
assert.deepEqual([v.length, v[0].durationSec, v[0].channel, v[0].thumbnail, v[0].platform], [1, 55, "Minute", undefined, "PeerTube"]);
console.log("keyless.test.mjs: ok");
