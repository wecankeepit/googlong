import type { Visit } from "./App";
import type { DuoDecision, DuoLink } from "./duo";

export type AgenticView = Parameters<typeof AlsoFound>[0];

export function AlsoFound({
  panel,
  synthesis,
  unattributed,
  seats,
  decision,
  cost,
}: {
  panel: DuoLink[];
  synthesis: DuoLink[];
  /** How many addresses in the synthesis appeared in no panel reply, this run. */
  unattributed: number;
  /**
   * v2: "1 of 2 seats answered", when that is not all of them. `null` when every seat answered and
   * `null` on a v1 document, which does not report seats at all — an absent line, never a zero.
   */
  seats: string | null;
  /**
   * **The whole decision, not its parts.** `pending` and `note` used to arrive as two props, and the
   * caller computed `pending` itself from the document status while the note came from
   * `nextDuoAction` — two readings of one state, which diverged and left the rail saying "still
   * looking" for ever past the polling ceiling. Taking the object means there is nothing here to
   * re-derive and no second opinion to hold.
   */
  decision: DuoDecision;
  /** §7's line. Never a dollar column, and never `$0`. */
  cost: string | null;
}) {
  const { pending, note } = decision;
  // **The note wins over the default wording, in both states.** While pending it replaces "still
  // looking" when there is something more accurate to say — a document nobody has claimed is not
  // being looked at by anyone — and when the run is over it is the only thing shown.
  // **The approvals render in both states, and that was a bug for one of them.** They were inside
  // the `pending` branch only, which was right while the approval case was a `deferred` document —
  // and wrong the moment §4.1 said a paused member reaches a two-member panel as `failed`, which is
  // not pending. The link is the whole point of the line; showing the line without it is worse than
  // showing neither.
  const approvals = decision.approvals.length > 0 && (
    <ul className="approvals">
      {decision.approvals.map((a) => (
        <li key={a.taskUrl}>
          {a.member}
          {" — "}
          {/* The scheme is checked server-side and again here: this address came from a document
              this app did not write, and it is rendered as something the reader clicks. */}
          {/^https?:\/\//i.test(a.taskUrl) ? (
            <a href={a.taskUrl} target="_blank" rel="noreferrer">
              open the task
            </a>
          ) : (
            <span className="muted">no task page</span>
          )}
        </li>
      ))}
    </ul>
  );
  // **The link list is built once and rendered from both branches.** It used to live only in the
  // terminal return, which was correct while links could only arrive on a finished document — and
  // became wrong the moment cg decided links populate on a `deferred` document we are still polling
  // (a member that answered before another member deferred, 0 → 8 links mid-run). The `pending`
  // branch returned before reaching it, so those eight would have rendered as "the panel is still
  // looking…" over nothing. Same shape as the `note` short-circuit, and found the same way: by
  // asking what a new document shape would do to a branch that was right for every old one.
  const hasLinks = panel.length > 0 || synthesis.length > 0;
  /**
   * The heading, which is a claim and is therefore two different sentences.
   *
   * **"AI also found" over a mid-run list reads as a result**, above a line that has just said the
   * panel is still looking. A reader who takes it as the answer and leaves has taken a partial set
   * as the panel's verdict — the same defect as the failure lines this rail carried until today, in
   * a heading instead of a sentence.
   *
   * **"not final" claims only that, deliberately.** It does not say the list will grow, shrink, or
   * be kept: we do not know which, the contract does not say (§5 describes the shape of `links[]`
   * and nothing about how it evolves between polls), and the word that would be wrong is whichever
   * one we guessed. A reader is owed the fact that this is not the answer yet, and owed nothing
   * about which direction it moves. `test/duo.test.mjs` forbids the direction words.
   */
  const found = hasLinks && (
    <>
      <h2 className="railTitle">{pending ? "AI also found — not final" : "AI also found"}</h2>
      {panel.length > 0 && <FoundList links={panel} />}
      {synthesis.length > 0 && (
        <section className="synthOnly">
          <h3 className="railSub">synthesizer recalled, unverified</h3>
          <p className="muted railNote">
            These addresses appear only in the panel's final summary — no member's own reply carried
            them. A model recalls a URL as easily as it writes one.
          </p>
          <FoundList links={synthesis} />
        </section>
      )}
      {unattributed > 0 && (
        <p className="muted railNote">
          {unattributed} address{unattributed === 1 ? "" : "es"} in the summary appeared in no
          panel reply.
        </p>
      )}
    </>
  );
  if (pending) {
    // Links while polling, under the lead line rather than instead of it. `seats` is deliberately
    // not shown here: "1 of 2 seats answered" is a statement about a finished run, and the run is
    // not finished.
    return (
      <>
        <p className="muted">{note || "the panel is still looking…"}</p>
        {found}
        {approvals}
      </>
    );
  }
  if (note && !hasLinks) {
    return (
      <>
        <p className="muted railNote">{note}</p>
        {approvals}
      </>
    );
  }
  if (!hasLinks) return null;
  return (
    <>
      {/* Above the links, because it qualifies all of them: a short list from one seat is a
          different thing from a short list from two.

          The note wins over `seats` when both exist: on a failed document carrying links the note
          already says how many seats answered AND that nothing reviewed them, which is the stronger
          statement and the one the reader needs first. Two lines saying overlapping things is how
          they drift apart. */}
      {note || seats ? <p className="muted railNote">{note || seats}</p> : null}
      {found}
      {cost ? <p className="muted railNote">{cost}</p> : null}
      {/* **Approvals render here too, on every non-pending path.** They were only in the
          note-only branch, which was every terminal path until a `failed` document could carry
          links. Falling through to this return with a seat still waiting on a person would drop the
          one control the reader can actually act on — under a list of addresses that looks like a
          finished answer. */}
      {approvals}
    </>
  );
}

