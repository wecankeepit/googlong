import { Timestamp } from "firebase-admin/firestore";
import { db } from "./common.js";
import { visitor } from "./lane.js";

/** Contract §1: the queue lives at onebrowser/v1/requests. */
const REQUESTS = () => db.collection("onebrowser").doc("v1").collection("requests");
/** §1.1: documents carry a 24 h `expireAt` and a Firestore TTL policy acts on it. */
const EXPIRE_MS = 24 * 60 * 60 * 1000;

/** A §3 error. `code` is the contract's, not an HTTP status: the queue transport has none. */
/**
 * A refusal code fine enough to tell the two causes apart.
 *
 * `rate_limited` covers two unrelated things wearing one code, and only one of them can ever mean
 * another tenant is in our way:
 *
 * - *"the next slot for ia_scholar is at …"* — that route's **own recipe cadence**. Self-pacing,
 *   entirely expected, and structurally incapable of indicating anyone else.
 * - *"the anon profile is already fetching something"* — the single **in-flight slot** on the
 *   shared profile. The only message that can mean cross-tenant contention.
 *
 * The distinction lives in the message, and the fallbacks map recorded only the code — so more
 * than half of our refusals were unclassifiable, which is fatal to counting the one that matters.
 * A count is a signal only if everything it should count is visible to it.
 */
/**
 * The longest wait a hint may name, in seconds.
 *
 * **A day, because that is the longest lever the other side publishes.** The first version capped
 * at an hour on the reasoning that a larger number must be a mistake or a different unit — which
 * was wrong about their design: `rate_limited` hints are **computed from whichever lever actually
 * refused**, and Google's levers include a 300-a-day budget. A daily-budget refusal legitimately
 * names many hours, and clamping it meant retrying early, being refused, and recording nothing
 * unusual.
 *
 * A ceiling still exists, because an unbounded hint is a source silenced for ever by one bad
 * number. But it is now the bound of what they can honestly say rather than a guess at what looks
 * reasonable.
 */
export const RETRY_HINT_CEILING_SEC = 24 * 60 * 60;

export interface RetryHint {
  /** When the source may be asked again, epoch ms. */
  at: number;
  /** The value they sent, when we did not honour it. `null` when it was used as given. */
  clampedFromSec: number | null;
}

/**
 * When the mini says it will be ready — or `null` if it did not say.
 *
 * **We parsed `retryAfterSec` and never read it.** The wall probe runs every fifteen minutes and
 * says so on every refusal, while a table derived from the published cadences retried `ia_scholar`
 * every three: five asks per window in which an answer was possible. A number the other side gives
 * about its own state beats one we derived.
 *
 * **A clamped hint reports that it was clamped.** Silently substituting a different number is a
 * value quietly meaning something other than what it says — the failure this whole file is a record
 * of — and the first version of this function built one into the fix for it.
 */
export function retryAfterFrom(e: unknown, now = Date.now()): RetryHint | null {
  if (!(e instanceof OnebrowserError)) return null;
  const sec = e.retryAfterSec;
  if (typeof sec !== "number" || !Number.isFinite(sec) || sec <= 0) return null;
  const used = Math.min(sec, RETRY_HINT_CEILING_SEC);
  return { at: now + used * 1000, clampedFromSec: used === sec ? null : sec };
}

/**
 * A recipe's own cadence is seconds, not a budget: the mini refuses "the next slot for
 * people_familytreenow is at …, retryAfterSec 7" rather than queueing, and the cast's three
 * alias asks of one recipe (2026-10-03) were all refused that way inside ten seconds. A hint this
 * short is waited out, once or twice; anything longer, or any other code, is returned as it is.
 */
export const SHORT_RETRY_MAX_SEC = 12;
export const SHORT_RETRY_ATTEMPTS = 2;

export async function withShortRetry<T>(
  fn: () => Promise<T>,
  opts: { maxSec?: number; attempts?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<T> {
  const maxSec = opts.maxSec ?? SHORT_RETRY_MAX_SEC;
  const attempts = opts.attempts ?? SHORT_RETRY_ATTEMPTS;
  const sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const sec = e instanceof OnebrowserError && e.code === "rate_limited" ? e.retryAfterSec : undefined;
      if (attempt >= attempts || typeof sec !== "number" || !(sec > 0) || sec > maxSec) throw e;
      await sleep(Math.ceil(sec * 1000) + 500);
    }
  }
}

