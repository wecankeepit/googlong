// The visitors' lane (src/lane.ts, `visitor` in src/index.ts): what a stranger with keys of their own can and cannot reach.
// The whole door runs here, on a stand-in database and a stand-in network, in the process name Cloud Run would give it.
import { strict as assert } from "node:assert";
process.env.K_SERVICE = "visitor";
process.env.GCLOUD_PROJECT = "test-project";
const OWNERS = "OWNERS-SECRET-KEY";
for (const k of ["EXA_API_KEY", "SERPER_API_KEY", "GEMINI_API_KEY", "YOUTUBE_API_KEY", "BOOKS_API_KEY", "FILMOT_RAPIDAPI_KEY", "VIMEO_ACCESS_TOKEN", "MARGINALIA_API_KEY", "OPENALEX_API_KEY", "BLOOMWINNOW_API_KEY"]) process.env[k] = OWNERS;

const logged = [];
for (const k of ["log", "info", "debug", "warn", "error"]) {
  const real = console[k].bind(console);
  console[k] = (...a) => (typeof a[0] === "string" && /^(ok  |FAIL|\d+ failing)/.test(a[0]) ? real(...a) : logged.push(a.map(String).join(" ")));
}

const lane = await import("../lib/lane.js");
const { wholeDb, db, ALLOWED_EMAILS } = await import("../lib/common.js");

// ---------- a stand-in database: documents by path ----------
const docs = new Map();
const plain = (v, old) => {
  if (v && typeof v === "object" && v.constructor?.name?.endsWith("Transform")) {
    const n = v.operand ?? v._operand;
    return typeof n === "number" ? (typeof old === "number" ? old : 0) + n : (v.elements ?? []);
  }
  return v;
};
const mix = (old, data) => ({ ...old, ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined).map(([k, v]) => [k, plain(v, old?.[k])])) });
const docAt = (path) => ({
  path,
  id: path.split("/").at(-1),
  collection: (c) => colAt(`${path}/${c}`),
  get: async () => ({ exists: docs.has(path), id: path.split("/").at(-1), ref: docAt(path), data: () => docs.get(path), get: (f) => docs.get(path)?.[f] }),
  set: async (d, o) => void docs.set(path, mix(o ? docs.get(path) : {}, d)),
  update: async (d) => void docs.set(path, mix(docs.get(path), d)),
  delete: async () => void docs.delete(path),
});
const colAt = (path) => {
  const under = () => [...docs.keys()].filter((k) => k.startsWith(`${path}/`) && k.split("/").length === path.split("/").length + 1);
  const q = { orderBy: () => q, limit: () => q, get: async () => ({ empty: !under().length, size: under().length, docs: under().map((k) => ({ ref: docAt(k), id: docAt(k).id, data: () => docs.get(k) })) }) };
  const where = (f, _op, v) => ({ limit: (n) => ({ get: async () => ({ docs: (await q.get()).docs.filter((d) => d.data()[f] < v).slice(0, n) }) }) });
  return { ...q, where, path, doc: (id) => docAt(`${path}/${id}`) };
};
const now = [];
wholeDb.collection = colAt;
wholeDb.getAll = async (...refs) => Promise.all(refs.filter((r) => r.get).map((r) => r.get()));
wholeDb.runTransaction = async (fn) => fn({ get: (r) => r.get(), getAll: (...r) => wholeDb.getAll(...r), set: (r, d, o) => now.push(r.set(d, o)), update: (r, d) => now.push(r.update(d)) });
wholeDb.batch = () => {
  const todo = [];
  return { set: (r, d, o) => todo.push(() => r.set(d, o)), delete: (r) => todo.push(() => r.delete()), commit: async () => void (await Promise.all(todo.map((f) => f()))) };
};
wholeDb.recursiveDelete = async (ref) => [...docs.keys()].filter((k) => k === ref.path || k.startsWith(`${ref.path}/`)).forEach((k) => docs.delete(k));

