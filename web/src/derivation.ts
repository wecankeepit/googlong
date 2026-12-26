import type { DeriveResponse } from "./types";

/**
 * The lines that say what this input becomes.
 *
 * Three rules shape them. The **input as typed is always first**, because it always is — that is a
 * structural guarantee of the derivation and the display should make it visible rather than leave
 * a reader guessing which of several queries was theirs. **Identity is stated as a result**, since
 * the user's instruction is that an unchanged output is a legitimate one and "processed, nothing
 * to add" must not look like "not processed". And every line says the forms were **not searched**,
 * because a list of queries above a SERP otherwise reads as the list that produced it.
 */
export function derivationLines(d: DeriveResponse): string[] {
  const q = (s: string) => `“${s}”`;
  const lines: string[] = [];

  const extra = d.queries.slice(1);
  lines.push(
    extra.length === 0
      ? `${d.terms} term${d.terms === 1 ? "" : "s"} · searched as typed; processed, nothing to add`
      : `${d.terms} term${d.terms === 1 ? "" : "s"} · as typed, and also ${extra.map(q).join(" · ")}`
  );

  if (d.phrase) lines.push(`as an exact phrase: ${q(d.phrase)}`);

  // Said plainly, because a natural-language form displayed beside keyword ones implies a
  // retriever is waiting for it. None is: every source runs in explicit keyword mode.
  if (d.prompt && d.prompt !== d.input) lines.push(`as an information need: ${q(d.prompt)} — no source takes this yet`);

  // The mixed-script trigger is a fact about the query, so it is reported whether or not anyone
  // paid to act on it. Saying "mixes scripts" with the setting off is the whole point: the signal
  // that a query is unanswerable is free, and only the remedy costs anything.
  if (d.mixedScript) {
    lines.push(
      d.crossScript.length > 0
        ? `mixes scripts, also ${d.crossScript.map(q).join(" · ")}`
        : "mixes scripts · cross-script derivation off"
    );
  }
  return lines;
}

/**
 * Whether an input is worth showing a derivation for at all.
 *
 * Empty input has no forms. Everything else is processed — the length gate that used to sit here
 * decided what got derived, and the user retired it: every input is processed in both directions,
 * and sometimes the answer is that it was already right.
 */
export function shouldDerive(input: string): boolean {
  return input.trim().length > 0;
}

/**
 * What the derivation surface should say right now.
 *
 * Four causes produced one rendering — nothing — and that is the defect this whole week is about:
 * **absent for several reasons, indistinguishable.** The setting being off, the request being in
 * flight, the request having failed, and the request having been stranded all looked the same, so
 * a reader with `show derivation` on and no line had no way to tell whether the feature was
 * broken, slow, or simply had nothing to add.
 *
 * `"off"` renders nothing, and that is the one silence that is honest: the reader turned it off.
 */
export type DerivationState = "off" | "pending" | "failed" | "ready";

export function derivationState(opts: {
  enabled: boolean;
  input: string;
  derivation: DeriveResponse | null;
  failed: boolean;
}): DerivationState {
  if (!opts.enabled || !shouldDerive(opts.input)) return "off";
  if (opts.derivation) return "ready";
  return opts.failed ? "failed" : "pending";
}

/**
 * Whether a fetch should be started for this stamp.
 *
 * The stamp stops a re-render buying the same derivation twice. It stranded the surface instead:
 * starting a new search cleared `derivation` and left the stamp set, so **re-running a query the
 * session had already derived returned early and never fetched again** — the line was gone for
 * good, with `show derivation` still on and nothing on screen saying so.
 *
 * The rule: the stamp may only suppress a fetch while the RESULT of that fetch is still held. A
 * remembered request with nothing to show for it is not a reason to skip the request.
 */
export function shouldFetchDerivation(opts: {
  stamp: string;
  lastStamp: string | null;
  /** The derivation currently held for `lastStamp`, if any. */
  held: DeriveResponse | null;
  failed: boolean;
  /** A request for `lastStamp` is already running. */
  inFlight: boolean;
}): boolean {
  // A different question is always worth asking, even mid-flight: the answer coming back is for
  // a query the reader has moved on from.
  if (opts.stamp !== opts.lastStamp) return true;
  // Same question, already being asked. The stamp's original job, and the only one it does well.
  if (opts.inFlight) return false;
  // Same question, and we are holding the answer — or a failure the reader can already see. Only
  // the case where we remember asking and have nothing to show for it earns a retry.
  return opts.held === null && !opts.failed;
}
