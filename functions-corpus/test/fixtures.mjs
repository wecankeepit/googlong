// Listing fixtures shared by merge.test.mjs and facetsMap.test.mjs: parts as the listing writes them.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

export const writePart = (dir, kind, n, rows) => {
  mkdirSync(join(dir, kind), { recursive: true });
  writeFileSync(join(dir, kind, `${String(n).padStart(5, "0")}.jsonl.gz`), gzipSync(rows.map((r) => JSON.stringify(r)).join("\n") + "\n"));
};

// ---- hand-written fixtures: every vintage and every case mergeSources decides ----
const D1 = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const D2 = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const D3 = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
export function handFixture(dir) {
  writePart(dir, "cc", 0, [
    // old 4-field rows: HTML by the filter then
    ["e.gov/old", "http://e.gov/old", "2019-01", "CC-1"],
    // ties: two URLs of one file in the same month; the first read wins
    ["e.gov/tie", "http://www.e.gov/tie", "2024-03", "CC-9", "text/html", "200", 100, D1],
    ["e.gov/tie", "http://e.gov/tie", "2024-03", "CC-8", "text/html", "200", 120, D2],
    // https anywhere upgrades the published URL
    ["e.gov/https", "http://e.gov/https", "2024-05", "CC-9", "text/html", "200", 10, D1],
    // many rows a file (S3b): newest month wins, first among equals
    ["e.gov/many", "https://e.gov/many", "2020-01", "CC-1", "text/html", "200", 1, D1],
    ["e.gov/many", "https://e.gov/many", "2022-01", "CC-4", "text/html", "200", 2, D2],
    ["e.gov/many", "https://e.gov/many", "2021-01", "CC-3", "text/html", "200", 3, D3],
    // unk in Wayback gives way to Common Crawl's detected type
    ["e.gov/unk", "https://e.gov/unk", "2023-01", "CC-6", "application/pdf", "200", 5000, D3],
    // fold cases on index.cfm: same digest folds, own digest stays, no digest folds
    ["e.gov/index.cfm", "https://e.gov/index.cfm", "2024-01", "CC-9", "text/html", "200", 900, D1],
    ["e.gov/index.cfm?ApplNo=1", "https://e.gov/index.cfm?ApplNo=1", "2025-01", "CC-10", "text/html", "200", 901, D1],
    ["e.gov/index.cfm?ApplNo=2", "https://e.gov/index.cfm?ApplNo=2", "2024-02", "CC-9", "text/html", "200", 902, D2],
    ["e.gov/index.cfm?ApplNo=3", "https://e.gov/index.cfm?ApplNo=3", "2018-01", "CC-1"],
    // a variant whose bare file is not listed stays its own
    ["e.gov/lonely.php?id=7", "https://e.gov/lonely.php?id=7", "2024-01", "CC-9", "text/html", "200", 7, D3],
    // the order-dependent family below: the bare file and its first variant share D1 in Common Crawl
    ["e.gov/doc", "https://e.gov/doc", "2019-01", "CC-2", "text/html", "200", 50, D1],
    ["e.gov/doc?v=1", "https://e.gov/doc?v=1", "2019-02", "CC-2", "text/html", "200", 51, D1],
    // first-read order between variants: rep?v=1 is read first (an old month), rep?v=2 next, and
    // rep?v=1's newest row only in the next part — so a merge that forgot each file's first row
    // would fold v=2 before v=1, and v=2 would not fold at all
    ["e.gov/rep", "https://e.gov/rep", "2019-05", "CC-2", "text/html", "200", 60, D1],
    ["e.gov/rep?v=1", "http://e.gov/rep?v=1", "2019-06", "CC-2", "text/html", "200", 61, D1],
    ["e.gov/rep?v=2", "https://e.gov/rep?v=2", "2020-01", "CC-3", "text/html", "200", 62, D2],
  ]);
  writePart(dir, "cc", 1, [
    ["e.gov/many", "https://e.gov/many", "2022-01", "CC-5", "text/html", "200", 9, D3],
    ["e.gov/rep?v=1", "https://e.gov/rep?v=1", "2023-01", "CC-7", "text/html", "200", 63, D1],
  ]);
  writePart(dir, "wb", 0, [
    ["e.gov/old", "http://e.gov/old", "2015-06"],
    ["e.gov/old7", "http://e.gov/old7", "2016-01", "20160101000000", "http://e.gov/old7", "text/html", 44],
    ["e.gov/unk", "https://e.gov/unk", "2024-06", "20240601000000", "https://e.gov/unk", "unk", 5100, D3],
    ["e.gov/https", "https://e.gov/https", "2010-01", "20100101000000", "https://e.gov/https", "text/html", 11, D2],
    // a bare file with no capture of its own (an old 3-field row) and two variants: the first shares
    // the bare file's Common Crawl digest, folds, and hands it its capture, whose digest the second
    // variant then shares — mergeSources' order matters here
    ["e.gov/doc", "https://e.gov/doc", "2020-01"],
    ["e.gov/doc?v=1", "https://e.gov/doc?v=1", "2021-01", "20210101000000", "https://e.gov/doc?v=1", "text/html", 1, D3],
    ["e.gov/doc?v=2", "https://e.gov/doc?v=2", "2022-01", "20220101000000", "https://e.gov/doc?v=2", "text/html", 2, D3],
    ["e.gov/rep?v=1", "https://e.gov/rep?v=1", "2021-01", "20210101000000", "https://e.gov/rep?v=1", "text/html", 64, D2],
    ["e.gov/tie", "https://e.gov/tie", "2024-03", "20240301000000", "https://e.gov/tie", "text/html", 130, D1],
    ["e.gov/tie", "https://e.gov/tie", "2024-03", "20240302000000", "https://e.gov/tie", "text/html", 131, D2],
  ]);
  writePart(dir, "sm", 0, [
    ["e.gov/sitemap-only.pdf", "https://e.gov/sitemap-only.pdf", ""],
    ["e.gov/sitemap-only", "https://e.gov/sitemap-only", "2024-09"],
    ["e.gov/old", "https://e.gov/old", "2025-02"],
    ["e.gov/tie", "https://e.gov/tie", ""],
    // two sitemap rows of one file: the newest lastmod is kept, not the first
    ["e.gov/sm2", "https://e.gov/sm2", ""],
    ["e.gov/sm2", "https://e.gov/sm2", "2023-01"],
    ["e.gov/sm2", "https://e.gov/sm2", "2024-02"],
    ["e.gov/sm2", "https://e.gov/sm2", "2024-01"],
  ]);
}