export function refusalCode(e: unknown): string {
  if (!(e instanceof OnebrowserError)) return "upstream";
  if (e.code !== "rate_limited") return e.code;
  if (/already fetching/i.test(e.message)) return "rate_limited (slot)";
  // Only a message that actually names a cadence may be called one. A refusal we cannot classify
  // says so: calling it "(cadence)" would file the unknowns under the harmless cause and hide the
  // very occurrences the count exists to find.
  if (/next slot for/i.test(e.message)) return "rate_limited (cadence)";
  return "rate_limited (unclassified)";
}

export class OnebrowserError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryAfterSec?: number
  ) {
    super(`onebrowser ${code}: ${message}`);
    this.name = "OnebrowserError";
  }
}

export interface Envelope<T> {
  ok: true;
  engine: string;
  query?: string;
  page?: number;
  fetchedAt?: string;
  cached?: boolean;
  results?: T[];
  warnings?: string[];
  [k: string]: unknown;
}

export interface RequestStats {
  /** Milliseconds from writing the document to onebrowser claiming it. */
  claimMs: number | null;
  /** Milliseconds from writing the document to a terminal status. */
  totalMs: number;
  cached: boolean;
  warnings: string[];
}

let seq = 0;
function requestId(route: string): string {
  seq = (seq + 1) % 1_000_000;
  return `${route.replace(/[^a-z]/g, "")}_${Date.now().toString(36)}${seq.toString(36)}`;
}

/**
 * One request through the queue: write a `pending` document, watch it, resolve when onebrowser
 * writes `done`, throw when it writes `error` or the deadline passes with neither.
 *
 * The function instance stays open for the round trip, which is a different cost shape from an
 * HTTP call and is accepted at this volume (contract §1.2). Every caller wraps this in a
 * fallback, so a dead mini costs one timeout and not a failed search.
 */
export async function onebrowserRequest<T>(
  route: string,
  body: Record<string, unknown>,
  timeoutMs: number
): Promise<{ envelope: Envelope<T>; stats: RequestStats }> {
  if (visitor()) throw new OnebrowserError("not_yours", "the home machine is asked for its owner only");
  const id = requestId(route);
  const ref = REQUESTS().doc(id);
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;

  await ref.set({
    route,
    body,
    requestId: id,
    status: "pending",
    createdAt: new Date(startedAt).toISOString(),
    deadlineAt: new Date(deadline).toISOString(),
    // A Timestamp, not an ISO string: the TTL policy does not act on a string.
    expireAt: Timestamp.fromMillis(startedAt + EXPIRE_MS),
  });

  return new Promise((resolve, reject) => {
    let claimedAt: number | null = null;
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(new OnebrowserError("timeout", `no response within ${timeoutMs} ms (${route})`))
      );
    }, timeoutMs);

    const unsubscribe = ref.onSnapshot(
      (snap) => {
        const d = snap.data();
        if (!d) return;
        if (d.status === "working" && claimedAt === null) claimedAt = Date.now();
        if (d.status !== "done" && d.status !== "error") return;

        const stats: RequestStats = {
          claimMs: claimedAt === null ? null : claimedAt - startedAt,
          totalMs: Date.now() - startedAt,
          cached: (d.response as { cached?: boolean } | undefined)?.cached === true,
          warnings: ((d.response as { warnings?: string[] } | undefined)?.warnings ?? []).slice(0, 8),
        };
        const response = d.response as Record<string, unknown> | undefined;

        if (d.status === "error" || response?.ok === false) {
          const err = (response?.error ?? {}) as { code?: string; message?: string; retryAfterSec?: number };
          finish(() =>
            reject(new OnebrowserError(err.code ?? "upstream", err.message ?? "no message", err.retryAfterSec))
          );
          return;
        }
        finish(() => resolve({ envelope: response as unknown as Envelope<T>, stats }));
      },
      (e) => {
        // A listener failure is indistinguishable from a dead mini as far as the caller cares.
        finish(() => reject(new OnebrowserError("upstream", e instanceof Error ? e.message : String(e))));
      }
    );
  });
}

