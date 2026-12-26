// The Internet Archive source (PLAN, "archive.org search", 2026-12-23), offline: what it is asked,
// how a hit gets its length, what a refusal does, and that ticking it never makes another search.
import assert from "node:assert/strict";
import { archiveQueries, archiveSearch, ArchiveHeld, ARCHIVE_SEARCH_UA, excerpt, holdUntil, lengthFromFiles, statedRuntime, toResult } from "../lib/adapters/archive.js";
import { parseQuery } from "../lib/query.js";
import { neverAsked, staleSources, withOptIn } from "../lib/index.js";
import { OPT_IN_SOURCES, SOURCE_ORDER } from "../lib/adapters/types.js";

let n = 0;
const test = async (name, fn) => {
  await fn();
  n++;
  console.log(`ok ${n} - ${name}`);
};
const MEDIA = " AND mediatype:(texts OR audio OR movies)";
const any = (t) => `(title:"${t}" OR subject:"${t}" OR description:"${t}")`;

await test("every term is required, in the title first and then in any of three fields", () => {
  assert.deepEqual(archiveQueries(parseQuery("bread baking")), {
    title: `title:"bread" AND title:"baking"${MEDIA}`,
    any: `${any("bread")} AND ${any("baking")}${MEDIA}`,
  });
});
await test("phrases, OR and exclusions keep their meaning; an exclusion covers all three fields", () => {
  const q = archiveQueries(parseQuery('"grateful dead" soundboard OR audience -interview'));
  assert.equal(q.title, `title:"grateful dead" AND (title:"soundboard" OR title:"audience") AND NOT ${any("interview")}${MEDIA}`);
});
await test("a quote or backslash inside a word cannot leave its quotes", () => {
  const q = archiveQueries({ ...parseQuery("x"), required: [{ kind: "term", value: "x", raw: 'a" OR title:"b\\' }] });
  assert.equal(q.title, `title:"a OR title: b"${MEDIA}`);
});
await test("nothing required, or another site's `site:`, is not asked; archive.org's own is", () => {
  assert.equal(archiveQueries(parseQuery("-bread")), null);
  assert.equal(archiveQueries(parseQuery("bread site:nytimes.com")), null);
  assert.ok(archiveQueries(parseQuery("bread site:archive.org")));
});

await test("only h:mm:ss is taken from a typed runtime", () => {
  assert.equal(statedRuntime("01:00:00"), 3600);
  assert.equal(statedRuntime(["00:29:21"]), 1761);
  for (const x of ["90", "1:30", "90 minutes", "", undefined, "00:00:00"]) assert.equal(statedRuntime(x), null, String(x));
});
await test("tracks add up within a format, and formats are never added together", () => {
  const files = [
    { name: "a.flac", format: "Flac", length: "100" }, { name: "b.flac", format: "Flac", length: "200" },
    { name: "a.mp3", format: "VBR MP3", length: "01:40" }, { name: "b.mp3", format: "VBR MP3", length: "200.4" },
    { name: "all_mp3.zip", format: "64Kbps MP3 ZIP", length: "9999", filecount: "2" }, { name: "a.png", format: "PNG", length: "7" },
  ];
  assert.deepEqual(lengthFromFiles(files, "audio"), { seconds: 300 });
});
await test("a text's pages are the scan archive's page images, volumes added, the upload's own zip ignored", () => {
  const files = [
    { name: "v1_jp2.zip", filecount: "289" }, { name: "v2_jp2.zip", filecount: "11" }, { name: "v1_tif.zip", filecount: "289" },
    { name: "book_images.zip", filecount: "578" }, { name: "book.pdf" },
  ];
  assert.deepEqual(lengthFromFiles(files, "texts"), { pages: 300 });
  assert.equal(lengthFromFiles([{ name: "book.epub" }], "texts"), null);
  assert.equal(lengthFromFiles([], "movies"), null);
});

await test("a scanned book, a lent one, and a recording read as what they are", () => {
  const open = toResult({ identifier: "a b", title: "Bread", mediatype: "texts", imagecount: "54", creator: ["A", "B"], year: "1976", description: "x <b>y</b> &amp; z" }, []);
  assert.equal(open.url, "https://archive.org/details/a%20b");
  assert.deepEqual([open.kind, open.pageCount, open.viewability, open.author, open.publishedDate, open.snippet], ["book", 54, "ALL_PAGES", "A, B", "1976", "x y & z"]);
  const lent = toResult({ identifier: "l", title: "L", mediatype: "texts", "access-restricted-item": "true" }, []);
  assert.deepEqual([lent.restricted, lent.viewability, lent.pageCount], [true, undefined, undefined]);
  const rec = toResult({ identifier: "r", title: "R", mediatype: "audio", runtime: "00:10:00", subject: ["jazz", "live"] }, []);
  assert.deepEqual([rec.kind, rec.durationSec, rec.snippet], ["audio", 600, "Subjects: jazz; live"]);
  assert.equal(toResult({ identifier: "s", mediatype: "software" }, []), null);
});
await test("a long description is shown around the word that matched, and kept whole for the gate", () => {
  const long = `${"lead ".repeat(400)}semicolon here ${"tail ".repeat(400)}`;
  const s = excerpt(long, ["Semicolon"]);
  assert.ok(s.includes("semicolon") && s.startsWith("… ") && s.endsWith(" …") && s.length < 620);
  assert.ok(toResult({ identifier: "i", mediatype: "texts", description: long }, ["semicolon"]).description.length > 3000);
});

