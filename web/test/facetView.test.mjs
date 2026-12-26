// The map as a file explorer, on the reader's side (web/src/facetView.ts): the view in the address
// and its round trip, the pills' moves and their bounds, the nested layout, a tile's words, the
// selection (click, widen, drag), a selection as a zoom and as a scope (must-not approximate, with
// controls), and copy. The answers come from the server's own engine (functions/src/facets.ts) over
// the harness's fixture of paulgraham.com, so these hold on what the server would send.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  DEFAULT_PATH,
  NO_SELECTION,
  ROOT_ID,
  addFacet,
  clickSelection,
  copyText,
  dragSelection,
  dropIndex,
  facetDetail,
  headResponse,
  keptViewParams,
  layoutTree,
  maxDepth,
  measureNote,
  measureText,
  moveFacet,
  pillLabel,
  removeFacet,
  selectionCounts,
  selectionLayer,
  selectionRoots,
  selectionScope,
  setDepth,
  shiftFacet,
  stepsTo,
  tileExtras,
  startWords,
  tileLabels,
  tileName,
  trailWithin,
  viewFromSearch,
  viewParams,
  withView,
} from "../src/facetView.ts";
import { freshnessLine, sourceNotes } from "../src/domainMap.ts";
import { memoryEngine } from "../../functions/src/facets.ts";
import { sansWidth, tileText } from "../src/fitText.ts";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack.split("\n").slice(0, 4).join("\n     ")}`);
  }
}

const fixture = JSON.parse(readFileSync(new URL("../src/example/paulgraham-rows.json", import.meta.url), "utf8"));
const engine = memoryEngine(fixture.rows);
const ask = (path, measure = "files", within = [], budget) => ({ ...engine.query(path, measure, within, budget), domain: "paulgraham.com", asOf: fixture.asOf, denominator: "listed", mode: "tree" });
const BOX = { x: 0, y: 0, w: 1200, h: 320 };

t("the address: the default view, a view's round trip, and every other parameter kept", () => {
  assert.deepEqual(viewFromSearch(""), { path: [...DEFAULT_PATH], measure: "files" });
  assert.deepEqual(DEFAULT_PATH, [{ kind: "url", depth: 1 }]);
  const v = { path: [{ kind: "time", depth: 2 }, { kind: "url", depth: 3 }], measure: "tokens" };
  assert.equal(viewParams(v), "bc=time:2,url:3&m=tokens");
  assert.deepEqual(viewFromSearch(`?${viewParams(v)}`), v);
  const s = withView("?dq=startups&ds=%2Fessays%2F&ds=%2Flib%2F&bc=url:1&m=files", v);
  const p = new URLSearchParams(s);
  assert.equal(p.get("dq"), "startups");
  assert.deepEqual(p.getAll("ds"), ["/essays/", "/lib/"], "the scope parameters are untouched");
  assert.deepEqual(viewFromSearch(s), v);
  assert.equal(keptViewParams(s), `&${viewParams(v)}`);
  assert.equal(keptViewParams("?dq=x"), "", "an address with no view adds none");
});

t("the address: an empty path is kept; junk, repeats and out-of-range depths are not taken as written", () => {
  assert.deepEqual(viewFromSearch("?bc=&m=age"), { path: [], measure: "age" });
  // WORDS is still not available, so it is dropped as junk is; MIME is a real kind from 2026-11-25 and is kept.
  assert.deepEqual(viewFromSearch("?bc=url:2,colour:1,url:3,words:1,time:9,source:x&m=minutes").path, [{ kind: "url", depth: 2 }, { kind: "time", depth: 2 }]);
  assert.deepEqual(viewFromSearch("?bc=mime:1,url:2").path, [{ kind: "mime", depth: 1 }, { kind: "url", depth: 2 }]);
  assert.equal(viewFromSearch("?m=minutes").measure, "files");
  assert.deepEqual(viewFromSearch("?bc=time:0").path, [{ kind: "time", depth: 1 }]);
});

t("the pills: add (once a kind), remove, move as wwwtopdf does, shift within bounds, resolution clamped", () => {
  const p = [{ kind: "url", depth: 2 }];
  const two = addFacet(p, "time", 1);
  assert.deepEqual(two, [{ kind: "url", depth: 2 }, { kind: "time", depth: 1 }]);
  assert.deepEqual(addFacet(two, "url", 3), two, "a kind already in the path is not added twice");
  assert.deepEqual(addFacet(two, "source", 2, 0).map((s) => s.kind), ["source", "url", "time"]);
  const three = addFacet(two, "text", 1);
  assert.deepEqual(moveFacet(three, 0, 3).map((s) => s.kind), ["time", "text", "url"], "dropped at the end");
  assert.deepEqual(moveFacet(three, 2, 0).map((s) => s.kind), ["text", "url", "time"]);
  assert.deepEqual(moveFacet(three, 1, 1), three, "dropped where it is");
  assert.deepEqual(moveFacet(three, 1, 2), three, "dropped just after itself");
  assert.deepEqual(moveFacet(three, 5, 0), three, "out of range");
  assert.deepEqual(shiftFacet(three, 0, 1).map((s) => s.kind), ["time", "url", "text"]);
  assert.deepEqual(shiftFacet(three, 2, -1).map((s) => s.kind), ["url", "text", "time"]);
  assert.deepEqual(shiftFacet(three, 0, -1), three, "the first cannot go left");
  assert.deepEqual(shiftFacet(three, 2, 1), three, "the last cannot go right");
  assert.deepEqual(removeFacet(three, 1).map((s) => s.kind), ["url", "text"]);
  assert.equal(setDepth(two, 1, 5, 2)[1].depth, 2);
  assert.equal(setDepth(two, 1, 0, 2)[1].depth, 1);
  assert.equal(dropIndex([10, 50, 90], 60), 2);
  assert.equal(dropIndex([10, 50, 90], 5), 0);
  assert.equal(dropIndex([10, 50, 90], 95), 3);
  assert.equal(dropIndex([], 5), 0);
});

t("the pills: a kind's most resolution is the data's once an answer says it; the label says both", () => {
  const a = ask([{ kind: "url", depth: 2 }]);
  assert.equal(maxDepth("url", a), 3, "paulgraham.com's deepest page is 3 levels");
  assert.equal(maxDepth("time", a), 2);
  assert.equal(maxDepth("url", null), 4, "before an answer");
  assert.equal(pillLabel("time", 1, 2), "TIME 1/2");
});

t("the default view on paulgraham.com: every page in the picture, nothing folded, the mistyped hosts small", () => {
  const a = ask([...DEFAULT_PATH]);
  assert.equal(a.tiles, 523);
  assert.equal(a.root.f, 842);
  assert.equal(a.root.k.reduce((s, n) => s + n.f, 0), 842, "the tiles hold every page");
  assert.deepEqual(a.folded, { groups: 0, tiles: 0 });
  assert.deepEqual(a.hosts, { count: 5, hoisted: "paulgraham.com", others: 8 });
  const L = layoutTree(a.root, BOX);
  assert.equal(L.leaves.length + L.notShown, 523, "every tile is drawn or counted as not shown");
  // One more level gives every page its own tile, still under the budget.
  assert.equal(ask([{ kind: "url", depth: 2 }]).tiles, 842);
});

t("the layout: leaves inside their groups and the box, none overlapping, a gutter apart", () => {
  const a = ask([{ kind: "time", depth: 2 }, { kind: "url", depth: 1 }]);
  const L = layoutTree(a.root, BOX);
  assert.ok(L.leaves.length > 50);
  for (const p of L.leaves) {
    assert.ok(p.x >= 0 && p.y >= 0 && p.x + p.w <= BOX.w + 1e-6 && p.y + p.h <= BOX.h + 1e-6);
    assert.ok(p.w * p.h >= 9, "under 9 px² is not drawn");
    const parent = L.byId.get(p.ids[p.ids.length - 2]);
    assert.ok(p.x >= parent.x - 1e-6 && p.x + p.w <= parent.x + parent.w + 1e-6, "inside its group");
  }
  const sorted = [...L.leaves].sort((x, y) => x.x - y.x || x.y - y.y);
  for (let i = 0; i < sorted.length; i++)
    for (let j = i + 1; j < sorted.length; j++) {
      const a1 = sorted[i];
      const b = sorted[j];
      const gapX = Math.max(b.x - (a1.x + a1.w), a1.x - (b.x + b.w));
      const gapY = Math.max(b.y - (a1.y + a1.h), a1.y - (b.y + b.h));
      assert.ok(gapX >= 2 - 1e-6 || gapY >= 2 - 1e-6, "two tiles are at least a gutter apart");
    }
  const tiny = layoutTree(a.root, { x: 0, y: 0, w: 120, h: 60 });
  assert.ok(tiny.notShown > 0, "a small box leaves tiles undrawn, counted");
  assert.ok(tiny.notShownFiles >= tiny.notShown);
});

t("a tile's name is its path line: each facet's deepest value, joined", () => {
  const a = ask([{ kind: "time", depth: 2 }, { kind: "url", depth: 2 }]);
  const L = layoutTree(a.root, BOX);
  const leaf = L.leaves.find((p) => p.chain.length === 4 && !p.node.v.endsWith("/"));
  const [, year, month, page] = leaf.chain;
  assert.equal(tileName(a, leaf.chain), `${month.v} › ${page.v.slice("paulgraham.com/".length)}`);
  assert.ok(month.v.startsWith(year.v), "the month already says its year, so the year is left out");
  const u = ask([{ kind: "url", depth: 3 }]);
  const deep = layoutTree(u.root, { x: 0, y: 0, w: 4000, h: 4000 }).leaves.find((p) => p.chain.length === 4);
  assert.equal(tileName(u, deep.chain), deep.node.v.slice("paulgraham.com/".length), "a URL leaf is its path, not each directory again");
  const host = layoutTree(u.root, { x: 0, y: 0, w: 4000, h: 4000 }).byId.get(`${ROOT_ID}\u00010:blog.paulgraham.com/`);
  assert.equal(tileName(u, host.chain), "blog.paulgraham.com");
});

t("a tile's words: the measure with its unit, cloned of listed, the archives, and its URL when it is one page", () => {
  const tok = ask([{ kind: "time", depth: 1 }], "tokens");
  const year = layoutTree(tok.root, BOX).leaves[0];
  assert.match(facetDetail(tok, year.chain, "listed", { wpm: 238 }), /[\d,]+ tokens .* to read what is cloned/);
  const a = ask([{ kind: "url", depth: 1 }]);
  const L = layoutTree(a.root, BOX);
  const big = L.leaves.find((p) => p.node.f > 1);
  const line = facetDetail(a, big.chain, "listed", { wpm: 238 });
  assert.doesNotMatch(line, / files · [\d,]+ files/, "under files the measure is not said twice");
  assert.match(line, /of [\d,]+ listed files cloned/);
  assert.match(line, /in Common Crawl, [\d,]+ in the Wayback Machine/);
  const one = L.leaves.find((p) => p.node.f === 1);
  assert.match(facetDetail(a, one.chain, "listed"), /https:\/\//);
  assert.deepEqual(tileExtras(one.node, "listed"), [], "a single page's tile writes no '1 / 1'");
  assert.match(tileExtras(big.node, "listed")[0], /^[\d,]+ \/ [\d,]+$/);
  assert.equal(measureText(2048, "bytes"), "2.0 KB");
  assert.equal(measureText(1, "files"), "1 file");
  assert.equal(measureText(12.25, "age"), "12.3 years");
  assert.equal(measureText(3, "depth"), "3 path levels");
  assert.match(measureNote(tok), /Sized by tokens: .* 470 files of 842 have none here\./);
  assert.equal(measureNote(ask([])), null);
});

t("selection: a click selects, repeat clicks widen to each enclosing group then return; additive toggles; a drag adds or replaces", () => {
  let s = clickSelection(NO_SELECTION, "leaf", 2, false);
  assert.deepEqual([[...s.ids], s.anchor, s.step], [["leaf"], "leaf", 0]);
  s = clickSelection(s, "leaf", 2, false);
  assert.equal(s.step, 1, "its group");
  s = clickSelection(s, "leaf", 2, false);
  assert.equal(s.step, 2, "the root");
  s = clickSelection(s, "leaf", 2, false);
  assert.equal(s.step, 0, "and back to the tile");
  s = clickSelection(s, "other", 2, true);
  assert.deepEqual([...s.ids].sort(), ["leaf", "other"]);
  assert.equal(s.anchor, null);
  s = clickSelection(s, "leaf", 2, true);
  assert.deepEqual([...s.ids], ["other"]);
  assert.deepEqual([...dragSelection(s, ["a", "b"], true).ids].sort(), ["a", "b", "other"]);
  assert.deepEqual([...dragSelection(s, ["a"], false).ids], ["a"]);
});

t("a widened selection stands for its group, and zooming into it is exactly its files", () => {
  const a = ask([{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }]);
  const L = layoutTree(a.root, BOX);
  const leaf = L.leaves.find((p) => p.chain.length === 3);
  let s = clickSelection(NO_SELECTION, leaf.id, leaf.ids.length - 1, false);
  s = clickSelection(s, leaf.id, leaf.ids.length - 1, false);
  const roots = selectionRoots(s, L.byId);
  assert.equal(roots.length, 1);
  assert.equal(roots[0].node, leaf.chain[1], "the year that holds it");
  const layer = selectionLayer(a, roots);
  assert.deepEqual(layer, [[{ k: "time", d: 1, v: leaf.chain[1].v }]]);
  assert.equal(engine.query([], "files", [layer]).totals.files, leaf.chain[1].f);
  const all = clickSelection(s, leaf.id, leaf.ids.length - 1, false);
  assert.equal(selectionLayer(a, selectionRoots(all, L.byId)), null, "the root is no layer: everything");
});

t("\"N more\" opens exactly: its steps exclude the kept siblings, and the zoom draws what it folded", () => {
  const a = ask([{ kind: "url", depth: 1 }], "files", [], 40);
  const L = layoutTree(a.root, { x: 0, y: 0, w: 4000, h: 4000 });
  const more = [...L.byId.values()].find((p) => p.node.o);
  assert.ok(more, "a budget of 40 folds paulgraham.com's first level");
  const steps = stepsTo(a, more.chain);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].not.length, a.root.k.length - 1);
  const inside = engine.query([{ kind: "url", depth: 1 }], "files", [[steps]]);
  assert.equal(inside.totals.files, more.node.f);
  assert.equal(inside.root.k.length, more.node.o);
  assert.match(selectionScope([more]), /N more/, "must not: a fold is not a set of paths");
});

t("a selection is a scope only when every tile is exactly its path prefix (must-not, with controls)", () => {
  const a = ask([{ kind: "url", depth: 2 }]);
  const L = layoutTree(a.root, { x: 0, y: 0, w: 4000, h: 4000 });
  const at = (v) => L.byId.get(`${ROOT_ID}\u00010:${v}`);
  const essays = at("paulgraham.com/essays/");
  const lib = at("paulgraham.com/lib/");
  assert.deepEqual(selectionScope([essays, lib]), { prefixes: ["/essays/", "/lib/"] }, "control: two directories");
  assert.match(selectionScope([at("paulgraham.com/faq.html")]), /not exactly/, "must not: /faq.html is on three other hosts too");
  assert.match(selectionScope([at("paulgraham.com/avg.htm")]), /not exactly/, "must not: /avg.htm would also take /avg.html");
  assert.match(selectionScope([at("blog.paulgraham.com/")]), /not exactly/, "must not: a host is not a path");
  assert.match(selectionScope([essays, at("paulgraham.com/faq.html")]), /not exactly/, "one inexact tile refuses the whole selection");
  assert.deepEqual(selectionScope([L.byId.get(ROOT_ID)]), { prefixes: [] }, "control: the root without a zoom is the whole corpus");
  // The same directory under another facet is not its prefix.
  const tu = ask([{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }]);
  const tl = layoutTree(tu.root, { x: 0, y: 0, w: 4000, h: 4000 });
  const under = [...tl.byId.values()].find((p) => p.chain.length === 3 && p.node.v === "paulgraham.com/essays/");
  assert.ok(under);
  assert.match(selectionScope([under]), /not exactly/, "must not: one year's essays are not /essays/");
  // Inside a zoom that is not by path, the root is not the whole corpus.
  const z = ask([{ kind: "url", depth: 1 }], "files", [[[{ k: "source", d: 1, v: "cc" }]]]);
  assert.match(selectionScope([layoutTree(z.root, BOX).byId.get(ROOT_ID)]), /not exactly/);
  // Counts for "clone only these": a tile inside another selected tile adds nothing.
  const c = selectionCounts([essays, lib]);
  assert.equal(c.archived, essays.node.a + lib.node.a);
});

t("zooming into \"2006 › paulgraham/\" shows what is inside, says where it starts, and keeps full paths in words (must-not, with control)", () => {
  const path = [{ kind: "time", depth: 1 }, { kind: "url", depth: 1 }];
  const top = ask(path);
  const L = layoutTree(top.root, { x: 0, y: 0, w: 4000, h: 4000 });
  const tile = [...L.byId.values()].find((p) => p.chain.length === 3 && p.chain[1].v === "2006" && p.node.v === "paulgraham.com/paulgraham/");
  assert.equal(tile.node.f, 201);
  assert.equal(tileName(top, tile.chain), "2006 › paulgraham/");
  const z = ask(path, "files", [[stepsTo(top, tile.chain)]]);
  assert.notEqual(z.tiles, 1, "must not: the zoom redraws its one tile");
  assert.equal(z.tiles, 201);
  assert.deepEqual(startWords(z), ["URLs under /paulgraham/", "months of 2006"]);
  const inner = layoutTree(z.root, { x: 0, y: 0, w: 4000, h: 4000 }).leaves[0];
  const [drawn] = tileLabels(z, inner.chain);
  assert.ok(!drawn.includes("paulgraham/"), `a tile draws the rest of its path: ${drawn}`);
  assert.match(tileName(z, inner.chain), /paulgraham\//, "the full path stays in the tile's name and the detail line");
  assert.match(facetDetail(z, inner.chain, "listed"), /^2006-\d\d › paulgraham\//);
  const trail = [{ label: "2006 › paulgraham/", layer: [stepsTo(top, tile.chain)], files: 201 }];
  assert.match(freshnessLine(headResponse(z, trail), fixture.archive), /^Across 5 hosts, under 2006 › paulgraham\/ \(URLs under \/paulgraham\/, months of 2006\): /);
  // Control: the unzoomed picture hoists nothing and says nothing more.
  assert.deepEqual(top.start, { url: null, time: null });
  assert.deepEqual(startWords(top), []);
  assert.match(freshnessLine(headResponse(top), fixture.archive), /^Across 5 hosts: The archives list/);
});

t("a large listing's answer carries its clone mark to the head line; a small one's has none", () => {
  const ans = { ...memoryEngine([]).query([{ kind: "url", depth: 1 }], "files", []), domain: "e.gov", asOf: { listedAt: null, corpusVersion: 5, corpusBuiltAt: null }, denominator: "listed", mode: "tree" };
  assert.equal(headResponse({ ...ans, clone: "not joined" }).clone, "not joined");
  assert.equal("clone" in headResponse(ans), false);
  assert.match(freshnessLine(headResponse({ ...ans, clone: "not joined" })), /the clone is not drawn on a listing this large yet$/);
  assert.match(freshnessLine(headResponse(ans)), /0 cloned \(version 5\)$/);
});

t("a tile draws its whole path line where it fits, else its own value: the name that differs is not pushed out", () => {
  const a = ask([{ kind: "text", depth: 2 }, { kind: "url", depth: 1 }]);
  const L = layoutTree(a.root, BOX);
  const leaf = L.leaves.find((p) => p.node.v === "paulgraham.com/worked.html");
  assert.ok(leaf);
  assert.deepEqual(tileLabels(a, leaf.chain), ["cloned from Common Crawl › worked.html", "worked.html"]);
  const drawn = (labels) => L.leaves.filter((p) => labels(p).some((s) => tileText(s, tileExtras(p.node, "listed"), p.w, p.h, sansWidth))).length;
  const fullOnly = drawn((p) => [tileName(a, p.chain, { relative: true })]);
  const withOwn = drawn((p) => tileLabels(a, p.chain));
  assert.ok(withOwn > fullOnly, `the leaf's own value labels more tiles: ${withOwn} against ${fullOnly}`);
  // Control: one facet, nothing to fall back to: one label, the same.
  const u = ask([{ kind: "url", depth: 1 }]);
  const one = layoutTree(u.root, BOX).leaves.find((p) => p.node.v === "paulgraham.com/worked.html");
  assert.deepEqual(tileLabels(u, one.chain), ["worked.html"]);
});

