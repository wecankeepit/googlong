/**
 * Every hit gets a length (PLAN, "Every hit gets a length", 2026-11-25): the `estimateLength`
 * callable's logic and the `lengths/` cache, with the store, the network and the clock injected so the
 * cache and tier rules are tested offline (test/lengths.test.mjs).
 *
 * **Keyed by what the thing is** (`lengthKey`), not by the query that found it: an episode or a paper
 * found by two searches is looked up once. A positive answer is kept 30 days, a null 24 hours, each
 * with `expireAt` for the TTL policy declared in firestore.indexes.json. A refusal from a catalogue
 * (Apple's 429 or 503) is not an answer and is never cached: the hit asks again on a later search.
 *
 * **Tiers.** "stated" is a duration the source itself gave — today the mini's Tapesearch episode
 * route, written here by `enrich.ts` — and outranks any catalogue; "catalogue" is a lookup's answer.
 * A stated length is read before any catalogue call is spent.
 */
import { createHash } from "node:crypto";
import { db, expireAtFrom } from "./common.js";
import { bestEstimate, identify, lengthKey, lookupAll, type HitFields, type LengthEstimate, type Net } from "./lengthLookup.js";

export const LENGTH_POSITIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const LENGTH_NULL_TTL_MS = 24 * 60 * 60 * 1000;

export type LengthTier = "stated" | "catalogue";

/** What the page receives: the best estimate with its evidence and tier, or null. */
export interface LengthAnswer extends LengthEstimate {
  tier: LengthTier;
}

/** One `lengths/{id}` document. */
export interface LengthDoc {
  /** The identity key in words (`lengthKey`), so a document says what it is. */
  key: string;
  answer: LengthAnswer | null;
  at: number;
  expireAt: Date;
}

export interface LengthStore {
  get(id: string): Promise<LengthDoc | null>;
  set(id: string, doc: LengthDoc): Promise<void>;
}

/** `lengths/` in Firestore: the store the callable and the podcast enrichment share. */
export const firestoreLengths: LengthStore = {
  async get(id) {
    const snap = await db.collection("lengths").doc(id).get();
    return snap.exists ? (snap.data() as LengthDoc) : null;
  },
  async set(id, doc) {
    await db.collection("lengths").doc(id).set(doc);
  },
};

/** The document id for a key: its sha1, since a key holds titles of any length and characters. */
export const lengthDocId = (key: string) => createHash("sha1").update(key, "utf8").digest("hex");

const fresh = (d: LengthDoc, now: number) => now - d.at < (d.answer ? LENGTH_POSITIVE_TTL_MS : LENGTH_NULL_TTL_MS);

/**
 * The best length a catalogue gives for a hit, or null.
 * 1. No key (a web page, a talk): null at once — no catalogue answers for them.
 * 2. A fresh `lengths/` document answers, positive or null; a stated duration wins whatever its age.
 * 3. Otherwise the catalogues (`lookupAll`, best by `PREFERENCE`). A refusal, timeout or network
 *    failure on the way (`net.limited` or `net.failed` grew) returns null uncached; any other outcome
 *    is cached, a null for 24 hours.
 */
export async function estimateLength(hit: HitFields, d: { store: LengthStore; net: Net & { limited?: number; failed?: number }; now: () => number }): Promise<LengthAnswer | null> {
  const identity = identify(hit);
  const key = lengthKey(identity);
  if (!key) return null;
  const id = lengthDocId(key);
  const cached = await d.store.get(id).catch(() => null);
  if (cached && (cached.answer?.tier === "stated" || fresh(cached, d.now()))) return cached.answer;
  const unanswered = () => (d.net.limited ?? 0) + (d.net.failed ?? 0);
  const unansweredBefore = unanswered();
  const { results } = await lookupAll(hit, d.net);
  const best = bestEstimate(identity, results);
  // A refusal, a timeout or a dropped connection on the way is not "no such thing": not cached.
  if (!best && unanswered() > unansweredBefore) return null;
  const answer: LengthAnswer | null = best
    ? { unit: best.unit, value: best.value, low: best.low, high: best.high, evidence: best.evidence, matchedTitle: best.matchedTitle, tier: "catalogue" }
    : null;
  const createdAt = d.now();
  await d.store
    .set(id, { key, answer, at: createdAt, expireAt: answer ? expireAtFrom(createdAt, LENGTH_POSITIVE_TTL_MS) : expireAtFrom(createdAt, LENGTH_NULL_TTL_MS) })
    .catch((e) => console.warn("lengths write failed", e instanceof Error ? e.message : e));
  return answer;
}

/**
 * A duration the source itself stated (the mini's episode route), written so a later search has it
 * free and a later trial has truth. Never overwritten by a catalogue's answer (`estimateLength`
 * returns a stated document before asking any catalogue).
 */
export async function writeStatedLength(hit: HitFields, minutes: number, source: { name: string; url: string }, d: { store: LengthStore; now: () => number }): Promise<boolean> {
  if (!(minutes > 0)) return false;
  const identity = identify(hit);
  const key = lengthKey(identity);
  if (!key) return false;
  const createdAt = d.now();
  const answer: LengthAnswer = {
    unit: "minutes",
    value: minutes,
    low: minutes,
    high: minutes,
    evidence: { source: source.name, what: `stated duration ${minutes.toFixed(1)} min`, url: source.url },
    matchedTitle: identity.type === "podcast-episode" ? `${identity.show} — ${identity.episode}` : (hit.title ?? ""),
    tier: "stated",
  };
  await d.store.set(lengthDocId(key), { key, answer, at: createdAt, expireAt: expireAtFrom(createdAt, LENGTH_POSITIVE_TTL_MS) });
  return true;
}

/**
 * One catalogue call in flight to a host at a time, per instance: each call waits for the one before
 * it. Apple's public search is the one this guards (at most one every 3 s, `PACE_MS`, and the pacer
 * alone does not stop two overlapping calls on one instance).
 */
export function singleFile(net: Net & { limited?: number; failed?: number }, hosts: string[]): Net & { limited?: number; failed?: number } {
  const tails = new Map<string, Promise<unknown>>();
  return {
    get limited() {
      return net.limited;
    },
    get failed() {
      return net.failed;
    },
    getJson(url: string) {
      const host = new URL(url).hostname;
      if (!hosts.includes(host)) return net.getJson(url);
      const prev = tails.get(host) ?? Promise.resolve();
      const run = prev.then(() => net.getJson(url));
      tails.set(host, run.catch(() => null));
      return run;
    },
  };
}

/**
 * One request's lookups, cut off at `until` (epoch ms): a call that would end after it answers null at
 * `until` and counts in `failed`, so the request returns inside the callable's own limit and the miss
 * is not cached. Waiting in `singleFile`'s queue counts against it too. Counts its own cut-offs on top
 * of the shared net's, which other requests on the instance also move: a refusal there only ever makes
 * an answer uncached, never wrong.
 */
export function withDeadline(net: Net & { limited?: number; failed?: number }, until: number, now: () => number = Date.now): Net & { limited?: number; failed?: number } {
  let cut = 0;
  return {
    get limited() {
      return net.limited;
    },
    get failed() {
      return (net.failed ?? 0) + cut;
    },
    async getJson(url: string) {
      const left = until - now();
      if (left <= 0) {
        cut++;
        return null;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<symbol>((r) => {
        timer = setTimeout(() => r(LATE), left);
      });
      const r = await Promise.race([net.getJson(url), late]);
      clearTimeout(timer);
      if (r === LATE) {
        cut++;
        return null;
      }
      return r;
    },
  };
}
const LATE = Symbol("late");
