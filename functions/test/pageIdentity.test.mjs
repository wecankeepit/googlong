// One identity for a page, and credentials never stored (functions/src/pageIdentity.ts), with the
// guard over everything the listing, the cloner and the map write. Offline.
import { strict as assert } from "node:assert";
import { gunzipSync } from "node:zlib";
import { JWT_RE, REMOVED, bareIdentity, canonicalUrl, isCredentialName, isCredentialValue, pageIdentity, redactUrl, splitIdentity } from "../lib/pageIdentity.js";
import { assemble, planFromCdx, publishVersion } from "../lib/clone.js";
import { surtRange } from "../lib/domains.js";
import { mergeSources, waybackRows, writeArchive } from "../lib/listing.js";
import { buildMap, domainFacetsAnswer } from "../lib/domainMap.js";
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
// A JSON web token of the shape found in paulgraham.com's Wayback listing (this one is the jwt.io example).
const JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c";

await t("one identity: scheme, www., default ports, host case, fragment and tracking fold; real subdomains do not", () => {
  const same = [
    "https://paulgraham.com/addiction.html",
    "http://paulgraham.com/addiction.html",
    "http://www.paulgraham.com/addiction.html",
    "https://WWW.PaulGraham.com/addiction.html#top",
    "http://www.paulgraham.com:80/addiction.html",
    "https://paulgraham.com:443/addiction.html",
    "http://paulgraham.com:443/addiction.html",
    "https://paulgraham.com/addiction.html?utm_source=x&ref=y",
    `https://paulgraham.com/addiction.html?accessToken=${JWT}`,
  ];
  for (const u of same) assert.equal(pageIdentity(u), "paulgraham.com/addiction.html", u);
  const differ = [
    ["https://blog.paulgraham.com/addiction.html", "blog.paulgraham.com/addiction.html"],
    ["https://open.paulgraham.com/addiction.html", "open.paulgraham.com/addiction.html"],
    ["http://articleswww.paulgraham.com/x", "articleswww.paulgraham.com/x"],
    ["https://paulgraham.com:8080/a", "paulgraham.com:8080/a"],
    ["https://paulgraham.com/a/", "paulgraham.com/a/"],
    ["https://paulgraham.com/A", "paulgraham.com/A"],
  ];
  for (const [u, id] of differ) assert.equal(pageIdentity(u), id, u);
  assert.equal(pageIdentity("https://e.org/s?b=2&a=1"), pageIdentity("https://e.org/s?a=1&b=2"), "parameter order folds");
  assert.notEqual(pageIdentity("https://e.org/s?a=1"), pageIdentity("https://e.org/s?a=2"), "a real parameter stays");
  // A trailing dot on the host (old Common Crawl collections list www.paulgraham.com.) is the same host;
  // control: a dot inside the name is not dropped.
  assert.equal(pageIdentity("http://www.paulgraham.com./avg.html"), "paulgraham.com/avg.html");
  assert.notEqual(pageIdentity("http://blog.e.org/x"), pageIdentity("http://e.org/x"));
  assert.equal(bareIdentity("e.org/s?a=1"), "e.org/s");
  assert.deepEqual(splitIdentity("blog.e.org/p/1?x=2"), { host: "blog.e.org", path: "/p/1?x=2" });
});

await t("credentials by name: token, key, auth, session, sid, signature, sig, password, secret, code, with common prefixes", () => {
  for (const n of ["token", "accessToken", "access_token", "api_key", "apiKey", "API-KEY", "key", "auth", "authToken", "session", "sessionid", "JSESSIONID", "PHPSESSID", "sid", "signature", "sig", "X-Amz-Signature".replace("X-Amz-", ""), "password", "pwd", "secret", "client_secret", "code", "id_token", "refresh_token", "csrf_token"]) {
    assert.equal(isCredentialName(n), true, n);
  }
  for (const n of ["q", "page", "id", "s", "viewfullsite", "keyword", "monkey", "category", "lang", "sort", "p"]) assert.equal(isCredentialName(n), false, n);
});

await t("credentials by value: JWT-shaped, or 32+ characters of hex or mixed base64; a long slug is not one", () => {
  assert.equal(isCredentialValue(JWT), true);
  assert.equal(isCredentialValue(`Bearer ${JWT}`), true, "a JWT inside a value");
  assert.equal(isCredentialValue("9f86d081884c7d659a2feaa0c55ad015a3bf4f1b"), true, "40 hex");
  assert.equal(isCredentialValue("aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3z"), true, "mixed base64");
  assert.equal(isCredentialValue("how-to-start-a-startup-in-twenty-steps"), false, "a slug");
  assert.equal(isCredentialValue("12345"), false);
  assert.equal(isCredentialValue("2026"), false);
});

await t("canonicalUrl drops a credential; redactUrl keeps its name with the value removed; JWT path segments too", () => {
  const raw = `http://www.paulgraham.com/addiction.html?accessToken=${JWT}&ref=hn&page=2#x`;
  assert.equal(canonicalUrl(raw), "http://www.paulgraham.com/addiction.html?page=2");
  assert.equal(redactUrl(raw), `http://www.paulgraham.com/addiction.html?accessToken=${encodeURIComponent(REMOVED)}&ref=hn&page=2`);
  assert.equal(canonicalUrl(`https://e.org/reset/${JWT}/done`), `https://e.org/reset/${REMOVED}/done`);
  assert.equal(redactUrl("https://e.org/a?x=1"), "https://e.org/a?x=1", "nothing to remove: unchanged");
  assert.equal(JWT_RE.test(canonicalUrl(`not a url ${JWT}`)), false);
});

