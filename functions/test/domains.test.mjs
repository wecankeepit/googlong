// Domain corpora, phase 1: the hostname route, the SURT range, counting a CDX block, the estimates,
// and the rules the callables keep. Network reads are not run here (see PLAN for the live controls).
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import net from "node:net";
import http from "node:http";
import { fetch as undiciFetch } from "undici";
import {
  ARCHIVE_PACE, ARCHIVE_UA, ESTIMATE, domainFromPath, emptyTally, estimates, keyOf, normaliseDomain, pace, parseClusterLine, surtRange, tallyCdx,
  ARCHIVE_CONNECT_TIMEOUT_MS, ArchiveError, REPLAY_PACE_KEY, archiveGet, connectionFailed, dispatcherFor, parseRetryAfter, slowConnectAgent,
} from "../lib/domains.js";

let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}
const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const SRC = readFileSync(new URL("../src/domains.ts", import.meta.url), "utf8");

await t("a path that is a hostname is a domain; everything else stays what it was", () => {
  assert.equal(domainFromPath("/fda.gov"), "fda.gov");
  assert.equal(domainFromPath("/WWW.FDA.gov/"), "fda.gov", "lower-cased, www. folded, a trailing slash allowed");
  assert.equal(domainFromPath("/accessdata.fda.gov"), "accessdata.fda.gov");
  assert.equal(domainFromPath("/xn--bcher-kva.example"), "xn--bcher-kva.example");
  for (const p of ["/", "", "/fda", "/index.html", "/favicon.ico", "/assets/index-abc.js", "/fda.gov/drugs", "/1.2.3.4", "/-bad.com", "/bad-.com", "/a..com", "/fda.gov%2Fx", "/%E0%A4%A"]) {
    assert.equal(domainFromPath(p), null, p);
  }
  assert.equal(normaliseDomain("www.example.co.uk"), "example.co.uk");
  assert.equal(normaliseDomain("x".repeat(64) + ".com"), null, "a label over 63");
});

await t("the SURT range holds the domain and its subdomains and nothing that merely starts the same", () => {
  const r = surtRange("fda.gov");
  assert.deepEqual(r, { low: "gov,fda)", high: "gov,fda-", apex: "gov,fda)" });
  const inside = (k) => k >= r.low && k < r.high;
  assert.ok(inside("gov,fda)/drugs"), "positive control: the apex");
  assert.ok(inside("gov,fda,accessdata)/scripts/cder"), "a subdomain");
  assert.equal(inside("gov,fdacs)/x"), false, "a different domain sharing the prefix");
  assert.equal(inside("gov,fda-x)/x"), false);
  assert.equal(inside("gov,fbo)/x"), false);
  assert.equal(inside("gov,fdic,archive)/x"), false, "the neighbour the live control read after the range");
});

await t("cluster.idx lines and CDX keys parse as the live index writes them", () => {
  assert.deepEqual(parseClusterLine("0,100,22,165)/ 20261005124020\tcdx-00000.gz\t0\t250267\t1"), { key: "0,100,22,165)/", file: "cdx-00000.gz", offset: 0, length: 250267 });
  assert.equal(parseClusterLine("garbage"), null);
  assert.equal(keyOf("gov,fda)/x 20261010 {}"), "gov,fda)/x");
});

await t("a CDX block is counted: captures, URLs, 200 HTML pages once each with their bytes, apex vs subdomain", () => {
  const r = surtRange("fda.gov");
  const line = (k, j) => `${k} 20261010000000 ${JSON.stringify(j)}`;
  const block = [
    line("gov,fbo)/a", { status: "200", mime: "text/html", length: "999" }),
    line("gov,fda)/", { status: "200", mime: "text/html", "mime-detected": "text/html", length: "100" }),
    line("gov,fda)/", { status: "200", mime: "text/html", length: "100" }),
    line("gov,fda)/drugs", { status: "301", mime: "text/html", length: "10" }),
    line("gov,fda)/a.pdf", { status: "200", mime: "application/pdf", "mime-detected": "application/pdf", length: "5000" }),
    line("gov,fda,accessdata)/x", { status: "200", mime: "unk", "mime-detected": "application/xhtml+xml", length: "50" }),
    "gov,fda)/broken 2026 {not json",
    line("gov,fdic)/z", { status: "200", mime: "text/html", length: "7" }),
  ].join("\n");
  const t1 = tallyCdx(block, r, emptyTally());
  assert.equal(t1.captures, 5, "five lines in range, one malformed");
  assert.equal(t1.urls.size, 4);
  assert.equal(t1.htmlUrls.size, 2, "the apex page once, the xhtml subdomain page");
  assert.equal(t1.htmlBytes, 150, "one capture's bytes per URL");
  assert.equal(t1.apexCaptures, 4);
});

await t("estimates are ranges from stated assumptions; zero pages is zero, not a guess", () => {
  const e = estimates(1000, 2000);
  assert.deepEqual(e.pages, [1000, 2000]);
  assert.deepEqual(e.tokens, [1000 * 300 * 1.3, 2000 * 1500 * 1.3]);
  assert.equal(e.readDollars[1], (2000 * 1500 * 1.3 / 1e6) * 0.1, "$0.10 a million tokens");
  assert.equal(ESTIMATE.readDollarsPerMTok, 0.1);
  assert.deepEqual(estimates(0, 0).cloneDollars, [0, 0]);
});

