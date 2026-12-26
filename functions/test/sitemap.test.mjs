// The listing's sitemap stage (functions/src/listing.ts): robots.txt, sitemap indexes, gzip, lastmod,
// the caps, refusals and failures — and that only robots.txt and sitemap files are ever fetched.
// Offline, with an injected fetch.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { ArchiveError, ARCHIVE_PACE } from "../lib/domains.js";
import { ROBOTS_AGENT, SITEMAP_MAX_FILES, SITEMAP_MAX_MS, SITEMAP_SEEN_MAX, freshSitemap, onDomain, parseRobots, parseSitemap, robotsAllows, sitemapStep, sitemapForDoc, sitemapFromStore } from "../lib/listing.js";
import { memStore } from "./memstore.mjs";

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
const res = (url, body) => ({ url, text: async () => body.toString(), arrayBuffer: async () => (Buffer.isBuffer(body) ? body : Buffer.from(body)) });
function site(files) {
  const asked = [];
  const get = async (url, opts) => {
    asked.push({ url, gapMs: opts?.gapMs });
    const f = files[url];
    if (f === undefined) throw new ArchiveError(`${new URL(url).host} answered 404`, 404);
    if (f instanceof Error) throw f;
    return res(url, f);
  };
  return { get, asked };
}
const urlset = (urls) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map(([loc, lm]) => `<url><loc>${loc}</loc>${lm ? `<lastmod>${lm}</lastmod>` : ""}</url>`).join("")}</urlset>`;
const index = (locs) => `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs.map((l) => `<sitemap><loc>${l}</loc></sitemap>`).join("")}</sitemapindex>`;

await t("a Sitemap line that is only a path is resolved against its robots.txt, not refused as another host", async () => {
  // paulgraham.com's robots.txt says `Sitemap: /sitemap.xml`; the first live listing refused it.
  const s = site({
    "https://e.org/robots.txt": "User-agent: *\nDisallow: /cgi-bin/\n\nSitemap: /sitemap.xml\n",
    "https://e.org/sitemap.xml": urlset([["https://e.org/a.html", "2026-10-01"], ["https://e.org/b.html", ""]]),
  });
  let ck = freshSitemap();
  let rows = [];
  for (let i = 0; i < 3 && ck.state !== "complete"; i++) {
    const r = await sitemapStep("e.org", ck, 1000, 60_000, s.get);
    ck = r.ck;
    rows = rows.concat(r.rows);
  }
  assert.equal(ck.state, "complete", JSON.stringify(ck));
  assert.equal(ck.skipped, 0);
  assert.equal(ck.urls, 2);
  assert.deepEqual(
    s.asked.map((a) => a.url),
    [
      "https://e.org/robots.txt", "https://www.e.org/robots.txt",
      "https://e.org/sitemap.xml", "https://e.org/sitemap_index.xml", "https://e.org/wp-sitemap.xml",
      "https://www.e.org/sitemap.xml", "https://www.e.org/sitemap_index.xml", "https://www.e.org/wp-sitemap.xml",
    ],
    "robots.txt on both hosts, the named sitemap once (it is also a usual path), the other usual paths on both hosts — nothing else"
  );
  assert.deepEqual([ck.missing, ck.seedMisses, ck.errors], [0, 5, 0], "usual paths not there are not a missing sitemap");
  // Control: a Sitemap line naming another site entirely is still not followed.
  const other = site({ "https://e.org/robots.txt": "Sitemap: https://elsewhere.example/sitemap.xml\n" });
  const o = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, other.get);
  assert.equal(o.ck.skipped, 1);
  assert.ok(!other.asked.some((a) => a.url.includes("elsewhere")), "another site's sitemap is never fetched");
});

await t("robots.txt: our group when it has one, else *; Sitemap lines; longest match wins, Allow on a tie", () => {
  const r = parseRobots(`User-agent: *\nDisallow: /private/\nAllow: /private/ok\n\nUser-agent: Googlebot\nDisallow: /\n\nSitemap: https://e.org/sitemap_index.xml\nSitemap: https://e.org/news.xml`);
  assert.deepEqual(r.sitemaps, ["https://e.org/sitemap_index.xml", "https://e.org/news.xml"]);
  assert.equal(robotsAllows(r.rules, "/private/x"), false);
  assert.equal(robotsAllows(r.rules, "/private/ok.xml"), true);
  assert.equal(robotsAllows(r.rules, "/sitemap.xml"), true, "Googlebot's Disallow: / is not ours");
  const ours = parseRobots(`User-agent: *\nAllow: /\n\nUser-agent: ${ROBOTS_AGENT}\nDisallow: /sitemap\n`);
  assert.equal(robotsAllows(ours.rules, "/sitemap.xml"), false, "our own group");
  const pat = parseRobots("User-agent: *\nDisallow: /*.xml$\nDisallow:\n");
  assert.equal(robotsAllows(pat.rules, "/sitemap.xml"), false);
  assert.equal(robotsAllows(pat.rules, "/sitemap.xml.gz"), true);
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow:\n").rules, "/anything"), true, "an empty Disallow allows everything");
});

