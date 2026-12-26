/**
 * Whether the machine has room for the worker to claim a job or start a capture: macOS's own reading,
 * not a count of free pages.
 *
 * The rule is the onebrowser manager's, in the contract (proposals/googlong-archive-worker.md §3,
 * handshake of 2026-11-30): room only while `kern.memorystatus_vm_pressure_level` is 1 (normal) and
 * `kern.memorystatus_level`, the percent of memory macOS counts available, is at least 25. At 2
 * (warning) or 4 (critical), or under 25, the worker waits and starts nothing new.
 *
 * It replaced a floor of 512 MB from `os.freemem()`, which on macOS counts only wholly unused pages and
 * leaves out the inactive memory macOS reclaims at once: on the mini, with its swap nearly full, that
 * number sat around 500 to 700 MB while macOS reported half its memory available.
 *
 * Reading the two values takes one short `sysctl` process, the one child the worker is allowed. It is
 * read at most once a minute; between reads the last answer stands. A reading that cannot be had, or
 * cannot be parsed, is no room: the worker waits and says why, rather than guessing.
 *
 * **On Linux** (2026-12-23, asked for by the onebrowser manager for a second home machine) the same
 * percent comes from `/proc/meminfo`: `MemAvailable`, the kernel's own estimate of what a new process can
 * have without swapping, over `MemTotal`. It is a file read, so no child process. Linux has no counterpart
 * of macOS's pressure level there, so that half is null and the percent decides alone.
 */

export interface Reading {
  /** macOS's pressure level; null where the system gives none (Linux). */
  pressure: number | null;
  level: number;
}

export interface Room {
  ok: boolean;
  /** What the decision was made on, for the log. */
  reading: Record<string, unknown>;
}

/** The contract's thresholds. Changed only there, by the onebrowser manager's ruling. */
export const ROOM_RULE = { pressure: 1, levelMin: 25 } as const;

/** How long one reading stands. */
export const ROOM_READ_EVERY_MS = 60_000;

/** The two keys, in this order, as `sysctl -n` prints them: one value a line. */
export const ROOM_SYSCTL_KEYS = ["kern.memorystatus_vm_pressure_level", "kern.memorystatus_level"] as const;

/** `sysctl -n` output for ROOM_SYSCTL_KEYS: two whole numbers, one a line; anything else is null. */
export function parseSysctl(out: string): Reading | null {
  const lines = out.trim().split(/\r?\n/).map((l) => l.trim());
  if (lines.length !== 2 || !lines.every((l) => /^\d+$/.test(l))) return null;
  const [pressure, level] = lines.map(Number);
  if (level > 100) return null;
  return { pressure, level };
}

/**
 * `/proc/meminfo`: the percent of memory available, rounded down. Null unless both lines are there once,
 * in kB, and make sense together: a kernel or a container that writes something else is no reading.
 */
export function parseMeminfo(out: string): Reading | null {
  const kb = (key: string): number | null => {
    const found = [...out.matchAll(new RegExp(`^${key}:[ \\t]+(\\d+) kB[ \\t]*$`, "gm"))];
    return found.length === 1 ? Number(found[0][1]) : null;
  };
  const total = kb("MemTotal");
  const available = kb("MemAvailable");
  if (!total || available === null || available > total) return null;
  return { pressure: null, level: Math.floor((available / total) * 100) };
}

export function roomOf(r: Reading | null, levelMin: number = ROOM_RULE.levelMin, why?: string): Room {
  if (!r) return { ok: false, reading: { unreadable: why ?? "no reading" } };
  return { ok: (r.pressure === null || r.pressure === ROOM_RULE.pressure) && r.level >= levelMin, reading: { pressure: r.pressure, level: r.level, levelMin } };
}

/**
 * A room check that reads at most once every `everyMs`. `read` returns the system's text or throws, and
 * `parse` reads it (sysctl's by default); a throw is no room, with its message.
 */
export function cachedRoom(o: { read: () => string; parse?: (out: string) => Reading | null; now: () => number; everyMs?: number; levelMin?: number }): () => Room {
  const every = o.everyMs ?? ROOM_READ_EVERY_MS;
  let last: { at: number; room: Room } | null = null;
  return () => {
    const t = o.now();
    if (last && t - last.at < every) return last.room;
    let room: Room;
    try {
      room = roomOf((o.parse ?? parseSysctl)(o.read()), o.levelMin, o.parse ? "the memory reading was not in the form expected" : "sysctl printed something else");
    } catch (e) {
      room = roomOf(null, o.levelMin, (e as Error).message.split("\n")[0].slice(0, 200));
    }
    last = { at: t, room };
    return room;
  };
}
