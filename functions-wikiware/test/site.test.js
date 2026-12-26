/** The prompt box's function starts, knows this site, and refuses what it should before any model is asked. */
const test = require("node:test");
const assert = require("node:assert/strict");
require("firebase-admin").initializeApp({ projectId: "test" });
process.env.OPENROUTER_SEAL = "0".repeat(64);
const settings = require("../wikiware.settings.js");
const site = require("../wikiware/site");

const call = async (req) => {
    const out = { status: 200, set() {}, body: null };
    const res = { set: () => res, status: (s) => ((out.status = s), res), json: (b) => ((out.body = b), res), end: () => res };
    await site.handler({ method: "POST", path: "/", headers: {}, body: {}, ip: "192.0.2.1", ...req }, res);
    return out;
};

test("only a post is taken", async () => assert.equal((await call({ method: "GET" })).status, 405));
test("an empty wish is sent back with words", async () => {
    const got = await call({ body: { messages: [] } });
    assert.equal(got.status, 400);
    assert.match(got.body.error, /\w/);
});
test("a wish without its proof of work asks no model", async () => assert.equal((await call({ body: { messages: [{ role: "user", content: "hello" }] } })).status, 403));
test("the box knows the site, and opens only code that is public", () => {
    assert.match(site.INSTRUCTIONS, /your-project-id\.web\.app/);
    assert.match(site.INSTRUCTIONS, /\.shellMain/);
    const { files } = settings.box.source;
    for (const yes of ["README.md", "web/src/App.tsx", "functions/src/index.ts"]) assert.ok(files.test(yes), yes);
    for (const no of ["functions/.env", "PLAN.md", "data/x.json"]) assert.ok(!files.test(no), no);
});

test("the deploy asks Secret Manager for nothing: the sealing words are in .env", () => {
    assert.deepEqual(require("../wikiware/site").options.secrets, []);
});
