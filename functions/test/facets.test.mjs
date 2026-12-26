// The facet query (functions/src/facets.ts) and the `domainFacets` answer (domainMap.ts): every
// facet kind at each depth, facet order, each measure and its unit, `within` (the "N more" tile
// included), the tile budget, honest totals when a page is in two sources, which tiles can be a
// scope, and what the request may not say. Offline.
import { strict as assert } from "node:assert";
import { gzipSync } from "node:zlib";
import {
  KIND_LABEL,
  MEASURE_INFO,
  TILE_BUDGET,
  count,
  expandPath,
  facetTree,
  facetUrls,
  inWithin,
  parseFacetPath,
  parseMeasure,
  parseWithin,
  pathDepth,
  prepare,
  urlParts,
  urlValue,
  valueLabel,
} from "../lib/facets.js";
import { domainFacetsAnswer, joinPages, mapTag } from "../lib/domainMap.js";
import { memStore } from "./memstore.mjs";
import * as facets from "../lib/facets.js";
import { cubeCases } from "./facetcube.cases.mjs";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack.split("\n").slice(0, 4).join("\n     ")}`);
  }
}

/** A row as the map holds it; `over` sets any field. */
const R = (h, p, over = {}) => ({ h, p, u: `https://${h}${p}`, a: 1, cc: 1, wb: 0, sm: 0, m: "2026-10", sl: null, cm: null, w: null, v: 0, k: null, ts: null, bl: null, ...over });
const cloned = (over = {}) => ({ cm: "2026-10", w: 800, k: 1000, ts: "cc", ...over });
const kids = (n) => (n.k ?? []).map((c) => c.v);
const byV = (n) => Object.fromEntries((n.k ?? []).map((c) => [c.v, c]));
const leaves = (n) => (!n.k || n.k.length === 0 ? [n] : n.k.flatMap(leaves));

// A small site: one main host and a mistyped one with a page at a path the main host also has.
const SITE = [
  R("e.org", "/", cloned({ w: 100, k: 120 })),
  R("e.org", "/a.html", { wb: 1, m: "2019-03" }),
  R("e.org", "/b.html", cloned({ ts: "wb", w: 3000, k: 4000, wb: 1 })),
  R("e.org", "/faq.html", { cc: 0, wb: 1, m: "2024-07" }),
  R("e.org", "/essays/x.html", cloned({ w: 6000, k: 8000 })),
  R("e.org", "/essays/y.html", { m: "2026-01", bl: 2048 }),
  R("e.org", "/essays/old/z.html", { m: "2001-06" }),
  R("e.org", "/essays/old/w.html?id=2", { m: "2001-06" }),
  R("e.org", "/docs/", { sm: 1 }),
  R("e.org", "/docs/guide.html", { sm: 1, cc: 0 }),
  R("e.org", "/unlisted.html", { a: 0, cc: 0, m: null, ...cloned({ cm: "2023-02" }) }),
  R("e.org", "/c1.html"),
  R("e.org", "/c2.html"),
  R("e.org", "/c3.html"),
  R("e.org", "/c4.html"),
  R("e.org", "/c5.html"),
  R("e.org", "/c6.html"),
  R("e.org", "/c7.html"),
  R("e.org", "/c8.html"),
  R("typo.e.org", "/faq.html", { cc: 0, wb: 1, m: "2023-11" }),
];
const ds = prepare(SITE);
const files = (path, measure = "files", within = [], budget) => facetTree(ds, path, measure, within, budget);