await t("sitemap files: an index, a urlset with lastmod, gzip, entities and CDATA, a text sitemap", () => {
  assert.deepEqual(parseSitemap(Buffer.from(index(["https://e.org/a.xml", "https://e.org/b.xml.gz"]))).sitemaps, ["https://e.org/a.xml", "https://e.org/b.xml.gz"]);
  const u = parseSitemap(gzipSync(urlset([["https://e.org/x?a=1&amp;b=2", "2026-03-04T10:00:00+00:00"], ["<![CDATA[https://e.org/y]]>", ""]])));
  assert.deepEqual(u.urls, [{ loc: "https://e.org/x?a=1&b=2", lastmod: "2026-03-04T10:00:00+00:00" }, { loc: "https://e.org/y", lastmod: "" }]);
  assert.deepEqual(parseSitemap(Buffer.from("https://e.org/1\nhttps://e.org/2\n")).urls.map((x) => x.loc), ["https://e.org/1", "https://e.org/2"]);
  assert.equal(onDomain("https://blog.e.org/x", "e.org"), true);
  assert.equal(onDomain("https://evil-e.org/x", "e.org"), false);
});

await t("the stage reads robots.txt, follows the index, keeps lastmod months, and fetches nothing but robots.txt and sitemaps", async () => {
  const { get, asked } = site({
    "https://e.org/robots.txt": "User-agent: *\nDisallow: /admin/\nSitemap: https://e.org/sitemap_index.xml\n",
    "https://e.org/sitemap_index.xml": index(["https://e.org/posts.xml.gz", "https://e.org/pages.xml", "https://e.org/sitemap_index.xml", "https://other.com/s.xml", "https://e.org/admin/hidden.xml"]),
    "https://e.org/posts.xml.gz": gzipSync(urlset([["https://e.org/2026/03/a/", "2026-03-04"], ["https://www.e.org/2025/b/?utm_source=x", "2025-12-01"], ["https://other.com/x", "2026-01-01"]])),
    "https://e.org/pages.xml": urlset([["https://e.org/about", ""]]),
  });
  let ck = freshSitemap();
  const rows = [];
  for (let i = 0; i < 5 && !["complete", "failed", "refused", "capped"].includes(ck.state); i++) {
    const r = await sitemapStep("e.org", ck, 1000, 60_000, get);
    ck = r.ck;
    rows.push(...r.rows);
  }
  assert.equal(ck.state, "complete");
  assert.deepEqual(rows.map((r) => [r[0], r[2]]), [["e.org/2026/03/a/", "2026-03"], ["e.org/2025/b/", "2025-12"], ["e.org/about", ""]], "pages on the domain only, tracking dropped, lastmod as a month");
  assert.deepEqual([ck.files, ck.urls, ck.skipped, ck.robots], [3, 3, 2, "read"], "the loop back to the index is read once; another host's and a disallowed sitemap are skipped");
  for (const a of asked) assert.ok(/\/robots\.txt$|\.xml(\.gz)?$/.test(a.url), `only robots.txt and sitemaps: ${a.url}`);
  assert.ok(asked.every((a) => a.gapMs === ARCHIVE_PACE.siteGapMs && ARCHIVE_PACE.siteGapMs >= 1000), "one request a second to the site");
});

await t("no Sitemap line, or no robots.txt (a 404): /sitemap.xml is read", async () => {
  const a = site({ "https://e.org/robots.txt": "User-agent: *\nDisallow:\n", "https://e.org/sitemap.xml": urlset([["https://e.org/p", "2026-01-01"]]) });
  const r1 = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, a.get);
  assert.deepEqual([r1.ck.state, r1.rows.length], ["complete", 1]);
  const b = site({ "https://e.org/sitemap.xml": urlset([["https://e.org/p", ""]]) });
  const r2 = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, b.get);
  assert.deepEqual([r2.ck.state, r2.ck.robots, r2.rows.length], ["complete", "absent", 1]);
});

