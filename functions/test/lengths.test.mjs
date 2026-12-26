// The `estimateLength` callable's logic (src/lengths.ts) and its keys and preferences
// (src/lengthLookup.ts): the `lengths/` cache, the tiers, a refusal never cached, one Apple call in
// flight, and the film choice that once resolved "Independence Day (1996)" to a video game.
// Offline: the store, the network and the clock are injected. Invented shows and titles only.
import { strict as assert } from "node:assert";
import { LENGTH_NULL_TTL_MS, LENGTH_POSITIVE_TTL_MS, estimateLength, lengthDocId, singleFile, withDeadline, writeStatedLength } from "../lib/lengths.js";
import { bestEstimate, identify, lengthKey, pacedNet } from "../lib/lengthLookup.js";
import { chooseFilm } from "../lib/wikidata.js";

let failures = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);

const DAY = 86_400_000;
const EPISODE = { kind: "podcast", show: "The Invented Hour", title: "The Invented Hour - Tides and Bells", url: "https://tapesearch.example/ep/1" };
const appleBody = (minutes) => ({
  results: [
    {
      collectionName: "The Invented Hour",
      trackName: "Tides and Bells",
      trackTimeMillis: minutes * 60_000,
      trackViewUrl: "https://podcasts.apple.com/podcast/x/id1?i=2",
      releaseDate: "2026-01-01T00:00:00Z",
    },
  ],
});

function memStore() {
  const docs = new Map();
  return { docs, async get(id) { return docs.get(id) ?? null; }, async set(id, doc) { docs.set(id, structuredClone(doc)); } };
}
/** A Net answering every call with `answer()`; counts calls and refusals like `pacedNet`. */
function fakeNet(answer) {
  const net = { calls: 0, limited: 0, async getJson(url) { net.calls++; return answer(url, net); } };
  return net;
}
const clockAt = (ms) => { const c = { ms, now: () => c.ms }; return c; };

// ---------- keys ----------

t("the key is what the thing is: same episode from two searches, one key; a web page or talk has none", () => {
  const a = lengthKey(identify(EPISODE));
  const b = lengthKey(identify({ ...EPISODE, url: "https://other.example/x", publishedDate: "2026-01-01" }));
  assert.equal(a, b, "the date and the URL are not part of a podcast's key");
  assert.match(a, /^podcast\|/);
  assert.equal(lengthKey(identify({ title: "Some page", url: "https://example.org/a" })), null);
  assert.equal(lengthKey(identify({ title: "A talk", url: "https://www.youtube.com/watch?v=x" })), null);
  assert.equal(lengthKey(identify({ kind: "paper", title: "On things", doi: "10.1234/ABC" })), "doi|10.1234/abc");
  // positive control: two different episodes do not share a key
  assert.notEqual(a, lengthKey(identify({ ...EPISODE, title: "The Invented Hour - Other Bells" })));
});

t("bestEstimate takes OpenAlex before Crossref on an article, and nothing the identity has no preference for", () => {
  const est = (v) => ({ unit: "pages", value: v, low: v, high: v, evidence: { source: "s", what: "w", url: "u" }, matchedTitle: "m" });
  const id = identify({ kind: "paper", title: "On things", doi: "10.1/x" });
  assert.equal(bestEstimate(id, [{ adapter: "crossref", estimate: est(10) }, { adapter: "openalex", estimate: est(12) }]).adapter, "openalex");
  assert.equal(bestEstimate(id, [{ adapter: "crossref", estimate: est(10) }, { adapter: "openalex", estimate: null }]).adapter, "crossref");
  assert.equal(bestEstimate(id, [{ adapter: "apple", estimate: est(10) }]), null, "an adapter not preferred for articles is ignored");
});

// ---------- cache and tiers ----------

t("a catalogue answer is cached 30 days with expireAt, and a fresh one is served without a call", async () => {
  const store = memStore();
  const net = fakeNet(() => appleBody(46));
  const clock = clockAt(1_000_000);
  const first = await estimateLength(EPISODE, { store, net, now: clock.now });
  assert.equal(first.tier, "catalogue");
  assert.equal(Math.round(first.value), 46);
  assert.equal(net.calls, 1);
  const doc = [...store.docs.values()][0];
  assert.equal(doc.expireAt.getTime(), 1_000_000 + LENGTH_POSITIVE_TTL_MS);
  clock.ms += 29 * DAY;
  assert.equal(Math.round((await estimateLength(EPISODE, { store, net, now: clock.now })).value), 46);
  assert.equal(net.calls, 1, "a fresh answer spends no call");
  // positive control: past 30 days it asks again
  clock.ms += 2 * DAY;
  await estimateLength(EPISODE, { store, net, now: clock.now });
  assert.equal(net.calls, 2, "a stale answer is asked again");
});

