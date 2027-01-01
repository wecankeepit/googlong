// The domain map's words and its selection (web/src/domainMap.ts), the scope threaded through the
// domain page's three query callables, the scope in the domain's history, and the parked chat box.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import {
  MAP_MIN_HEIGHT,
  autoMapHeight,
  mapHeightFor,
  cloneCounts,
  freshnessLine,
  listingLine,
  scopeField,
  scopeFromSearch,
  scopeLabel,
  scopeParams,
  sourceNotes,
  canResume,
  staleLine,
  LISTING_READS,
  dragRect,
  overlaps,
  tilesTouched,
} from "../src/domainMap.ts";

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

// The tiles' own words (detail lines, figures, selection, scope) are facetView.ts's since
// 2026-11-24, tested in facetView.test.mjs; what is left here is the head line, the listing, the
// scope's wire, the drag's geometry and the panel's height.

// ---- the header line ----

const resp = (over = {}) => ({
  domain: "fda.gov",
  path: "/",
  by: "path",
  asOf: { listedAt: "2026-11-18T09:12:00Z", corpusVersion: 3, corpusBuiltAt: "2026-11-18T10:00:00Z" },
  denominator: "listed",
  total: { archived: 351123, cloned: 2000, words: 3_000_000 },
  nodes: [],
  truncated: false,
  ...over,
});

t("a large listing's map (corpusFacets) says the clone is not drawn on it, never \"0 cloned\"", () => {
  const large = resp({ clone: "not joined", total: { archived: 4707604, cloned: 0 } });
  assert.equal(freshnessLine(large, { urls: 4707604, listedAt: "2026-11-25", source: "cc+wayback" }).split(" · ")[1], "the clone is not drawn on a listing this large yet");
  assert.doesNotMatch(freshnessLine(large), /0 cloned|nothing cloned/);
});

t("freshness, from asOf and total, with the source named by the record and never assumed", () => {
  assert.equal(freshnessLine(resp(), { urls: 351123, listedAt: "2026-11-18", source: "cc" }), "Common Crawl lists 351,123 pages (listed 2026-11-18) · 2,000 cloned (version 3, 2026-11-18)");
  assert.equal(freshnessLine(resp()), "The archives list 351,123 pages (listed 2026-11-18) · 2,000 cloned (version 3, 2026-11-18)", "no record: no source named");
  const both = resp({ total: { archived: 130519, cloned: 2000, words: 1, bySource: { cc: 22412, wayback: 121025, both: 12918 } } });
  assert.equal(
    freshnessLine(both, { urls: 130519, listedAt: "2026-11-18", source: "cc+wayback" }),
    "The archives list 130,519 pages (22,412 in Common Crawl, 121,025 in the Wayback Machine; listed 2026-11-18) · 2,000 cloned (version 3, 2026-11-18)"
  );
  assert.equal(freshnessLine(resp({ path: "/drugs/" })).slice(0, 23), "Under /drugs/: The arch");
});