/** Every JWT-shaped string in a store's objects, gunzipping where needed. */
function jwtsIn(st) {
  const found = [];
  for (const [k, v] of st.m) {
    const text = v[0] === 0x1f && v[1] === 0x8b ? gunzipSync(v).toString("utf8") : v.toString("utf8");
    const m = text.match(new RegExp(JWT_RE.source, "g"));
    if (m) found.push(`${k}: ${m[0].slice(0, 20)}…`);
  }
  return found;
}

await t("the guard: no stored line, manifest field or map node holds a JWT-shaped string (with a positive control)", async () => {
  const dirty = `https://paulgraham.com/addiction.html?accessToken=${JWT}`;
  // The positive control: the detector sees the token in the input and in a store that holds it.
  assert.equal(JWT_RE.test(dirty), true);
  const control = memStore();
  await control.write("x.txt", dirty);
  assert.equal(jwtsIn(control).length, 1, "the guard can see one");

  const st = memStore();
  // A Common Crawl capture, a Wayback row and a sitemap URL, each carrying the token.
  const plan = new Map();
  const line = `com,paulgraham)/addiction.html?accesstoken=${JWT.toLowerCase()} 20261010000000 ${JSON.stringify({ url: dirty, status: "200", mime: "text/html", filename: "f", offset: "1", length: "2" })}`;
  planFromCdx(line, surtRange("paulgraham.com"), "CC-MAIN-2026-43", plan, 10);
  const e = [...plan.values()][0];
  assert.equal(JWT_RE.test(JSON.stringify(e)), false, "the plan entry carries no token");
  const cc = [[e.key, e.url, "2026-10", "CC-MAIN-2026-43"]];
  const wb = waybackRows([{ original: `http://www.paulgraham.com:80/addiction.html?accessToken=${JWT}`, timestamp: "20250101000000", statuscode: "200", mimetype: "text/html" }]);
  const sm = [[pageIdentity(dirty), canonicalUrl(dirty), "2026-01"]];
  const meta = await writeArchive(st, { domain: "paulgraham.com", runId: "R", listedAt: "2026-11-18T00:00:00.000Z", crawls: ["CC-MAIN-2026-43"], cap: 10, ccCapped: false, wayback: { state: "complete", rows: 1, kept: 1, requests: 1, note: null, resume: null } }, cc, wb, sm);
  assert.equal(meta.urls, 1, "one page, whichever source and however it was written");
  // A corpus version whose captured URL carried the token, and one carried forward from an old version that stored it raw.
  await publishVersion(st, { domain: "paulgraham.com", previous: null, capped: false, scope: [], docs: [{ url: e.url, capturedUrl: dirty, title: "Addiction", text: "word ".repeat(40), capturedAt: "2026-10-10T00:00:00Z", crawl: "CC", words: 40 }] });
  const { manifest, shards } = assemble([{ url: dirty, capturedUrl: dirty, title: "t", text: "other ".repeat(40), capturedAt: "2026-01-01T00:00:00Z", crawl: "CC", words: 40 }]);
  assert.equal(JWT_RE.test(JSON.stringify(manifest) + JSON.stringify(shards)), false, "the assembler's last guard");
  assert.match(manifest[0].capturedUrl, /accessToken=%5Bremoved%5D/, "the name kept, the value removed");
  // The map built from both, and one level read.
  await buildMap(st, "paulgraham.com", { archive: { runId: "R", listedAt: "2026-11-18T00:00:00.000Z" }, corpus: { version: 1, builtAt: "2026-11-18T00:00:00.000Z" } });
  const level = await domainFacetsAnswer(st, "paulgraham.com", { archive: { runId: "R", listedAt: "2026-11-18T00:00:00.000Z" }, corpus: { version: 1, builtAt: "2026-11-18T00:00:00.000Z" } }, { path: [{ kind: "url", depth: 3 }] });
  const urls = await domainFacetsAnswer(st, "paulgraham.com", { archive: { runId: "R", listedAt: "2026-11-18T00:00:00.000Z" }, corpus: { version: 1, builtAt: "2026-11-18T00:00:00.000Z" } }, { mode: "urls" });
  assert.equal(urls.files, 1, "control: the answer holds the page");
  assert.equal(JWT_RE.test(JSON.stringify(urls)), false, "no URL the copy would hand out");
  assert.equal(JWT_RE.test(JSON.stringify(level)), false, "no map node");
  assert.deepEqual(jwtsIn(st), [], "no stored object");
});

await t("a map built over an old listing that stored a token stores none", async () => {
  const { gzipSync } = await import("node:zlib");
  const st = memStore();
  await st.write("corpora/e.org/archive/old/urls.jsonl.gz", gzipSync(JSON.stringify({ url: `https://e.org/a?accessToken=${JWT}`, cc: null, crawl: null, wb: "2025-01" })));
  await buildMap(st, "e.org", { archive: { runId: "old", listedAt: "x" } });
  assert.deepEqual(jwtsIn(st).filter((f) => !f.startsWith("corpora/e.org/archive/old/")), [], "the map's own files are clean");
  assert.equal(mergeSources([], [[pageIdentity(`https://e.org/a?code=${JWT}`), canonicalUrl(`https://e.org/a?code=${JWT}`), "2025-01"]], 10).lines[0].url, "https://e.org/a");
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall page identity tests pass");
