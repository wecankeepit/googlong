// The search history under the account (`src/history.ts`) and the replay of a stored search.
//
// Offline: the store is an in-memory map whose `update` runs one at a time, as a transaction does.
// Queries are invented. Every "must not" has a positive control beside it.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { neverAsked } from "../lib/index.js";
import { OPT_IN_SOURCES, SOURCE_ORDER } from "../lib/adapters/types.js";
import {
  HISTORY_LIST_MAX,
  HISTORY_SAVE_MAX,
  HistoryRefusal,
  historyOp,
  isSearchKey,
  mergeVisit,
  parseVisit,
  replayParams,
  visitId,
} from "../lib/history.js";

let failures = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
const INDEX = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const NOW = Date.parse("2026-11-23T10:00:00Z");
const KEY_A = "a".repeat(40);
const KEY_B = "0123456789abcdef0123456789abcdef01234567";

function memHistory() {
  const m = new Map();
  let chain = Promise.resolve();
  const store = {
    m,
    // Serialised, as Firestore serialises transactions on one document.
    update(id, fn) {
      const run = chain.then(() => {
        const next = fn(m.has(id) ? structuredClone(m.get(id)) : null);
        if (next) m.set(id, structuredClone(next));
        return next !== null;
      });
      chain = run.catch(() => {});
      return run;
    },
    async list(limit) {
      return [...m.values()].sort((a, b) => b.at - a.at).slice(0, limit).map((v) => structuredClone(v));
    },
    async clear() {
      const n = m.size;
      m.clear();
      return n;
    },
  };
  return store;
}

const refused = async (p, re) => {
  await assert.rejects(p, (e) => e instanceof HistoryRefusal && re.test(e.message));
};

// ---------- identity ----------

t("one entry per set of words, whatever the case", () => {
  assert.equal(visitId("Tidal Locking Moons"), visitId("tidal locking moons"));
  assert.match(visitId("x"), /^[0-9a-f]{40}$/);
  // Positive control: different words are different entries.
  assert.notEqual(visitId("tidal locking moons"), visitId("tidal locking planets"));
});

// ---------- validation ----------

t("a well-formed entry is kept field by field", () => {
  const v = parseVisit({ q: "glacier sound recording", at: NOW, ran: "glacier acoustics", brief: "how glaciers sound ", key: KEY_A }, NOW);
  assert.deepEqual(v, { q: "glacier sound recording", at: NOW, ran: "glacier acoustics", brief: "how glaciers sound ", key: KEY_A });
  // An undated entry from before the rail had timestamps is kept, at 0.
  assert.deepEqual(parseVisit({ q: "an old undated search" }, NOW), { q: "an old undated search", at: 0 });
  // `ran` equal to `q` is no choice, and a blank brief is none.
  assert.deepEqual(parseVisit({ q: "same", ran: "same", brief: "  ", at: NOW }, NOW), { q: "same", at: NOW });
});

t("what is not an entry is refused, and the refusal names the field", () => {
  const bad = [
    [null, /object/],
    [["q"], /object/],
    [{}, /q is required/],
    [{ q: "   " }, /q is required/],
    [{ q: 7 }, /q must be a string/],
    [{ q: "x".repeat(2001) }, /q is longer/],
    [{ q: "ok", at: "yesterday" }, /at must/],
    [{ q: "ok", at: 1.5 }, /at must/],
    [{ q: "ok", at: -1 }, /at must/],
    [{ q: "ok", at: NOW + 2 * 86_400_000 }, /at must/],
    [{ q: "ok", key: "A".repeat(40) }, /key must/],
    [{ q: "ok", key: "a".repeat(39) }, /key must/],
    [{ q: "ok", key: `${KEY_A}/../users` }, /key must/],
    [{ q: "ok", brief: "b".repeat(4001) }, /brief is longer/],
  ];
  for (const [raw, re] of bad) assert.throws(() => parseVisit(raw, NOW), (e) => e instanceof HistoryRefusal && re.test(e.message), JSON.stringify(raw)?.slice(0, 60));
  // Positive controls at the edges: the longest q, a skewed clock within a day, a lower-case key.
  assert.equal(parseVisit({ q: "x".repeat(2000) }, NOW).q.length, 2000);
  assert.equal(parseVisit({ q: "ok", at: NOW + 3_600_000 }, NOW).at, NOW + 3_600_000);
  assert.equal(parseVisit({ q: "ok", key: KEY_B }, NOW).key, KEY_B);
  assert.ok(isSearchKey(KEY_B) && !isSearchKey(KEY_B.toUpperCase()) && !isSearchKey(42));
});

// ---------- the merge rule ----------

