/**
 * The mini's CDX limits (the contract, proposals/googlong-archive-worker.md, "Large listings", ruled
 * 2026-11-30 by the onebrowser manager on norvig.com's measured listing):
 * - at most `CDX_PER_JOB` CDX requests a claim of a wayback-list job; a listing that needs more gives
 *   the job back at its checkpoint (resume key and all) and carries on at the next claim, so the quiet
 *   window, the memory floor and a stop take effect between parts;
 * - `CDX_5XX_IN_A_ROW` 5xx answers or gateway timeouts in a row stop the job for an hour, as a 429 does;
 * - `CDX_WINDOW_5XX` 5xx answers or gateway timeouts among the last `CDX_WINDOW` CDX attempts of a job
 *   also stop it for an hour (added 2026-12-01 by the onebrowser manager, on fda.gov's first part: 21
 *   of 120 failed, never 3 in a row). The window runs across the job's parts (it rides in the
 *   checkpoint) and starts again after any stop of an hour;
 * - at most `CDX_PER_DAY` CDX requests a local day from this address, counted across jobs and
 *   restarts in a file in the worker's home. Raised only with the onebrowser manager's agreement,
 *   recorded in the contract.
 */
export const CDX_PER_JOB = 120;
export const CDX_5XX_IN_A_ROW = 3;
export const CDX_WINDOW = 20;
export const CDX_WINDOW_5XX = 10;
export const CDX_PER_DAY = 1_000;

/**
 * The window after one more attempt: `recent` holds the last attempts oldest first, "x" a 5xx or
 * gateway timeout and "." anything else, at most `CDX_WINDOW` long. `stop` when it holds
 * `CDX_WINDOW_5XX` failures.
 */
export function windowAfter(recent: string, failed: boolean): { recent: string; failures: number; stop: boolean } {
  const next = (recent + (failed ? "x" : ".")).slice(-CDX_WINDOW);
  const failures = next.split("x").length - 1;
  return { recent: next, failures, stop: failures >= CDX_WINDOW_5XX };
}

/** One unit a CDX request, taken before it is sent. */
export interface CdxBudget {
  /** True and counted when today has room for one more request; false (nothing counted) when not. */
  take(): boolean;
  /** When the next local day begins (epoch ms): the time a job stopped by the day's limit asks again. */
  nextDay(): number;
  /** Today's count, for the log. */
  used(): number;
}

/** The local date, YYYY-MM-DD, of an instant (the machine's own time zone). */
export function localDay(ms: number): string {
  const t = new Date(ms);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
}

/** The first instant of the local day after the one `ms` is in. */
export function nextLocalMidnight(ms: number): number {
  const t = new Date(ms);
  return new Date(t.getFullYear(), t.getMonth(), t.getDate() + 1).getTime();
}

/**
 * The day's count, kept in a small file so a restart or the next job counts on from it. `read` and
 * `write` are the file (injected, so tests need none). An unreadable file counts as the limit already
 * reached, never as zero; a malformed one too, and it is rewritten as today's full count, so the next
 * local day starts at zero again rather than the worker stopping for good.
 */
export function dayBudget(o: { read(): string | null; write(text: string): void; now(): number; limit?: number }): CdxBudget {
  const limit = o.limit ?? CDX_PER_DAY;
  const state = (): { day: string; count: number; malformed?: true } => {
    const today = localDay(o.now());
    let text: string | null;
    try {
      text = o.read();
    } catch {
      return { day: today, count: limit };
    }
    if (text === null) return { day: today, count: 0 };
    try {
      const s = JSON.parse(text) as { day?: unknown; count?: unknown };
      if (typeof s.day !== "string" || typeof s.count !== "number" || !Number.isInteger(s.count) || s.count < 0) return { day: today, count: limit, malformed: true };
      return s.day === today ? { day: today, count: s.count } : { day: today, count: 0 };
    } catch {
      return { day: today, count: limit, malformed: true };
    }
  };
  return {
    take() {
      const s = state();
      if (s.malformed) o.write(JSON.stringify({ day: s.day, count: limit }));
      if (s.count >= limit) return false;
      o.write(JSON.stringify({ day: s.day, count: s.count + 1 }));
      return true;
    },
    nextDay: () => nextLocalMidnight(o.now()),
    used: () => state().count,
  };
}

/** No limit: the cloud's entry, which never runs a home job. */
export const unlimitedBudget: CdxBudget = { take: () => true, nextDay: () => Number.MAX_SAFE_INTEGER, used: () => 0 };
