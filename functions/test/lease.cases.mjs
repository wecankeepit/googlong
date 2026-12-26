// One rate against Common Crawl across processes (domains.ts `withCcLease`, PLAN "Step 5c"): the
// listing's walk (default codebase) and the cloner (corpus codebase) take one lease in Firestore, so
// together they never exceed the pacer's 2 a second, and a refusal either sees slows both. Offline,
// with Firestore's transaction over one document in memory. Imported by listing.test.mjs.
import { strict as assert } from "node:assert";
import { ARCHIVE_PACE, ArchiveError, CC_ADAPT, CC_LEASE, ccAnswered, ccSharedRate, ccGapMs, releaseCcLease, renewCcLease, setCcGap, slowCc, takeCcLease, withCcLease } from "../lib/domains.js";

/** One Firestore document, transactions serialised, writes counted. */
export function memLeaseDb() {
  const docs = new Map();
  let writes = 0;
  let chain = Promise.resolve();
  return {
    docs,
    writes: () => writes,
    doc: (path) => path,
    runTransaction(fn) {
      const run = chain.then(async () => {
        const staged = new Map();
        const tx = { get: async (ref) => ({ data: () => (staged.has(ref) ? staged.get(ref) : docs.get(ref)) }), set: (ref, data) => staged.set(ref, structuredClone(data)) };
        const out = await fn(tx);
        for (const [k, v] of staged) {
          docs.set(k, v);
          writes++;
        }
        return out;
      });
      chain = run.catch(() => {});
      return run;
    },
  };
}