// ---- must-not: a listing of paulgraham.com's shape through the new path ----
// The walker no longer de-duplicates: every capture row of every crawl is written, and a run started
// before this change left its first parts de-duplicated. The old in-process path merged the same
// parts with mergeSources and wrote urls.jsonl.gz (writeArchive); that output is the control.
export function paulgrahamParts(dir) {
  const B = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const dg = (n) => Array.from({ length: 32 }, (_, k) => B[(n * 7 + k * 13) % 32]).join("");
  const essays = Array.from({ length: 840 }, (_, i) => `essay${i}.html`);
  const others = [["robots.txt", "text/plain"], ["paul.ps", "application/postscript"], ["fix.pdf", "application/pdf"], ["bel.gif", "image/gif"], ["favicon.ico", "image/x-icon"], ...Array.from({ length: 34 }, (_, i) => [`notes${i}.txt`, "text/plain"])];
  const crawls = Array.from({ length: 12 }, (_, k) => ({ name: `CC-MAIN-20${14 + k}-10`, month: `20${14 + k}-03` }));
  const url = (f, k) => `${k % 2 ? "http" : "https"}://${k % 3 ? "www." : ""}paulgraham.com/${f}`;
  // Part 0: what a run started before this change wrote — one de-duplicated 4-field row a page.
  const old = essays.slice(0, 300).map((f, i) => [`paulgraham.com/${f}`, url(f, i), crawls[11].month, crawls[11].name]);
  const rows = [];
  for (const [ci, c] of crawls.entries()) {
    for (const [i, f] of essays.entries()) {
      if ((i + ci) % 3 === 0) continue;
      // Every capture row, twice in some crawls (a 200 and a 206 of one page).
      const n = (i + ci) % 7 === 0 ? 2 : 1;
      for (let r = 0; r < n; r++) rows.push([`paulgraham.com/${f}`, url(f, i + ci + r), c.month, c.name, "text/html", r ? "206" : "200", 5_000 + i, dg(i * 100 + (ci > 8 ? 1 : 0))]);
    }
    for (const [j, [f, m]] of others.entries()) if ((j + ci) % 2 === 0) rows.push([`paulgraham.com/${f}`, url(f, j), c.month, c.name, m, "200", 900 + j, dg(9000 + j)]);
  }
  writePart(dir, "cc", 0, old);
  for (let k = 0; k * 2_000 < rows.length; k++) writePart(dir, "cc", k + 1, rows.slice(k * 2_000, (k + 1) * 2_000));
  // Wayback: the collapsed chain, one row a file, a handful unk, the 42 non-HTML files among them.
  const wb = [...essays.map((f, i) => [f, i]), ...others.map(([f], j) => [f, 1_000 + j])].map(([f, i]) => {
    const ts = `20${10 + (i % 15)}0${1 + (i % 9)}15120000`;
    const m = others.find(([o]) => o === f)?.[1] ?? "text/html";
    return [`paulgraham.com/${f}`, url(f, i), `${ts.slice(0, 4)}-${ts.slice(4, 6)}`, ts, url(f, i), i % 40 === 0 ? "unk" : m, 4_000 + i, dg(i * 100)];
  });
  writePart(dir, "wb", 0, wb);
}
