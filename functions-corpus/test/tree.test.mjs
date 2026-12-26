// The tree by directory (PLAN, "The tree by directory"): the builder against a brute-force count of
// the same addresses, and the tree's pages over a corpus in a directory. No Firebase, no network.
import { strict as assert } from "node:assert";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { dirStore } from "../lib/merge/store.js";
import { objectStoreOf, rangeObjectStoreOf } from "../lib/clone/store.js";
import { writePart, publishParts } from "../lib/vendor/publish.js";
import { readManifest } from "../lib/vendor/corpusLayout.js";
import { pageIdentity } from "../lib/vendor/pageIdentity.js";
import { answerText, addr, docIdOf, ORIGIN, DIRS_PAGE, LIST_PAGE } from "../lib/text/pages.js";
import { KID_CHUNK, LEAF_CHUNK, NODE_CHUNK, TOP_OVER, readKids, readLeaves, readNode, readTreeIndex, segsOf, segsOfNode, sortKeyOf } from "../lib/text/tree.js";
import { treeBuilder } from "../lib/text/treeWrite.js";
import { buildTree, entryOfLine, joinEntries } from "../lib/text/treeBuild.js";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.stack ?? e.message}`);
  }
}
const memStore = () => {
  const m = new Map();
  return { m, read: async (p) => m.get(p) ?? null, write: async (p, d) => void m.set(p, d) };
};
const entry = (key, o = {}) => ({ key, url: `https://${key}`, listed: true, cls: "page", month: "2025-01", ...o });
const sorted = (es) => es.map((e) => [sortKeyOf(segsOf(e.key)), e]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([, e]) => e);
async function build(es, st = memStore()) {
  const b = treeBuilder(st, "e.gov", 1, "corpora/e.gov/tree/v1-x");
  for (const e of sorted(es)) await b.add(e);
  return { st, ix: await b.finish({ builtAt: "2026-01-01T00:00:00.000Z", listing: null }) };
}
const kidKey = (key, name) => [...(key === "" ? [] : key.split("\u0000")), ...name.split("/")].join("\u0000");
/** Every directory of a tree with its sub-directories and files, read through the reader's own functions. */
async function readAll(st, ix) {
  const out = new Map();
  const go = async (key) => {
    const node = await readNode(st, ix, key);
    assert.ok(node, `the directory ${JSON.stringify(key)} is not found`);
    const kids = await readKids(st, ix, node, 0, node.d);
    const leaves = await readLeaves(st, ix, node, 0, node.f);
    out.set(key, { node, kids, leaves });
    for (const [name] of kids) await go(kidKey(key, name));
  };
  await go("");
  return out;
}
/** The same tree by brute force: every prefix counted, with no streaming and no order. */
function brute(es) {
  const at = new Map();
  for (const e of es) {
    const segs = segsOf(e.key);
    for (let i = 0; i <= segs.length; i++) {
      const k = sortKeyOf(segs.slice(0, i));
      const a = at.get(k) ?? at.set(k, { n: 0, own: 0, c: 0, l: 0, w: 0 }).get(k);
      a.n++;
      if (i === segs.length) a.own++;
      if (e.doc) (a.c++, (a.w += e.doc.words));
      if (e.listed) a.l++;
    }
  }
  const dirs = new Map([...at].filter(([k, a]) => k === "" || (a.n >= 2 && a.n - a.own >= 1)));
  const files = new Map([...dirs.keys()].map((k) => [k, []]));
  const subs = new Map([...dirs.keys()].map((k) => [k, 0]));
  for (const k of dirs.keys()) if (k !== "") subs.set(k.includes("\u0000") ? k.slice(0, k.lastIndexOf("\u0000")) : "", subs.get(k.includes("\u0000") ? k.slice(0, k.lastIndexOf("\u0000")) : "") + 1);
  for (const e of es) {
    const segs = segsOf(e.key);
    for (let i = segs.length; i >= 0; i--) {
      const k = sortKeyOf(segs.slice(0, i));
      if (dirs.has(k)) {
        files.get(k).push(e.url);
        break;
      }
    }
  }
  // A prefix with nothing but one sub-directory is not a directory (the root always is).
  for (const k of [...dirs.keys()]) if (k !== "" && !files.get(k).length && subs.get(k) === 1) (dirs.delete(k), files.delete(k));
  return { dirs, files };
}

