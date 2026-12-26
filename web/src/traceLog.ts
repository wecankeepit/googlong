import type { TraceEvent } from "./trace.ts";

/**
 * What the page observes before a search starts — the picker's generation, the reader's choice,
 * the ambiguity check, the derivation — collected as trace events and handed to the search call,
 * which files them in the same write that stores the search.
 *
 * `t` is from the page's own "go": the moment the reader submitted, or chose from history, or
 * arrived by URL. The server's "go" is later by the reader's time at the picker and a network hop;
 * the events say `from: "browser"` so nobody reads the two clocks as one.
 *
 * Events only. Nothing here writes prose, and nothing here writes to Firestore.
 */
export interface TraceLog {
  /** A new "go": forget what the previous search observed. */
  go(): void;
  /** One call or choice, timed from `startedAt` to `endedAt`. */
  record(e: Omit<TraceEvent, "t" | "ms" | "from">, startedAt: number, endedAt?: number): void;
  /** The events since "go", handed over once: a second search does not resend the first's. */
  take(): TraceEvent[];
}

export function createTraceLog(now: () => number = Date.now): TraceLog {
  let goAt = now();
  let events: TraceEvent[] = [];
  return {
    go() {
      goAt = now();
      events = [];
    },
    record(e, startedAt, endedAt = now()) {
      events.push({ ...e, t: Math.max(0, startedAt - goAt), ms: Math.max(0, endedAt - startedAt), from: "browser" });
    },
    take() {
      const out = events;
      events = [];
      return out;
    },
  };
}

/**
 * A value as the server's outcome token: lowercase, at most 40 of `[a-z0-9._-]`, starting with a
 * letter. The duo runner's statuses are already in that form; this is the guard for the day one is
 * not, so a new status costs its spelling and never the whole batch.
 */
export function traceToken(raw: string): string {
  const t = raw.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z]+/, "").slice(0, 40);
  return t || "unknown";
}

/**
 * The duo members' outcomes as counts — "1 answered, 1 failed" — never their names. A member's
 * name is not a seat address, but counts are all the trace line needs, and a count cannot leak
 * anything. Empty when there are no members yet. Outcomes are open, so an unfamiliar one is counted
 * under its own name rather than folded into a known one.
 */
export function memberTally(members: { outcome: string }[] | undefined): string {
  const n = new Map<string, number>();
  for (const m of members ?? []) {
    const o = traceToken(m.outcome);
    n.set(o, (n.get(o) ?? 0) + 1);
  }
  return [...n].map(([o, k]) => `${k} ${o}`).join(", ").slice(0, 200);
}
