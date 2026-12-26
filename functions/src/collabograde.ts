import { createHash } from "node:crypto";

export const DUO_SCHEMA_VERSION = 3;

/**
 * Versions of the **response** we know how to read. v2 adds `members[]`, `needsHuman` and two error
 * codes; v3 adds `links[].note` and turns `citedBy` into an array. Everything an older version
 * carried, a newer one still carries, so all three are read by the same code and the version never
 * reaches the client as a branch.
 */
export const DUO_SUPPORTED_VERSIONS = [1, 2, 3];

export const DUO_KEY_VERSION = 1;

/**
 * What `duoStatus` answers when the switch is off, **before it reads anything**.
 *
 * `off` is deliberately not `absent`. Absent means the document has not been written yet and the
 * client should keep asking; off means it never will be, and `nextDuoAction` stops on it. Collapsing
 * the two would have every open page polling a callable that can only ever say no, for thirty
 * minutes, once per search.
 */
export const DUO_OFF = { status: "off" } as const;

export const DUO_COLLECTION = "collabograde/v1/requests";

/**
 * **One duo per distinct (query, language), and the query is the one the panel is actually asked.**
 *
 * NOT the search's cache key, which was the first proposal and does not work. That key is
 * `sha1(CACHE_VERSION, setStamp, JSON.stringify(params))` and `asTyped` is deliberately **outside**
 * `params` — `SearchRequest` says so in as many words: *"two different questions that derive to the
 * same query share one entry, which is the point."* For the search that is right; the derived query
 * is what was run. For the duo it is wrong, because the duo is sent the **natural-language input**
 * (`useDerived: false`), so two different questions that derive to one query would share one duo
 * document and the second would silently read back an answer to the first's sentence. The create-only
 * write makes that permanent rather than merely wrong once.
 *
 * So this keys on what is actually dispatched. It also implements the spend rule as stated — at
 * most one run per distinct (query, language) — more exactly than the cache key could, since the
 * cache key also splits on source sets, cse windows and `numResults`, none of which the duo sees.
 *
 * Byte-verbatim, like §2.1's `query`: no trim, no case folding. Two inputs differing by a trailing
 * newline are two questions here, which is the conservative direction — it spends an extra run
 * rather than answering the wrong sentence.
 */
export function duoDocId(query: string, language: string): string {
  return createHash("sha1")
    .update(`${DUO_KEY_VERSION}\n${language}\n${normalizeWs(query)}`, "utf8")
    .digest("hex");
}

/**
 * Whitespace for the purpose of *identity* only. The dispatched `query` stays byte-verbatim.
 *
 * **Measured, not anticipated.** The first duo document's query carries **U+202F**, a narrow
 * no-break space, between "Paul" and "Gauthier" — pasted rather than typed, and indistinguishable on
 * screen from the U+0020 anyone would type. Under a byte-verbatim key those are two questions and
 * two runs: five minutes of two subscription seats, spent on a difference nobody can see. It was
 * found because a test retyped that query by hand and the hashes disagreed.
 *
 * `\s` with the `u` flag covers U+202F, U+00A0 and the rest of the Unicode spaces, so every run of
 * them collapses to one ASCII space and the ends are trimmed. Two forms of one question therefore
 * share a document while the panel still receives exactly what the reader wrote — §2.1's byte-verbatim
 * rule is about the string we *send*, and this is about the string we *count*.
 *
 * `DUO_KEY_VERSION` stays 1: no id built from a plain-spaced query moves, so nothing already
 * answered is orphaned. The one document whose query holds the narrow space does move, and that
 * question would be asked once more if it is searched again. Accepted deliberately.
 */
export function normalizeWs(query: string): string {
  return query.replace(/\s+/gu, " ").trim();
}

export interface DuoRequestDoc {
  schemaVersion: number;
  query: string;
  language: string;
  derivedQuery: string | null;
  useDerived: boolean;
  createdAt: number;
  status: "queued";
}

