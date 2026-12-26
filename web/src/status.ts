/**
 * What a failed source's status says, in the words a reader can act on.
 *
 * The header used to print `st.slice(0, 40)` of the stored string. On the user's own search that
 * produced:
 *
 * ```
 * (no results: ia scholar onebrowser rate_limited: the anon profil,
 *              podcast onebrowser rate_limited: the next slot f)
 * ```
 *
 * Three faults. `onebrowser ` spent 25 of the 40 characters on a word already implied by the
 * source name beside it. The cut landed mid-word, so it read as corruption rather than as a
 * message. And the part that was thrown away was the only part that meant anything: one of those
 * sources was busy for a moment and the other was rate-limited until a stated time, and the reader
 * could not tell which was which.
 *
 * **The two `rate_limited` messages are classified here because the distinction is the content.**
 * `functions/src/onebrowser.ts` draws the same line for refusal counting, from the same two
 * message shapes in the onebrowser contract — they are two readers of one external contract rather
 * than a duplicated rule, and the contract is what either would have to be changed against. Doing
 * it on this side also repairs the header for searches already in the cache, which a server-side
 * fix could not.
 */

/**
 * Longer than the 40 that caused this, and now spent entirely on the message.
 *
 * Chosen against the real population rather than picked round: every distinct status in the cache
 * survives intact at 56 except the Playwright call log and one `parse_failed` that repeats the
 * engine name. At 48 it also cut *"GDELT: Phrases are limited to five words or less."* — a
 * complete, useful sentence — one character short.
 */
export const STATUS_MAX = 56;

/**
 * Cut on a word boundary and say that something was cut.
 *
 * A mid-word cut reads as a bug in the page rather than as a message that did not fit, which is
 * how `the anon profil` was read.
 */
export function clampWords(text: string, max = STATUS_MAX): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");
  return `${(space > max / 2 ? cut.slice(0, space) : cut).replace(/[\s,.;:]+$/, "")}…`;
}

/** A stated instant, shown as a time when it is today's and with the date when it is not. */
function until(iso: string, now: Date): string | null {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const time = t.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  // A cached search from three days ago must not claim "until 09:15" as though it were this
  // morning; the reader is looking at history as often as at a live page.
  return t.toDateString() === now.toDateString()
    ? time
    : `${t.toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${time}`;
}

/**
 * One source's failure, rendered.
 *
 * `now` is a parameter so the "is this today" decision is testable rather than dependent on when
 * the suite runs.
 */
export function statusText(raw: string, now: Date = new Date()): string {
  // Newlines first: one stored `upstream` status carries a whole Playwright call log, which would
  // otherwise break the header apart.
  const flat = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "no results";
  if (flat === "incomplete" || flat === "skipped" || flat === "unavailable") return flat;

  // The source's own name is printed beside this, so neither `onebrowser` nor a repeat of the
  // engine key earns any of the budget.
  const stripped = flat.replace(/^error:\s*/i, "");
  const fromOnebrowser = /^onebrowser\s+/i.test(stripped);
  // `parse_failed: ia_scholar: the results container …` — the engine names itself after the code,
  // beside a source label that already says `ia scholar`. Only for onebrowser messages, whose
  // shape we know: a bare single token between the code and the text. A message like
  // `GDELT: Phrases are limited …` never carried the prefix and is left alone.
  const msg = fromOnebrowser
    ? stripped.replace(/^onebrowser\s+/i, "").replace(/^(\w+):\s+\S+:\s+/, "$1: ")
    : stripped;

  const slot = /^rate_limited:\s*the next slot for \S+ is at (\S+)/i.exec(msg);
  if (slot) {
    const when = until(slot[1], now);
    return when ? `rate-limited until ${when}` : "rate-limited";
  }
  if (/^rate_limited:\s*.*already fetching/i.test(msg)) return "busy, retry shortly";
  // A refusal we cannot classify says so, rather than being filed under whichever cause reads
  // better — the same rule the refusal counter follows on the server.
  if (/^rate_limited\b/i.test(msg)) return clampWords(msg);

  return clampWords(msg);
}
