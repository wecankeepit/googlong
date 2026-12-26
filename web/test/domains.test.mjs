// Domain pages on the reader's side: the route, the figures' wording, and how the page coexists with search.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { CLONE_RUNNING, approx, cloneLine, domainFromPath, dollars, duration, range, waybackLine } from "../src/domains.ts";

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
const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");

t("the same path rule as the server: a hostname is a domain page, everything else is what it was", () => {
  assert.equal(domainFromPath("/fda.gov"), "fda.gov");
  assert.equal(domainFromPath("/WWW.FDA.gov/"), "fda.gov");
  assert.equal(domainFromPath("/accessdata.fda.gov"), "accessdata.fda.gov");
  for (const p of ["/", "", "/fda", "/index.html", "/favicon.ico", "/assets/index-abc.js", "/fda.gov/drugs", "/1.2.3.4", "/-bad.com", "/a..com"]) {
    assert.equal(domainFromPath(p), null, p);
  }
  // The server's copy of the rule holds the same cases; a change to one must reach the other.
  const server = readFileSync(new URL("../../functions/src/domains.ts", import.meta.url), "utf8");
  const mine = readFileSync(new URL("../src/domains.ts", import.meta.url), "utf8");
  const rule = (src) => [/const LABEL = [^\n]+/, /const FILE_EXT = [^\n]+/].map((r) => r.exec(src)?.[0]).join("\n");
  assert.ok(/LABEL = \//.test(rule(server)) && /FILE_EXT = \//.test(rule(server)), "positive control: both lines found");
  assert.equal(rule(mine), rule(server));
});

t("estimates read as estimates: rounded, ranges, dollars and durations", () => {
  assert.equal(approx(351123), "350,000");
  assert.equal(approx(4840), "4,840");
  assert.equal(range(4840, 18087), "4,840 to 18,000");
  assert.equal(range(0, 0), "0");
  assert.equal(dollars(0), "$0");
  assert.equal(dollars(0.004), "under $0.01");
  assert.equal(dollars(7.2348), "$7.23");
  assert.equal(duration(1210), "20 min");
  assert.equal(duration(18087), "5.0 h");
});

t("the Wayback line says what could and could not be had", () => {
  assert.match(waybackLine({ status: "ok", indexPages: 1, successUrls: 0, empty: true, reason: null }), /holds nothing/);
  assert.match(waybackLine({ status: "pages-only", indexPages: 132, successUrls: null, empty: false, reason: "132 index pages: too many to page through in one pass" }), /spans 132 pages.*about 660,000 captures.*not counted/);
  assert.match(waybackLine({ status: "refused", indexPages: null, successUrls: null, empty: null, reason: "x" }), /refused the count: x/);
});

t("routing: a domain page from the path, left by any search, searches written at /", () => {
  assert.match(APP, /useState<string \| null>\(\(\) => \(typeof location === "undefined" \? null : domainFromPath\(location\.pathname\)\)\)/);
  const runSearch = APP.slice(APP.indexOf("function runSearch("), APP.indexOf("function runChosen("));
  assert.ok(runSearch.includes("setDomainView(null)"), "a search leaves the domain page");
  assert.match(APP, /const onPop = \(\) => \{\s*setDomainView\(domainFromPath\(location\.pathname\)\);/, "back and forward follow the path");
  assert.match(APP, /const path = domainFromPath\(location\.pathname\) \? "\/" : location\.pathname;/);
  assert.match(APP, /<DomainPage key=\{domainView\} domain=\{domainView\}(?: onRecord=\{setDomainRec\})?(?: refresh=\{domainBump\})? \/>/);
});

t("cloning: a press starts or updates, a running run shows its own counts and can be cancelled", () => {
  const page = readFileSync(new URL("../src/DomainPage.tsx", import.meta.url), "utf8");
  assert.match(page, /rec\.corpus \? "update the clone" : "clone this domain"/);
  assert.match(page, /cancel this run/);
  assert.match(page, /void clone\("start"\)/);
  assert.equal(/setInterval\([^)]*clone\(/.test(page), false, "nothing starts a run on a timer");
  const c = { runId: "r", state: "fetching", requested: 2000, fetched: 300, kept: 280, failed: 20, startedAt: 0, updatedAt: 0, cap: 2000 };
  assert.equal(cloneLine(c, 120_000), "fetching pages from Common Crawl: 300 of 2,000 tried, 280 kept, 20 without usable text — 2 min in");
  assert.equal(cloneLine({ ...c, state: "done", kept: 1900, capped: true }, 0), "finished: 1,900 of 2,000 pages kept; stopped at the cap of 2,000 pages, so the domain holds more");
  assert.match(cloneLine({ ...c, state: "failed", error: "x" }, 0), /failed: x; the corpus was not changed/);
  assert.match(cloneLine({ ...c, state: "cancelled" }, 0), /the corpus was not changed/);
  assert.ok(CLONE_RUNNING.has("listing") && CLONE_RUNNING.has("publishing") && !CLONE_RUNNING.has("done"));
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall domain page tests pass");