await t("honest and polite: one fixed UA with no email, a pacer per host, no UA rotation", async () => {
  assert.match(ARCHIVE_UA, /^googlong-corpus\/\d+ \(\+https:\/\/your-project-id\.web\.app\)$/);
  assert.equal(/@/.test(ARCHIVE_UA), false);
  assert.equal(/Mozilla|Chrome|Safari|Firefox/.test(SRC), false, "no browser User-Agent anywhere in the module");
  assert.equal((SRC.match(/"User-Agent"/g) ?? []).length, 1, "one place sets it");
  assert.ok(ARCHIVE_PACE.ccGapMs >= 500 && ARCHIVE_PACE.waybackGapMs >= 2500);
  // The pacer spaces request starts on one host, whoever asks.
  let clock = 1_000;
  const now = () => clock;
  const t0 = Date.now();
  await Promise.all([pace("web.archive.org", now), pace("web.archive.org", now)]);
  assert.ok(Date.now() - t0 >= 2_000, "the second waited its gap");
  await pace("example.org", now); // not an archive: not paced
  // The two fetches (Node's, and undici's for web.archive.org) live in senderFor alone; archiveGet is its one caller.
  const sender = SRC.slice(SRC.indexOf("function senderFor"), SRC.indexOf("\n}\n", SRC.indexOf("function senderFor")));
  assert.equal((sender.match(/\b(globalThis\.fetch|undiciFetch)\(/g) ?? []).length, 2);
  assert.equal(/\bfetch\(|undiciFetch\(/.test(SRC.replace(sender, "")), false, "every request goes through archiveGet's one sender");
  assert.equal((SRC.match(/senderFor\(/g) ?? []).length, 2, "defined once, called once (in archiveGet)");
  assert.equal((SRC.match(/res = await send\(url/g) ?? []).length, 1, "one place sends");
  // Replay has its own pacer key and gap; CDX keeps its slower one.
  assert.ok(ARCHIVE_PACE.replayGapMs >= 250 && ARCHIVE_PACE.replayConcurrency <= 2, "at most 4 starts a second, 2 in flight");
  clock = 50_000;
  const t1 = Date.now();
  await Promise.all([pace(REPLAY_PACE_KEY, now), pace(REPLAY_PACE_KEY, now)]);
  const replayGap = Date.now() - t1;
  assert.ok(replayGap >= 200 && replayGap < 1_500, `the replay key waits its own 250 ms, not CDX's 2.5 s (${replayGap} ms)`);
});


await t("Retry-After as seconds or a date; nothing when absent or unreadable", () => {
  assert.equal(parseRetryAfter("120"), 120);
  assert.equal(parseRetryAfter(new Date(Date.UTC(2026, 0, 1, 0, 1, 0)).toUTCString(), Date.UTC(2026, 0, 1, 0, 0, 0)), 60);
  assert.equal(parseRetryAfter("Thu, 01 Jan 1970 00:00:00 GMT"), 0, "a date in the past is now");
  assert.equal(parseRetryAfter(null), null);
  assert.equal(parseRetryAfter("soon"), null);
});

await t("the Archive's own connection pool: web.archive.org only, the same pool every time", () => {
  const a = dispatcherFor("web.archive.org");
  assert.ok(a, "web.archive.org gets the 60 s pool");
  assert.equal(dispatcherFor("web.archive.org"), a);
  for (const h of ["data.commoncrawl.org", "index.commoncrawl.org", "paulgraham.com", "archive.org"]) assert.equal(dispatcherFor(h), null, `${h} keeps Node's defaults`);
  assert.equal(ARCHIVE_CONNECT_TIMEOUT_MS, 60_000);
});

await t("a connection that does not complete: Node's default gives up at 10 s (the 2026-11-18 failure), the Archive's pool does not", async () => {
  // A local server that accepts TCP and never answers TLS: the handshake never completes, as a slow
  // route to the Archive would look. No network is used.
  const socks = [];
  const srv = net.createServer((sock) => socks.push(sock)).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const url = `https://127.0.0.1:${srv.address().port}/`;
  const t0 = Date.now();
  const code = (e) => e?.cause?.code ?? e?.name;
  try {
    // The control that the instrument sees a connect timeout at all: a pool built the same way with 1.5 s.
    const short = await undiciFetch(url, { dispatcher: slowConnectAgent(1_500) }).then(() => "answered", code);
    const shortAt = Date.now() - t0;
    assert.equal(short, "UND_ERR_CONNECT_TIMEOUT");
    assert.ok(shortAt >= 1_400 && shortAt < 5_000, `the configured value is what fires (${shortAt} ms)`);
    // Node's own fetch: UND_ERR_CONNECT_TIMEOUT at about 10 s.
    const t1 = Date.now();
    const ctl = new AbortController();
    const archive = undiciFetch(url, { dispatcher: slowConnectAgent(), signal: ctl.signal }).then(() => "answered", code);
    const node = await fetch(url).then(() => "answered", code);
    const nodeAt = Date.now() - t1;
    assert.equal(node, "UND_ERR_CONNECT_TIMEOUT");
    assert.ok(nodeAt >= 9_000 && nodeAt < 15_000, `Node's default (${nodeAt} ms)`);
    // The Archive's pool is still waiting after Node's gave up; it is stopped here by hand.
    const still = await Promise.race([archive, new Promise((r) => setTimeout(() => r("still connecting"), 1_500))]);
    assert.equal(still, "still connecting");
    ctl.abort();
    assert.equal(await archive, "AbortError");
  } finally {
    srv.close();
    for (const sock of socks) sock.destroy();
  }
});


await t("no connection is told apart from a stalled answer: refused or never connected is unreachable; our timeout after connecting is not", async () => {
  const err = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
  for (const code of ["UND_ERR_CONNECT_TIMEOUT", "ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "UND_ERR_SOCKET"]) assert.equal(connectionFailed(err(code)), true, code);
  for (const code of ["UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]) assert.equal(connectionFailed(err(code)), false, code);
  assert.equal(connectionFailed(Object.assign(new Error("aborted"), { name: "AbortError" })), false);
  // Against local sockets: a closed port (refused) is unreachable; a server that accepts and never answers runs out our timer, and is not.
  const closed = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => closed.once("listening", r));
  const port = closed.address().port;
  await new Promise((r) => closed.close(r));
  const refused = await archiveGet(`http://127.0.0.1:${port}/`).catch((e) => e);
  assert.deepEqual([refused instanceof ArchiveError, refused.unreachable, refused.status], [true, true, null]);
  assert.match(refused.message, /ECONNREFUSED/);
  const socks = [];
  const silent = net.createServer((sock) => socks.push(sock)).listen(0, "127.0.0.1");
  await new Promise((r) => silent.once("listening", r));
  try {
    const stalled = await archiveGet(`http://127.0.0.1:${silent.address().port}/`, { timeoutMs: 500 }).catch((e) => e);
    assert.deepEqual([stalled instanceof ArchiveError, stalled.unreachable, stalled.message.endsWith("timed out")], [true, false, true]);
  } finally {
    silent.close();
    for (const sock of socks) sock.destroy();
  }
});

await t("archiveGet: a 429 carries its Retry-After; raw mode returns any answer unthrown and unretried; a 3xx is not followed when asked", async () => {
  let hits = 0;
  const srv = http.createServer((req, res) => {
    hits++;
    if (req.url === "/429") return res.writeHead(429, { "Retry-After": "90" }).end("slow down");
    if (req.url === "/503") return res.writeHead(503).end("busy");
    if (req.url === "/302") return res.writeHead(302, { Location: "/ok" }).end();
    res.writeHead(200, { "content-type": "text/plain" }).end(`ok ${req.headers["user-agent"]}`);
  }).listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const e = await archiveGet(`${base}/429`).catch((x) => x);
    assert.ok(e instanceof ArchiveError);
    assert.deepEqual([e.status, e.retryAfter], [429, 90]);
    hits = 0;
    const raw = await archiveGet(`${base}/503`, { raw: true });
    assert.deepEqual([raw.status, hits], [503, 1], "raw: no retry, no throw");
    // `once` (the mini's worker counts every request): a 503 thrown after one request, not retried.
    hits = 0;
    const one = await archiveGet(`${base}/503`, { once: true }).catch((x) => x);
    assert.deepEqual([one instanceof ArchiveError, one.status, hits], [true, 503, 1], "once: one request");
    const manual = await archiveGet(`${base}/302`, { raw: true, redirect: "manual" });
    assert.equal(manual.status, 302);
    assert.equal(manual.headers.get("location"), "/ok");
    // The control: without manual, the redirect is followed, and the honest User-Agent is sent.
    const followed = await archiveGet(`${base}/302`);
    assert.equal(await followed.text(), `ok ${ARCHIVE_UA}`);
  } finally {
    srv.close();
  }
});

await t("the callables: allowlist first, the inventory alone in its instance, the record kept server-side", () => {
  for (const name of ["domainInfo", "domainInventory"]) {
    const body = INDEX.slice(INDEX.indexOf(`export const ${name} = onCall`));
    const first = body.slice(body.indexOf("async (request) => {") + 20).trim().split("\n")[0];
    assert.match(first, /^requireAllowed\(/, `${name}: the allowlist is the first line`);
  }
  const inv = INDEX.slice(INDEX.indexOf("export const domainInventory = onCall"));
  assert.match(inv.slice(0, 200), /maxInstances: 1/);
  assert.match(inv, /throw new HttpsError\("unavailable"/, "a failed read is an error, never a zero");
  const rules = readFileSync(new URL("../../firestore.rules", import.meta.url), "utf8");
  assert.match(rules, /match \/\{document=\*\*\} \{\s*allow read, write: if false;/, "client access stays denied");
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall domain tests pass");