await t("refused, failed, capped — and none of them throws", async () => {
  const noAgent = `User-agent: ${ROBOTS_AGENT}\nDisallow: /\n`;
  const refusedSite = site({ "https://e.org/robots.txt": noAgent, "https://www.e.org/robots.txt": noAgent });
  const refused = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, refusedSite.get);
  assert.equal(refused.ck.state, "refused");
  assert.match(refused.ck.note, /disallows/);
  assert.deepEqual(refusedSite.asked.map((a) => a.url), ["https://e.org/robots.txt", "https://www.e.org/robots.txt"], "nothing but robots.txt was asked for");
  const down5 = new ArchiveError("e.org answered 503", 503);
  const down = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, site({ "https://e.org/robots.txt": down5, "https://www.e.org/robots.txt": down5 }).get);
  assert.equal(down.ck.state, "failed", "a site that cannot answer for its rules is not read");
  const nx = new ArchiveError("e.org: fetch failed (ENOTFOUND)", null);
  const net = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, site({ "https://e.org/robots.txt": nx, "https://www.e.org/robots.txt": nx }).get);
  assert.equal(net.ck.state, "failed");
  const none = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, site({ "https://e.org/robots.txt": "User-agent: *\n" }).get);
  assert.deepEqual([none.ck.state, none.ck.missing, none.ck.seedMisses, none.ck.files], ["complete", 0, 6, 0], "no sitemap at all is an answer, not a failure, and six usual paths not there are not six faults");
  assert.match(none.ck.note, /the site has no sitemap where robots\.txt names one or at \/sitemap\.xml, \/sitemap_index\.xml, \/wp-sitemap\.xml/);
  // Control: a sitemap robots.txt names that is not there is still counted and said.
  const gone = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, site({ "https://e.org/robots.txt": "Sitemap: https://e.org/news.xml\n" }).get);
  assert.deepEqual([gone.ck.state, gone.ck.missing, gone.ck.seedMisses], ["complete", 1, 6]);
  assert.match(gone.ck.note, /the one robots\.txt names was not there/);
  const broken = await sitemapStep("e.org", freshSitemap(), 1000, 60_000, site({ "https://e.org/robots.txt": "", "https://e.org/sitemap.xml": new ArchiveError("e.org answered 502", 502) }).get);
  assert.deepEqual([broken.ck.state, broken.ck.errors], ["failed", 1], "a sitemap that would not load is a failure, resumable");
  const many = Array.from({ length: SITEMAP_MAX_FILES + 5 }, (_, i) => `https://e.org/s${i}.xml`);
  const files = { "https://e.org/robots.txt": "Sitemap: https://e.org/index.xml\n", "https://e.org/index.xml": index(many) };
  for (const m of many) files[m] = urlset([[m.replace(".xml", ".html"), ""]]);
  let ck = freshSitemap();
  for (let i = 0; i < 3 && !["complete", "capped"].includes(ck.state); i++) ck = (await sitemapStep("e.org", ck, 1e6, 60_000, site(files).get)).ck;
  assert.deepEqual([ck.state, ck.files, ck.cappedBy], ["capped", SITEMAP_MAX_FILES, "files"]);
  assert.match(ck.note, new RegExp(`stopped at ${SITEMAP_MAX_FILES.toLocaleString("en-US")} sitemap files \\(the files bound\\)`));
  const urlSite = site({ "https://e.org/robots.txt": "", "https://e.org/sitemap.xml": urlset([["https://e.org/1", ""], ["https://e.org/2", ""], ["https://e.org/3", ""]]), "https://e.org/sitemap_index.xml": urlset([["https://e.org/4", ""]]) });
  const urlCap = await sitemapStep("e.org", freshSitemap(), 2, 60_000, urlSite.get);
  assert.equal(urlCap.rows.length, 2);
  const urlNext = await sitemapStep("e.org", urlCap.ck, 2, 60_000, urlSite.get);
  assert.deepEqual([urlNext.ck.state, urlNext.ck.cappedBy], ["capped", "urls"]);
  assert.match(urlNext.ck.note, /\(the URL bound\)/);
});

