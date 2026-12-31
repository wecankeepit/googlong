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
  return { ...q, path, doc: (id) => docAt(`${path}/${id}`) };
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
  sent.push({ url: at, all: JSON.stringify([at, init.headers, init.body]) });
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (at.includes("google.serper.dev/search")) return json({ organic: [{ title: "Mercury poisoning, a history", link: "https://example.org/mercury", snippet: "Mercury poisoning in hat makers, a long history.", position: 1 }] });
  if (at.includes("api.exa.ai")) return json({ results: [{ url: "https://example.net/hatters", title: "Mercury poisoning and hatters", text: "Mercury poisoning among the hatters was common. ".repeat(80) }], costDollars: { total: 0.01 } });
  if (at.includes("generativelanguage")) return json({ candidates: [{ content: { parts: [{ text: "{}" }] } }], usageMetadata: {} });
  return new Response("no such thing", { status: 404 });
};

const app = await import("../lib/index.js");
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
  assert.equal(r.results.length, 2);
  assert.deepEqual(Object.keys(r.sourceStatus).sort(), ["exa", "google"], "the sources of the home machine are not asked");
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
