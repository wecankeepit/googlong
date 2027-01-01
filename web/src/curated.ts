/**
 * What a curated search actually covers.
 *
 * cse mode means curated results. A source no list can narrow has no business being in the
 * answer — the capture that prompted this had 48 of 85 hits from sources the lists never
 * touched — so in cse mode those sources are not searched at all, and the server does not call
 * them. This is the client's copy of that rule, needed before a search runs so the controls can
 * say which sources are off and why.
 *
 * It has to agree with `cseSourcePlan` on the server. If it drifts, the checkboxes describe a
 * search different from the one that runs.
 */
import type { SourceName } from "./types";

export type CseModality = "web" | "video" | "film" | "paper";

/** The modality a source is windowed by, or null when no list covers it. */
const MODALITY_OF: Partial<Record<SourceName, CseModality>> = {
  exa: "web",
  google: "web",
  marginalia: "web",
  wikipedia: "web",
  video: "video",
  captions: "video",
  scholar: "paper",
  ia_scholar: "paper",
  film: "film",
};

export function curatedModality(src: SourceName): CseModality | null {
  return MODALITY_OF[src] ?? null;
}

/** True when no curated list exists for this source at all, in any configuration. */
export function neverCurated(src: SourceName): boolean {
  return curatedModality(src) === null;
}

/**
 * Which of the chosen sources a curated search would run, and which it would skip.
 *
 * A modality set to "none" is OFF here rather than "unwindowed": an unwindowed modality is
 * uncurated by definition, which is the thing this mode exists to exclude.
 */
export function curatedPlan(
  sources: SourceName[],
  cseSets: Record<CseModality, string>
): { searched: SourceName[]; skipped: SourceName[] } {
  const searched: SourceName[] = [];
  const skipped: SourceName[] = [];
  for (const src of sources) {
    const m = curatedModality(src);
    (m !== null && (cseSets[m] ?? "none") !== "none" ? searched : skipped).push(src);
  }
  return { searched, skipped };
}

/**
 * The line that says what a curated search left out. Empty when nothing was skipped, so the
 * caller can drop it rather than print "not curated, not searched:" followed by nothing.
 *
 * The label function is passed in rather than imported: it lives with the rest of the card
 * vocabulary, and importing a value from there would tie this module to the bundler.
 */
export function notCuratedLine(skipped: SourceName[], labelOf: (s: SourceName) => string): string {
  return skipped.length === 0 ? "" : `not curated, not searched: ${skipped.map(labelOf).join(", ")}`;
}