await t("what a directory is: two addresses at or under a prefix and one under it; a lone deep address is a file of the directory above; a directory's own address is its first file; a query stays with the last segment; empty segments are dropped", async () => {
  const es = [
    entry("e.gov/"), entry("e.gov/media/123/download"), entry("e.gov/media/456/download"), entry("e.gov/drugs"), entry("e.gov/drugs/"), entry("e.gov/drugs/a"), entry("e.gov/drugs/a?x=1"),
    entry("e.gov/drugs/b/c/d"), entry("e.gov/drugs//b/c/e"), entry("e.gov/z.html"), entry("other.gov/only"), entry("sub.e.gov/"), entry("sub.e.gov/p"),
  ];
  const { st, ix } = await build(es);
  const all = await readAll(st, ix);
  const k = (...s) => s.join("\u0000");
  assert.deepEqual([...all.keys()].sort(), ["", "e.gov", k("e.gov", "drugs"), k("e.gov", "drugs", "b", "c"), k("e.gov", "media"), "sub.e.gov"].sort());
  assert.deepEqual(all.get("").leaves.map((x) => x[0]), ["https://other.gov/only"], "a host with one address is a file of the root");
  assert.deepEqual(all.get("").kids, [["e.gov", 10, 0], ["sub.e.gov", 2, 0]]);
  assert.deepEqual(all.get("e.gov").leaves.map((x) => x[0]), ["https://e.gov/", "https://e.gov/z.html"]);
  assert.deepEqual(all.get("e.gov").kids.map((x) => x[0]), ["drugs", "media"]);
  assert.deepEqual(all.get(k("e.gov", "media")).leaves.map((x) => x[0]), ["https://e.gov/media/123/download", "https://e.gov/media/456/download"]);
  assert.deepEqual(all.get(k("e.gov", "drugs")).leaves.map((x) => x[0]), ["https://e.gov/drugs", "https://e.gov/drugs/", "https://e.gov/drugs/a", "https://e.gov/drugs/a?x=1"]);
  assert.deepEqual(all.get(k("e.gov", "drugs")).kids, [["b/c", 2, 0]], "drugs/b holds nothing but b/c: the parent lists b/c");
  assert.equal(all.has(k("e.gov", "drugs", "b")), false);
  assert.equal(all.get(k("e.gov", "drugs", "b", "c")).node.up, 2);
  assert.equal(all.get(k("e.gov", "drugs")).node.up, undefined);
});

await t("a chain of prefixes with one way on is one line in the directory above, and the way up skips it; the root is a directory whatever it holds", async () => {
  const { st, ix } = await build([entry("e.gov/drugs/b/c/d"), entry("e.gov/drugs/b/c/e"), entry("e.gov/x")]);
  const all = await readAll(st, ix);
  assert.deepEqual([...all.keys()].sort(), ["", "e.gov", "e.gov\u0000drugs\u0000b\u0000c"]);
  assert.deepEqual(all.get("e.gov").kids, [["drugs/b/c", 2, 0]]);
  assert.equal(all.get("e.gov\u0000drugs\u0000b\u0000c").node.up, 3);
  const one = await build([entry("only.gov/a/b"), entry("only.gov/a/c")]);
  assert.deepEqual([...(await readAll(one.st, one.ix)).keys()].sort(), ["", "only.gov\u0000a"]);
  assert.deepEqual(one.ix.root.kids, undefined);
  assert.deepEqual((await readAll(one.st, one.ix)).get("").kids, [["only.gov/a", 2, 0]]);
});

await t("an address out of tree order is refused", async () => {
  const b = treeBuilder(memStore(), "e.gov", 1, "d");
  await b.add(entry("e.gov/b"));
  await assert.rejects(() => b.add(entry("e.gov/a")), /out of order/);
});