t("the header in its new form: distinct pages, each source's own count, the sitemap named, stale when above zero", () => {
  const by = { cc: 7, wayback: 21, both: 154, sitemapOnly: 230, inCc: 391, inWayback: 405, inSitemap: 230, distinct: 412 };
  const r = resp({ total: { archived: 412, cloned: 376, words: 1, bySource: by, stale: 12, variants: 9 }, asOf: { listedAt: "2026-11-18T00:00:00Z", corpusVersion: 5, corpusBuiltAt: null } });
  assert.equal(
    freshnessLine(r, { urls: 412, listedAt: "2026-11-18", source: "cc+wayback+sitemap" }),
    "The archives and the site's sitemap list 412 pages (391 in Common Crawl, 405 in the Wayback Machine, 230 in the sitemap; listed 2026-11-18) · 376 cloned (version 5) · 12 changed since cloned"
  );
  // No sitemap pages and no sitemap in the source: the archives alone, and no sitemap count.
  const noSm = resp({ total: { archived: 182, cloned: 3, words: 1, bySource: { ...by, sitemapOnly: 0, inSitemap: 0, distinct: 182 }, stale: 0 } });
  assert.equal(freshnessLine(noSm, { urls: 182, listedAt: "2026-11-18", source: "cc+wayback" }), "The archives list 182 pages (391 in Common Crawl, 405 in the Wayback Machine; listed 2026-11-18) · 3 cloned (version 3, 2026-11-18)");
  // The hosts level and inside a host.
  assert.match(freshnessLine(resp({ host: null, hosts: 3 })), /^Across 3 hosts: The archives list/);
  assert.match(freshnessLine(resp({ host: "blog.fda.gov", hosts: 3, path: "/drugs/" })), /^On blog\.fda\.gov, under \/drugs\/: The archives list/);
  assert.match(freshnessLine(resp({ host: null, hosts: 1 })), /^The archives list/, "one host: no host words");
  assert.equal(
    freshnessLine(resp({ denominator: "none", total: { archived: null, cloned: 2000, words: 1 }, asOf: { listedAt: null, corpusVersion: 3, corpusBuiltAt: null } })),
    "The archive has not been listed yet · 2,000 cloned (version 3)"
  );
  assert.equal(
    freshnessLine(resp({ total: { archived: 10, cloned: 0, words: 0 }, asOf: { listedAt: null, corpusVersion: null, corpusBuiltAt: null } })),
    "The archives list 10 pages · nothing cloned yet"
  );
});

t("one muted line per source that did not complete, with its note; none when all did", () => {
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "complete", rows: 5 }, sitemap: { state: "complete", files: 2 } }), []);
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1 }), []);
  assert.deepEqual(sourceNotes(null), []);
  assert.deepEqual(
    sourceNotes({
      urls: 1,
      listedAt: 1,
      wayback: { state: "rate-limited", note: "the Wayback Machine answered 429" },
      sitemap: { state: "failed", note: "robots.txt could not be read" },
    }),
    ["The Wayback Machine's listing was stopped by the archive's rate limit: the Wayback Machine answered 429.", "The site's sitemaps failed: robots.txt could not be read."]
  );
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "refused", note: null } }), ["The Wayback Machine's listing was refused."]);
  // A complete stage still says when an answer may have been cut short, or the query was split.
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "complete", truncated: 1, note: "1 answer held exactly 25,000 rows with no resume key, so the Archive may have cut it short" } }), [
    "The Wayback Machine's listing completed, but 1 answer held exactly 25,000 rows with no resume key, so the Archive may have cut it short.",
  ]);
  assert.equal(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "complete", shards: { walked: 3 }, note: "walked in 3 shards" } }).length, 1);
  // The controls: complete with no flag says nothing, even with a stale note; a flag with no note says nothing either.
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "complete", truncated: 0, shards: null, note: "resumed from listing x" } }), []);
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, wayback: { state: "complete", truncated: 1, note: null } }), []);
});

t("a Common Crawl crawl that could not be read is named; none skipped says nothing", () => {
  const skipped = (k) => Array.from({ length: k }, (_, i) => ({ crawl: `CC-MAIN-200${i}`, reason: "answered 404" }));
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, commonCrawl: { crawls: 130, read: 130, skipped: [], note: null } }), []);
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, commonCrawl: { crawls: 130, read: 129, skipped: skipped(1) } }), ["Common Crawl's listing skipped 1 of 130 crawl whose index could not be read or used: CC-MAIN-2000."]);
  assert.deepEqual(sourceNotes({ urls: 1, listedAt: 1, commonCrawl: { crawls: 130, read: 125, skipped: skipped(5) } }), [
    "Common Crawl's listing skipped 5 of 130 crawls whose index could not be read or used: CC-MAIN-2000, CC-MAIN-2001, CC-MAIN-2002 and 2 more.",
  ]);
});