await t("a path's levels, its depth, and a URL value at each level", () => {
  assert.deepEqual(urlParts("/a/b/x.html?q=1"), ["a/", "b/", "x.html?q=1"]);
  assert.deepEqual(urlParts("/a/b/"), ["a/", "b/"]);
  assert.deepEqual(urlParts("/a/?q"), ["a/", "?q"], "a directory's query is a level of its own");
  assert.deepEqual(urlParts("/"), []);
  assert.deepEqual([pathDepth("/"), pathDepth("/a/b/x.html"), pathDepth("/a/?q")], [0, 3, 1]);
  const r = { h: "e.org", p: "/a/b/x.html" };
  assert.deepEqual([1, 2, 3, 4].map((d) => urlValue(r, d, "e.org")), ["e.org/a/", "e.org/a/b/", "e.org/a/b/x.html", "e.org/a/b/x.html"]);
  assert.deepEqual([1, 2, 3].map((d) => urlValue(r, d, null)), ["e.org/", "e.org/a/", "e.org/a/b/"], "not hoisted: level 1 is the host");
});

await t("hoisting: a host with 90% of the files is hoisted; below that, level 1 is the hosts (and its control)", () => {
  assert.equal(ds.hoist, "e.org");
  const split = prepare([...Array(8)].map((_, i) => R("a.org", `/${i}`)).concat([R("b.org", "/x"), R("b.org", "/y")]));
  assert.equal(split.hoist, null, "8 of 10 is not 90%");
  const nine = prepare([...Array(9)].map((_, i) => R("a.org", `/${i}`)).concat([R("b.org", "/x")]));
  assert.equal(nine.hoist, "a.org", "9 of 10 is");
  const top = facetTree(split, [{ kind: "url", depth: 1 }], "files");
  assert.deepEqual(kids(top.root), ["a.org/", "b.org/"]);
  assert.equal(valueLabel({ k: "url", d: 1 }, "b.org/", null), "b.org");
});

await t("url: the mistyped host costs the main site no level; each host is one tile at level 1", () => {
  const a = files([{ kind: "url", depth: 1 }]);
  const k = byV(a.root);
  assert.ok(k["typo.e.org/"], "the other host is one tile");
  assert.equal(k["typo.e.org/"].f, 1);
  assert.ok(k["e.org/a.html"] && k["e.org/essays/"] && k["e.org/docs/"], "the main host's first path level is level 1");
  assert.equal(k["e.org/essays/"].f, 4);
  assert.equal(k["e.org/essays/"].k, undefined, "depth 1 does not open the directory");
  assert.deepEqual(a.hosts, { count: 2, hoisted: "e.org", others: 1 });
  assert.equal(valueLabel(a.levels[0], "typo.e.org/", "e.org"), "typo.e.org");
  assert.equal(valueLabel(a.levels[0], "e.org/essays/", "e.org"), "essays/");
});

await t("url: depth 2 and 3 nest; a page shallower than the depth stays a leaf of the level above", () => {
  const a = files([{ kind: "url", depth: 3 }]);
  assert.deepEqual(a.levels, [{ k: "url", d: 1 }, { k: "url", d: 2 }, { k: "url", d: 3 }]);
  const essays = byV(a.root)["e.org/essays/"];
  assert.deepEqual(kids(essays).sort(), ["e.org/essays/old/", "e.org/essays/x.html", "e.org/essays/y.html"]);
  const old = byV(essays)["e.org/essays/old/"];
  assert.deepEqual(kids(old).sort(), ["e.org/essays/old/w.html?id=2", "e.org/essays/old/z.html"]);
  assert.equal(old.l, 1);
  assert.equal(byV(old)["e.org/essays/old/z.html"].l, 2);
  const leaf = byV(a.root)["e.org/a.html"];
  assert.equal(leaf.k, undefined, "a root page is not wrapped in copies of itself");
  assert.equal(leaf.u, "https://e.org/a.html");
  // The directory's own page and a file in it are siblings under the directory.
  const docs = byV(a.root)["e.org/docs/"];
  assert.deepEqual(kids(docs).sort(), ["e.org/docs/", "e.org/docs/guide.html"]);
  assert.equal(a.facets.url.max, 3, "the deepest file is 3 levels");
  assert.deepEqual(files([{ kind: "url", depth: 9 }]).path, [{ kind: "url", depth: 3 }], "a deeper request is clamped to the data's depth");
});

