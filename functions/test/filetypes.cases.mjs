// Step 2a: every file type in the listing (PLAN, "Step 2a: every file type in the listing").
// Written before the code that satisfies it. Every "must not" has a positive control beside it.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { MAX_RECORD_BYTES, planFromArchive, planFromCdx, walkListing } from "../lib/clone.js";
import { surtRange } from "../lib/domains.js";
import { SeenSink, commonCrawlSummary, mergeSources, parseWaybackJson, waybackQuery, waybackRows } from "../lib/listing.js";
import { CLASS_LABEL, canHoldText, classOfMime, classOfPath, contentClass, mimeBase } from "../lib/contentClass.js";
import { joinPages } from "../lib/domainMap.js";
import { pageIdentity } from "../lib/pageIdentity.js";
import { FACET_KINDS, NOT_YET, facetAvailability, valueLabel, valuesOf } from "../lib/facets.js";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack.split("\n").slice(0, 3).join("\n     ")}`);
  }
}
const FX = JSON.parse(readFileSync(new URL("./fixtures/wayback-paulgraham-filetypes.json", import.meta.url), "utf8"));
const answer = { rows: parseWaybackJson(FX.answer).rows };
const cdx = (key, ts, j) => `${key} ${ts} ${JSON.stringify(j)}`;
const rec = (url, o = {}) => ({ url, status: "200", mime: "text/html", "mime-detected": "text/html", filename: "crawl-data/x.warc.gz", offset: "100", length: "2000", digest: "D1", ...o });
const PG = surtRange("paulgraham.com");
const pgLine = (path, o = {}) => cdx(`com,paulgraham)${path}`, "20261010000000", rec(`https://paulgraham.com${path}`, o));

/** The Wayback rows the listing kept before 2026-11-25: HTML pages only (the old filter, as a reference). */
const OLD_HTML = (rows) => rows.filter((r) => /^(text\/html|application\/xhtml\+xml)\b/i.test((r.mimetype ?? "").trim()));

// ---------- must-not 1: the 42 files are listed ----------

await t("the 42 paulgraham.com files Wayback lists are listed, by type, beside the pages", () => {
  const rows = waybackRows(answer.rows);
  assert.equal(answer.rows.length, 47, "control: the fixture holds 5 pages and 42 other files");
  assert.equal(rows.length, 47, "every row of every type is kept");
  const { lines, bySource } = mergeSources([], rows, 1000);
  assert.equal(lines.length, 47);
  const byType = {};
  for (const l of lines) byType[mimeBase(l.mime) ?? "none"] = (byType[mimeBase(l.mime) ?? "none"] ?? 0) + 1;
  assert.deepEqual(byType, { "text/html": 5, "text/plain": 34, "application/postscript": 3, "image/gif": 2, "application/pdf": 1, "image/x-icon": 1, none: 1 });
  const byClass = {};
  for (const l of lines) {
    const c = contentClass(l.mime, l.url).cls;
    byClass[c] = (byClass[c] ?? 0) + 1;
  }
  assert.deepEqual(byClass, { page: 5, text: 34, document: 4, image: 3, unknown: 1 });
  assert.equal(bySource.distinct, 47, "files");
  assert.equal(bySource.pages, 5, "pages are the HTML files only");
  // Length and digest travel to the merged line.
  const pdf = lines.find((l) => l.url.endsWith("/talk.pdf"));
  assert.equal(typeof pdf.len, "number");
  assert.match(pdf.dg, /^SHA1/);
  assert.equal(new URL(waybackQuery("paulgraham.com", null)).searchParams.get("fl"), "urlkey,original,timestamp,statuscode,mimetype,length,digest");
});

await t("a type that says nothing gives way to one that says something", () => {
  const u = "https://paulgraham.com/talk2.pdf";
  const id = "paulgraham.com/talk2.pdf";
  const wb = (mime) => [[id, u, "2026-10", "20261010000000", u, mime, 900, "SHA1W"]];
  const cc = [[id, u, "2026-09", "CC-MAIN-2026-40", "application/pdf", "200", 800, "SHA1C"]];
  const line = (w) => mergeSources(cc, w, 10).lines[0];
  assert.equal(line(wb("unk")).mime, "application/pdf", "Wayback's unk does not hide Common Crawl's detected type");
  assert.equal(line(wb("unk")).len, 900, "length and digest stay the replayed capture's");
  assert.equal(line(wb("text/html")).mime, "text/html", "control: a type Wayback does give still wins, as the capture replay fetches");
  assert.equal(mergeSources([], wb("unk"), 10).lines[0].mime, "unk", "control: with nothing better, the Archive's own word is kept");
});