t("a newer visit replaces, an older one is ignored, an equal one merges", () => {
  const old = { q: "bog bodies", at: NOW - 1000, key: KEY_A };
  const neu = { q: "bog bodies", at: NOW, ran: "bog body preservation" };
  assert.deepEqual(mergeVisit(old, neu), neu, "newer replaces, key and all");
  assert.equal(mergeVisit(neu, old), null, "older writes nothing");
  assert.deepEqual(mergeVisit(null, old), old, "positive control: a first visit is written");
});

t("the two saves of one visit land in either order and the key survives", () => {
  const plain = { q: "bog bodies", at: NOW, ran: "bog body preservation" };
  const keyed = { ...plain, key: KEY_A };
  assert.deepEqual(mergeVisit(plain, keyed), keyed, "key arrives second");
  // The keyless save landing second must not drop the key — but does merge its other fields.
  assert.equal(mergeVisit(keyed, plain), null, "keyless second changes nothing, so writes nothing");
  assert.deepEqual(mergeVisit(keyed, { ...plain, brief: "a brief" }), { ...keyed, brief: "a brief" });
  // A newer key replaces an older key on the same visit (the reader asked for more results).
  assert.deepEqual(mergeVisit(keyed, { ...plain, key: KEY_B }), { ...plain, key: KEY_B });
});

// ---------- the callable's behaviour over a store ----------

t("save then list: newest first, undated last and without a date", async () => {
  const s = memHistory();
  await historyOp(s, { op: "save", entries: [{ q: "older search", at: NOW - 5000 }, { q: "undated search" }, { q: "newest search", at: NOW, key: KEY_A }] }, NOW);
  const { visits } = await historyOp(s, { op: "list" }, NOW);
  assert.deepEqual(visits.map((v) => v.q), ["newest search", "older search", "undated search"]);
  assert.equal(visits[2].at, undefined, "never 1970");
  assert.equal(visits[0].key, KEY_A);
});

t("the list stops at 100", async () => {
  const s = memHistory();
  const entries = Array.from({ length: 150 }, (_, i) => ({ q: `invented query ${i}`, at: NOW - i }));
  await historyOp(s, { op: "save", entries: entries.slice(0, 100) }, NOW);
  await historyOp(s, { op: "save", entries: entries.slice(100) }, NOW);
  assert.equal(s.m.size, 150, "positive control: all 150 were stored");
  const { visits } = await historyOp(s, { op: "list" }, NOW);
  assert.equal(visits.length, HISTORY_LIST_MAX);
  assert.equal(visits[0].q, "invented query 0");
});

t("a call of more than 200 entries writes nothing; 200 is fine", async () => {
  const s = memHistory();
  const many = (n) => Array.from({ length: n }, (_, i) => ({ q: `upload ${i}`, at: NOW - i }));
  await refused(historyOp(s, { op: "save", entries: many(HISTORY_SAVE_MAX + 1) }, NOW), /at most 200/);
  assert.equal(s.m.size, 0);
  const r = await historyOp(s, { op: "save", entries: many(HISTORY_SAVE_MAX) }, NOW);
  assert.deepEqual(r, { saved: 200, received: 200 });
});

t("one bad entry refuses the whole call before anything is written", async () => {
  const s = memHistory();
  await refused(historyOp(s, { op: "save", entries: [{ q: "fine", at: NOW }, { q: "bad", key: "nope" }] }, NOW), /key must/);
  assert.equal(s.m.size, 0);
  // Positive control: the good one alone is written.
  await historyOp(s, { op: "save", entry: { q: "fine", at: NOW } }, NOW);
  assert.equal(s.m.size, 1);
});

t("a device's one-time upload never overwrites a newer visit from another device", async () => {
  const s = memHistory();
  await historyOp(s, { op: "save", entry: { q: "Salt Marsh Birds", at: NOW, key: KEY_B } }, NOW);
  const r = await historyOp(s, { op: "save", entries: [{ q: "salt marsh birds", at: NOW - 86_400_000, key: KEY_A }, { q: "only on the laptop", at: NOW - 10 }] }, NOW);
  assert.deepEqual(r, { saved: 1, received: 2 });
  const { visits } = await historyOp(s, { op: "list" }, NOW);
  assert.deepEqual(visits.map((v) => [v.q, v.key]), [["Salt Marsh Birds", KEY_B], ["only on the laptop", undefined]]);
});

t("the two fire-and-forget saves of one search, sent together, keep the key", async () => {
  for (const order of [["plain", "keyed"], ["keyed", "plain"]]) {
    const s = memHistory();
    const plain = { q: "fog harps", at: NOW, ran: "fog harp nets" };
    const by = { plain, keyed: { ...plain, key: KEY_A } };
    await Promise.all(order.map((k) => historyOp(s, { op: "save", entry: by[k] }, NOW)));
    const { visits } = await historyOp(s, { op: "list" }, NOW);
    assert.equal(visits[0].key, KEY_A, order.join(" then "));
  }
});