/**
 * One entry: the label, what the page is, and whether more than one seat found it.
 *
 * **The seat name lives in the anchor's `title`, on the user's decision: the seat is meta and the
 * substance is not.** Still a display string, still never matched.
 *
 * `note` is one short line on what the page is and why it matters. **No note means no second line** —
 * never the domain, never the URL, never a seat name standing in for one. A rail that fills the gap
 * with something it already showed is a rail that looks informative and is not. Its height is clamped
 * to two lines in CSS rather than trusted from the prompt: the dispatch template asks for ≤100
 * characters, an instruction is a request, and a guard is a property we hold.
 *
 * **"found independently" is substance, which is why it is visible when the seat name is not.** Two
 * members citing one address in their own replies is the strongest corroboration this pipeline
 * produces — §5 says a single citation is not evidence the page even exists, so two of them
 * agreeing is the only thing on the rail that is more than one model's say-so. The *fact* is on the
 * page; *which* seats stays on hover, where seat identity belongs. It renders only above one citer,
 * so a duo's ordinary entry is unchanged.
 */
function FoundList({ links }: { links: DuoLink[] }) {
  return (
    <ol className="found">
      {links.map((l) => (
        <li key={l.url}>
          <a
            href={l.url}
            target="_blank"
            rel="noreferrer"
            title={l.citers.map((c) => c.member).join(", ") || undefined}
          >
            {l.text || l.url}
          </a>
          {l.citers.length > 1 ? (
            <span className="corroborated" title={`cited by ${l.citers.map((c) => c.member).join(" and ")}`}>
              {" · found independently"}
            </span>
          ) : null}
          {l.attribution === "panel-prose" ? (
            <span className="muted proseMark" title="a member wrote this address in prose rather than as a link">
              {" · cited in prose"}
            </span>
          ) : null}
          {l.note ? <p className="muted foundNote">{l.note}</p> : null}
        </li>
      ))}
    </ol>
  );
}

export function History({
  visits,
  current,
  onPick,
  onClear,
}: {
  visits: Visit[];
  current: string;
  onPick: (v: Visit) => void;
  onClear: () => void;
}) {
  if (visits.length === 0) return null;
  return (
    <>
      <nav className="railNav">
        <button type="button" className="ghost" onClick={onClear}>
          clear history ({visits.length})
        </button>
      </nav>
      <h2 className="railTitle">earlier searches</h2>
      <ol className="visits">
        {visits.map((v) => (
          <li key={v.q}>
            <button
              type="button"
              className={`visit${v.q === current ? " on" : ""}`}
              aria-current={v.q === current ? "true" : undefined}
              onClick={() => onPick(v)}
              title={v.at ? new Date(v.at).toLocaleString() : undefined}
            >
              {v.q}
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}