// ---------- a stand-in network ----------
const sent = [];
globalThis.fetch = async (url, init = {}) => {
  const at = String(url);
  sent.push({ url: at, all: JSON.stringify([at, Object.fromEntries(new Headers(init.headers)), init.body]) });
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (at.includes("google.serper.dev/search")) return json({ organic: [{ title: "Mercury poisoning, a history", link: "https://example.org/mercury", snippet: "Mercury poisoning in hat makers, a long history.", position: 1 }] });
  if (at.includes("api.exa.ai")) return json({ results: [{ url: "https://example.net/hatters", title: "Mercury poisoning and hatters", text: "Mercury poisoning among the hatters was common. ".repeat(80) }], costDollars: { total: 0.01 } });
  if (at.includes("generativelanguage")) return json({ candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: {} });
  const h = new URL(at).hostname;
  if (h === "en.wikipedia.org") return json({ query: { search: [{ title: "Mercury poisoning", wordcount: 7001, snippet: "Mercury poisoning is a poisoning.", timestamp: "2026-01-01T00:00:00Z" }] } });
  if (h === "api.crossref.org") return json({ message: { items: [{ DOI: "10.1/m", title: ["Mercury poisoning in Minamata"], type: "journal-article", page: "10-19" }, { DOI: "10.1/n", title: ["Something near"], type: "journal-article" }] } });
  if (h === "openlibrary.org") return json({ docs: [{ key: "/works/OL1W", title: "Mercury poisoning", number_of_pages_median: 300, edition_count: 2 }] });
  if (h === "itunes.apple.com") return json({ results: [{ trackViewUrl: "https://podcasts.apple.com/p/1?i=2", trackName: "Mercury poisoning at sea", trackTimeMillis: 1_800_000 }] });
  if (h === "tvnewsexplorer.gdeltproject.org") return json({ status: "ok", results: [{ showId: "CNNW_20190720_090000_CNN_Newsroom", showName: "CNN Newsroom", channel: "CNN", offsetPlay: 3231, snippet: "MERCURY POISONING IN A RIVER.", timeStampUTC: "2019-07-20 09:53:56 UTC" }] });
  if (h === "sepiasearch.org") return json({ data: [{ url: "https://tube.example/videos/watch/1", name: "Mercury poisoning explained", duration: 600 }] });
  if (h === "api2.marginalia-search.com") return json({ results: [{ url: "https://small.example/", title: "Mercury poisoning notes", description: "x" }] });
  if (h === "identitytoolkit.googleapis.com") return json({ idToken: "t", refreshToken: "free-refresh", expiresIn: "3600" });
  if (at.includes("cloudfunctions.net/runTurn")) return ((gateway.runs++, (gateway.prompt = JSON.parse(init.body).data.prompt)), gateway.full ? new Response(JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "full" } }), { status: 429 }) : json({ result: { cid: "c", tid: "t" } }));
  if (at.includes("/system/catalog")) return json({ fields: { models: { arrayValue: { values: [{ mapValue: { fields: { id: { stringValue: "a/free" }, alive: { booleanValue: true }, sources: { arrayValue: { values: [{ mapValue: { fields: { free: { booleanValue: true }, context: { integerValue: "200000" } } } }] } } } } }] } } } });
  if (at.includes("/events?")) return json({ documents: [{ fields: { step: { stringValue: "respond" }, seq: { integerValue: "1" }, response: { mapValue: { fields: { text: { stringValue: JSON.stringify({ searcher_wants: "to know", verdicts: [...gateway.prompt.matchAll(/^# (C\d+)/gm)].map((m) => ({ candidate_id: m[1], grade: "B", why: "fits" })) }) } } } } } }] });
  if (at.includes("/turns/")) return json({ fields: { status: { stringValue: "done" } } });
  return new Response("no such thing", { status: 404 });
};
const gateway = { runs: 0, prompt: "", full: false };

const app = await import("../lib/index.js");
// A copy of googlong without a gateway to free models has none to test.
const freeModels = !!(await import("../lib/free/settings.js")).default.gateway;
let failures = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.log(`FAIL ${name}\n     ${e.stack}`);
  }
}
const who = (uid, more = {}) => ({ uid, token: { email: `${uid}@example.com`, email_verified: true, ...more } });
const call = (auth, op, data, keys) => app.visitor.run({ auth, data: { op, data, keys }, rawRequest: {}, acceptsStreaming: false });
const refused = (p, code) => assert.rejects(p, (e) => (assert.equal(e.code, code, e.message), true));
const ANNA = { serper: "annas-serper-key-1", exa: "annas-exa-key-12", gemini: "annas-gemini-key-1" };
const search = { query: "mercury poisoning", sources: ["exa", "google", "podcast", "ia_scholar"], numResults: 10 };

await t("nobody gets in without a verified Google account", async () => {
  await refused(call(undefined, "search", search, ANNA), "unauthenticated");
  await refused(call(who("x", { email_verified: false }), "search", search, ANNA), "unauthenticated");
  await refused(call({ uid: "x", token: {} }, "who"), "unauthenticated");
});

await t("the owner is told apart by the server", async () => {
  assert.deepEqual(await call(who("anna"), "who"), { owner: false });
  assert.deepEqual(await call({ uid: "o", token: { email: [...ALLOWED_EMAILS][0], email_verified: true } }, "who"), { owner: true });
});

await t("what belongs to the owner's machines and storage has no door here", async () => {
  for (const op of ["seatAsk", "seatCatalog", "domainList", "domainClone", "domainInfo", "duoStatus", "node2bioRun", "domainAgent", "domainSearch", "constructor", "__proto__", "toString", ""])
    await refused(call(who("anna"), op, {}, ANNA), "permission-denied");
});

let key;
await t("a search runs on the visitor's keys and no others", async () => {
  sent.length = 0;
  const r = await call(who("anna"), "search", search, ANNA);
  key = r.key;
  assert.equal(r.results.length, 3);
  assert.deepEqual(Object.keys(r.sourceStatus).sort(), ["exa", "google", "podcast"]);
  assert.deepEqual(r.askedAs.podcast.map((a) => a.engine), ["apple_podcasts"], "the home machine is not asked");
  assert.ok(sent.some((s) => s.all.includes(ANNA.serper)) && sent.some((s) => s.all.includes(ANNA.exa)));
  assert.ok(!sent.some((s) => s.all.includes(OWNERS)), "an owner's key was sent");
});

await t("everything written is under the visitor, but the day's count", () => {
  const paths = [...docs.keys()];
  assert.ok(paths.some((p) => p.startsWith("visitors/anna/searches/")));
  assert.deepEqual(paths.filter((p) => !p.startsWith("visitors/anna/") && !p.startsWith("limits/")), []);
  assert.ok(!paths.some((p) => p.includes("onebrowser")), "the home machine's queue was written to");
});

await t("no key is stored or logged, and no search is logged", async () => {
  await call(who("anna"), "grade", { key }, ANNA).catch(() => {});
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => { throw new TypeError(`fetch failed for ${u} ${JSON.stringify(i?.headers)}`); };
  await call(who("anna"), "search", { ...search, query: "quokka zaragoza" }, ANNA).catch(() => {});
  globalThis.fetch = real;
  const kept = JSON.stringify([...docs.entries()]) + logged.join("\n");
  for (const k of [...Object.values(ANNA), OWNERS]) assert.ok(!kept.includes(k), `${k} was kept`);
  assert.ok(!/quokka|mercury/i.test(logged.join("\n")), logged.find((l) => /quokka|mercury/i.test(l)));
});

await t("another visitor reaches none of it", async () => {
  sent.length = 0;
  await refused(call(who("ben"), "grade", { key }, { gemini: "bens-gemini-key-1" }), "not-found");
  const r = await call(who("ben"), "search", { ...search, replay: key }, { serper: "bens-serper-key-1" });
  assert.equal(r.cached, false, "ben was answered from anna's search");
  assert.ok(!sent.some((s) => s.all.includes("annas-")), "anna's key was used for ben");
  assert.equal((await call(who("ben"), "pageText", { url: "https://example.net/hatters" }, {})).text, null);
  assert.deepEqual((await call(who("ben"), "history", { op: "list" }, {})).visits, []);
});

await t("two people at once keep their own keys", async () => {
  sent.length = 0;
  await Promise.all(["cleo", "dan"].map((u) => call(who(u), "search", { ...search, query: `${u} tides`, sources: ["google"] }, { serper: `${u}s-serper-key` })));
  for (const u of ["cleo", "dan"]) {
    const other = u === "cleo" ? "dan" : "cleo";
    const mine = sent.filter((s) => s.all.includes(`${u} tides`));
    assert.ok(mine.length > 0 && mine.every((s) => s.all.includes(`${u}s-serper-key`) && !s.all.includes(`${other}s-`)));
  }
});

const from = (ip) => ({ headers: { "x-forwarded-for": `6.6.6.6, ${ip}` } });
const G1 = "a".repeat(32), G2 = "b".repeat(32);
const asGuest = (guest, op, data, { keys, ip = "203.0.113.5" } = {}) => app.visitor.run({ data: { op, data, keys, guest }, rawRequest: from(ip), acceptsStreaming: false });
const mercury = { query: "mercury poisoning", numResults: 10, archive: true };
let guestKey;

await t("somebody not signed in gets a real search, over sources that ask for no key, and nothing of the owner's", async () => {
  sent.length = 0;
  const r = await asGuest(G1, "search", mercury);
  guestKey = r.key;
  for (const s of ["wikipedia", "scholar", "books", "podcast", "marginalia", "video", "tv"]) assert.ok(r.counts[s] > 0, `${s}: ${r.sourceStatus[s]}`);
  assert.ok(!r.results.some((x) => x.title === "Something near"), "Crossref's loose hits go through the evidence gate");
  assert.equal(r.results.find((x) => x.source === "wikipedia").words, 7001);
  assert.ok(!("google" in r.sourceStatus) && !("exa" in r.sourceStatus) && !("ia_scholar" in r.sourceStatus));
  assert.ok(!sent.some((s) => s.all.includes(OWNERS)));
  assert.ok(!sent.some((s) => s.all.includes(G1) || s.all.includes("203.0.113.5")), "the services are not told who asks");
  assert.ok(!JSON.stringify([...docs.entries()]).includes(G1) && !JSON.stringify([...docs.entries()]).includes("203.0.113.5"), "neither the browser's number nor the address is kept");
  assert.ok(!logged.join("\n").match(/mercury|203\.0\.113/i));
});

if (freeModels) await t("free AI grades it, once, and is counted; the site's key goes only to the gateway", async () => {
  await refused(asGuest(G1, "grade", { key: guestKey }), "failed-precondition");
  process.env.FREE_MODELS_KEY = "SITE-KEY-1";
  sent.length = 0;
  const g = await asGuest(G1, "grade", { key: guestKey });
  assert.equal(gateway.runs, 1);
  assert.equal(g.costDollars, 0);
  assert.ok(Object.keys(g.grades).length >= 5 && Object.values(g.grades).every((v) => v.grade === "B"));
  assert.ok(sent.filter((s) => /site-key-1/i.test(s.all)).every((s) => s.url.startsWith("https://us-central1-bloomwinnow.cloudfunctions.net/")));
  assert.ok(sent.some((s) => s.all.includes("SITE-KEY-1")) && !sent.some((s) => s.url.includes("generativelanguage")));
  assert.equal(docs.get(`limits/${new Date().toISOString().slice(0, 10)}`).graded, 1);
  await asGuest(G1, "grade", { key: guestKey });
  assert.equal(gateway.runs, 1, "graded results are not graded again");
  assert.ok(!JSON.stringify([...docs.entries()]).includes("SITE-KEY-1"));
});

if (freeModels) await t("used-up free AI is said in words, and a person's own key is used instead of it", async () => {
  const { key } = await asGuest(G2, "search", mercury);
  gateway.full = true;
  await assert.rejects(asGuest(G2, "grade", { key }), /free AI is used up/);
  gateway.full = false;
  const day = `limits/${new Date().toISOString().slice(0, 10)}`;
  docs.get(day).graded = 140;
  const runs = gateway.runs;
  await assert.rejects(asGuest(G2, "grade", { key }), /free AI is used up/);
  assert.equal(gateway.runs, runs, "the gateway is not even asked");
  docs.get(day).graded = 0;
  sent.length = 0;
  await asGuest(G2, "grade", { key }, { keys: { gemini: "guests-gemini-key" } }).catch(() => {});
  assert.ok(sent.some((s) => s.url.includes("generativelanguage")) && !sent.some((s) => s.url.includes("runTurn")));
});

await t("one guest reaches nothing of another's, nor of an account's", async () => {
  await refused(asGuest("c".repeat(32), "grade", { key: guestKey }), "not-found");
  const named = lane.guestUid(G1);
  assert.ok(docs.has(`visitors/${named}/searches/${guestKey}`));
  for (const bad of [named, "ben", "", null, 5, {}, "../ben", "A".repeat(32), "a".repeat(31), `${"a".repeat(32)}/x`]) await refused(asGuest(bad, "search", mercury), "unauthenticated");
  await refused(app.visitor.run({ auth: { uid: named, token: {} }, data: { op: "grade", data: { key: guestKey } }, rawRequest: from("1.1.1.1") }), "unauthenticated");
  await refused(app.visitor.run({ auth: who("x", { email_verified: false }), data: { op: "search", data: mercury, guest: G1 }, rawRequest: from("1.1.1.1") }), "unauthenticated");
  for (const op of ["seatAsk", "domainClone", "node2bioRun", "__proto__"]) await refused(asGuest(G1, op, {}), "permission-denied");
  assert.deepEqual(await asGuest(G1, "who"), { owner: false });
});

await t("guests are counted by address, however many numbers a browser makes up, and leave room for people signed in", async () => {
  const day = new Date().toISOString().slice(0, 10);
  const n = (i) => i.toString(16).padStart(32, "0");
  let done = 0;
  for (let i = 0; i < 40; i++) await asGuest(n(i), "search", { ...mercury, sources: ["wikipedia"] }, { ip: `2001:db8:1:2:${i}::1` }).then(() => done++, (e) => assert.equal(e.code, "resource-exhausted"));
  assert.equal(done, lane.DAILY.guest.search, "one home's addresses are one person");
  docs.get(`limits/${day}`).search = lane.DAILY.all.guestSearch;
  await refused(asGuest(G2, "search", { ...mercury, query: "mercury cup" }, { ip: "198.51.100.1" }), "resource-exhausted");
  await call(who("hal"), "search", { ...search, sources: ["wikipedia"] }, {});
  docs.get(`limits/${day}`).search = 0;
  assert.notEqual(lane.guestCount("9.9.9.9, 1.2.3.4", "s"), lane.guestCount("1.2.3.4, 9.9.9.9", "s"));
  assert.equal(lane.guestCount("made up, 1.2.3.4", "s"), lane.guestCount("1.2.3.4", "s"), "what the caller wrote before it does not count");
  assert.notEqual(lane.guestCount("1.2.3.4", "monday"), lane.guestCount("1.2.3.4", "tuesday"));
});

await t("what a guest searched goes with them: when they ask, and a week after they were last here", async () => {
  const [one, two] = [G1, G2].map(lane.guestUid);
  docs.set(`guests/${two}`, { until: new Date(Date.now() - 1000) });
  docs.set("guests/ben", { until: new Date(0) });
  await asGuest(G1, "search", { ...mercury, query: "mercury thermometer" });
  assert.ok(![...docs.keys()].some((k) => k.startsWith(`visitors/${two}`)) && !docs.has(`guests/${two}`));
  assert.ok([...docs.keys()].some((k) => k.startsWith("visitors/ben/")), "an account's searches are never swept");
  await asGuest(G1, "forget");
  assert.ok(![...docs.keys()].some((k) => k.includes(one)));
});

await t("without keys only the keyless sources are asked, and nothing of the owner's", async () => {
  sent.length = 0;
  const u = await call(who("eve"), "usage", undefined, undefined);
  assert.equal(u.sourcesAvailable.exa, false);
  assert.equal(u.sourcesAvailable.google, false);
  assert.equal(u.searches, 0);
  assert.ok(!sent.some((s) => s.all.includes(OWNERS)));
});

await t("the day's limit stops a person, and then everybody", async () => {
  const day = new Date().toISOString().slice(0, 10);
  docs.set(`limits/${day}_finn`, { search: lane.DAILY.one.search });
  await refused(call(who("finn"), "search", search, ANNA), "resource-exhausted");
  docs.set(`limits/${day}`, { search: lane.DAILY.all.search });
  await refused(call(who("gus"), "search", search, ANNA), "resource-exhausted");
  docs.delete(`limits/${day}`);
});

await t("the day's time at work is one sum over overlapping calls and instances, and ends the day for everybody", async () => {
  let clock = 0;
  let day = 0;
  const make = () => lane.busyMeter(async (s) => (day += s), () => clock, 1000);
  const a = make();
  const no = () => new Error("spent");
  let end1, end2;
  const one = a.run(no, () => new Promise((r) => (end1 = r)));
  await new Promise((r) => setTimeout(r, 5));
  const two = a.run(no, () => new Promise((r) => (end2 = r)));
  await new Promise((r) => setTimeout(r, 5));
  clock = 10_000;
  end1();
  await one;
  clock = 15_000;
  end2();
  await two;
  assert.equal(day, 15, "two calls at once are one instance's time");
  clock = 100_000;
  await a.run(no, async () => {});
  assert.equal(day, 15, "waiting between calls is not work");
  const short = a.run(no, async () => void (clock += 22_000));
  await short;
  assert.equal(day, 37, "one short search is counted at its end, not with the next call");
  let down = true;
  const b = lane.busyMeter(async (s) => { if (down && s > 0) throw new Error("no database"); return (day += s); }, () => clock, 1000);
  await b.run(no, async () => void (clock += 5_000));
  assert.equal(day, 37);
  down = false;
  await b.run(no, async () => void (clock += 5_000));
  assert.equal(day, 47, "time that could not be saved is saved later");
  day = lane.DAILY.all.seconds;
  await assert.rejects(make().run(no, async () => {}), /spent/, "a new instance asks first");
  clock += 86_400_000;
  day = 0;
  assert.equal(await a.run(no, async () => "again"), "again");
  assert.ok((lane.DAILY.all.seconds * 30 * (0.000024 + 0.0000025)) < 3.5, "a month at the limit leaves room for the database under $5");
});

await t("forget deletes the caller's part and nobody else's", async () => {
  await call(who("anna"), "forget");
  assert.ok(![...docs.keys()].some((k) => k.startsWith("visitors/anna")));
  assert.ok([...docs.keys()].some((k) => k.startsWith("visitors/ben")));
});

await t("the database refuses what is not one visitor's", () => {
  assert.throws(() => db.collection("searches"), /without a visitor/);
  lane.asVisitor({ uid: "anna", keys: {} }, () => {
    assert.equal(db.collection("cse").path, "cse");
    assert.equal(db.doc("usage/archive").path, "visitors/anna/usage/archive");
    assert.throws(() => db.collectionGroup("searches"), /not for the visitors' lane/);
    assert.throws(() => db.listCollections(), /not for the visitors' lane/);
  });
});

await t("the owner's functions stay the owner's", async () => {
  process.env.K_SERVICE = "search";
  await refused(app.search.run({ auth: who("anna"), data: { ...search, keys: ANNA }, rawRequest: {} }), "permission-denied");
  await refused(app.visitor.run({ auth: who("anna"), data: { op: "search", data: search, keys: ANNA }, rawRequest: {} }), "failed-precondition");
  assert.equal(lane.keyValue("EXA_API_KEY", () => "own"), "own");
  process.env.K_SERVICE = "visitor";
});

await t("addresses a visitor names are of the open web", async () => {
  const at = (ip) => async () => [{ address: ip }];
  for (const [u, ip] of [["http://169.254.169.254/x", ""], ["http://[::1]/", ""], ["http://[::ffff:127.0.0.1]/", ""], ["http://metadata.google.internal/", "1.1.1.1"], ["http://localhost/", "1.1.1.1"], ["https://a.example/", "10.0.0.1"], ["https://a.example/", "fd00::1"], ["https://a.example:8080/", "1.1.1.1"], ["https://u:p@a.example/", "1.1.1.1"], ["file:///etc/passwd", ""], ["http://2130706433/", ""], ["http://0x7f.1/", ""]])
    assert.equal(await lane.openWeb(u, at(ip)), false, u);
  assert.equal(await lane.openWeb("https://a.example/x", at("93.184.216.34")), true);
  assert.equal(await lane.openWeb("https://a.example/x", at("2606:2800:220:1::1")), true);
});

await t("a redirect into a private network is not followed", async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (u) => (seen.push(String(u)), new Response(null, { status: 302, headers: { location: "http://169.254.169.254/computeMetadata/v1/" } }));
  await assert.rejects(lane.asVisitor({ uid: "a", keys: {} }, () => lane.fetchNamed("https://93.184.216.34/", {})), /open web/);
  globalThis.fetch = real;
  assert.deepEqual(seen, ["https://93.184.216.34/"]);
});

await t("keys are taken only in the shape a key has", () => {
  assert.deepEqual(lane.readKeys({ exa: " good-key-123 ", serper: "a\nb-long-enough", gemini: 5, books: "short", other: "ignored-long-key" }), { exa: "good-key-123" });
  assert.deepEqual(lane.readKeys(null), {});
});

if (failures) {
  console.log(`${failures} failing`);
  process.exit(1);
}
process.exit(0);