await t("time: depth 1 by year; depth 2 nests months inside their year; no date is its own group", () => {
  const y = files([{ kind: "time", depth: 1 }]);
  const k = byV(y.root);
  assert.equal(k["2026"].f, 14);
  assert.equal(k["2001"].f, 2);
  assert.equal(k["2023"].f, 2, "the clone's month counts when the archives list none, and the newer of the two otherwise");
  const m = files([{ kind: "time", depth: 2 }]);
  assert.deepEqual(m.levels, [{ k: "time", d: 1 }, { k: "time", d: 2 }]);
  assert.deepEqual(kids(byV(m.root)["2001"]), ["2001-06"]);
  assert.equal(byV(byV(m.root)["2001"])["2001-06"].f, 2);
  const none = prepare([R("e.org", "/x", { m: null })]);
  assert.deepEqual(kids(facetTree(none, [{ kind: "time", depth: 1 }], "files").root), ["unknown"]);
  assert.equal(valueLabel({ k: "time", d: 1 }, "unknown", null), "no capture date");
});

await t("source depth 1: a page in two sources is in both groups, and the totals stay distinct", () => {
  const a = files([{ kind: "source", depth: 1 }]);
  const k = byV(a.root);
  const inCc = SITE.filter((r) => r.cc).length;
  const inWb = SITE.filter((r) => r.wb).length;
  assert.equal(k.cc.f, inCc);
  assert.equal(k.wb.f, inWb);
  assert.equal(k.sm.f, 2);
  assert.equal(k.unlisted.f, 1);
  const sum = a.root.k.reduce((s, n) => s + n.f, 0);
  assert.ok(sum > SITE.length, "the groups sum to more than the files");
  assert.equal(a.overlap, true);
  assert.equal(a.totals.files, SITE.length, "the total counts each file once");
  assert.equal(a.root.f, SITE.length);
  const bs = a.totals.bySource;
  assert.equal(bs.cc + bs.wayback + bs.both + bs.sitemapOnly + bs.unlisted, SITE.length, "the exclusive partition sums to the files");
});

await t("source depth 2: exact combinations, which partition the files (and say so)", () => {
  const a = files([{ kind: "source", depth: 2 }]);
  assert.equal(a.overlap, false);
  assert.equal(a.root.k.reduce((s, n) => s + n.f, 0), SITE.length);
  const k = byV(a.root);
  assert.equal(k["cc+wb"].f, 2);
  assert.equal(k["sm"].f, 1);
  assert.equal(valueLabel({ k: "source", d: 2 }, "cc+wb", null), "Common Crawl + Wayback Machine");
  assert.equal(valueLabel({ k: "source", d: 2 }, "wb", null), "Wayback Machine only");
});

await t("text: cloned or not; depth 2 by the archive that supplied the text", () => {
  const one = byV(files([{ kind: "text", depth: 1 }]).root);
  assert.deepEqual([one.cloned.f, one.none.f], [4, 16]);
  const two = byV(files([{ kind: "text", depth: 2 }]).root);
  assert.deepEqual([two.cc.f, two.wb.f, two.none.f], [3, 1, 16]);
  assert.equal(valueLabel({ k: "text", d: 2 }, "wb", null), "cloned from the Wayback Machine");
  assert.equal(valueLabel({ k: "text", d: 1 }, "none", null), "not cloned");
  assert.equal(KIND_LABEL.text, "CLONED", "the pill is CLONED; the wire kind stays text");
});

await t("length: the four bands of cloned words, and the uncloned in one more", () => {
  const k = byV(files([{ kind: "length", depth: 1 }]).root);
  assert.deepEqual([k["under-500"].f, k["1500-5000"].f, k["over-5000"].f, k.none.f], [1, 1, 1, 16]);
  assert.equal(k["500-1500"].f, 1, "/unlisted.html has 800 words");
});