// A site whose answers can redirect: `files[url]` may be `{ to: url }`, answered with the target's body and url.
function redirecting(files) {
  const asked = [];
  const get = async (url, opts) => {
    asked.push({ url, opts });
    let at = url;
    for (let i = 0; i < 3 && files[at] && files[at].to; i++) at = files[at].to;
    const f = files[at];
    if (f === undefined) throw new ArchiveError(`${new URL(at).host} answered 404`, 404);
    if (f instanceof Error) throw f;
    return res(at, f);
  };
  return { get, asked };
}
const runAll = async (get, domain = "e.org") => {
  let ck = freshSitemap();
  const rows = [];
  for (let i = 0; i < 5 && !["complete", "failed", "refused", "capped"].includes(ck.state); i++) {
    const r = await sitemapStep(domain, ck, 1000, 60_000, get);
    ck = r.ck;
    rows.push(...r.rows);
  }
  return { ck, rows };
};

await t("seeds: robots.txt on the apex and www., the usual paths on both, deduplicated, beside what robots.txt names", async () => {
  const s = site({
    "https://e.org/robots.txt": "Sitemap: https://e.org/news.xml\n",
    "https://www.e.org/robots.txt": "Sitemap: https://www.e.org/sitemap_index.xml\nSitemap: https://e.org/news.xml\n",
    "https://e.org/news.xml": urlset([["https://e.org/n1", ""]]),
    "https://www.e.org/sitemap_index.xml": index(["https://www.e.org/posts.xml"]),
    "https://www.e.org/posts.xml": urlset([["https://www.e.org/p1", ""]]),
    "https://e.org/wp-sitemap.xml": urlset([["https://e.org/w1", ""]]),
  });
  const { ck, rows } = await runAll(s.get);
  assert.equal(ck.state, "complete", JSON.stringify(ck));
  assert.deepEqual(rows.map((r) => r[0]).sort(), ["e.org/n1", "e.org/p1", "e.org/w1"]);
  const sitemaps = s.asked.map((a) => a.url).filter((u) => !u.endsWith("/robots.txt"));
  assert.equal(new Set(sitemaps).size, sitemaps.length, "no sitemap asked for twice");
  assert.equal(sitemaps.length, 8, "news.xml once though both hosts name it, posts.xml from the index, and the six usual paths less the one www. names");
  assert.deepEqual([ck.files, ck.missing, ck.seedMisses], [4, 0, 4]);
  assert.ok(s.asked.every((a) => a.gapMs === ARCHIVE_PACE.siteGapMs), "one request a second");
});

await t("robots.txt rules are per host: www. may allow what the apex disallows, and the reverse is honoured", async () => {
  const s = site({
    "https://e.org/robots.txt": "User-agent: *\nDisallow: /\n",
    "https://www.e.org/robots.txt": "User-agent: *\nDisallow: /private/\n",
    "https://e.org/sitemap.xml": urlset([["https://e.org/never", ""]]),
    "https://www.e.org/sitemap.xml": index(["https://www.e.org/ok.xml", "https://www.e.org/private/no.xml", "https://e.org/apex.xml"]),
    "https://www.e.org/ok.xml": urlset([["https://www.e.org/yes", ""]]),
  });
  const { ck, rows } = await runAll(s.get);
  assert.deepEqual(rows.map((r) => r[0]), ["e.org/yes"]);
  const urls = s.asked.map((a) => a.url);
  for (const no of ["https://e.org/sitemap.xml", "https://e.org/apex.xml", "https://www.e.org/private/no.xml"]) assert.ok(!urls.includes(no), `${no} is disallowed on its own host and never asked for`);
  // Control: the www. usual paths and the allowed sitemap were read.
  assert.ok(urls.includes("https://www.e.org/sitemap.xml") && urls.includes("https://www.e.org/ok.xml"));
  assert.equal(ck.skipped, 3 + 2, "the apex's three usual paths, the apex sitemap and the private one");
});

