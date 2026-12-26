// The listing's Wayback stage as a job for the mini (PLAN, "Step 5c" item 5): the listing waits on the
// job as it waits on its merge, and holds the run if no worker ever takes it. Imported by listing.test.mjs.
import { strict as assert } from "node:assert";
import { WB_JOB_POLL_S, WB_JOB_WAIT_MS, freshWayback, listingWayback, reopenHeld, waybackJobId, waybackJobWait } from "../lib/listing.js";
import { cloneEngine, cubeJoinEnabled, decodeAs, docFromRecord } from "../lib/clone.js";
import { ccSharedRate } from "../lib/domains.js";

export async function wbJobCases(t) {
  await t("the Wayback job: done hands back the stage's checkpoint and next part; failed and cancelled are notes; working is waited for", () => {
    const at = 1_000_000;
    const ck = { ...freshWayback(), state: "complete", requests: 3, rows: 9, kept: 9 };
    assert.deepEqual(waybackJobWait({ state: "done", attempts: 1, claim: null, report: { ck, parts: 7 } }, { at }, at + 5), { done: { ck, parts: 7 } });
    assert.match(waybackJobWait({ state: "failed", attempts: 3, claim: null, report: { error: "boom" } }, { at }, at).failed, /^the mini's Wayback listing job failed: boom$/);
    assert.match(waybackJobWait({ state: "cancelled", attempts: 0, claim: null, report: null }, { at }, at).failed, /cancelled/);
    // The mini working, or waiting out an hour's stop: waited for, however long.
    assert.deepEqual(waybackJobWait({ state: "waiting", attempts: 1, claim: null, report: { waiting: "429" } }, { at }, at + 3 * WB_JOB_WAIT_MS), { waitSeconds: WB_JOB_POLL_S });
    assert.deepEqual(waybackJobWait({ state: "claimed", attempts: 1, claim: {}, report: null }, { at }, at + 3 * WB_JOB_WAIT_MS), { waitSeconds: WB_JOB_POLL_S });
  });

  await t("the Wayback job: one nobody took (or never made) holds the run after 6 hours, parts kept, and a resume asks for a new job from the same checkpoint", () => {
    const at = 1_000_000;
    assert.deepEqual(waybackJobWait(null, { at }, at + WB_JOB_WAIT_MS), { waitSeconds: WB_JOB_POLL_S });
    const s = waybackJobWait(null, { at }, at + WB_JOB_WAIT_MS + 1);
    assert.match(s.stalled, /handed to the mini 6 hours ago and no worker has taken it; the walked parts are kept; resume to ask again/);
    assert.ok("stalled" in waybackJobWait({ state: "queued", attempts: 0, claim: null, report: null }, { at }, at + WB_JOB_WAIT_MS + 1));
    // Given back between parts (120 CDX requests a claim; the quiet window): queued, attempts given
    // back, but a worker has taken it, so it is waited for however long the listing runs.
    assert.deepEqual(waybackJobWait({ state: "queued", attempts: 0, claims: 15, claim: null, report: { released: "120 CDX requests in this claim" } }, { at }, at + 30 * WB_JOB_WAIT_MS), { waitSeconds: WB_JOB_POLL_S });
    assert.ok("stalled" in waybackJobWait({ state: "queued", attempts: 0, claims: 0, claim: null, report: null }, { at }, at + WB_JOB_WAIT_MS + 1), "the control: never claimed still holds");
    const wb = { ...freshWayback(), state: "running", resume: "R7", requests: 4 };
    const held = { phase: "held", held: s.stalled, wbJobStalled: true, wbJob: { id: waybackJobId("e.gov", "l1", 0), n: 0, at }, wbJobN: 1, wb, sm: {}, cancel: true, leaseId: "x", leaseUntil: 9 };
    const again = reopenHeld(held, null);
    assert.deepEqual([again.phase, again.wbJob, again.wbJobN, again.wb, again.held, again.wbJobStalled], ["wayback", null, 1, wb, undefined, undefined]);
    assert.equal(waybackJobId("e.gov", "l1", 1), "wblist-e.gov-l1-1");
  });

  await t("nothing changes at deploy: every S7 switch is off when unset (LISTING_WAYBACK, CLONE_ENGINE, CC_SHARED_RATE)", () => {
    assert.equal(listingWayback({}), "inline");
    assert.equal(listingWayback({ LISTING_WAYBACK: "mini" }), "mini");
    assert.equal(listingWayback({ LISTING_WAYBACK: "MINI " }), "mini");
    assert.equal(listingWayback({ LISTING_WAYBACK: "yes" }), "inline");
    assert.equal(ccSharedRate({}), false);
    assert.equal(cubeJoinEnabled({}), false, "CUBE_JOIN: the default cloner asks for no cube join unless on");
    assert.equal(cubeJoinEnabled({ CUBE_JOIN: "on" }), true);
    assert.equal(cloneEngine({}), "default");
    assert.equal(cloneEngine({ CLONE_ENGINE: "corpus" }), "corpus");
    assert.equal(cloneEngine({ CLONE_ENGINE: "other" }), "default");
  });

  await t("the default cloner decodes windows-1252 through decodeAs, right on every runtime", () => {
    assert.equal(decodeAs("windows-1252", Buffer.from([0x93, 0x80, 0x94, 0x81])), "\u201c\u20ac\u201d\u0081");
    const body = Buffer.concat([Buffer.from("<html><head><title>T</title></head><body><main><p>"), Buffer.from([0x93]), Buffer.from(`quoted ${Array.from({ length: 30 }, (_, i) => `w${i}`).join(" ")}</p></main></body></html>`)]);
    const got = docFromRecord({ key: "k", url: "https://e.gov/q", ts: "20240101000000", crawl: "C", file: "f", offset: 0, length: 1 }, { warc: {}, status: 200, http: { "content-type": "text/html; charset=windows-1252" }, body });
    assert.ok(got.doc.text.includes("\u201cquoted"), got.doc?.text?.slice(0, 40));
  });
}