await t("facet order changes the nesting: time inside url, and url inside time", () => {
  const ut = files([{ kind: "url", depth: 1 }, { kind: "time", depth: 1 }]);
  assert.deepEqual(ut.levels.map((l) => l.k), ["url", "time"]);
  assert.deepEqual(kids(byV(ut.root)["e.org/essays/"]).sort(), ["2001", "2026"]);
  const tu = files([{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }]);
  assert.deepEqual(tu.levels.map((l) => l.k), ["time", "url"]);
  assert.deepEqual(kids(byV(tu.root)["2001"]), ["e.org/essays/"]);
  assert.equal(byV(byV(tu.root)["2001"])["e.org/essays/"].f, 2);
  // A page that stops early under url still gets the next facet.
  assert.deepEqual(kids(byV(ut.root)["e.org/a.html"]), ["2019"]);
});

await t("measures: each sums over its files, with its unit; a file with no value has no area, counted", () => {
  const tok = files([{ kind: "url", depth: 1 }], "tokens");
  assert.equal(tok.unit, "tokens");
  assert.equal(tok.totals.value, 120 + 4000 + 8000 + 1000);
  assert.equal(tok.totals.withValue, 4);
  assert.ok(!byV(tok.root)["e.org/a.html"], "an uncloned page has no tile under tokens");
  assert.equal(byV(tok.root)["e.org/essays/"].x, 8000);
  assert.equal(byV(tok.root)["e.org/essays/"].f, 4, "a tile's files are all of its group's files; only its area is the measure's");
  assert.ok(tok.empty.groups > 0 && tok.empty.files > 0);
  const bytes = files([{ kind: "url", depth: 1 }], "bytes");
  assert.equal(bytes.totals.value, 2048);
  assert.equal(bytes.measures.bytes.withValue, 1);
  assert.equal(bytes.unit, "bytes");
  const depth = files([{ kind: "url", depth: 1 }], "depth");
  assert.equal(byV(depth.root)["e.org/essays/"].x, 2 + 2 + 3 + 3);
  assert.ok(!byV(depth.root)["e.org/"], "the home page is 0 levels deep: no area");
  assert.equal(depth.unit, "path levels");
  const age = files([{ kind: "time", depth: 1 }], "age");
  assert.ok(Math.abs(byV(age.root)["2001"].x - 2 * (1 + 5.5 / 12)) < 1e-9, "June 2001 is 1.46 years after 2000-01-01");
  assert.equal(age.unit, "years");
  const f = files([{ kind: "url", depth: 1 }]);
  assert.equal(f.totals.value, SITE.length);
  assert.deepEqual(Object.keys(MEASURE_INFO), ["files", "tokens", "bytes", "depth", "age"]);
});

await t("a measure no file has is offered as unavailable, said why (and its control)", () => {
  const plain = prepare([R("e.org", "/x"), R("e.org", "/y")]);
  const a = facetTree(plain, [], "files");
  assert.equal(a.measures.bytes.available, false);
  assert.match(a.measures.bytes.note, /record lengths/);
  assert.equal(a.measures.tokens.available, false);
  assert.equal(a.facets.text.available, false);
  // MIME is available wherever there are files (every type is listed from 2026-11-25); WORDS is still not.
  assert.equal(a.facets.mime.available, true);
  assert.equal(a.facets.words.available, false);
  // Control: the same instrument sees them on rows that have them.
  assert.equal(files([]).measures.bytes.available, true);
  assert.equal(files([]).measures.tokens.available, true);
  assert.equal(files([]).facets.text.available, true);
});