await t("an apex that redirects to www. (or back) is read once: robots.txt once, each sitemap once", async () => {
  for (const [from, to] of [["e.org", "www.e.org"], ["www.e.org", "e.org"]]) {
    const files = {
      [`https://${from}/robots.txt`]: { to: `https://${to}/robots.txt` },
      [`https://${to}/robots.txt`]: `Sitemap: https://${from}/sitemap.xml\n`,
      [`https://${from}/sitemap.xml`]: { to: `https://${to}/sitemap.xml` },
      [`https://${to}/sitemap.xml`]: urlset([[`https://${to}/a`, ""]]),
    };
    const s = redirecting(files);
    const { ck, rows } = await runAll(s.get);
    assert.equal(ck.state, "complete", JSON.stringify(ck));
    assert.deepEqual(rows.map((r) => r[0]), ["e.org/a"], `${from} → ${to}: the sitemap read once`);
    assert.equal(ck.files, 1);
    const robots = s.asked.filter((a) => a.url.endsWith("/robots.txt")).map((a) => a.url);
    // The apex is asked first; when it redirects to www., www. is not asked again.
    assert.equal(robots.length, from === "e.org" ? 1 : 2, `${from} → ${to}: ${robots}`);
  }
  // Control: two hosts that each answer for themselves are both read.
  const both = site({ "https://e.org/robots.txt": "", "https://www.e.org/robots.txt": "" });
  await runAll(both.get);
  assert.equal(both.asked.filter((a) => a.url.endsWith("/robots.txt")).length, 2);
});

await t("one host that cannot answer for its rules is left unread and named; the other is read", async () => {
  const s = site({
    "https://e.org/robots.txt": "",
    "https://www.e.org/robots.txt": new ArchiveError("www.e.org: fetch failed (ENOTFOUND)", null),
    "https://e.org/sitemap.xml": index(["https://e.org/a.xml", "https://www.e.org/b.xml"]),
    "https://e.org/a.xml": urlset([["https://e.org/a", ""]]),
  });
  const { ck, rows } = await runAll(s.get);
  assert.equal(ck.state, "complete");
  assert.deepEqual(rows.map((r) => r[0]), ["e.org/a"]);
  assert.ok(!s.asked.some((a) => a.url.startsWith("https://www.e.org/") && !a.url.endsWith("robots.txt")), "nothing on www. but its robots.txt");
  assert.equal(ck.skipped, 1, "the sitemap the index names on www.");
  assert.match(ck.note, /robots\.txt could not be read on www\.e\.org/);
});

await t("a usual path answered with a page is discarded unread, not counted as a sitemap", async () => {
  const page = "<!DOCTYPE html><html><body><a href=\"https://e.org/x\">x</a></body></html>";
  const s = site({ "https://e.org/robots.txt": "", "https://e.org/sitemap.xml": page, "https://e.org/sitemap_index.xml": page, "https://e.org/wp-sitemap.xml": urlset([["https://e.org/w", ""]]) });
  const { ck, rows } = await runAll(s.get);
  assert.deepEqual([ck.state, ck.files, ck.notSitemap, rows.length], ["complete", 1, 2, 1]);
  assert.match(ck.note, /2 addresses answered with a page, not a sitemap, discarded unread/);
});