await t("a query variant folds into its bare file only when the archives say it is the same bytes", () => {
  const P = "https://www.accessdata.fda.gov/scripts/cder/daf/";
  const wbRow = (url, dg) => [pageIdentity(url), url, "2026-10", "20261010000000", url, "text/html", 500, dg];
  const ccRow = (url, dg) => [pageIdentity(url), url, "2026-09", "CC-MAIN-2026-40", "text/html", "200", 400, dg];
  // Must-not: three records of one script are three files, though the bare script is listed.
  const three = mergeSources(
    [ccRow(`${P}index.cfm`, "BARE"), ccRow(`${P}index.cfm?event=overview.process&ApplNo=020702`, "A1")],
    [wbRow(`${P}index.cfm?event=overview.process&ApplNo=021436`, "A2"), wbRow(`${P}index.cfm?event=overview.process&ApplNo=019537`, "A3")],
    100,
  );
  assert.equal(three.lines.length, 4, "the bare script and its three records");
  assert.equal(three.lines.find((l) => l.url === `${P}index.cfm`).v, undefined, "nothing was folded into it");
  // Control: the same bytes under a query are the same file, whichever archive holds each.
  const same = mergeSources([ccRow(`${P}index.cfm`, "BARE")], [wbRow(`${P}index.cfm?print=1`, "BARE")], 100);
  assert.deepEqual(same.lines.map((l) => [l.url, l.v]), [[`${P}index.cfm`, 1]], "equal digests fold, across the two archives");
  // Control: rows with no digest (listings before 2026-11-25) fold as they did.
  const old = mergeSources([], [[pageIdentity(`${P}index.cfm`), `${P}index.cfm`, "2020-01"], [pageIdentity(`${P}index.cfm?x=1`), `${P}index.cfm?x=1`, "2021-01"]], 100);
  assert.deepEqual(old.lines.map((l) => [l.url, l.v]), [[`${P}index.cfm`, 1]]);
  // A URL only a sitemap names has no digest: folded as before (the heuristic's known cost).
  const sm = mergeSources([ccRow(`${P}index.cfm`, "BARE")], [], 100, [[pageIdentity(`${P}index.cfm?y=2`), `${P}index.cfm?y=2`, ""]]);
  assert.equal(sm.lines.length, 1);
});

// ---------- must-not 2: no HTML page listed today disappears ----------

await t("no HTML page listed today disappears", () => {
  const before = new Set(mergeSources([], waybackRows(OLD_HTML(answer.rows)), 1000).lines.map((l) => l.url));
  const after = new Set(mergeSources([], waybackRows(answer.rows), 1000).lines.map((l) => l.url));
  assert.equal(before.size, 5, "control: the old filter's pages");
  for (const u of before) assert.ok(after.has(u), `${u} is still listed`);
  // Common Crawl: the listing's walk keeps every type; the HTML it kept before is all still there.
  const text = [pgLine("/a.html"), pgLine("/b.txt", { mime: "text/plain", "mime-detected": "text/plain" }), pgLine("/c.gif", { mime: "image/gif", "mime-detected": "image/gif" })].join("\n");
  const html = new SeenSink();
  planFromCdx(text, PG, "CC-1", html, 100, { any2xx: true });
  const all = new SeenSink();
  planFromCdx(text, PG, "CC-1", all, 100, { any2xx: true, anyType: true });
  assert.equal(html.size, 1, "control: without anyType, HTML only");
  assert.equal(all.size, 3);
  for (const r of html.fresh) assert.ok(all.fresh.some((x) => x[0] === r[0]), "the page is still listed");
});

// ---------- must-not 3: the cloner plans exactly what it planned before ----------

await t("the cloner's plan over the new listing equals its plan over the old one", () => {
  const oldLines = mergeSources([], waybackRows(OLD_HTML(answer.rows)), 1000).lines;
  const newLines = mergeSources([], waybackRows(answer.rows), 1000).lines;
  assert.ok(newLines.length > oldLines.length, "control: the new listing holds more files");
  const a = new Map();
  const b = new Map();
  planFromArchive(oldLines, a, 2000);
  planFromArchive(newLines, b, 2000);
  assert.equal(a.size, 5);
  assert.deepEqual([...b.keys()].sort(), [...a.keys()].sort(), "the same pages, no file of another type");
  // And the Common Crawl plan: the cloner's own call is unchanged, HTML only and the 5 MB limit kept.
  const big = String(MAX_RECORD_BYTES + 1);
  const text = [pgLine("/a.html"), pgLine("/huge.html", { length: big }), pgLine("/b.txt", { mime: "text/plain", "mime-detected": "text/plain" })].join("\n");
  const plan = new Map();
  planFromCdx(text, PG, "CC-1", plan, 100);
  assert.deepEqual([...plan.values()].map((e) => e.url), ["https://paulgraham.com/a.html"]);
  assert.equal("mime" in [...plan.values()][0], false, "the cloner's entries are shaped as before");
});