let BIG;
await t("20,000 random addresses: the directories, their counts and their files equal a brute-force count; every address is in exactly one directory; chunk borders are crossed", async () => {
  let seed = 7;
  const rnd = (k) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), (seed >>> 8) % k);
  const names = ["a", "b", "c", "d", "e", "f", "a-b", "a.b", "a b", "ü", "%2F", "x?y", "0", "10", "2"];
  const keys = new Set();
  while (keys.size < 20_000) {
    let host = ["e.gov", "sub.e.gov", "www2.e.gov"][rnd(7) % 3];
    const depth = rnd(6);
    let path = "";
    for (let i = 0; i < depth; i++) path += `/${names[rnd(11)]}`;
    // A flat directory of thousands, wide directories, trailing slashes and queries.
    if (rnd(3) === 0) (host = "e.gov"), (path = `/flat/${rnd(6000)}`);
    else if (rnd(5) === 0) path = `/wide/${rnd(5000)}/${rnd(3)}`;
    else if (rnd(6) === 0) path += "/";
    else if (rnd(9) === 0) path += `?q=${rnd(5)}`;
    keys.add(`${host}${path || "/"}`);
  }
  const es = [...keys].map((key, i) => entry(key, { listed: i % 3 !== 0, month: i % 5 ? `20${10 + (i % 15)}-0${1 + (i % 9)}` : null, cls: i % 7 ? "page" : "document", ...(i % 4 === 0 ? { doc: { id: String(i).padStart(16, "0"), words: i % 100, captured: "2025-01-01T00:00:00Z", title: `t${i}` } } : {}) }));
  const { st, ix } = await build(es);
  const all = await readAll(st, ix);
  const want = brute(es);
  assert.deepEqual([...all.keys()].sort(), [...want.dirs.keys()].sort());
  let leaves = 0;
  for (const [key, { node, kids, leaves: ls }] of all) {
    const w = want.dirs.get(key);
    assert.deepEqual([node.n, node.c, node.l, node.w], [w.n, w.c, w.l, w.w], JSON.stringify(key));
    assert.deepEqual(ls.map((x) => x[0]).sort(), want.files.get(key).sort(), JSON.stringify(key));
    assert.equal(node.n, ls.length + kids.reduce((s, x) => s + x[1], 0));
    assert.ok(key === "" || ls.length || kids.length !== 1, `${JSON.stringify(key)} is a hop with one way on`);
    assert.equal(Object.values(node.cls).reduce((s, x) => s + x, 0), node.n);
    const order = kids.map((x) => x[0].split("/").join("\u0000"));
    assert.deepEqual(order, [...order].sort(), "sub-directories are in tree order: by their segments, as the addresses are");
    for (const [name, n, c] of kids) {
      const kid = all.get(kidKey(key, name)).node;
      assert.deepEqual([n, c, kid.up ?? 1], [kid.n, kid.c, name.split("/").length]);
    }
    if (node.d > TOP_OVER) assert.deepEqual(node.top, [...kids].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 10));
    else assert.equal(node.top, undefined);
    leaves += ls.length;
  }
  assert.equal(leaves, es.length);
  assert.equal(ix.root.n, es.length);
  assert.ok(ix.nodes > NODE_CHUNK && ix.kids > KID_CHUNK && ix.leaves > LEAF_CHUNK, `borders not crossed: ${ix.nodes} ${ix.kids} ${ix.leaves}`);
  assert.equal(segsOfNode("").length, 0);
  BIG = { st, ix, es, all };
});

await t("a page of a directory's lists is read from the chunks it needs, not the whole list; a directory that is not there is null", async () => {
  const { st, ix, all } = BIG;
  const flat = [...all.values()].map((x) => x.node).sort((a, b) => b.f - a.f)[0];
  assert.ok(flat.f > 2 * LEAF_CHUNK);
  let reads = 0;
  const counting = { read: (p) => (reads++, st.read(p)) };
  const page = await readLeaves(counting, ix, flat, LEAF_CHUNK + 10, 50);
  assert.equal(page.length, 50);
  assert.ok(reads <= 2, `${reads} reads for one page`);
  assert.deepEqual(page, all.get(flat.k).leaves.slice(LEAF_CHUNK + 10, LEAF_CHUNK + 60));
  assert.equal((await readLeaves(st, ix, flat, flat.f - 3, 50)).length, 3, "the last page stops at the directory's end");
  assert.equal(await readNode(st, ix, "e.gov\u0000nope"), null);
  assert.equal(await readNode(st, ix, "zzz.gov"), null);
});