await t("within: a value, any of several tiles (OR), steps along a path (AND), layers (AND)", () => {
  const one = files([{ kind: "url", depth: 2 }], "files", [[[{ k: "url", d: 1, v: "e.org/essays/" }]]]);
  assert.equal(one.totals.files, 4);
  assert.equal(one.domainFiles, SITE.length);
  const or = files([], "files", [[[{ k: "url", d: 1, v: "e.org/essays/" }], [{ k: "url", d: 1, v: "e.org/docs/" }]]]);
  assert.equal(or.totals.files, 6);
  const and = files([], "files", [[[{ k: "url", d: 1, v: "e.org/essays/" }, { k: "time", d: 1, v: "2001" }]]]);
  assert.equal(and.totals.files, 2);
  const layers = files([], "files", [[[{ k: "url", d: 1, v: "e.org/essays/" }], [{ k: "url", d: 1, v: "e.org/docs/" }]], [[{ k: "source", d: 1, v: "sm" }]]]);
  assert.equal(layers.totals.files, 2, "a zoom inside a zoom: both layers hold");
  // A zoom into a directory starts inside it: the level every file shares is hoisted.
  assert.deepEqual(kids(one.root).sort(), ["e.org/essays/old/", "e.org/essays/x.html", "e.org/essays/y.html"]);
  assert.deepEqual(one.start.url, { levels: 1, value: "e.org/essays/" });
});

await t("a zoom whose files share a level is not redrawn as that one tile (must-not), and an unzoomed view is unchanged (control)", () => {
  const p = [{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }];
  const zoom = [[[{ k: "time", d: 1, v: "2001" }, { k: "url", d: 1, v: "e.org/essays/" }]]];
  const z = files(p, "files", zoom);
  assert.equal(z.totals.files, 2);
  assert.ok(leaves(z.root).length > 1, "must not: the zoom shows what is inside, not one tile of 2 files");
  // Both files of 2001 are in /essays/old/, so the URL facet starts below it, at level 3; both
  // are from June, the finest time level there is, so time stays at that month.
  assert.deepEqual(z.levels, [{ k: "time", d: 2 }, { k: "url", d: 3 }], "levels keep their real depth: a year zoom starts at months, a directory at its contents");
  assert.deepEqual(z.start, { url: { levels: 2, value: "e.org/essays/old/" }, time: { levels: 2, value: "2001-06" } });
  // A year whose files span months starts at months.
  const y26 = files([{ kind: "time", depth: 1 }], "files", [[[{ k: "time", d: 1, v: "2026" }]]]);
  assert.deepEqual([y26.levels, y26.start.time], [[{ k: "time", d: 2 }], { levels: 1, value: "2026" }]);
  assert.deepEqual(kids(y26.root).sort(), ["2026-01", "2026-10"]);
  assert.deepEqual(kids(z.root), ["2001-06"]);
  assert.deepEqual(kids(z.root.k[0]).sort(), ["e.org/essays/old/w.html?id=2", "e.org/essays/old/z.html"]);
  assert.equal(z.facets.url.max, 1, "the URL pill's most is counted from where the picture starts");
  assert.equal(z.facets.time.max, 1, "months are the last level: a year zoom has one level left");
  assert.equal(valueLabel(z.levels[1], "e.org/essays/old/z.html", "e.org", z.start.url.value), "z.html", "a tile names the rest of its path");
  // A step from the zoomed answer still means the file's real path: zooming in again is exact.
  const leaf = z.root.k[0].k[0];
  const again = files(p, "files", [...zoom, [[{ k: z.levels[1].k, d: z.levels[1].d, v: leaf.v }]]]);
  assert.equal(again.totals.files, leaf.f);
  // The scope rule keeps its meaning: under the time facet, no tile is a scope, hoisted or not.
  assert.equal(leaf.e, undefined);
  const byUrl = files([{ kind: "url", depth: 1 }], "files", [[[{ k: "url", d: 1, v: "e.org/essays/" }]]]);
  assert.equal(byV(byUrl.root)["e.org/essays/old/"].e, 1, "control: a URL-first zoom's directory is still its prefix");
  // Control: unzoomed, nothing is hoisted and the picture is the one before.
  const un = files([{ kind: "url", depth: 1 }]);
  assert.deepEqual(un.start, { url: null, time: null });
  assert.equal(un.tiles, 16);
  assert.deepEqual(un.levels, [{ k: "url", d: 1 }]);
  // A zoom into one file: one tile, its page (the page opens it).
  const one = files([{ kind: "url", depth: 2 }], "files", [[[{ k: "url", d: 1, v: "e.org/a.html" }]]]);
  assert.equal(one.tiles, 1);
  assert.equal(leaves(one.root)[0].u, "https://e.org/a.html");
});