await t("source guard: the sitemap stage is the one place the listing reads the live site, and says so", () => {
  const LIST = readFileSync(new URL("../src/listing.ts", import.meta.url), "utf8");
  assert.match(LIST, /the one place the listing touches the live site/);
  const step = LIST.slice(LIST.indexOf("export async function sitemapStep"), LIST.indexOf("// ---------- merging"));
  assert.match(step, /gapMs: ARCHIVE_PACE\.siteGapMs/);
  assert.equal((step.match(/await get\(/g) ?? []).length, 2, "two fetches: robots.txt and a sitemap file");
});

// ---------- the sitemap bound (S6) ----------

/** A news site: an index naming one sitemap a day, each listing that day's pages. */
function newsSite(days) {
  const maps = Array.from({ length: days }, (_, i) => `https://e.org/sitemap-day-${i}.xml`);
  const files = { "https://e.org/robots.txt": "Sitemap: https://e.org/news-index.xml\n", "https://e.org/news-index.xml": index(maps) };
  for (const [i, m] of maps.entries()) files[m] = urlset([[`https://e.org/story/${i}/a.html`, "2020-01-01"], [`https://e.org/story/${i}/b.html`, ""]]);
  return files;
}
const running = (ck) => !["complete", "capped", "failed", "refused"].includes(ck.state);

await t("must-not: a site with 3,000 sitemap files is listed past 1,000, to its end", async () => {
  assert.ok(SITEMAP_MAX_FILES >= 3_000, "the files bound fits a sitemap a day for years");
  const files = newsSite(3_000);
  let ck = freshSitemap();
  let rows = 0;
  for (let i = 0; i < 20 && running(ck); i++) {
    const r = await sitemapStep("e.org", ck, 1e6, 60_000, site(files).get);
    ck = r.ck;
    rows += r.rows.length;
  }
  assert.equal(ck.state, "complete", ck.note);
  assert.equal(ck.files, 3_001, "the index and every day's sitemap");
  assert.equal(rows, 6_000);
  assert.equal(ck.cappedBy, undefined);
});

await t("must-not: a sitemap index that names itself, or a loop of indexes, still ends", async () => {
  const self = site({ "https://e.org/robots.txt": "Sitemap: https://e.org/i.xml\n", "https://e.org/i.xml": index(["https://e.org/i.xml", "https://e.org/m.xml"]), "https://e.org/m.xml": urlset([["https://e.org/a", ""]]) });
  let ck = freshSitemap();
  for (let i = 0; i < 5 && running(ck); i++) ck = (await sitemapStep("e.org", ck, 1e6, 60_000, self.get)).ck;
  assert.equal(ck.state, "complete");
  assert.equal(self.asked.filter((a) => a.url === "https://e.org/i.xml").length, 1, "the self-naming index read once");
  const loop = site({ "https://e.org/robots.txt": "Sitemap: https://e.org/a.xml\n", "https://e.org/a.xml": index(["https://e.org/b.xml"]), "https://e.org/b.xml": index(["https://e.org/c.xml"]), "https://e.org/c.xml": index(["https://e.org/a.xml", "https://e.org/b.xml"]) });
  ck = freshSitemap();
  for (let i = 0; i < 5 && running(ck); i++) ck = (await sitemapStep("e.org", ck, 1e6, 60_000, loop.get)).ck;
  assert.equal(ck.state, "complete");
  assert.deepEqual(["a", "b", "c"].map((x) => loop.asked.filter((a) => a.url === `https://e.org/${x}.xml`).length), [1, 1, 1]);
  // A runaway that names a new sitemap in every file ends at a bound that says which.
  const runaway = { get: async (url) => {
    if (url.endsWith("robots.txt")) return res(url, "Sitemap: https://e.org/r0.xml\n");
    const n = Number(/r(\d+)\.xml$/.exec(url)?.[1] ?? NaN);
    if (!Number.isFinite(n)) throw new ArchiveError("e.org answered 404", 404);
    return res(url, index([`https://e.org/r${n + 1}.xml`]));
  } };
  ck = freshSitemap();
  for (let i = 0; i < 400 && running(ck); i++) ck = (await sitemapStep("e.org", ck, 1e6, 60_000, runaway.get)).ck;
  assert.deepEqual([ck.state, ck.cappedBy, ck.files], ["capped", "files", SITEMAP_MAX_FILES]);
});

await t("the stage's wall time is a bound, and says so", async () => {
  const files = newsSite(10);
  const first = await sitemapStep("e.org", freshSitemap(), 1e6, 0, site(files).get);
  assert.ok(first.ck.startedAt > 0, "the stage's start is kept");
  const late = await sitemapStep("e.org", { ...first.ck, startedAt: Date.now() - SITEMAP_MAX_MS - 1 }, 1e6, 60_000, site(files).get);
  assert.deepEqual([late.ck.state, late.ck.cappedBy], ["capped", "time"]);
  assert.match(late.ck.note, /\(the time bound\)/);
});

await t("visited sitemaps and the queue live in the run's folder, not on its document: the document stays small at the bound", async () => {
  const st = memStore();
  const dir = "runs/e.org/list-x";
  const long = (i) => `https://www.e.org/sitemaps/2024/a-very-long-sitemap-name-for-day-${i}.xml.gz`;
  const big = { ...freshSitemap(), state: "running", files: 12_345, queue: Array.from({ length: 20_000 }, (_, i) => long(i)), seen: Array.from({ length: SITEMAP_SEEN_MAX }, (_, i) => long(i)) };
  const doc = await sitemapForDoc(st, dir, big);
  assert.deepEqual([doc.queue, doc.seen], [[], []]);
  assert.deepEqual(doc.stored, { queue: 20_000, seen: SITEMAP_SEEN_MAX });
  assert.ok(JSON.stringify(doc).length < 4_000, `the document's sitemap field is ${JSON.stringify(doc).length} bytes`);
  const back = await sitemapFromStore(st, dir, doc);
  assert.deepEqual([back.queue, back.seen], [big.queue, big.seen]);
  // A checkpoint written before (queue and seen on the document) is read as it is.
  const old = { ...freshSitemap(), queue: ["https://e.org/a.xml"], seen: ["https://e.org/a.xml"] };
  assert.deepEqual(await sitemapFromStore(st, dir, old), old);
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall sitemap tests pass");