await t("the join: a listed line and the version's row of one address are one entry; a cloned address the listing lacks is kept as not listed; a query variant keeps its own entry; types follow the map's reading", async () => {
  const lines = [
    { url: "http://www.e.gov/a", cc: "2024-03", crawl: "CC-MAIN-2024-10", wb: "2025-02", sm: null, wbAt: "20250203040506", mime: "text/html" },
    { url: "https://e.gov/a?utm_source=x", cc: "2025-06", crawl: "CC-MAIN-2025-20", wb: null, sm: null },
    { url: "https://www.e.gov/files/r.pdf", cc: null, crawl: null, wb: "2023-01", sm: null, wbAt: "20230101000000", wbMime: "application/pdf" },
    { url: "https://www.e.gov/sitemap-only.png", cc: null, crawl: null, wb: null, sm: true },
  ];
  const rows = [
    { id: "a".repeat(16), url: "https://www.e.gov/a", title: "A", capturedAt: "2025-02-03T04:05:06Z", words: 10, source: "wayback" },
    { id: "b".repeat(16), url: "https://www.e.gov/a?page=2", title: "A2", capturedAt: "2025-02-03T04:05:06Z", words: 5, source: "cc" },
    { id: "c".repeat(16), url: "https://www.e.gov/unlisted.pdf", title: "U", capturedAt: "2024-07-01T00:00:00Z", words: 7, source: "cc", engine: "pdf" },
  ];
  const es = joinEntries(lines, rows);
  const by = Object.fromEntries(es.map((e) => [e.key, e]));
  assert.deepEqual(Object.keys(by).sort(), ["e.gov/a", "e.gov/a?page=2", "e.gov/files/r.pdf", "e.gov/sitemap-only.png", "e.gov/unlisted.pdf"]);
  assert.deepEqual([by["e.gov/a"].listed, by["e.gov/a"].month, by["e.gov/a"].wb, by["e.gov/a"].doc.id, by["e.gov/a"].cls], [true, "2025-06", "20250203040506", "a".repeat(16), "page"]);
  assert.deepEqual([by["e.gov/a?page=2"].listed, by["e.gov/a?page=2"].doc.words], [false, 5]);
  assert.deepEqual([by["e.gov/files/r.pdf"].cls, by["e.gov/files/r.pdf"].doc], ["document", undefined]);
  assert.deepEqual([by["e.gov/sitemap-only.png"].cls, by["e.gov/sitemap-only.png"].month], ["image", null]);
  assert.deepEqual([by["e.gov/unlisted.pdf"].cls, by["e.gov/unlisted.pdf"].listed, by["e.gov/unlisted.pdf"].month], ["document", false, "2024-07"]);
  assert.equal(entryOfLine(lines[0]).url, "http://www.e.gov/a");
  const keys = es.map((e) => sortKeyOf(segsOf(e.key)));
  assert.deepEqual(keys, [...keys].sort(), "entries come out in tree order");
});

// ---------- the pages ----------