/**
 * §2.1, and every field of it. `status: "queued"` is the only value googlong ever writes — the
 * runner owns `claimed`, `running`, `done`, `failed` and `deferred`.
 *
 * `query` is byte-verbatim: **no trim**. §2.1 says so twice and §2.x says it again for the string
 * that goes inside the wrapper, because the wrapped prompt is what the panel receives and a trimmed
 * query is a different question from the one the reader asked. Note that this is the opposite of
 * what `normalize()` does to the search query one function away, which is why it is stated here
 * rather than left to look like an oversight.
 *
 * `useDerived` is false by the user's decision: the natural-language input goes to the duo. The
 * derived query is recorded anyway, so which string was dispatched is a fact in the record rather
 * than an inference from a flag.
 */
export function duoRequest(opts: {
  query: string;
  language: string;
  derivedQuery: string | null;
  now: number;
}): DuoRequestDoc {
  return {
    schemaVersion: DUO_SCHEMA_VERSION,
    query: opts.query,
    language: opts.language,
    derivedQuery: opts.derivedQuery || null,
    useDerived: false,
    createdAt: opts.now,
    status: "queued",
  };
}

/** §4's closed set, plus the two v2 adds, plus the catch-all this repo must survive meeting. */
export const DUO_ERROR_CODES = [
  "refused-unknown-harness",
  "refused-spend-gate",
  "refused-seat-busy",
  "seat-login-expired",
  "respond-failed",
  "worker-crashed",
  "internal",
  // v2. Both name a condition a person fixes, which is why they are in `NEEDS_HUMAN_CODES` below.
  "member-awaiting-approval",
  "seat-needs-attention",
] as const;

/**
 * Codes that describe something only a person can clear.
 *
 * v2 carries `needsHuman` as a flag and that is the authority when it is there. These are the
 * fallback for a document that omits it: both codes say in their own names that a seat is waiting
 * on somebody, and reading them as an anonymous "the panel could not run" would lose the one thing
 * the reader could act on. `seat-login-expired` is §4's original member of this set.
 */
export const NEEDS_HUMAN_CODES = [
  "seat-login-expired",
  "member-awaiting-approval",
  "seat-needs-attention",
];

/**
 * **Whether a failure may be resubmitted — computed here, because the runner writes no such field.**
 *
 * The request for this work asked googlong to read `retryable` off the document. **There is no
 * `retryable` field anywhere in the contract**: §4 is a table of codes with the retry decision in
 * its prose, and the captured document carries no such key. Reading one would have produced
 * `undefined` on every document, which is `false` at the call site — a retry that never fires, no
 * error, nothing to notice. That is the shape this repo keeps getting caught by: a field named for
 * your question that is always empty.
 *
 * So the decision is derived from the code, and the default is **not** retryable: an unrecognised
 * code is a contract we do not understand, and spending a second run to find out is the wrong way
 * to learn. `refused-seat-busy` is the one §4 marks retryable in so many words. `worker-crashed` is
 * the other — the job process died, which says nothing about the request — and it is listed
 * separately here rather than lumped in, because it is a judgement this file is making and not a
 * quote from §4.
 */
export function retryableFor(errorCode: string | null | undefined): boolean {
  return errorCode === "refused-seat-busy" || errorCode === "worker-crashed";
}

/**
 * Whether a person has to do something before this can work.
 *
 * v2's `needsHuman` flag wins when the document carries one — including an explicit `false`, which
 * must be able to override a code we would otherwise treat as human-fixable. Otherwise the code
 * decides, the same arrangement `isRetryable` uses and for the same reason: correct before and after
 * cg ships, so neither side has to land first.
 */
export function needsHuman(
  errorCode: string | null | undefined,
  flag?: boolean | null
): boolean {
  if (typeof flag === "boolean") return flag;
  return NEEDS_HUMAN_CODES.includes(errorCode ?? "");
}

