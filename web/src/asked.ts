import type { SourceName } from "./types";
import { SOURCE_LABELS } from "./types.ts";

/** One engine and the string it was handed, as recorded by the search. */
export interface AskedEngine {
  engine: string;
  q: string;
}

/**
 * What a source's line says, and the three states are deliberately not two.
 *
 * `asked`      — we put a question to it. `engines` says what, per engine.
 * `not-asked`  — it was never put a question. `reason` says why when we know.
 * `unrecorded` — it returned results and we have no record of the question.
 *
 * The third exists because the alternative is to render it as one of the other two, and both
 * would be false. A panel that cannot say "I do not know" will say something else instead.
 */
export type AskedState = "asked" | "not-asked" | "unrecorded";

export interface AskedRow {
  source: SourceName;
  label: string;
  state: AskedState;
  /** Distinct strings this source was handed, with the engines that got each. */
  engines: AskedEngine[];
  /** Non-null only for `not-asked`. */
  reason: string | null;
  /** Results this source returned. Zero with state `asked` is "asked, answered with nothing". */
  count: number;
  /** The source failed. A failure is not an absence of a question and is shown alongside one. */
  failed: boolean;
}

export interface AskedInput {
  /** The sources this search set out to query. */
  sources: SourceName[];
  askedAs: Record<string, AskedEngine[]> | undefined;
  sourceStatus: Record<string, string>;
  counts: Record<string, number>;
  /** Sources that went to a paid engine without the mini being asked, and why. */
  onebrowserSkipped?: Record<string, string>;
}

const LABEL = new Map(SOURCE_LABELS.map((s) => [s.value, s.label]));

/**
 * Why a source was never asked, in the order the reasons are known to be true.
 *
 * `unavailable` is the status the pipeline sets when a source cannot be asked at all — GDELT with
 * no legal phrase, Filmot with the shared quota reserve untouchable. It is not a failure and must
 * not read as one. Everything else that reaches here ran and chose not to spend, which is a real
 * answer to "what did you ask" and a more useful one than silence.
 */
function reasonFor(status: string | undefined): string {
  if (status === "unavailable") return "unavailable for this query";
  if (status && status.startsWith("error")) return "failed before it was asked";
  return "not asked";
}

/**
 * Build the panel's rows.
 *
 * Absence of a record is read strictly: `askedAs` missing entirely means the search predates the
 * field, and every row is `unrecorded` rather than `not-asked`. Saying "we asked nothing" on the
 * strength of a field that did not exist is the failure this whole surface exists to avoid, and
 * an old entry re-rendered from the cache is exactly where it would happen.
 */
export function askedRows(input: AskedInput): AskedRow[] {
  const recorded = input.askedAs;
  return input.sources.map((source) => {
    const status = input.sourceStatus[source];
    const count = input.counts[source] ?? 0;
    const failed = typeof status === "string" && status.startsWith("error");
    const engines = recorded?.[source] ?? [];
    let state: AskedState;
    if (recorded === undefined) state = "unrecorded";
    else if (engines.length > 0) state = "asked";
    else if (count > 0) state = "unrecorded";
    else state = "not-asked";
    return {
      source,
      label: LABEL.get(source) ?? source,
      state,
      engines,
      reason: state === "not-asked" ? (input.onebrowserSkipped?.[source] ?? reasonFor(status)) : null,
      count,
      failed,
    };
  });
}

/**
 * The one-line summary of what a row was asked.
 *
 * Every engine getting the same string is the common case and collapses to that string. When they
 * differ the engines are named, because "video was asked X" is false for two of its three engines
 * whenever the query contains an `OR` — youtube gets it translated to `|`, vimeo gets the first
 * branch alone, and Google gets it raw. A single line there would be a label nobody checked.
 */
export function askedSummary(engines: AskedEngine[]): string {
  if (engines.length === 0) return "";
  const distinct = [...new Set(engines.map((e) => e.q))];
  if (distinct.length === 1) return `“${distinct[0]}”`;
  return engines.map((e) => `${e.engine}: “${e.q}”`).join(" · ");
}

/** Whether the panel has anything to say. An empty search is not a panel with zero rows. */
export function hasAsked(rows: AskedRow[]): boolean {
  return rows.some((r) => r.state === "asked" || r.state === "unrecorded");
}

/**
 * Did the search ask anything other than the words typed?
 *
 * The passthrough case: every engine got exactly the input. Showing the user their own words back
 * eleven times is noise, so the panel collapses — but it still renders one line saying so, because
 * a panel that vanishes is indistinguishable from a panel that failed to load.
 */
export function isPassthrough(rows: AskedRow[], typed: string): boolean {
  const asked = rows.filter((r) => r.state === "asked");
  if (asked.length === 0) return false;
  return asked.every((r) => r.engines.every((e) => e.q === typed));
}