const D = "e.gov";
const doc = (path, text, title = "t", o = {}) => ({ url: `https://www.e.gov${path}`, title, text, capturedAt: "2025-01-01T00:00:00Z", crawl: "CC-MAIN-2025-05", words: text.split(/\s+/).length, source: "cc", ...o });
const tmp = () => mkdtempSync(join(tmpdir(), "tree-"));
const root = tmp();
const ms = dirStore(root);
const st = rangeObjectStoreOf(ms);
const DOCS = [
  doc("/", "The front page of the agency."),
  doc("/drugs/", "Drugs: the section's own page."),
  doc("/drugs/approvals/2024", "Approvals of the year."),
  doc("/drugs/approvals/2025", "Approvals of the next year."),
  doc("/food/recall?id=7", "A recall with a query in its address."),
  doc("/not-in-listing", "A page the listing does not name."),
  ...Array.from({ length: 130 }, (_, i) => doc(`/guidance/${String(i).padStart(3, "0")}/text`, `Guidance number ${i}, its text.`, `g${i}`)),
];
const LISTED = [
  ...DOCS.filter((d) => !d.url.endsWith("/not-in-listing")).map((d) => ({ url: d.url, cc: "2025-01", crawl: "CC-MAIN-2025-05", wb: null, sm: null, mime: "text/html" })),
  // Not cloned: a section of 130 directories of two files each, a flat directory of 120 files, a PDF with a Wayback capture.
  ...Array.from({ length: 130 }, (_, i) => ({ url: `https://www.e.gov/guidance/${String(i).padStart(3, "0")}/download.pdf`, cc: null, crawl: null, wb: "2024-05", sm: null, wbAt: "20240506070809", wbMime: "application/pdf" })),
  ...Array.from({ length: 120 }, (_, i) => ({ url: `https://www.e.gov/news/item-${String(i).padStart(3, "0")}`, cc: null, crawl: null, wb: null, sm: "2025-03" })),
  { url: `https://www.e.gov/long/${"q".repeat(900)}`, cc: null, crawl: null, wb: "2021-01", sm: null, wbAt: "20210102030405" },
  { url: "https://www.e.gov/long/short", cc: null, crawl: null, wb: "2021-01", sm: null, wbAt: "20210102030405" },
  { url: "https://www.e.gov/odd/a%20b/c%2Fd/x", cc: "2020-02", crawl: "CC-MAIN-2020-09", wb: null, sm: null },
  { url: "https://www.e.gov/odd/a%20b/c%2Fd/y", cc: "2020-02", crawl: "CC-MAIN-2020-09", wb: null, sm: null },
];
await writePart(st, { domain: D, part: "p1", docs: DOCS, shardBytes: 40_000 });
const V = (await publishParts(st, { domain: D, previous: null, part: "p1", capped: false, scope: [], chunkRows: 60 })).version;
await writePart(st, { domain: D, part: "p2", docs: [doc("/later", "A later page.")], shardBytes: 40_000 });
const V2 = (await publishParts(st, { domain: D, previous: V, part: "p2", capped: false, scope: [], chunkRows: 60 })).version;
await ms.write(`corpora/${D}/archive/run1/urls.jsonl.gz`, gzipSync(Buffer.from(LISTED.map((l) => JSON.stringify(l)).join("\n") + "\n")), "application/gzip");
await ms.write(`corpora/${D}/archive/run1/meta.json`, Buffer.from(JSON.stringify({ listedAt: "2025-04-05T00:00:00.000Z" })), "application/json");
const IX = await buildTree({ store: objectStoreOf(ms), domain: D, version: V, listingRun: "run1", now: new Date("2026-01-02T03:04:05Z") });