/**
 * Honour the mini's cadence hint inside googlong's own fan-out — once, and only when it costs the
 * search nothing it was not already spending.
 *
 * Measured 2026-10-05 (the first search diagnosed by its trace): podcast was refused `rate_limited`
 * with the slot 3 s away, 17 s after go, while film was still working and finished at 26.9 s. The
 * search waited for film anyway; it could have waited for the slot too. `withShortRetry` already
 * does this for node2bio, but the fan-out needs bounds node2bio does not:
 *
 * - **only `rate_limited` with a hint** — `parse_failed` and every other refusal are final;
 * - **only a hint of at most `CADENCE_WAIT_MAX_SEC`**;
 * - **only within the fan-out's budget**: the wait plus an ordinary call must end inside it;
 * - **only while another source is still running** — waiting for the last source standing would
 *   make the search longer than its slowest source already makes it;
 * - **at most once per source per search**, and the second refusal is final.
 *
 * A wait is recorded (`record`) so the trace can say "waited 3.4 s for tapesearch's slot". A hint not
 * waited for is recorded too, and the refusal is rethrown with the hint and the reason in its message.
 */
export const CADENCE_WAIT_MAX_SEC = 20;
/** What one ordinary mini call is allowed inside the budget after a wait: a tapesearch call is 2-4 s. */
export const CADENCE_CALL_ALLOWANCE_MS = 8_000;

export interface CadenceWait {
  engine: string;
  startedAt: number;
  ms: number;
  outcome: "waited" | "not-waited";
  hintSec: number;
  reason?: string;
}

export async function onCadence<T>(
  fn: () => Promise<T>,
  o: {
    engine: string;
    /** Epoch ms by which a wait and its retry must be over. */
    deadline: number;
    spent: () => boolean;
    spend: () => void;
    othersInFlight: () => boolean;
    record: (w: CadenceWait) => void;
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<T> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  try {
    return await fn();
  } catch (e) {
    if (!(e instanceof OnebrowserError) || e.code !== "rate_limited") throw e;
    const sec = e.retryAfterSec;
    if (typeof sec !== "number" || !(sec > 0)) throw e;
    const waitMs = Math.ceil(sec * 1000) + 500;
    const at = now();
    const why = o.spent()
      ? "the one retry for this source was already spent"
      : sec > CADENCE_WAIT_MAX_SEC
        ? `past the ${CADENCE_WAIT_MAX_SEC} s bound`
        : at + waitMs + CADENCE_CALL_ALLOWANCE_MS > o.deadline
          ? "past the fan-out's budget"
          : !o.othersInFlight()
            ? "no other source still running, so waiting would lengthen the search"
            : null;
    if (why) {
      o.record({ engine: o.engine, startedAt: at, ms: 0, outcome: "not-waited", hintSec: sec, reason: why });
      throw new OnebrowserError(e.code, `${e.message.replace(/^onebrowser [^:]+: /, "")} — slot in ${sec} s, not waited: ${why}`, sec);
    }
    o.spend();
    await sleep(waitMs);
    o.record({ engine: o.engine, startedAt: at, ms: now() - at, outcome: "waited", hintSec: sec });
    // The second answer is final, whatever it is.
    return await fn();
  }
}

/**
 * A queue request document for a route whose answer is read later, **without anyone waiting**.
 *
 * `onebrowserRequest` above holds a function open for the round trip, which is right for routes
 * that answer in seconds. A seat turn takes minutes (contract §5.12), so its caller writes the
 * request and reads the result later with `readRequest`. Same document shape, same 24-hour TTL
 * (`expireAt`), so a seat document is reaped exactly like every other request; the answer worth
 * keeping is copied onto the search it belongs to before then. Returned as a ref and a document so
 * the caller can write it inside its own transaction.
 */
export function queueRequestDoc(route: string, body: Record<string, unknown>, deadlineMs: number, now: number = Date.now()) {
  const id = requestId(route);
  return {
    id,
    ref: REQUESTS().doc(id),
    doc: {
      route,
      body,
      requestId: id,
      status: "pending",
      createdAt: new Date(now).toISOString(),
      deadlineAt: new Date(deadlineMs).toISOString(),
      expireAt: Timestamp.fromMillis(now + EXPIRE_MS),
    },
  };
}

/** A queue document by id, or undefined when it no longer exists (reaped, or never written). */
export async function readRequest(id: string): Promise<Record<string, unknown> | undefined> {
  const snap = await REQUESTS().doc(id).get();
  return snap.exists ? (snap.data() as Record<string, unknown>) : undefined;
}
