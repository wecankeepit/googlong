
/** A run is about five minutes and the runner works serially, so half a minute is not impatient. */
export const DUO_POLL_MS = 30_000;
/** After this, stop asking. A document still moving at thirty minutes is a person's problem. */
export const DUO_MAX_MS = 30 * 60_000;
/**
 * How long a document may sit `queued` before the rail stops implying someone is working on it.
 *
 * Measured from when this page started watching, not from the document's `createdAt` — the client
 * is not sent one. For a fresh search the two are the same moment; for a reload of an old search the
 * clock restarts, so a long-stale document says "still looking" for two minutes before it says
 * anything better. That is the cheap reading and it is named here rather than left to look exact.
 */
export const DUO_QUEUED_WARN_MS = 2 * 60_000;

export interface DuoLink {
  url: string;
  /** §5: the anchor's rendered **text**. Never call it a title — see `AlsoFound`. */
  text: string;
  /**
   * **Every member whose own reply carried this address.** v1/v2 send one object or `null`, v3 sends
   * a list; `duoStatus` normalizes all three to this. Empty on a `synthesis-only` entry.
   *
   * Plural because the count is the point: two seats citing one address independently is the
   * strongest corroboration a panel produces, and it is what the single-object shape threw away.
   */
  citers: { member: string; phase: string }[];
  attribution: "panel" | "synthesis-only" | "panel-prose";
  /**
   * One short line on what the page is and why it matters — dispatch template `url-surfacing/2`.
   *
   * **Absent until cg ships that template.** Absent is not empty: no note means no second line, and
   * never a domain or a seat name standing in for one. The template asks for ≤100 characters, which
   * is a request; the clamp in `.foundNote` is the property we hold.
   */
  note?: string | null;
}

/** One distinct synthesis address and the members whose replies carried it. `linkAudit.attributed`. */
export interface DuoAttribution {
  url: string;
  members: string[];
}

/**
 * Outcomes that mean a seat did not answer **and** that we recognise well enough to say so.
 *
 * **Anything not in here and not `answered` is UNKNOWN, and unknown is never `failed`.** That is
 * this document's own lesson landing in our code: cg's record-builder rendered both seats as
 * `failed` because the run threw, and served absence of knowledge as a finding — one of those seats
 * had answered, with eight addresses persisted. A closed union on the consumer makes the same
 * mistake the same way: a value added upstream arrives as "not answered", is reported as stuck, and
 * a reader is told a seat broke when nobody knows what it did.
 */
const STUCK_OUTCOMES = new Set(["failed", "awaiting-approval", "deferred", "not-reached"]);

/** A seat we can say did not answer. Unknown outcomes are excluded on purpose — see above. */
export function isStuck(outcome: string): boolean {
  return STUCK_OUTCOMES.has(outcome);
}

/** v2: one panel member and how it ended. `answered` is the only outcome that produced a reply. */
export interface DuoMember {
  member: string;
  /**
   * **Deliberately open.** The named values are what the contract lists today, `not-reached` added
   * 2026-09-18; the `(string & {})` arm is what keeps a value we have not met from being narrowed
   * into one we have. Consumers must go through `isStuck`, never compare to a literal set.
   */
  outcome: "answered" | "failed" | "awaiting-approval" | "deferred" | "not-reached" | (string & {});
  /** §2.5: why, for anything but `answered`, verbatim from the member. Not read; typed correctly. */
  detail?: string | null;
  /** §2.5: the vendor-side handle. On a duo this is where an approval link comes from — see below. */
  taskUrl?: string | null;
}

/** v2/§3: a member paused on something a person must clear, and the handle to clear it. */
export interface DuoDeferredMember {
  member: string;
  taskUrl: string;
}

export interface DuoState {
  /** The response's own version. v1 and v2 render through the same code. */
  schemaVersion: number;
  /** v2's seats. Empty on v1 — "this version does not say", never "no seats". */
  members: DuoMember[];
  /** v2: a person must act before this can work. */
  needsHuman: boolean;
  /** v2/§3: paused members and their task handles. Empty unless the runner sent some. */
  deferredMembers: DuoDeferredMember[];
  status: string;
  links: DuoLink[];
  unattributed: number;
  attributed: DuoAttribution[];
  costKind: string;
  costClass: string;
  template: string | null;
  errorCode: string | null;
  retryable: boolean;
  resumable: boolean;
}