export interface DuoLink {
  url: string;
  /** §5: the anchor's rendered text. **A label, not a title** — named `text` on purpose. */
  text: string;
  /** `null` for a `synthesis-only` link: nothing cited it. Measured in the captured document. */
  /**
   * **Every member whose own reply carried this address**, normalized from both wire shapes.
   *
   * v1 and v2 send `citedBy` as one object or `null`; **v3 sends `citedBy[]`, a list**. One list
   * here reads all three, and the plural is not cosmetic: when two seats cite one address, that they
   * found it *independently* is the strongest corroboration a panel produces, and §5's own warning
   * says the single-object shape dropped it — only the first citer survived de-duplication. So the
   * list is the representation and the object is a case of it.
   *
   * Empty on a `synthesis-only` entry, which is the same fact `citedBy: null` carried.
   */
  citers: { member: string; phase: string }[];
  attribution: "panel" | "synthesis-only" | "panel-prose";
  /**
   * One short line on what the page is and why it matters, from dispatch template `url-surfacing/2`.
   *
   * **Absent until cg ships that template**, and absent is not empty: a link with no note renders
   * one line, never a substituted domain or seat. The template asks for at most 100 characters; that
   * is a request, so the rail clamps the height itself — see `.foundNote`.
   */
  note?: string | null;
}

/** v2: one panel member and how it ended. `answered` is the only outcome that produced a reply. */
export interface DuoMember {
  member: string;
  outcome: "answered" | "failed" | "awaiting-approval" | "deferred" | "not-reached" | (string & {});
  /**
   * §2.5: why, for anything but `answered`, **verbatim from the member**. Named `detail` because
   * that is what the contract calls it — the field was typed as `errorCode` here from an earlier
   * description, which is a claim about the wire that was never true.
   */
  detail?: string | null;
  /** §2.5: the vendor-side handle, when one exists. This is where a duo's approval link comes from. */
  taskUrl?: string | null;
}

/**
 * v2/§3: a member paused mid-task, and the handle the work is recoverable from.
 *
 * **Only `member` and `taskUrl` travel.** §3 also records `phase` and `at`; neither reaches a
 * screen, and a field the client cannot use is a field it cannot leak.
 */
export interface DuoDeferredMember {
  member: string;
  taskUrl: string;
}

export interface DuoView {
  /** The response's own version. 1 and 2 are read by the same code; see `DUO_SUPPORTED_VERSIONS`. */
  schemaVersion: number;
  /**
   * v2: the seats and how each ended. Empty on a v1 document, which is not "no members" — it is
   * "this version does not say", and the rail renders no seat line rather than claiming zero.
   */
  members: DuoMember[];
  /** v2: a person must act. See `needsHuman` — the flag wins, the code is the fallback. */
  needsHuman: boolean;
  /**
   * v2/§3: members paused on something a person must clear, with the handle to clear it.
   *
   * **The URL is validated here, not trusted.** It is written by a process outside this repo and
   * the client renders it as a clickable link, so anything but absolute `http(s)` is dropped — the
   * same rule §5 states for link addresses, for the same reason. §3.1 says the runner already
   * refuses to offer a bare origin as a `taskUrl`; this is the second lock, not the first.
   */
  deferredMembers: DuoDeferredMember[];
  status: string;
  links: DuoLink[];
  /** A count, not the addresses: the rail reports how many the synthesizer could not attribute. */
  unattributed: number;
  /**
   * **`links[]` is a floor, not the set of addresses the panel produced.** An address a member wrote
   * in prose rather than as an anchor is invisible to the reader that builds `links[]`, so if the
   * synthesis then cites it, it appears in neither half of `links[]` nor in `unattributed` — it is
   * attributed, and unrenderable. cg measured a run where the only rendered link was the
   * synthesizer's own invention while a member had carried a real address in prose.
   *
   * So the audit's own list travels too, and the client merges what `links[]` is missing. One
   * entry per distinct synthesis address **as a string** — the two documents we hold both contain
   * normalized duplicates of each other's entries, so "distinct" here is weaker than it sounds.
   */
  attributed: { url: string; members: string[] }[];
  /** §7. `figure.kind` decides what renders; `"none"` must never become `$0`. */
  costKind: string;
  costClass: string;
  template: string | null;
  errorCode: string | null;
  /** Derived from `errorCode`, never read. See `retryableFor`. */
  retryable: boolean;
  /** §3: present on `deferred`. `true` means keep polling, `false` means stop and wait for a human. */
  resumable: boolean;
}