t("resume is offered for a failed or rate-limited Wayback stage, or a sitemap stage failed or never run", () => {
  const archive = (wayback, sitemap) => ({ urls: 1, listedAt: "2026-11-18", ...(wayback ? { wayback: { state: wayback } } : {}), ...(sitemap ? { sitemap: { state: sitemap } } : {}) });
  assert.equal(canResume(archive("complete", "complete")), false);
  const cut = (...skipped) => ({ ...archive("complete", "complete"), commonCrawl: { skipped } });
  assert.equal(canResume(cut({ crawl: "C", reason: "terminated (after 5 of 20 index blocks)" })), true, "a crawl cut short, on a listing from before its place was kept");
  assert.equal(canResume(cut({ crawl: "C", reason: "x", transient: true, from: 5 })), true);
  assert.equal(canResume(cut({ crawl: "C", reason: "its index gives no status or mime type for any of the domain's 8 lines, so none could be listed" })), false, "a crawl that cannot be used is not read again");
  assert.equal(canResume(cut({ crawl: "C", reason: "terminated (after 23 of 82 index blocks); read again after a wait, it failed again: its index gives no status or mime type for any of the domain's 144983 lines, so none could be listed" })), false, "nor one cut short first and found of no use after (fda.gov, 2026-12-27)");
  assert.equal(canResume(archive("failed", "complete")), true);
  assert.equal(canResume(archive("rate-limited", "complete")), true);
  assert.equal(canResume(archive("refused", "complete")), false, "a refusal is final");
  assert.equal(canResume(archive("capped", "complete")), false, "a cap is a choice");
  assert.equal(canResume(archive("complete", "failed")), true);
  // A held listing (finished, not published: worse than the current one) is always resumable; the control is the same archive with no held listing.
  const held = { state: "held", listed: 698, held: "kept the earlier listing of 2026-11-24: the Wayback Machine could not be reached; resume to try again" };
  assert.equal(canResume(archive("complete", "complete"), held), true);
  assert.equal(canResume(archive("complete", "complete"), { state: "done", listed: 842 }), false);
  assert.equal(
    listingLine(held),
    "A newer listing is waiting and this map still shows the earlier one: kept the earlier listing of 2026-11-24: the Wayback Machine could not be reached; resume to try again."
  );
  assert.equal(listingLine({ state: "done", listed: 842 }), null, "a published listing says nothing here");
  assert.equal(canResume(archive("complete", "refused")), false);
  assert.equal(canResume(archive("complete", null)), true, "an archive from before the sitemap stage");
  assert.equal(canResume(null), false, "nothing listed: start, not resume");
  assert.equal(canResume(archive("failed", "complete"), { state: "running", listed: 3 }), false, "not while a listing runs");
});

t("the listing's state in a line, with its stage in words while it runs", () => {
  assert.equal(listingLine({ state: "running", listed: 12345 }), "Listing this domain's files — 12,345 index rows read so far.");
  assert.equal(listingLine({ state: "running", listed: 12345, stage: "wayback" }), "Listing this domain's files: reading the Wayback Machine's index — 12,345 index rows read so far.");
  assert.equal(
    listingLine({ state: "running", listed: 9, stage: "sitemap", resumed: ["wayback", "sitemap"] }),
    "Listing this domain's files (resuming wayback and sitemap only): reading the site's robots.txt and sitemaps — 9 index rows read so far."
  );
  assert.match(listingLine({ state: "failed", listed: 3, error: "timeout" }), /^The last listing failed: timeout;/);
  assert.equal(listingLine({ state: "done", listed: 9 }), null);
  assert.equal(listingLine(undefined), null);
});