export type DuoAction = "poll" | "stop" | "retry";

/**
 * What to say over links that came back from a run that then failed.
 *
 * Derived from `members[]` and never from `errorMessage`: §2.3 says that field is "Human-readable.
 * **Never parsed by googlong**", and a regex over someone's prose is exactly the coupling that
 * sentence forbids.
 *
 * With no `members[]` the line **names no seat**. A v1 document, or a record-builder that fell over
 * before it wrote them, tells us nothing about who answered — and "one seat answered" would be a
 * sentence we invented about a document that did not say so.
 */
export function unreviewedNote(members: DuoMember[]): string {
  if (members.length === 0) return "these came back before the panel stopped; not reviewed";
  const answered = members.filter((m) => m.outcome === "answered").length;
  if (answered === 1 && members.length === 2) return "one seat answered; not reviewed by the other";
  return `${answered} of ${members.length} seat${members.length === 1 ? "" : "s"} answered; not reviewed`;
}

export interface DuoDecision {
  action: DuoAction;
  /** Shown to the reader. Empty means the rail's own default for `pending`, or nothing at all. */
  note: string;
  /**
   * **Whether the panel is still working, decided here rather than beside the rail.**
   *
   * It was computed at the call site from the status alone — `absent|queued|claimed|running` — while
   * the note came from this function, so the two could disagree and did: at the thirty-minute
   * ceiling this returned `stop` with an empty note, polling ended, the last state stayed `queued`,
   * and the rail went on saying *"the panel is still looking…"* for ever. A false in-progress signal
   * that nothing could correct, because the thing that knew the run was over was not the thing that
   * drew the line. One function now owns both, so they cannot drift apart again.
   */
  pending: boolean;
  /**
   * Tasks the reader can unblock themselves, each with the page to do it on.
   *
   * Carried as data rather than folded into `note` because the rail renders these as **links** and
   * `note` is text. Empty everywhere except a deferral that is waiting on this particular person.
   */
  approvals: DuoDeferredMember[];
}