// ---------- rows: new fields, and old rows still read ----------

await t("rows: Common Crawl carries mime, status, length and digest; Wayback carries digest; old rows still merge", () => {
  const sink = new SeenSink();
  planFromCdx([pgLine("/x.pdf", { mime: "application/pdf", "mime-detected": "application/pdf", status: "206", length: "777", digest: "DX" })].join("\n"), PG, "CC-1", sink, 100, { any2xx: true, anyType: true });
  // Then, from S6, where the capture is: its WARC file and offset (the record length is field 7).
  assert.deepEqual(sink.fresh[0].slice(4, 8), ["application/pdf", "206", 777, "DX"]);
  assert.equal(sink.fresh[0].length, 10);
  assert.equal(typeof sink.fresh[0][8], "string");
  assert.ok(Number.isFinite(sink.fresh[0][9]));
  const wb = waybackRows(answer.rows.slice(0, 1))[0];
  assert.equal(wb.length, 8);
  assert.match(wb[7], /^SHA1/);
  // Old shapes: a 4-field Common Crawl row and 3- and 7-field Wayback rows were HTML by their filter.
  const { lines, bySource } = mergeSources(
    [["paulgraham.com/a", "https://paulgraham.com/a", "2025-01", "CC-1"]],
    [["paulgraham.com/b", "https://paulgraham.com/b", "2025-02"], ["paulgraham.com/c", "https://paulgraham.com/c", "2025-03", "20250301000000", "https://paulgraham.com/c", "text/html", 900]],
    100
  );
  assert.equal(lines.length, 3);
  assert.equal(bySource.pages, 3, "rows from before every type was kept count as pages");
  assert.ok(lines.every((l) => mimeBase(l.mime) === "text/html"));
  assert.equal(lines.find((l) => l.url.endsWith("/c")).len, 900);
  // Merged length: Wayback's, else Common Crawl's.
  const both = mergeSources([["paulgraham.com/d", "https://paulgraham.com/d", "2025-01", "CC-1", "image/gif", "200", 111, "CCD"]], [["paulgraham.com/d", "https://paulgraham.com/d", "2025-02", "20250201000000", "https://paulgraham.com/d", "image/gif", 222, "WBD"]], 100).lines[0];
  assert.deepEqual([both.mime, both.len, both.dg], ["image/gif", 222, "WBD"]);
  const ccOnly = mergeSources([["paulgraham.com/e", "https://paulgraham.com/e", "2025-01", "CC-1", "image/png", "200", 333, "CCE"]], [], 100).lines[0];
  assert.deepEqual([ccOnly.mime, ccOnly.len, ccOnly.dg], ["image/png", 333, "CCE"]);
});

// ---------- the two silent losses ----------

await t("a capture over 5 MB is listed (a clone limit, not a listing one); the cloner still skips it", () => {
  const huge = pgLine("/big.pdf", { mime: "application/pdf", "mime-detected": "application/pdf", length: String(MAX_RECORD_BYTES * 3) });
  const sink = new SeenSink();
  planFromCdx(huge, PG, "CC-1", sink, 100, { any2xx: true, anyType: true });
  assert.equal(sink.size, 1);
  const htmlHuge = pgLine("/big.html", { length: String(MAX_RECORD_BYTES * 3) });
  const listed = new SeenSink();
  planFromCdx(htmlHuge, PG, "CC-1", listed, 100, { any2xx: true, anyType: true });
  assert.equal(listed.size, 1, "a large HTML page is listed too");
  const clone = new Map();
  planFromCdx(htmlHuge, PG, "CC-1", clone, 100);
  assert.equal(clone.size, 0, "control: the cloner's limit stands");
});

await t("an index slice cut at its read limit is counted and said, not ignored", async () => {
  const source = {
    slice: async (crawl) => ({ blocks: [{ key: "k", file: "f", offset: 0, length: 1 }], cut: crawl === "CC-2" }),
    block: async () => pgLine("/a.html"),
  };
  const w = await walkListing({ domain: "paulgraham.com", crawls: ["CC-2", "CC-1"], cursor: { crawlCursor: 0, blockCursor: 0 }, plan: new SeenSink(), cap: 100, budgetMs: 60_000, source, opts: { any2xx: true, anyType: true }, skipUnreadable: true });
  assert.deepEqual(w.cut, ["CC-2"]);
  const s = commonCrawlSummary(2, 2, [], w.cut);
  assert.deepEqual(s.cut, ["CC-2"]);
  assert.match(s.note, /CC-2/);
  assert.equal(commonCrawlSummary(2, 2, [], []).note, null, "control: nothing cut, nothing said");
});