t("no answer is cached 24 hours, then asked again", async () => {
  const store = memStore();
  const net = fakeNet(() => ({ results: [] }));
  const clock = clockAt(5_000_000);
  assert.equal(await estimateLength(EPISODE, { store, net, now: clock.now }), null);
  const doc = [...store.docs.values()][0];
  assert.equal(doc.answer, null);
  assert.equal(doc.expireAt.getTime(), 5_000_000 + LENGTH_NULL_TTL_MS);
  clock.ms += 23 * 3_600_000;
  await estimateLength(EPISODE, { store, net, now: clock.now });
  assert.equal(net.calls, 1, "a null inside 24 h spends no call");
  clock.ms += 2 * 3_600_000;
  await estimateLength(EPISODE, { store, net, now: clock.now });
  assert.equal(net.calls, 2);
});

t("a refusal (429/503) returns null and is not cached", async () => {
  const store = memStore();
  const net = fakeNet((_u, n) => { n.limited++; return null; });
  assert.equal(await estimateLength(EPISODE, { store, net, now: () => 0 }), null);
  assert.equal(store.docs.size, 0, "a refusal is not an answer");
  // positive control: the same null without a refusal is cached
  const net2 = fakeNet(() => null);
  await estimateLength(EPISODE, { store, net: net2, now: () => 0 });
  assert.equal(store.docs.size, 1);
});

t("a stated duration outranks the catalogue whatever its age, and a lookup never overwrites it", async () => {
  const store = memStore();
  const clock = clockAt(0);
  assert.equal(await writeStatedLength(EPISODE, 52, { name: "Tapesearch", url: EPISODE.url }, { store, now: clock.now }), true);
  const doc = store.docs.get(lengthDocId(lengthKey(identify(EPISODE))));
  assert.equal(doc.answer.tier, "stated");
  assert.equal(doc.expireAt.getTime(), LENGTH_POSITIVE_TTL_MS);
  clock.ms += 400 * DAY;
  const net = fakeNet(() => appleBody(46));
  const got = await estimateLength(EPISODE, { store, net, now: clock.now });
  assert.equal(got.tier, "stated");
  assert.equal(got.value, 52);
  assert.equal(got.low, 52);
  assert.equal(got.high, 52);
  assert.equal(net.calls, 0, "no Apple call when the source stated it");
  // the key leaves out the date, so a stated duration from one search reaches another
  const again = await estimateLength({ ...EPISODE, publishedDate: "2026-01-01" }, { store, net, now: clock.now });
  assert.equal(again.tier, "stated");
});

t("nothing stated for a web page, a zero, or a hit without a key", async () => {
  const store = memStore();
  assert.equal(await writeStatedLength(EPISODE, 0, { name: "Tapesearch", url: "" }, { store, now: () => 0 }), false);
  assert.equal(await writeStatedLength({ title: "page", url: "https://example.org" }, 10, { name: "x", url: "" }, { store, now: () => 0 }), false);
  assert.equal(store.docs.size, 0);
  assert.equal(await estimateLength({ title: "page", url: "https://example.org" }, { store, net: fakeNet(() => null), now: () => 0 }), null);
});

// ---------- one Apple call in flight ----------

t("singleFile keeps one call in flight to Apple; other hosts are not held", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  const inner = {
    limited: 0,
    async getJson(url) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(url);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return url.includes("fail") ? Promise.reject(new Error("x")) : {};
    },
  };
  const net = singleFile(inner, ["itunes.apple.com"]);
  await Promise.allSettled([
    net.getJson("https://itunes.apple.com/search?a=1"),
    net.getJson("https://itunes.apple.com/search?fail=1"),
    net.getJson("https://itunes.apple.com/search?a=3"),
  ]);
  assert.equal(maxInFlight, 1, "Apple calls run one after another");
  assert.deepEqual(order.map((u) => new URL(u).search), ["?a=1", "?fail=1", "?a=3"], "in order, and a failure does not stop the next");
  // positive control: another host runs alongside
  inFlight = 0;
  maxInFlight = 0;
  await Promise.all([net.getJson("https://api.openalex.org/works?a"), net.getJson("https://api.openalex.org/works?b")]);
  assert.equal(maxInFlight, 2);
  inner.limited = 3;
  assert.equal(net.limited, 3, "the refusal count shows through");
});

