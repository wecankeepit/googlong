// One backstory per domain, channel, show, author or venue — not one per hit.
//
// The bug this prevents is invisible to a type checker and cheap to reintroduce: six workers
// enriching in parallel all miss a cold cache together, and the same station ends up described
// three different ways on one page. So the gate is asserted on call counts and on ordering,
// which is what actually went wrong.
import { strict as assert } from "node:assert";
import { KeyGate, backstoryKey } from "../src/backstory.ts";

let failures = 0;
function t(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => console.log(`ok   ${name}`))
    .catch((e) => {
      failures++;
      console.error(`FAIL ${name}\n     ${e.message}`);
    });
}

/** A stand-in for the server: a backstory cache that is only written by a real call. */
function fakeServer() {
  const cache = new Map();
  const calls = { backstory: 0, enrich: 0 };
  return {
    calls,
    async enrich(key) {
      calls.enrich++;
      // Read-then-write with an await between them, exactly like the real cached lookup — that
      // gap is the whole race.
      const hit = cache.get(key);
      await new Promise((r) => setTimeout(r, 5));
      if (hit) return hit;
      calls.backstory++;
      const text = `backstory #${calls.backstory}`;
      cache.set(key, text);
      return text;
    },
  };
}

await t("two hits on one domain buy exactly one backstory", async () => {
  const server = fakeServer();
  const gate = new KeyGate();
  const hits = [
    { url: "https://foxnews.com/a", domain: "foxnews.com" },
    { url: "https://foxnews.com/b", domain: "foxnews.com" },
  ];
  const out = await Promise.all(
    hits.map((r) => gate.run(backstoryKey(r), () => server.enrich(backstoryKey(r))))
  );
  assert.equal(server.calls.enrich, 2, "both hits should still be enriched");
  assert.equal(server.calls.backstory, 1, "the backstory was generated more than once");
  assert.deepEqual(out, ["backstory #1", "backstory #1"], "the two cards disagree");
});

await t("without the gate the same fixture buys two — the test can detect the bug", async () => {
  // A guard on the guard: if the fake server were accidentally serialised by something else,
  // the test above would pass for the wrong reason and stop protecting anything.
  const server = fakeServer();
  const hits = ["https://foxnews.com/a", "https://foxnews.com/b"];
  await Promise.all(hits.map(() => server.enrich("domain:foxnews.com")));
  assert.equal(server.calls.backstory, 2);
});

await t("five hits on one channel still buy one", async () => {
  const server = fakeServer();
  const gate = new KeyGate();
  const hits = Array.from({ length: 5 }, (_, i) => ({
    url: `https://youtube.com/watch?v=${i}`,
    kind: "video",
    channel: "FOX News",
  }));
  await Promise.all(hits.map((r) => gate.run(backstoryKey(r), () => server.enrich(backstoryKey(r)))));
  assert.equal(server.calls.backstory, 1);
});

await t("different keys are not serialised behind each other", async () => {
  // The gate must not turn a parallel pipeline into a queue: only siblings wait.
  const gate = new KeyGate();
  let running = 0;
  let peak = 0;
  const work = async () => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 10));
    running--;
  };
  await Promise.all(["a", "b", "c", "d"].map((k) => gate.run(`domain:${k}`, work)));
  assert.equal(peak, 4, `expected four in flight at once, saw ${peak}`);
});

await t("a leader that throws does not strand its followers", async () => {
  // Released in a finally: otherwise one failed enrichment leaves every sibling pending for
  // ever, which on the page looks like results that never finish loading.
  const gate = new KeyGate();
  const first = gate.run("domain:x", async () => {
    throw new Error("boom");
  });
  await assert.rejects(first, /boom/);
  const second = await Promise.race([
    gate.run("domain:x", async () => "recovered"),
    new Promise((_, rej) => setTimeout(() => rej(new Error("follower never ran")), 200)),
  ]);
  assert.equal(second, "recovered");
});

await t("a result with nothing to key on is not gated", async () => {
  const gate = new KeyGate();
  assert.equal(backstoryKey({ url: "u", kind: "video" }), null, "no channel is no key");
  assert.equal(await gate.run(null, async () => "ran"), "ran");
});

await t("the key matches what the server caches, per kind", async () => {
  // A key that does not match the server's would serialise the wrong hits and leave the real
  // duplicate calls in place — passing tests, unchanged bug.
  assert.equal(backstoryKey({ domain: "example.org" }), "domain:example.org");
  assert.equal(backstoryKey({ kind: "video", channel: "FOX  News" }), "channel:fox news");
  assert.equal(backstoryKey({ kind: "broadcast", channel: "FOX Business" }), "channel:fox business");
  assert.equal(backstoryKey({ kind: "podcast", show: "Fresh Air" }), "show:fresh air");
  assert.equal(backstoryKey({ kind: "book", author: "Robert Caro" }), "author:robert caro");
  assert.equal(backstoryKey({ kind: "paper", venue: "Nature", domain: "doi.org" }), "venue:nature");
  // A paper with no venue is usually a resolver link, whose venue sentence is per-page and
  // shared with nothing; gating it on doi.org would queue unrelated papers for no gain.
  assert.equal(backstoryKey({ kind: "paper", domain: "doi.org" }), null);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