await t("the tile budget folds the smallest groups into one \"N more\" a group, and within opens it exactly", () => {
  const full = files([{ kind: "url", depth: 1 }]);
  assert.equal(full.tiles, 16);
  assert.deepEqual(full.folded, { groups: 0, tiles: 0 });
  const a = files([{ kind: "url", depth: 1 }], "files", [], 6);
  assert.ok(a.tiles <= 6, `${a.tiles} tiles`);
  const more = a.root.k.find((n) => n.o);
  assert.ok(more, "an N more tile");
  assert.equal(more.v, "");
  assert.equal(more.l, 0);
  assert.equal(a.folded.groups, more.o);
  assert.equal(a.root.k.reduce((s, n) => s + n.f, 0), SITE.length, "nothing is lost: the fold carries its files");
  const keptVals = a.root.k.filter((n) => !n.o).map((n) => n.v);
  const inside = files([{ kind: "url", depth: 1 }], "files", [[[{ k: "url", d: 1, not: keptVals }]]]);
  assert.equal(inside.totals.files, more.f, "within the N more tile: exactly the folded files");
  assert.equal(inside.root.k.length, more.o, "and each folded group is a tile again");
  // The largest are kept.
  assert.ok(keptVals.includes("e.org/essays/"));
});

await t("the budget counts nested tiles, and folds inside groups", () => {
  const a = files([{ kind: "url", depth: 3 }], "files", [], 8);
  assert.ok(a.tiles <= 8);
  assert.equal(leaves(a.root).length, a.tiles);
  assert.equal(a.root.f, SITE.length);
});

await t("default budget is the stated one, and paulgraham.com's 842 pages are under it", () => {
  assert.equal(TILE_BUDGET, 3000);
});

await t("a scope only where it is exact: a URL tile whose files are its prefix's on every host (must-not, with control)", () => {
  const a = files([{ kind: "url", depth: 2 }]);
  const k = byV(a.root);
  assert.equal(k["e.org/essays/"].e, 1, "control: the main host's directory is exactly /essays/");
  assert.equal(k["e.org/a.html"].e, 1, "control: a page no other host has");
  assert.equal(k["e.org/faq.html"].e, undefined, "/faq.html is also on typo.e.org: a scope would widen to it");
  assert.equal(k["typo.e.org/"].e, undefined, "a host is not a path");
  const docs = byV(k["e.org/docs/"]);
  assert.equal(docs["e.org/docs/"].e, undefined, "the directory's own page: /docs/ would take guide.html too");
  assert.equal(k["e.org/docs/"].e, 1);
  const old = byV(byV(files([{ kind: "url", depth: 3 }]).root)["e.org/essays/"])["e.org/essays/old/"];
  assert.equal(old.e, 1);
  // A tile under another facet is not a path prefix, even where its files happen to be one.
  const tu = files([{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }]);
  assert.equal(byV(byV(tu.root)["2001"])["e.org/essays/"].e, undefined, "must not: 2001's essays are not /essays/");
  // Inside a zoom that is not by path, the same tile is not its prefix either.
  const z = files([{ kind: "url", depth: 1 }], "files", [[[{ k: "time", d: 1, v: "2026" }]]]);
  assert.equal(byV(z.root)["e.org/essays/"].e, undefined, "must not: the zoom left two of its files out");
  assert.equal(byV(z.root)["e.org/docs/"].e, 1, "control: every /docs/ file is from 2026");
  // The root is the whole domain only without a zoom.
  assert.equal(a.root.e, 1);
  assert.equal(z.root.e, undefined);
  // N more is never a scope.
  const f = files([{ kind: "url", depth: 1 }], "files", [], 6);
  assert.equal(f.root.k.find((n) => n.o).e, undefined);
});