export function nextDuoAction(
  state: DuoState | null,
  opts: {
    elapsedMs: number;
    retriedThisView: boolean;
    /**
     * The search was served whole from the cache — and therefore **no duo request was written for
     * it**. `cached: true` is returned on exactly one path in the search callable: a full hit with no
     * stale sources, which returns before the duo write is reached. A partial refresh falls through
     * to the full search, writes the request, and reports `cached: false`. So this is not a proxy
     * for "no document"; it is the condition under which none was created.
     *
     * Required rather than optional so the compiler catches a call site that forgets it. A default
     * would silently restore the behaviour this exists to correct.
     */
    cached: boolean;
  }
): DuoDecision {
  // **The panel was never asked, and saying it waited is false.** A cached search writes no duo
  // request, so a search made before the duo existed — or any revisit that hits the cache — has no
  // document at all. Left to the branches below, `absent` means "not written yet" and the client
  // polls for thirty minutes before reporting *"no panel answer after 30 minutes"*: a sentence that
  // describes a panel asked and silent, when none was asked.
  //
  // **Before the ceiling**, or a cached search still waits out the half hour to be told the wrong
  // thing. **On `state.status === "absent"`, never on `state === null`** — absent is the server
  // saying there is no document; null is only "we have not asked yet", and stopping on it would kill
  // every cached search that *does* have one. So this costs exactly one `duoStatus` call.
  if (opts.cached && state?.status === "absent") {
    return { action: "stop", note: "the panel was not asked for this search", pending: false, approvals: [] };
  }
  // The bound is checked first so no status can outrank it — a document that keeps saying `running`
  // is exactly the case a ceiling is for. **And it is no longer pending**: the run may well still be
  // happening on the runner's side, but this page has stopped asking, and a spinner that nothing
  // will ever clear is a claim about our own behaviour that is false.
  if (opts.elapsedMs >= DUO_MAX_MS) {
    return { action: "stop", note: "no panel answer after 30 minutes", pending: false, approvals: [] };
  }
  // **`off` is the kill switch, and it is not `absent`.** Absent means the document has not been
  // written yet and asking again is right; off means it never will be, and a client that treated
  // them alike would poll a callable that can only say no, every thirty seconds for thirty minutes,
  // once per search. Stopping here is what makes "no write and no poll" true of the loop rather than
  // only of the write.
  if (state?.status === "off") return { action: "stop", note: "", pending: false, approvals: [] };
  // Absent is not an error: the search that writes the request commits after the results stream, and
  // an abandoned search never writes one at all. Keep asking until the ceiling.
  if (!state || state.status === "absent") return { action: "poll", note: "", pending: true, approvals: [] };

  switch (state.status) {
    case "queued":
      // Written, and nobody has claimed it. For the first couple of minutes that is just the queue
      // working; past that the runner is down or busy, and "still looking" names the wrong actor —
      // nothing is looking. Still polling, because the runner coming back fixes it with no help.
      return opts.elapsedMs >= DUO_QUEUED_WARN_MS
        ? { action: "poll", note: "waiting for the panel runner", pending: true, approvals: [] }
        : { action: "poll", note: "", pending: true, approvals: [] };
    case "claimed":
    case "running":
      return { action: "poll", note: "", pending: true, approvals: [] };
    case "done":
      // **`needsHuman` is deliberately not read here, and the reason is about our panel rather than
      // about the field.** §2.2 emits it on a labelled partial `done` too — a run that succeeded
      // while one member waits on a person — so a three-member panel could be `done`, useful, and
      // still have something a reader could act on. googlong runs a **duo**, and §2.5 puts
      // fewer-than-two-answered at `failed`: a partial `done` needs a third seat to exist, so the
      // branch would be unreachable code written against a panel we do not have.
      //
      // Left as a comment rather than a test on purpose. A test would assert that a state nobody
      // can produce renders nothing, which is a claim about the panel's size wearing the costume of
      // a claim about the code — and it would pass just as well if the branch were wrong. If the
      // panel ever grows, this is the paragraph that says what to add.
      return { action: "stop", note: "", pending: false, approvals: [] };
    case "deferred":
      // **A deferral the reader can clear themselves.** v2 records a member paused on a tool-approval
      // prompt as `deferred` + `resumable` + `needsHuman`, with its task page in `deferredMembers`.
      // Approving it in Cowork lets the runner harvest the finished reply, so this keeps polling —
      // the work is not lost, it is waiting on a click that only the account holder can make.
      //
      // Without `needsHuman` this is the ordinary resumable deferral and stays silent: §3 says the
      // runner harvests it unaided, and a line telling the reader to act would be asking for
      // something that is not needed.
      if (state.resumable && state.needsHuman) {
        return {
          action: "poll",
          note: "a seat is waiting for your approval",
          pending: true,
          approvals: state.deferredMembers,
        };
      }
      return state.resumable
        ? { action: "poll", note: "", pending: true, approvals: [] }
        : {
            action: "stop",
            // **This sentence takes no side on whether the panel was ever asked, and that is the
            // whole requirement.** It used to say the panel "was dispatched but left no address to
            // come back to" — asserting a dispatch nobody observed, on a document whose own
            // `errorMessage` says the state says nothing about whether the prompt was sent. Two live
            // documents contradicting each other, with ours the one claiming knowledge.
            //
            // Not hypothetical: cg hold a capture of a job that recorded nothing seen on either
            // seat, produced zero responses, and had in fact created a conversation holding a
            // complete 3,052-character answer citing 19 addresses — recovered later at zero spend.
            // "Dispatched" would have been wrong in one direction and "never ran" in the other.
            //
            // What is true is only our side of it: there is no handle, so there is nothing to come
            // back to, and what happened is not known. `test/duo.test.mjs` forbids the words rather
            // than trusting this phrasing.
            // "waiting on a human" is kept: with no handle the runner will not proceed, so a person
            // is the only avenue — that is true and asserts nothing about a dispatch. What follows
            // it is the part that changed.
            note: "waiting on a human: nothing to come back to, and what happened is not known",
            pending: false,
            approvals: [],
          };
    case "failed":
      // **`needsHuman` is checked before any code**, because it is the one thing the reader can act
      // on and v2 states it directly. The seat names come from `members[]`, never from
      // `errorMessage`: §2.3 says that field is "Human-readable. **Never parsed by googlong**", and a
      // regex over someone's prose is exactly the coupling that sentence exists to forbid.
      if (state.needsHuman) {
        // **A paused member reaches a DUO as `failed`, not `deferred`** — §4.1, which corrected
        // itself on 2026-09-16 after saying the opposite. The `deferred` approval branch below is
        // for panels of three or more, where quorum survives; the panel googlong runs never takes
        // it. So the handle is offered here, from §2.5's `members[]`, which is also the only
        // structured source: §4.1 puts the task URL in `errorMessage` too, and §2.3 forbids
        // parsing that.
        const approvals = state.deferredMembers;
        // `isStuck`, not `!== "answered"`: an outcome we have never met is unknown, and naming its
        // seat as needing attention is a claim about something we were not told.
        const stuck = state.members.filter((m) => isStuck(m.outcome)).map((m) => m.member);
        const which = stuck.length > 0 ? `: ${stuck.join(", ")}` : "";
        const code = state.errorCode ? ` (${state.errorCode})` : "";
        const waiting = state.errorCode === "member-awaiting-approval";
        return {
          action: "stop",
          note: waiting ? `a seat is waiting for your approval${which}` : `a seat needs attention${which}${code}`,
          pending: false,
          approvals,
        };
      }
      if (state.errorCode === "seat-login-expired") {
        return { action: "stop", note: "a seat needs signing in again", pending: false, approvals: [] };
      }
      if (state.retryable && !opts.retriedThisView) return { action: "retry", note: "", pending: true, approvals: [] };
      // **A failed document may carry the surviving seat's links** — never reviewed, never
      // synthesised, but paid for and real. From 2026-09-18 cg serves them rather than discarding
      // the answer because the run threw. The plain line below is about there being nothing here,
      // which is false the moment there are eight addresses under it — so this line is about what is
      // missing, the review, rather than about the panel having produced nothing.
      if (state.links.length > 0) {
        return { action: "stop", note: unreviewedNote(state.members), pending: false, approvals: [] };
      }
      // **"the panel could not run" claimed a non-run on the strength of zero responses.** Same
      // defect as the deferral line one branch below, and the same counter-example on file: a job
      // that produced zero responses had in fact created a conversation holding a complete
      // 3,052-character answer citing 19 addresses. `respond-failed` — the code this branch now
      // serves for a total loss — is defined as *every member failed to respond*, which is not
      // *did not run*.
      //
      // What is true is only what we hold: nothing came back here, and what happened is not known.
      // `seat-login-expired` above keeps its own line because that one IS known.
      return {
        action: "stop",
        note: state.retryable ? "" : "nothing came back, and what happened is not known",
        pending: false,
        approvals: [],
      };
    default:
      // A status outside §2.2's set. Stop rather than poll for ever against a value we do not know.
      return { action: "stop", note: "", pending: false, approvals: [] };
  }
}