t("OpenAlex's key goes as a header to OpenAlex only, never in a URL; without the secret nothing is sent", async () => {
  const KEY = "testkeyNOTREAL0000000a";
  const seen = [];
  const clock = { ms: 0, now() { return this.ms; }, async sleep(ms) { this.ms += ms; } };
  const fetchFn = async (url, init) => { seen.push([new URL(url).hostname, url, init.headers]); return { status: 200, headers: { get: () => null }, json: async () => ({}) }; };
  const net = pacedNet(fetchFn, clock, { waitOnLimit: false });
  const was = process.env.OPENALEX_API_KEY;
  try {
    process.env.OPENALEX_API_KEY = KEY;
    await net.getJson("https://api.openalex.org/works?search=x");
    await net.getJson("https://api.crossref.org/works?query=x");
    await net.getJson("https://itunes.apple.com/search?term=x");
    delete process.env.OPENALEX_API_KEY;
    await net.getJson("https://api.openalex.org/works?search=y");
  } finally {
    if (was === undefined) delete process.env.OPENALEX_API_KEY;
    else process.env.OPENALEX_API_KEY = was;
  }
  assert.equal(seen[0][2].Authorization, `Bearer ${KEY}`, "OpenAlex gets the key");
  assert.equal(seen[1][2].Authorization, undefined, "Crossref never sees it");
  assert.equal(seen[2][2].Authorization, undefined, "Apple never sees it");
  assert.equal(seen[3][2].Authorization, undefined, "no secret: anonymous, as before");
  assert.ok(seen.every(([, u]) => !u.includes(KEY)), "the key is in no URL");
});

t("pacedNet with waitOnLimit false answers a 429 at once with null and counts it; the default waits it out", async () => {
  const slept = [];
  const clock = { ms: 0, now() { return this.ms; }, async sleep(ms) { slept.push(ms); this.ms += ms; } };
  let status = 429;
  const fetchFn = async () => ({ status, headers: { get: () => null }, json: async () => ({ ok: 1 }) });
  const quick = pacedNet(fetchFn, clock, { waitOnLimit: false });
  assert.equal(await quick.getJson("https://itunes.apple.com/search?a"), null);
  assert.equal(quick.limited, 1);
  assert.equal(quick.calls, 1, "no second try");
  assert.deepEqual(slept, [], "no back-off sat through");
  // positive control: the default retries once after the back-off and gets the answer
  const patient = pacedNet(async () => { const r = { status, headers: { get: () => null }, json: async () => ({ ok: 1 }) }; status = 200; return r; }, clock);
  status = 429;
  assert.deepEqual(await patient.getJson("https://itunes.apple.com/search?b"), { ok: 1 });
  assert.equal(patient.limited, 0);
  assert.equal(patient.calls, 2);
});

// 2026-12-01: catalogue calls had no timeout. On the first signed-in search with estimates lookups
// took 31 s and 59 s and one ran into the callable's 60 s limit; a timed-out call was also cached as
// "no such thing" for 24 hours.
t("pacedNet gives up on a call that hangs, and counts it as failed, not as an answer", async () => {
  // Hangs for good unless the caller passes a signal and it fires: the fault being guarded against.
  const hang = (_url, init) => new Promise((_res, rej) => init?.signal?.addEventListener("abort", () => rej(init.signal.reason)));
  const net = pacedNet(hang, { now: () => 0, sleep: async () => {} }, { waitOnLimit: false, timeoutMs: 30 });
  const t0 = Date.now();
  // AbortSignal.timeout's timer does not hold the process open; a live server has other work that does.
  const keepAlive = setInterval(() => {}, 1_000);
  const HUNG = Symbol("hung");
  const r = await Promise.race([net.getJson("https://openlibrary.org/search.json?q=x"), new Promise((res) => setTimeout(() => res(HUNG), 1_000))]);
  clearInterval(keepAlive);
  assert.notEqual(r, HUNG, "the call hung: no timeout");
  assert.equal(r, null);
  assert.ok(Date.now() - t0 < 1_000, "it gave up at the timeout");
  assert.equal(net.failed, 1);
  assert.equal(net.limited, 0, "a timeout is not a refusal");
});

t("a failed call (timeout or network) returns null and is not cached", async () => {
  const store = memStore();
  const net = fakeNet((_u, n) => { n.failed = (n.failed ?? 0) + 1; return null; });
  assert.equal(await estimateLength(EPISODE, { store, net, now: () => 0 }), null);
  assert.equal(store.docs.size, 0, "a call that never answered is not an answer");
});