export async function leaseCases(t) {
  await t("one rate: off unless CC_SHARED_RATE=on; off, no lease is taken and the pace never moves", async () => {
    const was = process.env.CC_SHARED_RATE;
    delete process.env.CC_SHARED_RATE;
    assert.equal(ccSharedRate({}), false);
    assert.equal(ccSharedRate({ CC_SHARED_RATE: "on" }), true);
    const db = memLeaseDb();
    assert.deepEqual(await withCcLease(db, "list:a.gov/r1", async () => 5), { ran: 5 });
    assert.equal(db.writes(), 0, "no lease taken");
    setCcGap(0);
    for (let i = 0; i < 3 * CC_ADAPT.window; i++) ccAnswered(true);
    assert.equal(ccGapMs(), ARCHIVE_PACE.ccGapMs, "the pace stays 2 a second");
    if (was === undefined) delete process.env.CC_SHARED_RATE;
    else process.env.CC_SHARED_RATE = was;
  });
  const wasOn = process.env.CC_SHARED_RATE;
  process.env.CC_SHARED_RATE = "on";
  await t("one rate: while the listing holds the Common Crawl lease, the cloner waits until it lapses or is released", async () => {
    const db = memLeaseDb();
    let now = 1_000_000;
    const clock = () => now;
    assert.deepEqual(await takeCcLease(db, "list:a.gov/r1", clock), { ok: true });
    const other = await takeCcLease(db, "clone:b.gov/r2", clock);
    assert.equal(other.waitMs, CC_LEASE.holdMs);
    assert.match(other.why, /list:a\.gov\/r1 is reading Common Crawl/);
    // The holder renews; the other still waits. Only the holder can renew.
    now += 30_000;
    assert.equal(await renewCcLease(db, "list:a.gov/r1", clock), true);
    assert.equal(await renewCcLease(db, "clone:b.gov/r2", clock), false);
    assert.equal((await takeCcLease(db, "clone:b.gov/r2", clock)).waitMs, CC_LEASE.holdMs);
    // Released: the other takes it at once.
    await releaseCcLease(db, "list:a.gov/r1");
    assert.deepEqual(await takeCcLease(db, "clone:b.gov/r2", clock), { ok: true });
  });

  await t("one rate: a holder that dies stops renewing, and its lease lapses within holdMs for the next taker", async () => {
    const db = memLeaseDb();
    let now = 5_000_000;
    const clock = () => now;
    await takeCcLease(db, "clone:dead/r", clock);
    now += CC_LEASE.holdMs - 1;
    assert.ok("waitMs" in (await takeCcLease(db, "list:x/r", clock)));
    now += 2;
    assert.deepEqual(await takeCcLease(db, "list:x/r", clock), { ok: true });
  });

  await t("one rate: a 503 or a 403 one side sees slows both sides; withCcLease records it, releases, and throws it on", async () => {
    const db = memLeaseDb();
    let now = 9_000_000;
    const clock = () => now;
    await assert.rejects(withCcLease(db, "list:a.gov/r1", async () => { throw new ArchiveError("data.commoncrawl.org answered 503", 503); }, clock), /503/);
    const lease = db.docs.get(CC_LEASE.path);
    assert.equal(lease.holder, null, "released");
    assert.equal(lease.slowUntil, now + CC_LEASE.slow503Ms);
    assert.deepEqual([lease.lastRefusal.status, lease.lastRefusal.by], [503, "list:a.gov/r1"]);
    const wait = await withCcLease(db, "clone:b.gov/r2", async () => "never", clock);
    assert.ok(wait.waitSeconds >= CC_LEASE.slow503Ms / 1000 && wait.waitSeconds <= CC_LEASE.slow503Ms / 1000 + 6);
    assert.match(wait.why, /answered 503 to list:a\.gov\/r1/);
    // A 403 slows for 15 minutes, and never shortens a slow-down already running.
    await slowCc(db, "clone:b.gov/r2", 403, clock);
    assert.equal(db.docs.get(CC_LEASE.path).slowUntil, now + CC_LEASE.slow403Ms);
    await slowCc(db, "list:a.gov/r1", 503, clock);
    assert.equal(db.docs.get(CC_LEASE.path).slowUntil, now + CC_LEASE.slow403Ms);
    // When it passes, either side runs, and an error that is not Common Crawl refusing records nothing.
    now += CC_LEASE.slow403Ms + 1;
    assert.deepEqual(await withCcLease(db, "clone:b.gov/r2", async () => 7, clock), { ran: 7 });
    await assert.rejects(withCcLease(db, "clone:b.gov/r2", async () => { throw new Error("incorrect header check"); }, clock));
    assert.ok(db.docs.get(CC_LEASE.path).slowUntil < now, "no slow-down for a broken block");
  });

  await t("one rate: two domains' batches alternate, never overlapping; an active stream writes about 3 times a batch", async () => {
    const db = memLeaseDb();
    const inside = [];
    let overlap = 0;
    const batch = (who) => withCcLease(db, who, async () => {
      if (inside.length) overlap++;
      inside.push(who);
      await new Promise((r) => setTimeout(r, 5));
      inside.pop();
      return who;
    });
    const results = await Promise.all([batch("list:a.gov/r1"), batch("clone:b.gov/r2"), batch("clone:c.gov/r3")]);
    assert.equal(overlap, 0, "never two holders at once");
    assert.equal(results.filter((r) => "ran" in r).length, 1, "one ran; the others were told to wait");
    assert.ok(results.filter((r) => "waitSeconds" in r).every((r) => r.waitSeconds > 0));
    const before = db.writes();
    await batch("list:a.gov/r1");
    assert.equal(db.writes() - before, 2, "take and release; a renewal every 30 s adds one more a half-minute");
  });

  await t("one pace: Common Crawl's gap grows by half after a window a tenth refused, up to 4 s, and shrinks by a tenth after a clean window", async () => {
    setCcGap(0);
    assert.equal(ccGapMs(), ARCHIVE_PACE.ccGapMs);
    const win = (refused) => {
      for (let i = 0; i < CC_ADAPT.window; i++) ccAnswered(i < refused);
    };
    win(2);
    assert.equal(ccGapMs(), 750);
    win(1);
    assert.equal(ccGapMs(), 750, "a window between none and a tenth keeps the gap");
    for (let i = 0; i < 20; i++) win(5);
    assert.equal(ccGapMs(), CC_ADAPT.maxGapMs);
    let clean = 0;
    while (ccGapMs() > ARCHIVE_PACE.ccGapMs) {
      win(0);
      clean++;
    }
    assert.equal(clean, 20, "from the ceiling back to 2 a second: 20 clean windows, 400 answers");
  });

  await t("one pace: the gap is shared through the lease: a taker adopts it, the holder writes its own back", async () => {
    const db = memLeaseDb();
    setCcGap(0);
    await takeCcLease(db, "clone:b.gov/r2");
    for (let i = 0; i < CC_ADAPT.window; i++) ccAnswered(true);
    assert.equal(ccGapMs(), 750);
    await releaseCcLease(db, "clone:b.gov/r2");
    assert.equal(db.docs.get(CC_LEASE.path).gapMs, 750);
    // Another process (here, the same one reset) takes it and slows to the cloner's pace: the listing's walk.
    setCcGap(0);
    await takeCcLease(db, "list:a.gov/r1");
    assert.equal(ccGapMs(), 750);
    for (let i = 0; i < CC_ADAPT.window; i++) ccAnswered(false);
    assert.equal(await renewCcLease(db, "list:a.gov/r1"), true);
    assert.equal(db.docs.get(CC_LEASE.path).gapMs, 675);
    setCcGap(0);
  });
  if (wasOn === undefined) delete process.env.CC_SHARED_RATE;
  else process.env.CC_SHARED_RATE = wasOn;
}