/** Only the fields the client needs, and every one of them optional on the wire. */
export function duoView(doc: Record<string, unknown> | undefined): DuoView | null {
  if (!doc) return null;
  const r = (doc.response ?? {}) as Record<string, unknown>;
  const audit = (r.linkAudit ?? {}) as Record<string, unknown>;
  const cost = (r.cost ?? {}) as Record<string, unknown>;
  const figure = (cost.figure ?? {}) as Record<string, unknown>;
  const dispatch = (r.dispatch ?? {}) as Record<string, unknown>;
  const errorCode = typeof r.errorCode === "string" ? r.errorCode : null;
  const links = Array.isArray(r.links)
    ? (r.links as DuoLink[]).filter(isLink).map((l) => ({
        url: l.url,
        text: l.text,
        citers: citersOf(l as unknown as { citedBy?: unknown }),
        attribution: l.attribution,
        ...(typeof l.note === "string" && l.note.trim() ? { note: l.note } : {}),
      }))
    : [];
  return {
    // §2.2's lifecycle lives at the top level; `response.status` agrees on the captured document
    // but only exists once there is a response, and `claimed`/`running` never have one.
    status: typeof doc.status === "string" ? doc.status : "unknown",
    links,
    unattributed: Array.isArray(audit.unattributed) ? audit.unattributed.length : 0,
    attributed: Array.isArray(audit.attributed)
      ? (audit.attributed as { url: unknown; members: unknown }[])
          .filter((a) => a && typeof a.url === "string" && /^https?:\/\//i.test(a.url))
          .map((a) => ({
            url: a.url as string,
            // Seat addresses dropped here, on the way out, where the wire is already being shaped.
            // Not in `duo.ts`: a test there asserts the client never compares or normalises a member
            // string, and that assertion should keep meaning what it says.
            members: Array.isArray(a.members)
              ? (a.members as unknown[])
                  .filter((m): m is string => typeof m === "string")
                  .filter((m) => !isSeatAddress(m))
              : [],
          }))
      : [],
    costKind: typeof figure.kind === "string" ? figure.kind : "unknown",
    costClass: typeof cost.class === "string" ? cost.class : "unknown",
    template: typeof dispatch.template === "string" ? dispatch.template : null,
    schemaVersion: typeof r.schemaVersion === "number" ? r.schemaVersion : 1,
    // **`members[]` is NOT filtered, deliberately.** cg states it correct, our documents agree, and
    // dropping an entry here would change how many seats `seatLine` thinks answered — turning a
    // privacy guard into a wrong count. If an address ever appears in this field the right move is a
    // separate decision about what to display, not a silent deletion of a seat.
    members: Array.isArray(r.members)
      ? (r.members as DuoMember[]).filter(
          (m) => m && typeof m.member === "string" && typeof m.outcome === "string"
        )
      : [],
    needsHuman: needsHuman(errorCode, typeof r.needsHuman === "boolean" ? r.needsHuman : null),
    // **From `members[]` first, then `deferredMembers`.** §4.1 is explicit that on a two-member
    // panel — the one googlong runs — a paused member produces **`failed`**, not `deferred`, so
    // `deferredMembers` is empty for the case the link exists to serve. §2.5's `members[]` carries
    // the `taskUrl`, and §2.3 forbids parsing `errorMessage`, which is where §4.1 also puts it.
    deferredMembers: memberHandles(r).length > 0
      ? memberHandles(r)
      : Array.isArray(r.deferredMembers)
      ? (r.deferredMembers as { member: unknown; taskUrl: unknown }[])
          .filter(
            (m) =>
              m &&
              typeof m.member === "string" &&
              typeof m.taskUrl === "string" &&
              /^https?:\/\//i.test(m.taskUrl)
          )
          .map((m) => ({ member: m.member as string, taskUrl: m.taskUrl as string }))
      : [],
    errorCode,
    retryable: retryableFor(errorCode),
    // Absent means false. §3 sets it true on a deferral the runner can harvest; §3.1 is emphatic
    // that false does NOT mean nothing ran, so the client stops rather than resubmitting.
    resumable: r.resumable === true,
  };
}

/**
 * A link we will render. The `url` check is the contract's own rule restated on our side: §5 says
 * the reader takes absolute `http(s)` from the href only, and a relative address is refused rather
 * than resolved — resolving it would hand us a `chatgpt.com` address dressed as a source.
 */
function isLink(l: unknown): l is DuoLink {
  const x = l as DuoLink;
  return (
    !!x &&
    typeof x.url === "string" &&
    /^https?:\/\//i.test(x.url) &&
    typeof x.text === "string" &&
    (x.attribution === "panel" || x.attribution === "synthesis-only" || x.attribution === "panel-prose")
  );
}

function isSeatAddress(member: string): boolean {
  return /^seat:/i.test(member.trim());
}

/** The one Firestore method this needs. Narrow on purpose: a fake in a test is three lines. */
export interface DuoDocRef {
  create(data: unknown): Promise<unknown>;
}

/**
 * Write the request document, once per distinct question.
 *
 * **`create`, not `set`,** and two different things ride on that. The spend rule — at most one duo
 * per distinct (query, language) — is the visible one. The load-bearing one is §2.2: the runner
 * claims a document by transaction, `queued` → `claimed`, and a `set` from a repeated search would
 * put `status: "queued"` back onto a document a runner is three minutes into. That is the claim race
 * §2.2 exists to close, re-opened from our side, and it is invisible from here — the search would
 * look fine and a duo would run twice.
 *
 * `already-exists` is therefore the **normal** outcome of a repeated search, and it is returned
 * rather than thrown so the caller can tell it from a real fault. Anything else is `"failed"`: the
 * duo is a rail beside the results, and a search must not fail because a side panel could not be
 * queued.
 */
export async function writeDuoRequest(
  ref: DuoDocRef,
  doc: DuoRequestDoc
): Promise<"created" | "exists" | "failed"> {
  try {
    await ref.create(doc);
    return "created";
  } catch (e) {
    if (isAlreadyExists(e)) return "exists";
    console.warn("duo request write failed", e);
    return "failed";
  }
}

/**
 * Firestore's `ALREADY_EXISTS`, which arrives as gRPC code **6** from the admin SDK and as the
 * string `"already-exists"` from the client SDKs. Both are checked because getting this wrong fails
 * silently in the expensive direction: an unrecognised already-exists would be logged as a fault
 * and the rail would look broken on every repeated search.
 */
export function isAlreadyExists(e: unknown): boolean {
  const code = (e as { code?: number | string })?.code;
  return code === 6 || code === "already-exists";
}

export function isRetryable(doc: Record<string, unknown> | undefined): boolean {
  const r = (doc?.response ?? {}) as Record<string, unknown>;
  if (typeof r.retryable === "boolean") return r.retryable;
  if (typeof doc?.retryable === "boolean") return doc.retryable as boolean;
  return retryableFor(typeof r.errorCode === "string" ? r.errorCode : null);
}

/**
 * Whether the one update we are allowed to make may be made.
 *
 * **`create` and this are the only writes googlong performs on a duo document**, and this one sets
 * `status: "queued"` and nothing else. `done` and `deferred` are never written from here; they are
 * the runner's to say, and a caller that could write them could report an answer that does not
 * exist.
 *
 * The status re-read happens inside the transaction, which is the point of the guard rather than a
 * detail of it: the interesting case is a document that was `failed` when the reader's poll saw it
 * and has since been re-claimed by the runner, where requeuing would reset a run already in flight —
 * the same race §2.2's claim transaction closes from the other side.
 */
export function retryDecision(doc: Record<string, unknown> | undefined): {
  allowed: boolean;
  reason: string;
} {
  if (!doc) return { allowed: false, reason: "absent" };
  const status = typeof doc.status === "string" ? doc.status : "unknown";
  if (status !== "failed") return { allowed: false, reason: `status ${status}` };
  if (!isRetryable(doc)) {
    const r = (doc.response ?? {}) as Record<string, unknown>;
    return { allowed: false, reason: `not retryable: ${r.errorCode ?? "no code"}` };
  }
  return { allowed: true, reason: "" };
}

/**
 * Members that left a handle a person can act on, from §2.5's `members[]`.
 *
 * The URL is validated exactly as `deferredMembers`' is — absolute `http(s)` only — because it comes
 * from the same place and is rendered as the same clickable thing.
 *
 * **`!== "answered"` here, while the client's `isStuck` refuses to treat an unfamiliar outcome as a
 * seat that failed. That is not an inconsistency to tidy away.** The presence of a handle is
 * *observed*; fault is *inferred*. An unknown outcome must block the inference and not the
 * observation — a link the document carries is worth offering even when we cannot say what the seat
 * did, and withholding it would hide the one thing a person can act on in order to be consistent
 * about a claim we are not making here.
 */
function memberHandles(r: Record<string, unknown>): DuoDeferredMember[] {
  if (!Array.isArray(r.members)) return [];
  return (r.members as { member: unknown; outcome: unknown; taskUrl: unknown }[])
    .filter(
      (m) =>
        m &&
        typeof m.member === "string" &&
        m.outcome !== "answered" &&
        typeof m.taskUrl === "string" &&
        /^https?:\/\//i.test(m.taskUrl)
    )
    .map((m) => ({ member: m.member as string, taskUrl: m.taskUrl as string }));
}

/**
 * `citedBy` in every shape it arrives in, as one list.
 *
 * - **v1/v2**: a single `{ member, phase }` object, or `null`.
 * - **v3**: an array — and its elements are **bare member-name strings**, not objects. `phase` is
 *   simply gone at v3.
 *
 * 🔴 **That last fact was measured, not read.** §5.3 says only *"an ARRAY replacing `citedBy` — every
 * member that cited the address"*, and never gives the element type; §5's v1/v2 row says
 * `{ member, phase }`, so "an array of those" is the natural reading and it is wrong. I built it that
 * way, confirmed it against a v3 document **I had written myself from the same reading**, and the
 * check agreed with the assumption because it was the assumption. The first real v3 document showed
 * `["anthropic/claude cowork (auto-approve)", "openai/chatgpt cowork"]` and every link would have
 * rendered with **no citers at all** — no hover names, and the corroboration mark silently never
 * firing.
 *
 * So both element types are accepted. A bare string is a member with no phase, which is exactly what
 * v3 means; an object is v1/v2's. Being liberal here is not politeness — the contract does not pin
 * the element type, so either could arrive from a future runner.
 */
function citersOf(l: { citedBy?: unknown }): { member: string; phase: string }[] {
  const raw = Array.isArray(l.citedBy) ? l.citedBy : l.citedBy ? [l.citedBy] : [];
  const out: { member: string; phase: string }[] = [];
  for (const c of raw) {
    if (typeof c === "string") {
      // **Drop the citer, keep the link.** `citedBy` is correct on every stored document, so this is
      // belt to `attributed`'s braces — but a name is only worth showing if it is a name, and an
      // address surfacing here would be indistinguishable from one.
      if (c && !isSeatAddress(c)) out.push({ member: c, phase: "" });
      continue;
    }
    const o = c as { member?: unknown; phase?: unknown };
    if (o && typeof o.member === "string" && !isSeatAddress(o.member)) {
      out.push({ member: o.member, phase: typeof o.phase === "string" ? o.phase : "" });
    }
  }
  return out;
}