/**
 * **How many seats actually answered, when that is not all of them.**
 *
 * A v2 `done` response may carry fewer than two `answered` members — the panel ran, one seat fell
 * over, and the links are whatever the other one produced. That is a real answer and the rail serves
 * it as usual; the line exists so a thin rail is not read as a thin internet.
 *
 * `null` when every member answered, and `null` on a v1 document, where `members` is empty. Empty is
 * **"this version does not say"**, not "no seats answered" — rendering "0 of 0 seats answered"
 * against every v1 document would be a confident statement about something we were never told.
 */
export function seatLine(members: DuoMember[]): string | null {
  const answered = members.filter((m) => m.outcome === "answered").length;
  // Covers the v1 case too: with no members this is 0 === 0. An explicit empty-check above read as
  // load-bearing and was not — no test could distinguish it, which is how dead guards survive.
  if (answered === members.length) return null;
  return `${answered} of ${members.length} seat${members.length === 1 ? "" : "s"} answered`;
}

export function mergeProseCitations(links: DuoLink[], attributed: DuoAttribution[]): DuoLink[] {
  const seen = new Set(links.map((l) => normalizeUrl(l.url)));
  const merged = [...links];
  for (const a of attributed) {
    const n = normalizeUrl(a.url);
    if (seen.has(n)) continue;
    seen.add(n);
    merged.push({
      url: a.url,
      // The audit carries no anchor text, because there was no anchor. The address is the honest
      // label: inventing one would be the `text`-is-not-a-title problem in reverse.
      text: a.url,
      // **Every member, not the first.** `linkAudit.attributed[].members` lists all of them, and
      // taking `[0]` here discarded the same corroboration §5 warns the wire drops. `phase` is empty
      // because the audit records none.
      citers: a.members.map((member) => ({ member, phase: "" })),
      attribution: "panel-prose",
    });
  }
  return merged;
}