await t("counts that are 0 are left out of the answer and read back as 0", () => {
  const a = files([{ kind: "url", depth: 1 }]);
  const n = byV(a.root)["e.org/c1.html"];
  assert.equal("st" in n, false);
  assert.equal(count(n, "st"), 0);
  assert.equal(count(n, "cc"), 1);
});

await t("the request: a facet path, a measure, within, refused with a sentence (and the controls that pass)", () => {
  assert.deepEqual(parseFacetPath([{ kind: "url", depth: 2 }, { kind: "time", depth: 1 }]), [{ kind: "url", depth: 2 }, { kind: "time", depth: 1 }]);
  assert.deepEqual(parseFacetPath(undefined), []);
  assert.match(parseFacetPath([{ kind: "url", depth: 1 }, { kind: "url", depth: 2 }]), /twice/);
  assert.match(parseFacetPath([{ kind: "time", depth: 3 }]), /1 to 2/);
  assert.match(parseFacetPath([{ kind: "words", depth: 1 }]), /not available yet/);
  assert.deepEqual(parseFacetPath([{ kind: "mime", depth: 2 }]), [{ kind: "mime", depth: 2 }], "MIME is available: class, then type");
  assert.match(parseFacetPath([{ kind: "colour", depth: 1 }]), /one of/);
  assert.match(parseFacetPath("url:2"), /list/);
  assert.equal(parseMeasure("tokens"), "tokens");
  assert.equal(parseMeasure(undefined), "files");
  assert.match(parseMeasure("minutes"), /one of/);
  const ok = [[[{ k: "url", d: 1, v: "e.org/a/" }, { k: "time", d: 2, not: ["2001-06"] }]]];
  assert.deepEqual(parseWithin(ok), ok);
  assert.deepEqual(parseWithin(undefined), []);
  assert.match(parseWithin([[{ k: "url", d: 1, v: "x" }]]), /list of steps/);
  assert.match(parseWithin([[]]), /non-empty/);
  assert.match(parseWithin([[[{ k: "url", d: 1 }]]]), /value/);
  assert.match(parseWithin([[[{ k: "url", d: 1, v: "a", not: [] }]]]), /not both/);
  assert.match(parseWithin([[[{ k: "url", d: 0, v: "a" }]]]), /depth/);
  assert.match(parseWithin([[[{ k: "url", d: 1, v: "a\u0000" }]]]), /control/);
  assert.match(parseWithin([[[{ k: "url", d: 1, v: "x".repeat(601) }]]]), /600/);
  assert.match(parseWithin([[[{ k: "url", d: 1, not: [...Array(10_001)].map((_, i) => String(i)) }]]]), /10000/);
  assert.match(parseWithin([...Array(13)].map(() => [[{ k: "url", d: 1, v: "a" }]])), /12 layers/);
  assert.match(parseWithin([[...Array(51)].map(() => [{ k: "url", d: 1, v: "a" }])]), /50 tiles/);
  assert.equal(expandPath([{ kind: "source", depth: 2 }]).length, 1, "source at depth 2 is one level");
});

await t("inWithin with no layers is every row; a refused within never becomes that", () => {
  assert.equal(inWithin(SITE[0], [], ds.hoist), true);
  assert.equal(typeof parseWithin({ not: "a list" }), "string");
});

await t("URLs inside within: sorted, limited, and counted", () => {
  const u = facetUrls(ds, [[[{ k: "url", d: 1, v: "e.org/essays/" }]]], 2);
  assert.equal(u.files, 4);
  assert.deepEqual(u.urls, ["https://e.org/essays/old/w.html?id=2", "https://e.org/essays/old/z.html"]);
});