// ---------- classes ----------

await t("content classes: by use, from the type, else guessed from the address", () => {
  assert.equal(classOfMime("text/html; charset=utf-8"), "page");
  assert.equal(classOfMime("application/postscript"), "document");
  assert.equal(classOfMime("application/json"), "data", "JSON is data, not text");
  assert.equal(classOfMime("application/rss+xml"), "feed");
  assert.equal(classOfMime("text/css"), "code");
  assert.equal(classOfMime("image/x-icon"), "image");
  assert.equal(classOfMime("unk"), null);
  assert.equal(classOfMime("application/octet-stream"), "binary");
  assert.deepEqual(contentClass(null, "https://paulgraham.com/talk.pdf"), { cls: "document", guessed: true });
  assert.deepEqual(contentClass(null, "https://paulgraham.com/essays/"), { cls: "page", guessed: true });
  assert.deepEqual(contentClass("image/gif", "https://paulgraham.com/x.pdf"), { cls: "image", guessed: false }, "the type wins over the address");
  assert.equal(classOfPath("https://e.org/a.weird"), "unknown");
  assert.deepEqual(contentClass("unk", "https://paulgraham.com/mystery"), { cls: "unknown", guessed: false }, "the archive said it does not know: not a guess from the address");
  assert.equal(canHoldText("unk", "https://e.org/a"), false);
  for (const c of Object.keys(CLASS_LABEL)) assert.ok(CLASS_LABEL[c]);
  // What can hold text: HTML, plain text, PDF (the ruling of 2026-11-24).
  assert.equal(canHoldText("text/plain", "https://e.org/a.txt"), true);
  assert.equal(canHoldText("application/pdf", "https://e.org/a"), true);
  assert.equal(canHoldText("image/gif", "https://e.org/a.gif"), false);
  assert.equal(canHoldText("application/postscript", "https://e.org/a.ps"), false, "PostScript is a document, not (yet) text");
  assert.equal(canHoldText(null, "https://e.org/a.pdf"), true, "a sitemap's PDF, by its address");
});

// ---------- facets ----------

await t("facets: MIME is available (class, then type); bytes use the merged length; TEXT and LENGTH say 'not text'", () => {
  assert.equal(NOT_YET.includes("mime"), false);
  assert.ok(FACET_KINDS.includes("mime"));
  const lines = mergeSources([], waybackRows(answer.rows), 1000).lines;
  // A sitemap-only file has no type: classed by its address, and said so one level down.
  lines.push({ url: "https://paulgraham.com/only-in-sitemap.pdf", cc: null, crawl: null, wb: null, sm: true });
  const rows = joinPages(lines, []);
  const gif = rows.find((r) => r.u.endsWith("/pic1.gif"));
  const sm = rows.find((r) => r.u.endsWith("/only-in-sitemap.pdf"));
  const page = rows.find((r) => r.u.endsWith("/essay1.html"));
  assert.equal(gif.mt, "image/gif");
  assert.equal(typeof gif.bl, "number", "bytes from the merged length");
  assert.deepEqual(valuesOf(gif, { k: "mime", d: 1 }, null), ["image"]);
  assert.deepEqual(valuesOf(gif, { k: "mime", d: 2 }, null), ["image/gif"]);
  assert.deepEqual(valuesOf(sm, { k: "mime", d: 1 }, null), ["document"]);
  assert.match(valueLabel({ k: "mime", d: 2 }, valuesOf(sm, { k: "mime", d: 2 }, null)[0], null), /guess/);
  assert.equal(valueLabel({ k: "mime", d: 1 }, "image", null), "images");
  // TEXT: a GIF is not text; a page not cloned is not cloned.
  assert.deepEqual(valuesOf(gif, { k: "text", d: 1 }, null), ["nottext"]);
  assert.deepEqual(valuesOf(page, { k: "text", d: 1 }, null), ["none"]);
  assert.equal(valueLabel({ k: "text", d: 1 }, "nottext", null), "not text");
  assert.equal(valueLabel({ k: "length", d: 1 }, valuesOf(gif, { k: "length", d: 1 }, null)[0], null), "not text: no length");
  assert.equal(valueLabel({ k: "length", d: 1 }, valuesOf(page, { k: "length", d: 1 }, null)[0], null), "not cloned: no length");
  const av = facetAvailability({ rows, urlMax: 4, hoist: null, hosts: [], paths: rows.map((r) => r.p).sort() });
  assert.equal(av.mime.available, true);
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall file-type tests pass");