export function groupLinks(links: DuoLink[]): { panel: DuoLink[]; synthesis: DuoLink[] } {
  return {
    // `panel-prose` is a panel citation: a member wrote the address, just not as a link. The one
    // distinction §5 draws is produced-by-a-member versus produced-only-by-the-synthesizer, and
    // prose falls on the member's side of it. Whether it was an anchor is a fact about the reader
    // that scraped the page, not about who vouched for the address.
    panel: links.filter((l) => l.attribution === "panel" || l.attribution === "panel-prose"),
    synthesis: links.filter((l) => l.attribution === "synthesis-only"),
  };
}

/**
 * The same normalization the server uses for merge keys, restated here because the web bundle has
 * none and the two must agree.
 *
 * **Stripping `utm_` matters more here than anywhere else.** §5 keeps the address *exactly as the
 * page carried it, tracking query included* — and every synthesis-only link in the captured document
 * ends `?utm_source=chatgpt.com`. Comparing raw strings would mean a duo link that is literally the
 * same page as a search hit never matches it, and the overlap — which is the interesting signal —
 * would read as zero on the links most worth checking.
 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.protocol = "https:";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(k) || k.toLowerCase() === "fbclid") u.searchParams.delete(k);
    }
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    return u.toString();
  } catch {
    return raw.trim().toLowerCase();
  }
}

export function splitAgainstHits(
  links: DuoLink[],
  hitUrls: string[]
): { rail: DuoLink[]; alsoFound: Set<string> } {
  const hits = new Map(hitUrls.map((u) => [normalizeUrl(u), u]));
  const rail: DuoLink[] = [];
  const alsoFound = new Set<string>();
  /** normalized address → where it sits in `rail`, so a duplicate can upgrade what is already there. */
  const at = new Map<string, number>();
  for (const l of links) {
    const n = normalizeUrl(l.url);
    const hit = hits.get(n);
    if (hit !== undefined) {
      // Keyed by the HIT's url, because that is the string the card is rendered from.
      alsoFound.add(hit);
      continue;
    }
    // The duo returns one entry per citing member, so the same address arrives twice when both
    // members cited it — 61 links over 58 distinct addresses in the captured run.
    const already = at.get(n);
    if (already !== undefined) {
      // **An anchor outranks prose for the same address, whichever arrived first.** v2 emits both:
      // 13 of the first v2 run's 43 links were a `panel-prose` entry for an address a member had
      // also linked properly. Keeping whichever came first made the claim shown — and the label,
      // since a prose entry has no anchor text and falls back to the raw URL — a fact about array
      // order. It is now a fact about the evidence.
      // **The citers are unioned, not discarded.** This is the loss §5 names and we were also
      // paying: two seats citing one address collapsed to whichever came first, and that they had
      // found it *independently* — the strongest signal a panel gives — went with the entry that
      // lost. `citers[]` makes it representable, so the survivor keeps both.
      const kept = rail[already];
      // An anchor still outranks prose for which entry's url, text and attribution survive; the
      // citers are a union either way, so the two rules do not interact.
      const winner = kept.attribution === "panel-prose" && l.attribution === "panel" ? l : kept;
      const citers = [...kept.citers];
      for (const c of l.citers) if (!citers.some((x) => x.member === c.member)) citers.push(c);
      rail[already] = { ...winner, citers };
      continue;
    }
    at.set(n, rail.length);
    rail.push(l);
  }
  return { rail, alsoFound };
}

/**
 * §7: there is no dollar figure and `0` is the wrong answer.
 *
 * Both members are subscription seats on the user's own accounts. No money moves per run and no
 * vendor surface reports an amount, so the two available wrong answers are **`0`**, which reads as
 * free when the run consumes a finite allowance shared with the user's own interactive use, and an
 * estimate, which invents precision from a rate table that does not apply.
 *
 * `figure.kind` decides. `"money"` is what a metered member would set, and it is handled here rather
 * than left to a later edit so that the `"none"` branch cannot quietly become the only branch.
 */
export function costLine(costKind: string, costClass: string, runs: number): string {
  const n = `${runs} run${runs === 1 ? "" : "s"}`;
  if (costKind === "none") return `subscription, unmetered — ${n}`;
  if (costKind === "money") return `${costClass}, metered — ${n}`;
  return `cost not reported — ${n}`;
}