t("withDeadline answers null at the deadline, counts it as failed, and passes a quick answer through", async () => {
  const slow = { failed: 0, getJson: () => new Promise((r) => setTimeout(() => r({ late: 1 }), 500)) };
  const net = withDeadline(slow, Date.now() + 40);
  const t0 = Date.now();
  assert.equal(await net.getJson("https://api.crossref.org/works?x"), null);
  assert.ok(Date.now() - t0 < 300, "it did not wait for the slow call");
  assert.equal(net.failed, 1);
  assert.equal(await net.getJson("https://api.crossref.org/works?y"), null, "past the deadline: no call waited for");
  assert.equal(net.failed, 2);
  // positive control: a call inside the deadline answers
  const quick = withDeadline({ getJson: async () => ({ ok: 1 }) }, Date.now() + 1_000);
  assert.deepEqual(await quick.getJson("https://api.openalex.org/works?z"), { ok: 1 });
  assert.equal(quick.failed, 0);
});

// 2026-12-01: after one OpenAlex 429 every later call to it slept out a 60 s pacing slot, so
// lookups took 20 s and 45 s. A refused host must answer at once until its window ends.
t("pacedNet without waiting: a host that refused answers null at once until its window ends; other hosts are not held", async () => {
  const slept = [];
  const clock = { ms: 0, now() { return this.ms; }, async sleep(ms) { slept.push(ms); this.ms += ms; } };
  const asked = [];
  const fetchFn = async (url) => { asked.push(new URL(url).hostname); const h = new URL(url).hostname;
    return h === "api.openalex.org" && asked.filter((x) => x === h).length === 1
      ? { status: 429, headers: { get: (n) => (n === "retry-after" ? "30" : null) }, json: async () => ({}) }
      : { status: 200, headers: { get: () => null }, json: async () => ({ ok: h }) }; };
  const net = pacedNet(fetchFn, clock, { waitOnLimit: false });
  assert.equal(await net.getJson("https://api.openalex.org/works?a"), null);
  clock.ms += 2_000;
  assert.equal(await net.getJson("https://api.openalex.org/works?b"), null, "inside the window");
  assert.equal(asked.filter((x) => x === "api.openalex.org").length, 1, "not asked again inside the window");
  assert.equal(net.limited, 2);
  assert.deepEqual(slept, [], "nothing slept out the window");
  assert.deepEqual(await net.getJson("https://api.crossref.org/works?c"), { ok: "api.crossref.org" }, "another host is not held");
  // positive control: after Retry-After (30 s) the host is asked again and answers
  clock.ms += 30_000;
  assert.deepEqual(await net.getJson("https://api.openalex.org/works?d"), { ok: "api.openalex.org" });
});

t("OpenAlex asks for the work by DOI first and uses its pages without a title search", async () => {
  const { openalex } = await import("../lib/lengthLookup.js");
  const urls = [];
  const net = fakeNet((u) => { urls.push(u); return u.includes("/works/doi:") ? { id: "https://openalex.org/W1", title: "Human Motion Analysis: A Review", publication_year: 1999, biblio: { first_page: "428", last_page: "440" } } : { results: [] }; });
  const a = await openalex.lookup(identify({ kind: "paper", title: "Human motion analysis", doi: "10.1006/cviu.1998.0744", url: "https://doi.org/10.1006/cviu.1998.0744" }), net);
  assert.equal(a.value, 13);
  assert.equal(urls.length, 1, "no search after the DOI answered");
  assert.match(urls[0], /\/works\/doi:10\.1006%2Fcviu\.1998\.0744\?/);
  // positive control: without a DOI it searches by title
  urls.length = 0;
  await openalex.lookup(identify({ kind: "paper", title: "Human motion analysis", url: "https://example.org/p" }), net);
  assert.match(urls[0], /\/works\?search=/);
});

// ---------- the film choice ----------

t("chooseFilm takes only an item with a duration, the year within one when given", () => {
  // the 1996 game has the title and the year but no duration; the film has both
  const facts = new Map([
    ["Q1", { year: 1996, dur: null }],
    ["Q2", { year: 1996, dur: 145 }],
    ["Q3", { year: 2016, dur: 120 }],
  ]);
  assert.equal(chooseFilm(["Q1", "Q2", "Q3"], facts, 1996), "Q2");
  assert.equal(chooseFilm(["Q1", "Q3"], facts, 1996), null, "a dated item without a runtime is not a film");
  assert.equal(chooseFilm(["Q1", "Q3"], facts, null), "Q3", "no year: the first with a duration");
  assert.equal(chooseFilm(["Q1"], facts, null), null);
});

for (const [name, fn] of queue) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failures++;
    console.log("FAIL", name, "\n     ", e.message);
  }
}
if (failures) {
  console.log(`\n${failures} failed`);
  process.exit(1);
}
console.log(`\nall ${queue.length} passed`);
