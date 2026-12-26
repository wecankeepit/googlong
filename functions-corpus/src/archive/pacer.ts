/**
 * The pacing channel with onebrowser (contract `proposals/home-fetch.md` §9.3), when the worker runs as
 * onebrowser's child (`main.js --once` with `ONEBROWSER_ARCHIVE_FD`). Before every request to the
 * Archive the worker asks; onebrowser answers in order, `{"go":true}` or `{"go":false,"until","why"}`,
 * having waited out the shared gap; after it the worker says how it went. One `end` line before exit.
 *
 * The figures are onebrowser's (the `home-archive` hold: gaps, the CDX day, the hour's stop, for both
 * nodes); the worker's own gaps and counts stay as a floor. The channel is its own descriptor, so
 * nothing a library prints on stdout is read as a message.
 */
import { createInterface } from "node:readline";
import { Socket } from "node:net";
import { ArchiveError } from "../vendor/domains.js";

export type ArchiveKind = "replay" | "cdx";
export type Ask = { go: true } | { go: false; until: number; why: string };
export type Told = number | "refused" | "dropped";
/** A primary host's request (home-fetch §10.3): its robots.txt, or a document. */
export type PrimaryKind = "robots" | "fetch";
/** §10.3: what the child says of a primary request; `challenge` is a gate page where the document was expected. */
export type PrimaryTold = Told | "challenge";
export interface End {
  end: "claimed" | "none" | "waiting";
  until?: string;
  why?: string;
  report?: Record<string, number>;
}

export interface Pacer {
  ask(kind: ArchiveKind): Promise<Ask>;
  told(kind: ArchiveKind, status: Told): void;
  end(e: End): Promise<void>;
  /** Requests asked for and granted, by kind, for the end's report. */
  counts(): { replay: number; cdx: number };
  /** §10.3: before every request to a publisher's host (each redirect hop and its robots.txt). `host` is bare and lower-case. */
  askPrimary(host: string, kind: PrimaryKind): Promise<Ask>;
  toldPrimary(host: string, kind: PrimaryKind, status: PrimaryTold): void;
}

/** At least the 15 s §9.3 and the 30 s §10.3 ask for; a reply waits out a gap of up to 6 s (12 s for a primary host). */
export const ASK_TIMEOUT_MS = 60_000;
/** How long the worker gives a job back for when onebrowser does not answer (the channel is then out of step: nothing more is asked). */
export const NO_ANSWER_WAIT_MS = 5 * 60_000;

/** onebrowser's answer line as an `Ask`; anything else is a refusal for `NO_ANSWER_WAIT_MS`. */
export function askOf(line: string, now: number): Ask {
  try {
    const j = JSON.parse(line) as { go?: unknown; until?: unknown; why?: unknown };
    if (j.go === true) return { go: true };
    if (j.go === false) {
      const t = typeof j.until === "string" ? Date.parse(j.until) : NaN;
      return { go: false, until: Number.isFinite(t) ? t : now + NO_ANSWER_WAIT_MS, why: typeof j.why === "string" ? j.why.slice(0, 200) : "onebrowser said wait" };
    }
  } catch {
    // below
  }
  return { go: false, until: now + NO_ANSWER_WAIT_MS, why: `onebrowser's answer was not read: ${line.slice(0, 80)}` };
}

/** How a request to the Archive went, as §9.3 counts it: its status, or a connection refused, or dropped (reset, closed, timed out). */
export function toldOf(e: unknown): Told {
  if (e instanceof ArchiveError && e.status !== null) return e.status;
  const text = e instanceof Error ? `${e.message} ${String((e as { cause?: { code?: unknown } }).cause?.code ?? "")}` : String(e);
  return /ECONNREFUSED|refused/i.test(text) ? "refused" : "dropped";
}

/** A pacer over one line-based duplex: `write` sends a line, `lines` yields onebrowser's. */
export function linePacer(io: { write(line: string): void; lines: AsyncIterable<string> }, now: () => number = Date.now, timeoutMs = ASK_TIMEOUT_MS): Pacer {
  const waiting: ((line: string | null) => void)[] = [];
  let broken: string | null = null;
  const counts = { replay: 0, cdx: 0 };
  void (async () => {
    try {
      for await (const line of io.lines) {
        if (!line.trim()) continue;
        const w = waiting.shift();
        if (w) w(line);
      }
    } catch {
      // the channel closed
    }
    broken ??= "the channel to onebrowser closed";
    for (const w of waiting.splice(0)) w(null);
  })();
  const send = (o: unknown) => {
    try {
      io.write(`${JSON.stringify(o)}\n`);
    } catch {
      broken ??= "the channel to onebrowser could not be written";
    }
  };
  const askLine = async (o: Record<string, unknown>): Promise<Ask> => {
      if (broken) return { go: false, until: now() + NO_ANSWER_WAIT_MS, why: broken };
      const reply = new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
          const i = waiting.indexOf(done);
          if (i >= 0) waiting.splice(i, 1);
          broken = `no answer from onebrowser in ${Math.round(timeoutMs / 1000)} s`;
          resolve(null);
        }, timeoutMs);
        const done = (line: string | null) => {
          clearTimeout(timer);
          resolve(line);
        };
        waiting.push(done);
      });
      send(o);
      const line = await reply;
      if (line === null) return { go: false, until: now() + NO_ANSWER_WAIT_MS, why: broken ?? "no answer from onebrowser" };
      return askOf(line, now());
  };
  return {
    async ask(kind) {
      const a = await askLine({ ask: "archive", kind });
      if (a.go) counts[kind]++;
      return a;
    },
    askPrimary: (host, kind) => askLine({ ask: "primary", host, kind }),
    toldPrimary(host, kind, status) {
      send({ told: "primary", host, kind, status });
    },
    told(kind, status) {
      send({ told: "archive", kind, status });
    },
    async end(e) {
      send(e);
    },
    counts: () => ({ ...counts }),
  };
}

/** The pacer on a file descriptor onebrowser opened as a duplex pipe (`ONEBROWSER_ARCHIVE_FD`). */
export function fdPacer(fd: number): Pacer & { close(): void } {
  const sock = new Socket({ fd, readable: true, writable: true });
  const p = linePacer({ write: (line) => sock.write(line), lines: createInterface({ input: sock, crlfDelay: Infinity }) });
  return {
    ...p,
    end: async (e) => {
      await p.end(e);
      await new Promise<void>((resolve) => sock.end(resolve));
    },
    close: () => sock.destroy(),
  };
}