t("clear deletes every entry, and says how many", async () => {
  const s = memHistory();
  await historyOp(s, { op: "save", entries: [{ q: "one", at: NOW }, { q: "two", at: NOW - 1 }] }, NOW);
  assert.equal((await historyOp(s, { op: "list" }, NOW)).visits.length, 2, "positive control: there was something to clear");
  assert.deepEqual(await historyOp(s, { op: "clear" }, NOW), { cleared: 2 });
  assert.deepEqual(await historyOp(s, { op: "list" }, NOW), { visits: [] });
});

t("an unknown op, or a save with nothing in it, is refused", async () => {
  const s = memHistory();
  await refused(historyOp(s, { op: "drop" }, NOW), /op must be/);
  await refused(historyOp(s, null, NOW), /op must be/);
  await refused(historyOp(s, { op: "save" }, NOW), /entry or entries/);
  await refused(historyOp(s, { op: "save", entries: "q" }, NOW), /entry or entries/);
});

t("a stored row that is not an entry is skipped on the way out, not fatal", async () => {
  const s = memHistory();
  s.m.set("x", { q: "fine row", at: NOW });
  s.m.set("y", { q: "bad key row", at: NOW - 1, key: "not-hex" });
  const { visits } = await historyOp(s, { op: "list" }, NOW);
  assert.deepEqual(visits.map((v) => v.q), ["fine row"]);
});

// ---------- replay ----------

const doc = (over = {}) => ({
  params: { query: "tidal locking moons", numResults: 10, sources: ["exa"] },
  results: [],
  traces: [{ goAt: NOW, kind: "search", uid: "reader-1", events: [] }],
  ...over,
});

t("a stored search replays only for a caller with a visit on it", () => {
  assert.deepEqual(replayParams(doc(), "reader-1"), doc().params, "positive control: the caller's own search");
  assert.equal(replayParams(doc(), "reader-2"), null, "another reader's search");
  assert.equal(replayParams(doc(), undefined), null, "signed out");
  assert.equal(replayParams(doc({ traces: undefined }), "reader-1"), null, "a search from before visits carried a uid");
});

t("a document that is not a whole stored search does not replay", () => {
  assert.equal(replayParams(null, "reader-1"), null);
  assert.equal(replayParams(doc({ params: undefined }), "reader-1"), null);
  assert.equal(replayParams(doc({ params: { numResults: 10 } }), "reader-1"), null);
  assert.equal(replayParams(doc({ results: undefined }), "reader-1"), null);
});

t("source: the search callable serves a replay only when its params still hash to its id", () => {
  assert.match(INDEX, /isSearchKey\(request\.data\?\.replay\) && uid/);
  assert.match(INDEX, /replayParams\(snap\.exists \? snap\.data\(\) : null, uid\)/);
  assert.match(INDEX, /if \(r\.key === snap\.id\) \{/);
  // Anything else runs the request's own params.
  assert.match(INDEX, /resolved \?\? \(await resolveParams\(ownParams\)\)/);
  // Served whatever its age, and marked. It refreshes nothing but an opt-in source it was never
  // asked for, which is free; it can never re-ask a failed source or buy one.
  assert.match(INDEX, /if \(replaying \|\| isFresh\(data\.requestedAt, Date\.now\(\)\)\)/);
  assert.match(INDEX, /const stale = replaying\s*\? never\s*: staleSources\(/);
  assert.match(INDEX, /const never = data\.bySource \|\| !replaying \? neverAsked\(requested, data\.sourceStatus\) : \[\];/);
  assert.deepEqual(neverAsked([...SOURCE_ORDER], {}), OPT_IN_SOURCES, "nothing recorded: still only the free one");
  assert.deepEqual(OPT_IN_SOURCES, ["archive"], "a paid source here would let a history click spend");
  assert.match(INDEX, /\.\.\.\(replaying \? \{ stored: true \} : \{\}\)/);
  // Positive control: the ordinary freshness rule is still there for everything else.
  assert.match(INDEX, /staleSources\(\s*requested,/);
});

t("source: the history callable reads the uid from the token, never from the request", () => {
  const fn = INDEX.slice(INDEX.indexOf("export const history = onCall"), INDEX.indexOf("// ---------- page text"));
  assert.ok(fn.length > 200, "positive control: found the callable");
  assert.match(fn, /requireAllowed\(request\.auth\?\.token\.email, request\.auth\?\.token\.email_verified\)/);
  assert.match(fn, /const uid = request\.auth\?\.uid;/);
  assert.match(fn, /collection\("users"\)\.doc\(uid\)\.collection\("visits"\)/);
  assert.doesNotMatch(fn, /request\.data\.uid|request\.data\?\.uid/);
});

for (const [name, fn] of queue) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}
if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall history tests pass");