const depsOf = (rec = { text: "full", version: V2 }) => ({
  reader: st,
  record: async (d) => (d === D ? rec : null),
  publicDomains: async () => [{ domain: D, version: V2 }],
  spend: async () => true,
  retryAfter: () => 60,
});
const get = async (url, deps = depsOf()) => {
  const u = new URL(url);
  assert.equal(u.origin, ORIGIN);
  return answerText({ method: "GET", path: u.pathname, query: Object.fromEntries(u.searchParams) }, deps);
};
const unesc = (s) => s.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const hrefs = (a) => (a.headers["Content-Type"].startsWith("text/html") ? [...a.body.matchAll(/<a href="([^"]+)"/g)].map((m) => unesc(m[1])) : [...a.body.matchAll(/\]\((https:[^)\s]+)\)/g)].map((m) => m[1]));
const text = (a) => unesc(a.body.replace(/<[^>]+>/g, ""));
async function walkTree(start, deps = depsOf()) {
  const pages = new Map();
  const todo = [start];
  while (todo.length) {
    const u = todo.pop();
    if (pages.has(u)) continue;
    const a = await get(u, deps);
    pages.set(u, a);
    // Only the tree's own pages are followed: what it reaches by itself is the claim.
    for (const h of hrefs(a)) if (h.startsWith(`${ORIGIN}/text/${D}/v${V}/tree`) && !pages.has(h)) todo.push(h);
  }
  return pages;
}

let TREE;
await t("the tree's index says what was built: the listing, the totals, and where; a build is its own directory and the index comes last", async () => {
  assert.deepEqual(IX.listing, { runId: "run1", listedAt: "2025-04-05T00:00:00.000Z", rows: LISTED.length });
  assert.equal(IX.root.n, LISTED.length + 1);
  assert.equal(IX.root.l, LISTED.length);
  assert.equal(IX.root.c, DOCS.length);
  assert.equal(IX.dir, `corpora/${D}/tree/v${V}-20260102030405`);
  assert.deepEqual(await readTreeIndex(st, D, V), IX);
  assert.equal(await readTreeIndex(st, D, V2), null);
});

await t("from the manual and the version's page a reader is sent to the tree; a walk of the tree by printed addresses reaches every document of the version and names every listed address, in HTML and in Markdown", async () => {
  const man = await get(addr.manual(D), depsOf({ text: "full", version: V }));
  assert.ok(hrefs(man).includes(addr.tree(D, V)), "the manual does not link the tree");
  assert.match(text(man), /390 addresses known, 136 cloned/);
  assert.ok(hrefs(await get(addr.version(D, V))).includes(addr.tree(D, V)));
  assert.ok(!hrefs(await get(addr.version(D, V2))).some((h) => h.includes("/tree")), "a version with no tree must not link one");
  for (const fmt of ["html", "md"]) {
    const pages = await walkTree(fmt === "md" ? `${addr.tree(D, V)}?fmt=md` : addr.tree(D, V));
    const seen = new Set();
    let body = "";
    for (const [u, a] of pages) {
      assert.equal(a.status, 200, u);
      assert.ok(a.body.length <= 45_000, `${u} is ${a.body.length} characters`);
      assert.equal(a.headers["Cache-Control"], "public, max-age=300");
      for (const h of hrefs(a)) {
        assert.match(h, /^https:\/\//);
        seen.add(h.replace(/[?&]fmt=md$/, ""));
      }
      body += unesc(a.body);
    }
    const rows = (await readManifest(st, D, V)).rows;
    assert.equal(rows.length, DOCS.length);
    for (const r of rows) assert.ok(seen.has(addr.doc(D, V, docIdOf({ ...r, key: r.key ?? pageIdentity(r.url) }))), `${fmt}: ${r.url} is not reached from the tree`);
    for (const l of LISTED) assert.ok(body.includes(l.url.length > 300 ? l.url.slice(0, 299) : l.url), `${fmt}: ${l.url} is not named`);
    if (fmt === "html") TREE = pages;
  }
});

await t("a directory's page: its counts, its sub-directories with theirs, a cloned address with its document's page, an address not cloned with the archive's copy, and the way up", async () => {
  const host = await get(addr.tree(D, V, [D]));
  const tx = text(host);
  assert.match(tx, /At or under e\.gov\/: 390 addresses\. 136 are cloned into version 1 \(\d[\d,]* words\): only those have text here\. 389 are in the listing of 2025-04-05/);
  assert.match(tx, /Archive captures from 2020-02 to 2025-01\. By type: web pages 260; documents 130\./);
  assert.match(tx, /guidance\/: 260 addresses, 130 cloned: /);
  assert.match(tx, /news\/: 120 addresses, 0 cloned: /);
  assert.match(tx, /https:\/\/www\.e\.gov\/not-in-listing \| page \| captured 2025-01-01 \| \d+ words \| not in the listing \| /);
  assert.ok(hrefs(host).includes(addr.tree(D, V, [D, "drugs"])) && hrefs(host).includes(addr.tree(D, V)));
  const news = text(await get(addr.tree(D, V, [D, "news"])));
  assert.match(news, /None is cloned into version 1, so none has text here\./);
  assert.match(news, /item-000 \| page \| not cloned here \| named by the sitemap only/);
  assert.match(news, /Addresses in this directory \(120\), page 1 of 3/);
  const g = await get(addr.tree(D, V, [D, "guidance", "007"]));
  assert.match(text(g), /download\.pdf \| document \| not cloned here \| newest archive capture 2024-05 \| the Internet Archive's copy: https:\/\/web\.archive\.org\/web\/20240506070809\/https:\/\/www\.e\.gov\/guidance\/007\/download\.pdf/);
  assert.match(text(g), /g7 \| https:\/\/www\.e\.gov\/guidance\/007\/text \| page \| captured 2025-01-01/);
  assert.ok(hrefs(g).includes(addr.tree(D, V, [D, "guidance"])), "no way up");
  const drugs = text(await get(addr.tree(D, V, [D, "drugs"])));
  assert.match(drugs, /https:\/\/www\.e\.gov\/drugs\/ \| page \| captured/, "a directory's own address is among its files");
});

await t("a document's page names the directory its address is in, where the version has a tree; the nearest directory above when its own prefix is not one", async () => {
  const rows = (await readManifest(st, D, V)).rows.map((r) => ({ ...r, key: r.key ?? pageIdentity(r.url) }));
  const page = async (path, v = V) => get(addr.doc(D, v, docIdOf(rows.find((r) => r.url === `https://www.e.gov${path}`))));
  assert.ok(hrefs(await page("/guidance/007/text")).includes(addr.tree(D, V, [D, "guidance", "007"])));
  assert.ok(hrefs(await page("/drugs/")).includes(addr.tree(D, V, [D, "drugs"])), "a directory's own address is in that directory");
  assert.ok(hrefs(await page("/food/recall?id=7")).includes(addr.tree(D, V, [D])), "food is not a directory: the host is the nearest");
  assert.ok(hrefs(await page("/")).includes(addr.tree(D, V, [D])));
  const later = await page("/guidance/007/text", V2);
  assert.equal(later.status, 200);
  assert.ok(!hrefs(later).some((h) => h.includes("/tree")), "a version with no tree must not link one");
});

await t("paging: more than a page of sub-directories and of addresses; the largest sub-directories are named on the first page; a page past the end is 404 with the way back", async () => {
  const g1 = await get(addr.tree(D, V, [D, "guidance"]));
  assert.match(text(g1), /Sub-directories \(130\), page 1 of 2/);
  assert.match(text(g1), /The largest: 000\/ \(2, 1 cloned\)/);
  assert.equal((text(g1).match(/\/: 2 addresses, 1 cloned: /g) ?? []).length, DIRS_PAGE);
  const next = addr.tree(D, V, [D, "guidance"], { dirs: 2 });
  assert.ok(hrefs(g1).includes(next));
  const g2 = await get(next);
  assert.equal((text(g2).match(/\/: 2 addresses, 1 cloned: /g) ?? []).length, 30);
  assert.doesNotMatch(text(g2), /The largest/);
  assert.ok(hrefs(g2).includes(addr.tree(D, V, [D, "guidance"])), "no way back to the first page");
  const n3 = await get(addr.tree(D, V, [D, "news"], { files: 3 }));
  assert.equal((text(n3).match(/not cloned here/g) ?? []).length, 120 - 2 * LIST_PAGE);
  for (const bad of [addr.tree(D, V, [D, "guidance"], { dirs: 3 }), addr.tree(D, V, [D, "news"], { files: 4 }), addr.tree(D, V, [D, "nope"]), addr.tree(D, V, [D, "news", "item-000"]), `${addr.tree(D, V, [D])}/%E0%A4%A`]) {
    const a = await get(bad);
    assert.equal(a.status, 404, bad);
    assert.equal(a.headers["Cache-Control"], "no-store");
    assert.ok(text(a).includes(addr.manual(D)));
  }
  for (const bad of [`${addr.tree(D, V, [D])}?dirs=0`, `${addr.tree(D, V, [D])}?files=x`, `${addr.tree(D, V, [D])}?dirs=2&files=2`]) assert.equal((await get(bad)).status, 400, bad);
});

await t("an address too long to print whole is cut, and no archive address is built from the cut one", async () => {
  const tx = text(await get(addr.tree(D, V, [D, "long"])));
  assert.match(tx, /https:\/\/www\.e\.gov\/long\/q{270,280}… \| page \| not cloned here \| newest archive capture 2021-01\n/);
  assert.match(tx, /long\/short \| page \| not cloned here \| newest archive capture 2021-01 \| the Internet Archive's copy: https:\/\/web\.archive\.org\/web\/20210102030405\/https:\/\/www\.e\.gov\/long\/short/);
});

await t("segments with spaces and an encoded slash keep their own directory: the address round-trips", async () => {
  const u = addr.tree(D, V, [D, "odd", "a%20b", "c%2Fd"]);
  assert.match(u, /\/odd\/a%2520b\/c%252Fd$/);
  assert.ok(TREE.has(u), "the walk did not reach it by a printed address");
  assert.match(text(TREE.get(u)), /https:\/\/www\.e\.gov\/odd\/a%20b\/c%2Fd\/x \| page \| not cloned here \| newest archive capture 2020-02/);
});

await t("a version with no tree answers 404 for its tree with the way to its documents; a domain that is not public answers as one that does not exist; a \"lines\" domain's tree links documents that serve no text", async () => {
  const a = await get(addr.tree(D, V2));
  assert.equal(a.status, 404);
  assert.ok(text(a).includes(addr.version(D, V2)));
  const hidden = await get(addr.tree(D, V), { ...depsOf(), record: async () => null });
  const never = await get(addr.tree("nope.gov", V), { ...depsOf(), record: async () => null });
  assert.equal(hidden.status, 404);
  assert.equal(hidden.body.replaceAll(D, "X"), never.body.replaceAll("nope.gov", "X"));
  const lines = depsOf({ text: "lines", version: V });
  const dir = await get(addr.tree(D, V, [D, "drugs", "approvals"]), lines);
  assert.equal(dir.status, 200);
  const docUrl = hrefs(dir).find((h) => h.includes("/d/"));
  assert.doesNotMatch((await get(docUrl, lines)).body, /<pre>/);
  assert.match((await get(docUrl)).body, /<pre>/, "control: the same page serves text when the domain is full");
});

await t("the pages' own modules can read a tree and cannot write one: the builder and both feeders are outside what text/pages.js imports", async () => {
  const { readFileSync } = await import("node:fs");
  const { dirname, resolve } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const lib = resolve(dirname(fileURLToPath(import.meta.url)), "../lib");
  const seen = new Set();
  const go = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) if (m[1].startsWith(".")) go(resolve(dirname(file), m[1]));
  };
  go(join(lib, "text/pages.js"));
  const names = [...seen].map((f) => f.slice(lib.length + 1));
  assert.ok(names.includes("text/tree.js"));
  for (const f of names) assert.doesNotMatch(f, /treeWrite|treeBuild|treeFeed|merge\//, f);
  for (const f of ["text/pages.js", "text/tree.js", "text/render.js"]) assert.doesNotMatch(readFileSync(join(lib, f), "utf8"), /\.write\(|\.remove\(|gzipSync/, f);
});

await t("the tree's pages carry noindex unless the domain's switch allows indexing", async () => {
  assert.equal((await get(addr.tree(D, V, [D]))).headers["X-Robots-Tag"], "noindex");
  assert.equal((await get(addr.tree(D, V, [D]), depsOf({ text: "full", version: V, index: true }))).headers["X-Robots-Tag"], undefined);
});

await t("sitemaps: none unless the domain's switch allows indexing; with it, the index names one sitemap a range of the current version and together they name every document once, each address answering", async () => {
  assert.equal((await get(addr.sitemap(D))).status, 404);
  assert.equal((await get(addr.sitemap(D, V2, 1))).status, 404);
  const deps = depsOf({ text: "full", version: V2, index: true });
  const ix = await get(addr.sitemap(D), deps);
  assert.equal(ix.status, 200);
  assert.equal(ix.headers["Content-Type"], "application/xml; charset=utf-8");
  assert.equal(ix.headers["X-Robots-Tag"], undefined);
  const locs = (a) => [...a.body.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => unesc(m[1]));
  const files = locs(ix);
  assert.ok(files.length >= 3, `${files.length} ranges`);
  const all = [];
  for (const f of files) {
    const a = await get(f, deps);
    assert.equal(a.status, 200, f);
    assert.match(a.body, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n<urlset /);
    all.push(...locs(a));
  }
  const rows = (await readManifest(st, D, V2)).rows;
  const want = [addr.manual(D), addr.version(D, V2), ...rows.map((r) => addr.doc(D, V2, docIdOf({ ...r, key: r.key ?? pageIdentity(r.url) })))];
  assert.deepEqual([...all].sort(), [...want].sort());
  assert.equal(new Set(all).size, all.length);
  for (const u of all.slice(0, 12)) assert.equal((await get(u, deps)).status, 200, u);
  // An older version is readable and not advertised; a range that is not there is 404.
  assert.equal((await get(addr.sitemap(D, V, 1), deps)).status, 404);
  assert.equal((await get(addr.sitemap(D, V2, files.length + 1), deps)).status, 404);
  assert.equal((await get(addr.doc(D, V, docIdOf({ ...(await readManifest(st, D, V)).rows[0] })), deps)).status, 200);
});

if (failures) {
  console.error(`${failures} failed`);
  process.exit(1);
}
console.log("tree: all ok");