await t("joinPages carries tokens, the text's archive and the record length", () => {
  const rows = joinPages(
    [
      { url: "https://e.org/a", cc: "2026-10", crawl: "C", wb: "2026-09", wbAt: "20260901000000", wbUrl: "https://e.org/a", wbLen: 5120 },
      { url: "https://e.org/b", cc: "2026-10", crawl: "C", wb: null },
    ],
    [
      { url: "https://e.org/a", capturedAt: "2026-09-01T00:00:00Z", words: 900, tokensEst: 1200, source: "wayback" },
      { url: "https://e.org/c", capturedAt: "2026-08-01T00:00:00Z", words: 10, tokensEst: 14, source: "cc" },
    ]
  );
  const by = Object.fromEntries(rows.map((r) => [r.p, r]));
  assert.deepEqual([by["/a"].k, by["/a"].ts, by["/a"].bl], [1200, "wb", 5120]);
  assert.deepEqual([by["/b"].k, by["/b"].ts, by["/b"].bl], [null, null, null]);
  assert.deepEqual([by["/c"].k, by["/c"].ts, by["/c"].a], [14, "cc", 0]);
  assert.match(mapTag({ archive: { runId: "r" }, corpus: { version: 2 } }), /-m4$/, "a new format, so older aggregates are rebuilt");
});

const gz = (lines) => gzipSync(lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
await t("domainFacets' answer: the tree, the URLs, a refusal, and an empty domain", async () => {
  const st = memStore();
  await st.write("corpora/e.org/archive/run1/urls.jsonl.gz", gz([
    { url: "https://e.org/a/1", cc: "2026-10", crawl: "C", wb: null },
    { url: "https://e.org/a/2", cc: "2026-10", crawl: "C", wb: "2025-01" },
    { url: "https://e.org/b", cc: null, crawl: null, wb: "2020-05" },
  ]));
  await st.write("corpora/e.org/v1/manifest.jsonl.gz", gz([{ url: "https://e.org/a/1", capturedAt: "2026-10-01T00:00:00Z", words: 500, tokensEst: 650, source: "cc" }]));
  const rec = { archive: { runId: "run1", listedAt: "2026-11-24T00:00:00.000Z" }, corpus: { version: 1, builtAt: "2026-11-24T01:00:00.000Z" } };
  const tree = await domainFacetsAnswer(st, "e.org", rec, { path: [{ kind: "url", depth: 1 }], measure: "files" });
  assert.equal(tree.mode, "tree");
  assert.equal(tree.denominator, "listed");
  assert.deepEqual(tree.asOf, { listedAt: "2026-11-24T00:00:00.000Z", corpusVersion: 1, corpusBuiltAt: "2026-11-24T01:00:00.000Z" });
  assert.deepEqual(kids(tree.root).sort(), ["e.org/a/", "e.org/b"]);
  assert.equal(tree.totals.cloned, 1);
  const reads = st.reads.length;
  const again = await domainFacetsAnswer(st, "e.org", rec, { path: [{ kind: "time", depth: 1 }], measure: "tokens" });
  assert.equal(st.reads.length, reads, "the rows are cached per instance: a second query reads nothing");
  assert.equal(again.totals.value, 650);
  const urls = await domainFacetsAnswer(st, "e.org", rec, { mode: "urls", within: [[[{ k: "url", d: 1, v: "e.org/a/" }]]], limit: 1 });
  assert.deepEqual([urls.mode, urls.files, urls.urls, urls.limit], ["urls", 2, ["https://e.org/a/1"], 1]);
  const refused = await domainFacetsAnswer(st, "e.org", rec, { path: [{ kind: "url", depth: 1 }], within: [[[{ k: "url", d: 1 }]]] });
  assert.match(refused.refused, /value/);
  assert.match((await domainFacetsAnswer(st, "e.org", rec, { mode: "urls", limit: 99_999 })).refused, /limit/);
  assert.match((await domainFacetsAnswer(st, "e.org", rec, { measure: "minutes" })).refused, /measure/);
  const empty = await domainFacetsAnswer(memStore(), "n.org", {}, { path: [{ kind: "url", depth: 2 }] });
  assert.deepEqual([empty.denominator, empty.totals.files, empty.tiles], ["none", 0, 1]);
});

await cubeCases(t, facets);

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