t("monotone tiles: no cloned-share fill anywhere (must-not); one tile ground and the state edges stay (control)", () => {
  const view = readFileSync(new URL("../src/DomainMapView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  assert.ok(!/mapTileFill|mapFillEdge|nodeShare|share \* h|h \* share/.test(view), "the view draws no fill");
  assert.ok(!/--map-fill|\.mapTileFill|\.mapFillEdge/.test(css), "no fill colour or rule");
  assert.ok(!/fill, rising|rising from its bottom/.test(view), "no words about a fill");
  // Control: one ground per theme, and hover, focus, selected, N more and changed are still drawn.
  assert.equal((css.match(/--map-tile: #[0-9a-f]{6}/g) ?? []).length, 2, "one tile colour in each theme");
  for (const rule of [/\.mapTileBg \{ fill: var\(--map-tile\)/, /\.mapTile:hover \.mapTileEdge/, /\.mapTile:focus-visible \.mapTileEdge \{[^}]*stroke-width: 3/, /\.mapTile\.other \.mapTileBg \{ fill: var\(--bg\)/, /\.mapSelectedEdge \{[^}]*stroke-width: 3/, /\.mapStaleEdge \{[^}]*stroke-dasharray/]) {
    assert.match(css, rule);
  }
  assert.match(view, /className="mapSelectedEdge"/);
});

t("cloned is a pill: CLONED is the text kind, old and new addresses both open it, and its tiles do not repeat the group", () => {
  assert.deepEqual(viewFromSearch("?bc=text:2,url:1").path, [{ kind: "text", depth: 2 }, { kind: "url", depth: 1 }], "links already shared keep working");
  assert.deepEqual(viewFromSearch("?bc=cloned:2,url:1").path, [{ kind: "text", depth: 2 }, { kind: "url", depth: 1 }]);
  assert.equal(pillLabel("text", 2, 2), "CLONED 2/2");
  const a = ask([{ kind: "text", depth: 1 }, { kind: "url", depth: 1 }]);
  const L = layoutTree(a.root, { x: 0, y: 0, w: 4000, h: 4000 });
  const dirUnder = L.leaves.find((p) => p.node.f > 1);
  assert.ok(dirUnder, "a tile of several files under a CLONED group");
  assert.deepEqual(tileExtras(dirUnder.node, "listed", a, dirUnder.chain).filter((s) => / \/ /.test(s)), [], "must not: \"N / M\" under a group that already says cloned or not");
  assert.doesNotMatch(facetDetail(a, dirUnder.chain, "listed"), /cloned ·|of [\d,]+ listed files? cloned/, "nor on the detail line");
  assert.match(facetDetail(a, dirUnder.chain, "listed"), /^(cloned|not cloned) › /, "the group says it");
  // Control: the same directory without the CLONED pill still writes its figures.
  const u = ask([{ kind: "url", depth: 1 }]);
  const dir = layoutTree(u.root, { x: 0, y: 0, w: 4000, h: 4000 }).leaves.find((p) => p.node.v === dirUnder.node.v);
  assert.match(tileExtras(dir.node, "listed", u, dir.chain)[0], /^[\d,]+ \/ [\d,]+$/);
  assert.match(facetDetail(u, dir.chain, "listed"), /listed files? cloned/);
});

t("copy: the selection described, then its URLs, and the cut said when there are more", () => {
  assert.equal(copyText("paulgraham.com: essays/", ["https://a", "https://b"], 2, 1000), "paulgraham.com: essays/\n2 files\n\nhttps://a\nhttps://b\n");
  assert.match(copyText("x", ["https://a"], 1500, 1), /1,500 files; the first 1 URLs \(at most 1 are copied\)/);
  const u = engine.urls([[[{ k: "url", d: 1, v: "paulgraham.com/essays/" }]]], 1000);
  assert.equal(u.files, 71);
});

t("the head line from an answer: what is listed and cloned, across the hosts, inside the zoom", () => {
  const a = ask([...DEFAULT_PATH]);
  const line = freshnessLine(headResponse(a), fixture.archive);
  assert.match(line, /^Across 5 hosts: The archives list 842 pages \(517 in Common Crawl, 837 in the Wayback Machine; listed 2026-11-24\) · 372 cloned \(version 4, 2026-11-18\)/);
  const zoomed = ask([...DEFAULT_PATH], "files", [[[{ k: "url", d: 1, v: "paulgraham.com/essays/" }]]]);
  const trail = [{ label: "essays/", layer: [[{ k: "url", d: 1, v: "paulgraham.com/essays/" }]], files: 71 }];
  assert.deepEqual(trailWithin(trail), [trail[0].layer]);
  assert.match(freshnessLine(headResponse(zoomed, trail), fixture.archive), /^Across 5 hosts, under essays\/ \(URLs under \/essays\/\): The archives list 71 pages/);
});

// ---------- every file type (PLAN, "Step 2a", 2026-11-25) ----------

t("files where it means files, pages only where it means HTML; an old listing still says pages", () => {
  const head = (bySource) => ({ host: null, hosts: 1, path: null, asOf: { listedAt: "2026-11-25T00:00:00Z", corpusVersion: 4, corpusBuiltAt: "2026-11-18T04:43:28Z" }, denominator: "listed", total: { archived: 879, cloned: 376, bySource } });
  const now = freshnessLine(head({ cc: 10, wayback: 400, both: 400, sitemapOnly: 69, inCc: 410, inWayback: 800, inSitemap: 230, distinct: 879, pages: 837 }), { source: "cc+wayback+sitemap" });
  assert.match(now, /list 879 files \(837 pages\)/);
  const before = freshnessLine(head({ cc: 10, wayback: 400, both: 400, sitemapOnly: 27, inCc: 410, inWayback: 800, inSitemap: 230, distinct: 837 }), { source: "cc+wayback+sitemap" });
  assert.match(before, /list 837 pages/, "control: a listing from before says pages, which they all were");
  assert.equal(/files/.test(before.split(" · ")[0]), false);
});

t("the cloned share is of what can hold text; the other files are said apart, never counted as not cloned", () => {
  const answer = { levels: [{ k: "url", d: 1 }], hosts: [], measure: "files", overlap: false };
  const node = (o) => ({ v: "/", l: 0, f: 50, x: 50, ...o });
  const mixed = facetDetail(answer, [node({ a: 50, t: 40, c: 30, cc: 10, wb: 50 })], "listed");
  assert.match(mixed, /30 of 40 text files cloned; 10 other listed files, not text/);
  const allText = facetDetail(answer, [node({ a: 50, t: 50, c: 30, cc: 10, wb: 50 })], "listed");
  assert.match(allText, /30 of 50 listed files cloned/, "control: when every file can hold text, the words are as before");
  const old = facetDetail(answer, [node({ a: 50, c: 30, cc: 10, wb: 50 })], "listed");
  assert.match(old, /30 of 50 listed files cloned/, "an answer from before 2026-11-25 has no t");
  assert.deepEqual(tileExtras(node({ a: 50, t: 40, c: 30 }), "listed"), ["30 / 40"]);
  assert.deepEqual(tileExtras(node({ a: 3, t: 0 }), "listed"), ["0 / 0"], "three images: none can be cloned, none is missing");
});

t("an index slice cut at its read limit is said on the page", () => {
  const notes = sourceNotes({ commonCrawl: { crawls: 130, read: 130, skipped: [], cut: ["CC-MAIN-2026-43", "CC-MAIN-2026-39"] } });
  assert.ok(notes.some((x) => /larger than one read takes in 2 crawls \(CC-MAIN-2026-43, CC-MAIN-2026-39\)/.test(x)));
  assert.equal(sourceNotes({ commonCrawl: { crawls: 130, read: 130, skipped: [] } }).length, 0, "control: nothing cut, nothing said");
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
