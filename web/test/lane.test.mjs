// The page's side of the visitors' lane (src/lane.ts): which function a call goes to, and where the keys are.
import { strict as assert } from "node:assert";
import { GUEST, forgetMe, guestNumber, laneOf, loadKeys, notForVisitor, saveKeys, takeGuestKeys, visitorCalls } from "../src/lane.ts";

const store = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k), m };
};
const s = store();
saveKeys("u1", { exa: "  abc  ", gemini: "" }, s);
assert.deepEqual(loadKeys("u1", s), { exa: "abc" });
assert.deepEqual(loadKeys("u2", s), {}, "another account on this browser has its own");
saveKeys("u1", {}, s);
assert.equal(s.m.size, 0, "nothing is left when the last key goes");
s.setItem("googlong.keys.u1", "not json");
assert.deepEqual(loadKeys("u1", s), {});

assert.match(notForVisitor("seatAsk", {}), /owner/);
assert.match(notForVisitor("enrich", { exa: "x" }), /Gemini/);
assert.equal(notForVisitor("enrich", { gemini: "x" }), null);
assert.equal(notForVisitor("grade", {}), null, "free AI grades for who has no key");
assert.equal(notForVisitor("search", {}), null);

const f = store();
assert.equal(await laneOf("a", async () => { throw new Error("offline"); }, f), "owner");
assert.equal(f.m.size, 0, "a failed question is not remembered");
assert.equal(await laneOf("a", async () => false, f), "visitor");
assert.equal(await laneOf("a", async () => { throw new Error("not asked again"); }, f), "visitor");

const g = store();
globalThis.localStorage = g;
const calls = [];
let owner = false;
const real = (_f, name) => {
  const c = async (data) => (calls.push([name, data]), { data: name === "visitor" && data?.op === "who" ? { owner } : {} });
  c.stream = async (data) => (calls.push([`${name} stream`, data]), {});
  return c;
};
let uid = "v";
const search = visitorCalls(real, () => uid)({}, "search");
saveKeys("v", { exa: "abc" });
await search({ query: "q" });
await search.stream({ query: "q" });
assert.deepEqual(calls, [["visitor", { op: "who" }], ["visitor", { op: "search", data: { query: "q" }, keys: { exa: "abc" } }], ["visitor stream", { op: "search", data: { query: "q" }, keys: { exa: "abc" } }]]);
calls.length = 0;
owner = true;
uid = "o";
await search({ query: "q" });
assert.deepEqual(calls.at(-1), ["search", { query: "q" }], "the owner's calls are as they were");
uid = null;
calls.length = 0;
await search({ query: "q" });
const mine = guestNumber(g);
assert.match(mine, /^[0-9a-f]{32}$/);
assert.deepEqual(calls, [["visitor", { op: "search", data: { query: "q" }, keys: {}, guest: mine }]], "nobody signed in: the visitors' function, by this browser's number");
await forgetMe();
assert.deepEqual(calls.at(-1), ["visitor", { op: "forget", guest: mine }]);
assert.equal(guestNumber(g), mine, "the number stays the same");
const closed = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };
assert.match(guestNumber(closed), /^[0-9a-f]{32}$/);
const k = store();
saveKeys(GUEST, { exa: "from-before" }, k);
saveKeys("has", { exa: "own" }, k);
takeGuestKeys("has", k);
assert.deepEqual([loadKeys("has", k), loadKeys(GUEST, k)], [{ exa: "own" }, { exa: "from-before" }]);
takeGuestKeys("new", k);
assert.deepEqual([loadKeys("new", k), loadKeys(GUEST, k)], [{ exa: "from-before" }, {}], "keys entered before signing in go along");
console.log("ok   the visitors' lane in the page");
