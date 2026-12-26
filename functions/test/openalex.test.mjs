// openalex.ts: a refusal from OpenAlex is not "no such work". Until 2026-12-01 every non-2xx was a
// miss and `loadWork` cached it for 30 days; OpenAlex then refused anonymous queries under load, so a
// paper would have lost its open-access copy, pages and authors for a month.
import { strict as assert } from "node:assert";
import { getJson, OA_REFUSED } from "../lib/openalex.js";

let failures = 0;
const queue = [];
const t = (name, fn) => queue.push([name, fn]);
const answering = (status, body = {}) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });

t("a 429 or a 5xx is a refusal, not a miss", async () => {
  assert.equal(await getJson("https://api.openalex.org/works?x", answering(429)), OA_REFUSED);
  assert.equal(await getJson("https://api.openalex.org/works?x", answering(503)), OA_REFUSED);
  assert.equal(await getJson("https://api.openalex.org/works?x", answering(500)), OA_REFUSED);
});

t("loadWork's GET carries the key as a header when the secret is set, and only then", async () => {
  const KEY = "testkeyNOTREAL0000000b";
  const sent = [];
  const fetchFn = async (url, init) => { sent.push([url, init.headers]); return { status: 200, ok: true, json: async () => ({}) }; };
  const was = process.env.OPENALEX_API_KEY;
  try {
    process.env.OPENALEX_API_KEY = KEY;
    await getJson("https://api.openalex.org/works/W1", fetchFn);
    delete process.env.OPENALEX_API_KEY;
    await getJson("https://api.openalex.org/works/W2", fetchFn);
  } finally {
    if (was === undefined) delete process.env.OPENALEX_API_KEY;
    else process.env.OPENALEX_API_KEY = was;
  }
  assert.equal(sent[0][1].Authorization, `Bearer ${KEY}`);
  assert.equal(sent[1][1].Authorization, undefined);
  assert.ok(!sent[0][0].includes(KEY), "the key is in no URL");
  assert.equal(sent[0][1]["user-agent"], "googlong/1.0 (+https://your-project-id.web.app)", "the fixed User-Agent is kept");
});

t("a 404 is a miss, and a 200 is its JSON", async () => {
  assert.equal(await getJson("https://api.openalex.org/works/doi:x", answering(404)), null);
  assert.deepEqual(await getJson("https://api.openalex.org/works/W1", answering(200, { id: "W1" })), { id: "W1" });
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
if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