t("what a listing reads is said plainly: the site's robots.txt and sitemaps, never a page", () => {
  assert.match(LISTING_READS, /robots\.txt and the sitemaps it names/);
  assert.match(LISTING_READS, /never a page of the site/);
  assert.match(LISTING_READS, /Cloning reads the archives only/);
  const page = readFileSync(new URL("../src/DomainPage.tsx", import.meta.url), "utf8");
  assert.ok(!/Nothing here reads the live site/.test(page), "the old claim is no longer true");
  assert.match(page, /also reads the site's own robots\.txt and the sitemaps it names/);
});

// ---- changed since cloned ----

t("changed since cloned: in the header, and only when above zero; a shape on the tile, not a hue", () => {
  assert.equal(staleLine(12), "12 changed since cloned");
  assert.equal(staleLine(0), null);
  assert.equal(staleLine(undefined), null);
  // The visible state is a shape and words, not a hue: a dashed border and the count on the tile.
  const MAPSRC = readFileSync(new URL("../src/DomainMapView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  assert.match(MAPSRC, /className="mapStaleEdge"/);
  assert.match(css, /\.mapStaleEdge \{[^}]*stroke-dasharray/);
});


t("what a run clones from: both archives, and a listing without capture times says it must be listed again", () => {
  const can = { cloneable: 9060, archived: 18430, inWayback: 12090 };
  const now = cloneCounts(can, { urls: 1, listedAt: 1, waybackReplay: 837 });
  assert.match(now, /9,060 of the 18,430 selected pages are in Common Crawl and 12,090 in the Wayback Machine\./);
  assert.match(now, /then the Wayback Machine for the pages those lack, so a page in either archive can be cloned/);
  assert.equal(/listed but not cloned|the archive cloning reads/.test(now), false, "the sentence that the Wayback tier made false is gone");
  const old = cloneCounts(can, { urls: 1, listedAt: 1 });
  assert.match(old, /made before capture times were kept, so its Wayback pages are fetched only after the domain is listed again/);
  assert.match(cloneCounts({ ...can, inWayback: null }, { urls: 1, listedAt: 1, waybackReplay: 1 }), /are in Common Crawl\. A run/, "no Wayback count when the nodes carry none");
  assert.equal(cloneCounts(null, null), "");
  // The component's sentence is this one: no copy of the old wording is left in it.
  const TSX = readFileSync(new URL("../src/DomainMap.tsx", import.meta.url), "utf8");
  assert.equal(/the archive cloning reads|listed but not cloned/.test(TSX), false);
  assert.match(TSX, /cloneCounts\(selectionCounts\(sel\.roots\), archive\)/);
  const SRC = readFileSync(new URL("../src/domainMap.ts", import.meta.url), "utf8");
  assert.equal(/only archive cloned from|Only these can be cloned/.test(SRC), false);
});

t("a scope in words and in the URL; a malformed URL scope is passed on, never widened", () => {
  assert.equal(scopeLabel({ prefixes: ["/drugs/", "/food/"] }), "/drugs/, /food/");
  assert.equal(scopeLabel(null), "the whole corpus");
  const s = { prefixes: ["/drugs/", "/food/a&b"] };
  assert.equal(scopeParams(s), "&ds=%2Fdrugs%2F&ds=%2Ffood%2Fa%26b");
  assert.deepEqual(scopeFromSearch(`?dq=x${scopeParams(s)}`), s);
  assert.equal(scopeFromSearch("?dq=x"), null);
  assert.equal(scopeFromSearch("?dq=x&ds=%2F"), null, "\"/\" is the whole corpus");
  assert.deepEqual(scopeFromSearch("?dq=x&ds=drugs"), { prefixes: ["drugs"] }, "the server refuses it with its sentence");
});

// ---- the scope on the wire: all three callables, or none ----

t("a query with a scope sends it; one without sends no scope field at all", () => {
  // Fakes standing in for the three callables, given exactly the request shapes the call sites build.
  const calls = [];
  const fake = (name) => (req) => calls.push([name, req]);
  const run = (scope) => {
    calls.length = 0;
    fake("domainSearchEstimate")({ domain: "fda.gov", query: "q", language: "en", ...scopeField(scope) });
    fake("domainSearch")({ domain: "fda.gov", query: "q", language: "en", wpm: 238, ...scopeField(scope) });
    fake("domainAgent")({ domain: "fda.gov", question: "q", language: "en", ...scopeField(scope) });
    return calls.map(([name, req]) => [name, req.scope]);
  };
  const scoped = { prefixes: ["/drugs/", "/food/"] };
  assert.deepEqual(run(scoped), [["domainSearchEstimate", scoped], ["domainSearch", scoped], ["domainAgent", scoped]]);
  assert.ok(run(scoped).every(([, s]) => s !== scoped), "a copy, so a later change to the selection cannot reach a sent request");
  for (const none of [null, undefined, { prefixes: [] }]) {
    run(none);
    assert.ok(calls.every(([, req]) => !("scope" in req)), JSON.stringify(none));
  }
});

const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
const src = (f) => strip(readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"));
const APP = src("App.tsx");
const DS = src("DomainSearch.tsx");
const RESULTS = src("DomainResults.tsx");
const MAP = src("DomainMap.tsx");

t("the call sites build those shapes: every domain query call carries ...scopeField(scope)", () => {
  assert.match(DS, /estimateFn\(\{ domain, query: q, language, \.\.\.scopeField\(scope\) \}\)/);
  assert.match(DS, /\{ domain, query: q, language, wpm, \.\.\.scopeField\(scope\), \.\.\.\(reader \? \{ reader \} : \{\}\), \.\.\.\(ceiling !== null/);
  assert.match(RESULTS, /runDomainSearch\(\s*\{ domain, question: q, language, \.\.\.scopeField\(scope\) \}/);
  // The scope reaches them from the query as searched, not from the chip being edited.
  assert.match(APP, /<DomainResults [^>]*scope=\{domainQueryScope\}/);
  assert.match(RESULTS, /<DomainSearch [^>]*scope=\{scope\}/);
  // And it is part of each method's key, so a new scope is a new search.
  assert.match(DS, /const searchKey = `\$\{domain\}\\n\$\{q\}\\n\$\{language\}\\n\$\{scopeKey\(scope\)\}`/);
  assert.match(RESULTS, /const key = `\$\{domain\}\\n\$\{q\}\\n\$\{language\}\\n\$\{scopeKey\(scope\)\}`/);
});

t("clone only these and the listing send exactly their fields", () => {
  assert.match(MAP, /domainCloneFn\(\{ domain, action: "start", \.\.\.scopeField\(s\) \}\)/);
  assert.match(MAP, /domainListFn\(\{ domain, action \}\)/);
  assert.match(MAP, /\(big \? corpusFacetsFn : domainFacetsFn\)\(\{ domain: d, path: v\.path, measure: v\.measure, \.\.\.\(w\.length \? \{ within: w \} : \{\}\) \}\)/);
  // A listing with no URL list is mapped by corpusFacets, the tree and the copy alike; every other by domainFacets.
  assert.match(MAP, /const large = rec\?\.archive\?\.urlsFile === false;\n\s+const facetsFn = large \? corpusFacetsFn : domainFacetsFn;/);
  assert.match(MAP, /await facetsFn\(\{ domain, path: view\.path, measure: view\.measure, mode: "urls"/);
  assert.doesNotMatch(MAP, /await domainFacetsFn\(/, "no call that ignores the choice");
  assert.match(MAP, /domainListFn\(\{ domain, action \}\)/);
  assert.match(MAP, /list\("resume"\)/);
  // A resume with nothing to rerun answers { ok: false, refused }: the sentence is shown.
  assert.match(MAP, /if \(r\?\.data\?\.refused\) setActionError\(r\.data\.refused\)/);
});

// ---- the scope in the domain's history ----

// A fake localStorage, injected before the module that reads it is loaded.
const store = new Map();
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
const { domainHistory, rememberDomainQuery } = await import("../src/domainHistory.ts");

t("a scope is part of the remembered query, and re-opening restores it", () => {
  store.set("googlong.domainHistory.fda.gov", JSON.stringify(["older, from before scopes"]));
  rememberDomainQuery("fda.gov", "recalls", { prefixes: ["/food/"] });
  rememberDomainQuery("fda.gov", "recalls", null);
  rememberDomainQuery("fda.gov", "recalls", { prefixes: ["/food/"] });
  assert.deepEqual(domainHistory("fda.gov"), [{ q: "recalls", scope: { prefixes: ["/food/"] } }, { q: "recalls" }, { q: "older, from before scopes" }]);
  assert.match(APP, /onPick=\{\(q, scope\) => searchDomain\(q, scope\)\}/);
});

// ---- labels and selection, the wwwtopdf way (2026-11-23) ----

t("a drag's rectangle is the same whichever way it went", () => {
  assert.deepEqual(dragRect(10, 20, 4, 2), { x: 4, y: 2, w: 6, h: 18 });
  assert.deepEqual(dragRect(4, 2, 10, 20), { x: 4, y: 2, w: 6, h: 18 });
});

t("a drag selects every tile it touches, and none it only borders", () => {
  const tiles = [
    { key: "/a/", x: 0, y: 0, w: 100, h: 100 },
    { key: "/b/", x: 100, y: 0, w: 100, h: 100 },
    { key: "/c.html", x: 0, y: 100, w: 200, h: 50 },
  ];
  assert.deepEqual(tilesTouched(tiles, { x: 90, y: 10, w: 20, h: 10 }), ["/a/", "/b/"]);
  assert.deepEqual(tilesTouched(tiles, { x: 10, y: 10, w: 5, h: 5 }), ["/a/"]);
  assert.deepEqual(tilesTouched(tiles, { x: 0, y: 0, w: 200, h: 150 }), ["/a/", "/b/", "/c.html"], "all of it (control)");
  // Sharing only an edge is not touching, and an empty rectangle touches nothing.
  assert.deepEqual(tilesTouched(tiles, { x: 100, y: 10, w: 0, h: 10 }), []);
  assert.equal(overlaps({ x: 0, y: 0, w: 100, h: 100 }, { x: 100, y: 0, w: 10, h: 10 }), false);
  assert.equal(overlaps({ x: 0, y: 0, w: 100, h: 100 }, { x: 99, y: 0, w: 10, h: 10 }), true, "one pixel in (control)");
});

t("the component says the new gestures: no checkbox, no click-to-open, no character-count cut", () => {
  const view = readFileSync(new URL("../src/DomainMapView.tsx", import.meta.url), "utf8");
  const container = readFileSync(new URL("../src/DomainMap.tsx", import.meta.url), "utf8");
  for (const [name, src] of [["DomainMapView.tsx", view], ["DomainMap.tsx", container]]) {
    assert.ok(!/mapCheck|CHAR_PX|label\.slice/.test(src), `${name} still has a checkbox or a cut label`);
  }
  // Control: the gestures that replace them are there.
  assert.match(view, /onDoubleClick=/);
  assert.match(view, /onPointerDown=/);
  assert.match(view, /aria-pressed=\{multiselect\}/);
  assert.match(view, /" · selected"/);
  assert.match(view, /Double-click or Enter zooms in/);
  // The container keeps the callable; the view must not, or the harness could not draw it signed out.
  assert.match(container, /from "\.\/firebase"/);
  assert.ok(!/firebase/.test(view.replace(/\/\*[\s\S]*?\*\//g, "")), "DomainMapView.tsx reaches for firebase");
});

t("search and clone are disabled, and look it, when the selection is not a scope (and enabled when it is)", () => {
  const container = readFileSync(new URL("../src/DomainMap.tsx", import.meta.url), "utf8");
  const harness = readFileSync(new URL("../harness/map.tsx", import.meta.url), "utf8");
  // The page: both buttons take the refusal sentence as their reason to be disabled.
  assert.match(container, /const why = typeof sel\.scope === "string" \? sel\.scope : undefined;/);
  assert.match(container, /disabled=\{!rec\?\.corpus \|\| !!why\}/);
  assert.match(container, /disabled=\{busy !== null \|\| cloneRunning \|\| !!why\}/);
  // The harness the same way, so what the manager saw there is what the page does.
  assert.equal((harness.match(/disabled=\{typeof sel\.scope === "string"\}/g) ?? []).length, 2);
  // A disabled primary button loses its accent fill: it must not read as the action to press.
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = css.match(/button\.primary:disabled \{([^}]*)\}/);
  assert.ok(rule, "a rule for a disabled primary button");
  assert.match(rule[1], /background: var\(--field\)/);
  assert.match(rule[1], /color: var\(--muted\)/);
  assert.match(rule[1], /border-style: dashed/);
  // Control: the enabled primary keeps its accent fill.
  assert.match(css, /button\.primary \{ background: var\(--accent\)/);
});

t("the harness draws the view over its fixture without firebase, and the build leaves it out", () => {
  const harness = readFileSync(new URL("../harness/map.tsx", import.meta.url), "utf8");
  assert.ok(!/firebase|fetch\(|XMLHttpRequest/.test(harness.replace(/\/\*[\s\S]*?\*\//g, "")), "the harness reaches for the network");
  assert.match(harness, /DomainMapView/, "control: it mounts the view");
  assert.match(harness, /paulgraham-rows\.json/);
  assert.match(harness, /from "\.\.\/\.\.\/functions\/src\/facets\.ts"/, "control: it runs the server's own engine");
  const vite = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");
  assert.ok(!/harness/.test(vite), "vite.config.ts names the harness as a build input");
});

// ---- the map is always in view, and scales with the panel ----

t("the height rule: natural before a drag, the panel's after, shrunk to the room, never under the floor", () => {
  assert.equal(autoMapHeight(1000), 240);
  assert.equal(autoMapHeight(700), 196);
  assert.equal(autoMapHeight(300), 140);
  assert.equal(MAP_MIN_HEIGHT, 140);
  const P = (dragged, size, room) => ({ dragged, size, room });
  // Not measured yet, or closed: the natural height.
  assert.equal(mapHeightFor(null, 180, 196), 196);
  assert.equal(mapHeightFor(P(true, 700, 900), null, 196), 196);
  assert.equal(mapHeightFor(P(true, 0, 900), 180, 196), 196, "a closed panel is not a size to fill");
  // Dragged: the panel less everything around the map, taller or shorter than natural.
  assert.equal(mapHeightFor(P(true, 700, 900), 260, 196), 440);
  assert.equal(mapHeightFor(P(true, 420, 900), 260, 196), 160, "a panel dragged shorter shrinks the map too");
  // Not dragged: the natural height while it fits the room; shrunk to fit when it does not.
  assert.equal(mapHeightFor(P(false, 456, 900), 260, 196), 196);
  assert.equal(mapHeightFor(P(false, 999, 420), 260, 196), 160, "a short window or a tall top panel: the map shrinks, it is not cut");
  assert.equal(mapHeightFor(P(false, 120, 900), 260, 196), 196, "the panel's own size (following content) does not ratchet the map down");
  // The floor, in both modes: below it the panel scrolls.
  assert.equal(mapHeightFor(P(true, 300, 900), 260, 196), MAP_MIN_HEIGHT);
  assert.equal(mapHeightFor(P(false, 0, 300), 260, 196), MAP_MIN_HEIGHT);
  // In view: whenever the panel can hold the floor, the section (around + map) fits in it exactly or under it.
  for (const [dragged, size, room, around] of [[true, 700, 900, 260], [true, 512.5, 900, 243], [false, 0, 380, 200], [false, 0, 1200, 260]]) {
    const h = mapHeightFor(P(dragged, size, room), around, 196);
    const space = dragged ? size : room;
    assert.ok(h + around <= space, `${dragged ? "dragged" : "auto"} ${space}: ${h} + ${around}`);
    if (dragged) assert.ok(h + around > space - 1, "a dragged panel is filled");
  }
});

t("a selection never changes the map's height (must-not); a panel resize does (control)", () => {
  // The reserved region is drawn whether or not anything is selected, and each of its boxes has a
  // fixed height that scrolls inside instead of growing: so `around` is one number either way.
  const view = readFileSync(new URL("../src/DomainMapView.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const reserveAt = view.indexOf('className="mapReserve"');
  assert.ok(reserveAt > 0, "the reserved region is drawn");
  assert.ok(!/\{info && \(\s*<div className="mapReserve"/.test(view), "and not only when something is selected");
  const branches = view.slice(reserveAt).split("!info ?")[1];
  for (const box of ["mapSelected", "mapActions", "mapNotes"]) {
    assert.equal((branches.match(new RegExp(`className="${box}[" ]`, "g")) ?? []).length, 2, `${box} in both branches, selected or not`);
  }
  for (const box of ["mapDetail", "mapSelected", "mapActions", "mapNotes"]) {
    const rule = css.match(new RegExp(`\\.${box} \\{([^}]*)\\}`));
    assert.ok(rule, box);
    assert.match(rule[1], /(^|[ ;])height: /, `${box} has a fixed height`);
    assert.ok(!/min-height/.test(rule[1]), `${box} does not grow from a floor`);
    assert.match(rule[1], /overflow(-[xy])?: auto/, `${box} scrolls inside rather than growing`);
  }
  assert.ok(!/position: sticky/.test(css.match(/\.mapSelection \{([^}]*)\}/)[1]), "no sticky bar over the map's last row");
  // The rule over a selection: the same around, the same map; and a panel resize moves it.
  const around = 120 + 150; // the lines above, and the reserved region
  const P = (size) => ({ dragged: true, size, room: 1000 });
  const before = mapHeightFor(P(700), around, 196);
  const afterSelecting = mapHeightFor(P(700), around, 196);
  assert.equal(afterSelecting, before);
  assert.notEqual(mapHeightFor(P(600), around, 196), before, "control: a panel 100 px shorter gives a shorter map");
  assert.equal(before - mapHeightFor(P(600), around, 196), 100);
});

t("the page hands the map the panel's size, room and drag; the map and the harness share one rule", () => {
  assert.match(APP, /panel=\{info\.open \? \{ dragged: bDragged, size: info\.size, room: info\.room \} : null\}/);
  assert.match(APP, /setBDragged\(true\)/);
  const shell = readFileSync(new URL("../src/shell/FourPanelShell.tsx", import.meta.url), "utf8");
  assert.match(shell, /room: Math\.max\(0, \(isHorizontal\(side\) \? W : H\) - sizes\[opposite\(side\)\]\)/, "the room is the axis less the opposite panel");
  const map = readFileSync(new URL("../src/DomainMap.tsx", import.meta.url), "utf8");
  const harness = readFileSync(new URL("../harness/map.tsx", import.meta.url), "utf8");
  assert.match(map, /useMapFill\(panel, height, /);
  assert.match(harness, /useMapFill\(\{ dragged, size: panel, room \}, /);
});


// ---- the bottom panel's old purpose is gone ----

t("the chat placeholder's text is gone, and the ordinary page says what the panel is for", () => {
  const parts = readFileSync(new URL("../src/ShellParts.tsx", import.meta.url), "utf8");
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  for (const [name, text] of [["ShellParts.tsx", parts], ["App.tsx", APP], ["index.css", css]]) {
    assert.ok(!/Ask about these results|not built yet|AskBox|askBox|Not wired yet/.test(text), name);
  }
  assert.match(parts, /This panel maps a domain's corpus/);
  assert.match(APP, /<MapIntro example=\{visiting\} \/>/);
  // Closed by default on the ordinary page: the first layout never opens B.
  assert.match(APP, /isMobile \? \["T"\] : user\?\.uid !== GUEST \? \["L", "T", "R"\] : history\.length \? \["L", "T"\] : \["T"\]/);
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall passing");
