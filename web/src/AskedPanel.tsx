import { askedRows, askedSummary, hasAsked, isPassthrough } from "./asked.ts";
import type { AskedInput } from "./asked.ts";

/**
 * What each source was actually asked, above the results it produced.
 *
 * **Not the derived query — the sends.** They are different strings and we know it: `tv` gets
 * GDELT's five-word trim, `marginalia` gets one OR-branch at a time with Porter stemming applied
 * inside the adapter, `video` gets three different strings across its three engines, and the
 * keyword gate and operator inheritance rewrite before any adapter sees anything. One canonical
 * query above a SERP built from five strings would be a label nobody checked, rendered in the
 * product rather than in a log — and worse than showing nothing, because a visible claim invites
 * trust.
 *
 * **Non-blocking by design.** The search is already running when this appears; nothing here waits
 * for a reader. The A11 picker exists for the case where the choice is worth a click, and the
 * reader accepted that click for ambiguity specifically — which makes one click the default
 * bargain everywhere else.
 *
 * v1 is display only. There is no edit affordance, and no re-run button, because a re-run with
 * nothing changed buys nothing and a re-run with something changed needs the editor this task
 * deliberately excludes.
 */
export function AskedPanel({ input, typed }: { input: AskedInput; typed: string }) {
  const rows = askedRows(input);
  if (!hasAsked(rows)) return null;

  const unrecorded = rows.filter((r) => r.state === "unrecorded");
  const asked = rows.filter((r) => r.state === "asked");

  // A search from before the field shipped. Saying "nothing was asked" over a page of real
  // results would be a confident false statement, so the panel says what is true instead.
  if (asked.length === 0 && unrecorded.length > 0) {
    return (
      <section className="asked" aria-label="what each source was asked">
        <p className="muted">
          what each source was asked was not recorded for this search — it ran before the record
          existed. Searching again will show it.
        </p>
      </section>
    );
  }

  // Every engine got exactly the words typed. Printing them back eleven times is noise, but the
  // panel still renders: a surface that vanishes is indistinguishable from one that failed.
  if (isPassthrough(rows, typed) && unrecorded.length === 0) {
    return (
      <section className="asked" aria-label="what each source was asked">
        <p className="muted">
          asked as typed — all {asked.length} source{asked.length === 1 ? "" : "s"} got “{typed}”,
          unchanged.
        </p>
      </section>
    );
  }

  return (
    <section className="asked" aria-label="what each source was asked">
      <p className="muted askedHead">asked:</p>
      <ul className="askedList">
        {rows.map((r) => (
          <li key={r.source} className="muted">
            <span className="askedSource">{r.label}</span>{" "}
            {r.state === "asked" && (
              <>
                <span className="askedQ">{askedSummary(r.engines)}</span>
                {/* Zero here means asked and answered with nothing, which is a result. The row
                    below it, with no question at all, is not the same fact and does not say this. */}
                {r.count === 0 && !r.failed && <span className="askedNil"> · nothing came back</span>}
                {r.failed && <span className="askedNil"> · then failed</span>}
              </>
            )}
            {r.state === "not-asked" && <span className="askedNil">— {r.reason}</span>}
            {r.state === "unrecorded" && <span className="askedNil">— not recorded</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