/** A fake Archive: answers by URL, and records what it was asked. */
function fake({ title = [], any = [], items = {}, refuse = null, hold = null } = {}) {
  const calls = [];
  const store = new Map();
  let held = hold;
  const d = {
    now: () => 1_000_000,
    lengths: { get: async (id) => store.get(id) ?? null, set: async (id, doc) => void store.set(id, doc) },
    readHold: async () => held,
    writeHold: async (u) => void (held = u),
    fetch: async (url, init) => {
      calls.push(url);
      assert.equal(init.headers["User-Agent"], ARCHIVE_SEARCH_UA);
      if (refuse?.(url)) return new Response("slow down", { status: 429, headers: { "retry-after": "7200" } });
      if (url.includes("/metadata/")) return Response.json({ files: items[decodeURIComponent(url.split("/metadata/")[1])] ?? [] });
      return Response.json({ response: { docs: new URL(url).searchParams.get("q").startsWith("title:") ? title : any } });
    },
  };
  return { d, calls, store, held: () => held };
}
const doc = (id, x = {}) => ({ identifier: id, title: id, mediatype: "texts", imagecount: "10", ...x });
const run = (q, want, d) => { const p = parseQuery(q); return archiveSearch(p, archiveQueries(p), want, d); };

await test("items named for the query come first, each item once, and no record is read for a known length", async () => {
  const f = fake({ title: [doc("t1"), doc("t2")], any: [doc("a1"), doc("t2"), doc("a2")] });
  const r = await run("bread", 3, f.d);
  assert.deepEqual(r.results.map((x) => x.title), ["t1", "t2", "a1"]);
  assert.equal(f.calls.length, 2);
});
await test("enough named items, and the wider question is not asked", async () => {
  const f = fake({ title: [doc("t1"), doc("t2")] });
  await run("bread", 2, f.d);
  assert.equal(f.calls.length, 1);
});
await test("a missing length is read from the item once, then from the cache; none is remembered too", async () => {
  const f = fake({
    title: [doc("p", { imagecount: undefined }), doc("s", { mediatype: "audio", imagecount: undefined }), doc("none", { imagecount: undefined })],
    items: { p: [{ name: "p_jp2.zip", filecount: "7" }], s: [{ name: "s.mp3", format: "MP3", length: "600" }] },
  });
  for (const expected of [3, 0]) {
    const before = f.calls.filter((u) => u.includes("/metadata/")).length;
    const r = await run("x", 3, f.d);
    assert.deepEqual([r.results[0].pageCount, r.results[1].durationSec, r.results[2].pageCount, r.unread], [7, 600, undefined, 0]);
    assert.equal(f.calls.filter((u) => u.includes("/metadata/")).length - before, expected);
  }
  assert.ok([...f.store.values()].every((x) => x.expireAt instanceof Date));
});
await test("a refused search is an error that sets the hold, and the next search asks nothing", async () => {
  const f = fake({ refuse: () => true });
  await assert.rejects(run("x", 3, f.d), (e) => e instanceof ArchiveHeld && e.until === 1_000_000 + 7_200_000);
  assert.equal(f.held(), 1_000_000 + 7_200_000);
  await assert.rejects(run("x", 3, f.d), ArchiveHeld);
  assert.equal(f.calls.length, 1);
});
await test("a refusal on an item record keeps the results, stops the records and sets the hold", async () => {
  const many = Array.from({ length: 12 }, (_, i) => doc(`d${i}`, { imagecount: undefined }));
  const f = fake({ title: many, refuse: (u) => u.includes("/metadata/") });
  const r = await run("x", 12, f.d);
  assert.deepEqual([r.results.length, r.unread], [12, 12]);
  assert.ok(f.calls.length <= 5, `${f.calls.length} calls: one search and at most one per lane`);
  assert.ok(f.held() > 1_000_000);
  assert.equal(f.store.size, 0, "a refusal is not an answer about any item");
});
await test("an answer with no result list is an error, never an empty success", async () => {
  const f = fake();
  f.d.fetch = async () => Response.json({ error: "bad query" });
  await assert.rejects(run("x", 3, f.d), /bad query/);
  f.d.fetch = async () => new Response("<html>oops</html>");
  await assert.rejects(run("x", 3, f.d), /something other than JSON/);
});
await test("a hold is an hour when unsaid, and bounded when said", () => {
  assert.equal(holdUntil(null, 0), 3_600_000);
  assert.equal(holdUntil("5", 0), 15 * 60_000);
  assert.equal(holdUntil("99999999", 0), 24 * 3_600_000);
  assert.equal(holdUntil(new Date(1_800_000).toUTCString(), 0), 1_800_000);
});

await test("the Archive is added beside the search's sources, never among them", () => {
  assert.deepEqual(OPT_IN_SOURCES, ["archive"]);
  assert.ok(SOURCE_ORDER.includes("archive"));
  assert.deepEqual(withOptIn(["google"], false), ["google"]);
  assert.deepEqual(withOptIn(["google"], true), ["google", "archive"]);
});
await test("a stored search without it is asked for it alone; one that has it, or did not want it, is not", () => {
  const all = withOptIn(["google", "books"], true);
  const status = { google: "ok", books: "ok" };
  assert.deepEqual([...staleSources(all, status, {}, 1e12), ...neverAsked(all, status)], ["archive"]);
  assert.deepEqual(neverAsked(all, { ...status, archive: "ok" }), []);
  assert.deepEqual(neverAsked(["google", "books"], status), []);
});
await test("while the Archive's hold lasts, a reload does not ask it again", () => {
  const all = withOptIn(["google"], true);
  const status = { google: "ok", archive: "error: archive.org 429" };
  const until = 1e12 + 3_600_000;
  assert.deepEqual(staleSources(all, status, { archive: 1 }, 1e12, { archive: until }), []);
  assert.deepEqual(staleSources(all, status, { archive: 1 }, until, { archive: until }), ["archive"]);
});
console.log(`${n} tests passed`);
process.exit(0);
