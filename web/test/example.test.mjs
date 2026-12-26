// The signed-out page's example (src/example): every named essay has a length its own page was measured at.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { ESSAYS } from "../src/example/essays.ts";
import { exampleHits } from "../src/example/hits.ts";

const { rows } = JSON.parse(readFileSync(new URL("../src/example/paulgraham-rows.json", import.meta.url), "utf8"));
const hits = exampleHits(rows, 238);
assert.equal(hits.length, ESSAYS.length, `no measured page: ${ESSAYS.filter(([p]) => !hits.some((h) => h.url.endsWith(`/${p}.html`))).map(([p]) => p)}`);
assert.equal(new Set(ESSAYS.map(([p]) => p)).size, ESSAYS.length, "a page is listed once");
assert.equal(new Set(ESSAYS.map(([, t]) => t)).size, ESSAYS.length, "a title is listed once");
assert.ok(hits.every((h) => h.minutes > 0.5), "a length is of the essay, not of an empty page");
assert.deepEqual(exampleHits([{ h: "paulgraham.com", p: "/avg.html", w: null }], 238), [], "one not measured is left out, never guessed");

// The app is loaded by its owner and the example is not: it stays a chunk of its own.
const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
assert.match(app, /lazy\(\(\) => import\("\.\/example\/SignedOut\.tsx"\)\)/);
// Someone's own searches never reach the prompt box: it is told before it starts, and signing in loads the page anew.
assert.match(app, /if \(u && signedOut\.current\) return location\.reload\(\);/);
console.log("example.test.mjs: ok");
