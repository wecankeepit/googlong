// The left rail's stored entries: what was chosen for some typed words must survive a page load.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { adoptServerList, parseVisits, withKey } from "../src/visits.ts";

let failures = 0;
function t(name, fn) {
  try { fn(); console.log(`ok   ${name}`); }
  catch (e) { failures++; console.error(`FAIL ${name}\n     ${e.message}`); }
}

t("the chosen query and brief survive a reload", () => {
  const stored = JSON.stringify([
    { q: "robot animation", at: 1795394471288, ran: "robot animation techniques", brief: "robot animation techniques and best practices " },
    { q: "yanis Varoufakis", at: 1795000000000 },
    "a bare string from before the rail",
  ]);
  const v = parseVisits(stored, 25);
  assert.deepEqual(v[0], { q: "robot animation", at: 1795394471288, ran: "robot animation techniques", brief: "robot animation techniques and best practices " }, "byte for byte, the brief's trailing space included");
  assert.deepEqual(v[1], { q: "yanis Varoufakis", at: 1795000000000 }, "positive control: an entry with no choice gains none");
  assert.deepEqual(v[2], { q: "a bare string from before the rail" });
});

t("what is not a usable choice is dropped, and the rail never throws", () => {
  const v = parseVisits(JSON.stringify([{ q: "a", ran: 7, brief: "   " }, { nope: 1 }, null, { q: "b", at: "x" }]), 25);
  assert.deepEqual(v, [{ q: "a", at: undefined }, { q: "b", at: undefined }]);
  assert.deepEqual(parseVisits("{not json", 25), []);
  assert.deepEqual(parseVisits(JSON.stringify({ q: "x" }), 25), []);
  assert.deepEqual(parseVisits(null, 25), []);
  assert.equal(parseVisits(JSON.stringify(Array.from({ length: 40 }, (_, i) => `q${i}`)), 25).length, 25);
});

const KEY = "0123456789abcdef0123456789abcdef01234567";

t("the stored search's key survives the local copy and the server's list alike", () => {
  const entry = { q: "kelp forest acoustics", at: 1795394471288, key: KEY };
  assert.deepEqual(parseVisits(JSON.stringify([entry]), 100), [entry], "local copy: a JSON string");
  assert.deepEqual(parseVisits([entry], 100), [entry], "server list: already an array");
  // A key that is not a search id is dropped, and the entry kept without it.
  for (const key of [KEY.toUpperCase(), KEY.slice(1), 42, `${KEY}x`]) {
    assert.deepEqual(parseVisits([{ q: "a", at: 1, key }], 100), [{ q: "a", at: 1 }], String(key));
  }
  assert.deepEqual(parseVisits(undefined, 100), []);
  assert.deepEqual(parseVisits({ visits: [] }, 100), []);
});

t("the server's list replaces the rail, except visits made since it was asked for", () => {
  const since = 2000;
  const server = [{ q: "from the phone", at: 1500 }, { q: "Shared Words", at: 1000, key: KEY }];
  const shown = [
    { q: "typed while the list loaded", at: 2100 },
    { q: "shared words", at: 2050 },
    { q: "only in this browser, old", at: 900 },
  ];
  assert.deepEqual(adoptServerList(server, shown, since, 100), [
    { q: "typed while the list loaded", at: 2100 },
    { q: "shared words", at: 2050 },
    { q: "from the phone", at: 1500 },
  ]);
  // Positive control: with nothing new on the page, the rail is exactly the server's list.
  assert.deepEqual(adoptServerList(server, shown.slice(2), since, 100), server);
  // A visit the server already has at that time is not shown twice.
  assert.deepEqual(adoptServerList([{ q: "typed while the list loaded", at: 2100, key: KEY }], shown.slice(0, 1), since, 100), [{ q: "typed while the list loaded", at: 2100, key: KEY }]);
  assert.equal(adoptServerList(Array.from({ length: 150 }, (_, i) => ({ q: `q${i}`, at: 1 })), [], since, 100).length, 100);
});

t("the key goes on the entry for these words, and only when it changes something", () => {
  const list = [{ q: "Fog Harps", at: 5, ran: "fog harp nets" }, { q: "other", at: 4 }];
  const r = withKey(list, "fog harps", KEY);
  assert.deepEqual(r.entry, { q: "Fog Harps", at: 5, ran: "fog harp nets", key: KEY }, "same `at`, so the server merges it");
  assert.deepEqual(r.list[1], list[1]);
  assert.equal(list[0].key, undefined, "the old list is not mutated");
  assert.equal(withKey(r.list, "fog harps", KEY), null, "already there: nothing to save");
  assert.equal(withKey(list, "never searched", KEY), null, "a `?q=` load has no entry to change");
});

t("source: the replay rides at send time, never in the request key", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const body = app.slice(app.indexOf("const requestBody: SearchRequest = {"), app.indexOf("const requestKey = "));
  assert.ok(body.includes("numResults,"), "positive control: found the request body");
  assert.ok(!/replay/.test(body), "a replay in the key would buy the search it avoids when dropped");
  // A history click's key, else a reopened tab's (tabSearch.ts): both at send time.
  assert.match(app, /\.\.\.\(replay && replay\.query === bodyRef\.current\.query \? \{ replay: replay\.key \} : fromTab \? \{ replay: fromTab \} : \{\}\)/);
  assert.ok(!app.includes("nothing is sent to the server"), "the old comment said the history never left this browser");
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall visits tests pass");
