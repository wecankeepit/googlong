/**
 * The right panel's asks and reads when the transport is bloomwinnow's API (`BLOOMWINNOW_ENABLED`),
 * with everything it touches injected — the search document behind a `Store`, the API behind a
 * `BwClient` — so the decisions are tested offline (test/bloomwinnow.test.mjs). index.ts adapts
 * Firestore to the `Store` and keeps the direct (onebrowser) path as it was.
 *
 * One press is ONE council run (the operator's ruling of 2026-11-18): the ticked sites are its
 * seats, bloomwinnow responds, grades and synthesises, and the record holds the run's ids so a
 * later visit resumes reading. Never a held function: the ask records the sites and the run in one
 * transaction (the double-press guard), then starts the run without waiting; a status read reads
 * each unfinished run once and copies what has landed. Never an automatic retry: a POST is never
 * sent twice for one record (bloomwinnow has no idempotency key; a second POST is a second run).
 *
 * "Ask again" (a failed source): one ask per search per site stays the rule; a source whose last
 * ask failed may be asked again, by the reader's press only, ALONE — a council of one, outside the
 * synthesis, and said so.
 */
import { BW_FALLBACK, BW_PEER_ID, BW_ROUTE_NOTE, BW_SEAT_ROUTE, BW_TEMPLATE, bwRoute, bwPromptRefusal, bwWrap, councilRunBody, errorOf, runOutcome, sourceRead, startError, type BwClient, type RunOutcome, type SeatPick } from "./bloomwinnow.js";
import { askedReason, levelSeats, parseChoice, planSeatAsk, visitedBy, type LevelSeat, type SeatChoice, type SeatError, type SeatRead, type SeatRecord, type SeatSite } from "./seats.js";

/** A field to delete, mapped to `FieldValue.delete()` by the Firestore adapter. */
export const DELETE = Symbol("delete");

export type Patch = Record<string, unknown>;

/** One run on the search document, under `seatRuns.<key>`. */
export interface RunRecord {
  key: string;
  template: string;
  /** The sites that are its seats, in council order; `peers` maps each seat id to its site. */
  sites: string[];
  peers: Record<string, string>;
  askedAt: number;
  /** "starting" (recorded, POST not yet confirmed), "running", "done", "failed". */
  seen: string;
  /** A run of one site outside the synthesis: asked again after a failure, or a mode with no temporary chat. */
  alone?: boolean;
  /** Why it was asked alone, in words, when the reason is not "asked again" (`NO_TEMPORARY_ALONE`). */
  aloneWhy?: string;
  run?: { cid: string; tid: string };
  /** bloomwinnow's turn status as last read (`queued`, `responding`, `parked`, `waking`, `grading`, `synthesizing`, `done`, `error`). */
  status?: string;
  /** While parked, when bloomwinnow says the turn next wakes (absent when the view does not say). */
  wakeAt?: string;
  outcome?: RunOutcome;
  error?: SeatError;
  finishedAt?: string | null;
}

export interface SearchDoc {
  seats?: Record<string, SeatRecord & { runKey?: string }>;
  seatRuns?: Record<string, RunRecord>;
  seatBrief?: string;
  traces?: unknown;
  traceStages?: unknown;
}

/** A trace event as index.ts's `stageEvent` takes it. */
export interface FlowEvent {
  stage: "seat";
  source: string;
  outcome: string;
  at: number;
  ms?: number;
  status?: string;
  reason?: string;
}

/**
 * The search document. `transact` runs `fn` in a transaction (retried as Firestore retries, so
 * `fn` must be pure: no HTTP inside it), merging its `patch` and appending its `events` if any.
 */
export interface Store {
  transact<T>(fn: (doc: SearchDoc | undefined) => { patch?: Patch; events?: FlowEvent[]; result: T }): Promise<T>;
  merge(patch: Patch, events?: FlowEvent[]): Promise<void>;
}

export interface FlowDeps {
  store: Store;
  /** Null while the switch is off: then nothing is read from bloomwinnow and no key is needed. */
  client: BwClient | null;
  now: () => number;
}

export class FlowRefusal extends Error {
  constructor(
    readonly code: "not-found" | "permission-denied" | "invalid-argument",
    message: string
  ) {
    super(message);
  }
}

/** How long a run may say "starting" before a read calls it unconfirmed. A POST answers within 50 s (§15.3). */
export const START_LOST_MS = 3 * 60 * 1000;

const iso = (ms: number) => new Date(ms).toISOString();

// ---------- the ask ----------

export interface AskInput {
  uid: string | undefined;
  brief: string;
  sites: unknown[];
  retry: unknown[];
  again: unknown[];
  choices: Record<string, unknown>;
  searchTools: Record<string, unknown>;
  /**
   * Per site, the modes its catalog marks `temporary: false` (the page's `noTemporaryModes`). A seat
   * whose mode, after any hold has moved it, is one of these goes alone when others are asked with
   * it. A page that sends none groups as before (and bloomwinnow refuses such a council in words).
   */
  noTemporary?: Record<string, unknown>;
  /** Per site, the mode its catalog view named (`bwRoute` decides whether it is taken), or the mode its level table named for the level chosen. */
  routes?: Record<string, unknown>;
  /**
   * Sites with a held mode now (the Work hold). A level names its own mode, which a hold cannot move,
   * so there a level in the held mode is refused and a level in another mode is asked as usual.
   */
  heldSites?: string[];
  /** Per site, the mode as the page itself sent it, before any hold moved it: what a level's own mode is judged by. */
  pageRoutes?: Record<string, unknown>;
}

const shortStr = (x: unknown, max: number) => (typeof x === "string" && /\S/u.test(x) ? x.slice(0, max) : null);

/**
 * The words a seat's record and trace carry when it was asked alone because its mode has no
 * temporary chat: so the reader knows its answer is not cross-graded or in the others' synthesis.
 */
export const NO_TEMPORARY_ALONE = "asked alone: its mode has no temporary chat, so it cannot grade or be graded with the others, and its answer is not in their synthesis";

/**
 * The runs a press makes: the first-asked sites as one council; each re-asked site alone; and,
 * when two or more are asked first, each whose mode has no temporary chat (`solo`) alone as well —
 * bloomwinnow refuses a council of two or more that holds such a seat, whole (live 2026-11-24
 * 19:54Z, until the mini grades in an ordinary chat). A press of one site is unchanged.
 */
export function groupRuns(how: Partial<Record<string, string>>, sites: SeatSite[], solo: (site: SeatSite) => boolean = () => false): { sites: SeatSite[]; alone: boolean; why?: string }[] {
  const first = sites.filter((s) => (how[s] ?? "first") === "first");
  const again = sites.filter((s) => (how[s] ?? "first") !== "first");
  const apart = first.length > 1 ? first.filter(solo) : [];
  const together = first.filter((s) => !apart.includes(s));
  return [
    ...(together.length ? [{ sites: together, alone: false }] : []),
    ...apart.map((s) => ({ sites: [s], alone: true, why: NO_TEMPORARY_ALONE })),
    ...again.map((s) => ({ sites: [s], alone: true })),
  ];
}

/**
 * Ask the ticked sites through bloomwinnow. Writes NO queue document. The site records and the run
 * record are written first, in one transaction with the ownership check and the one-ask-per-site
 * plan; the POST follows, outside it.
 */
export async function askViaBloomwinnow(d: FlowDeps, a: AskInput): Promise<{ status: string; asked: string[]; refused: { site: string; reason: string }[] }> {
  if (!d.client) throw new Error("askViaBloomwinnow needs a client: the switch is off");
  const over = bwPromptRefusal(bwWrap(a.brief));
  if (over) throw new FlowRefusal("invalid-argument", over);
  const now = d.now();
  const planned = await d.store.transact((doc) => {
    if (!doc) throw new FlowRefusal("not-found", "no such search");
    if (!visitedBy(doc.traces, a.uid)) throw new FlowRefusal("permission-denied", "This search has no visit of yours, so its seats are not yours to ask.");
    // "retry" is offered only where an error carries retry: true, which bloomwinnow's view never
    // gives; a re-ask goes as "again".
    const plan = planSeatAsk(doc.seats, a.sites, [], [...a.again, ...a.retry]);
    const refused = [...plan.refused];
    const picks: Partial<Record<SeatSite, { pick: SeatPick; choice: SeatChoice }>> = {};
    for (const site of plan.ask) {
      const c = parseChoice(a.choices[site]);
      if (typeof c === "string") {
        refused.push({ site, reason: c });
        continue;
      }
      const searchTool = shortStr(a.searchTools[site], 60);
      const named = shortStr(a.routes?.[site], 20);
      if ("modelLabel" in c) {
        picks[site] = { pick: { site, modelLabel: c.modelLabel, searchTool, route: bwRoute(site, named) }, choice: c };
        continue;
      }
      // By level: bloomwinnow reads the level table itself; the page says which mode its own read
      // of the table named, and the seat carries it so a table changed since is refused in words.
      // Under a hold the page's own word is the level's mode (`routes` has been moved to chat for the
      // by-hand seats). A level in the held mode is refused; one in another mode goes, and if the page
      // named the wrong mode for it bloomwinnow refuses the seat in words (§15.14).
      const held = !!a.heldSites?.includes(site);
      const levelMode = held ? shortStr(a.pageRoutes?.[site], 20) : named;
      if (held && levelMode === WORK_HOLD_MODE) {
        refused.push({ site, reason: `${site} at level ${c.level} is its Work mode, which is not asked for now (${WORK_HOLD_NOTE}); choose a lower level, or a model by hand` });
        continue;
      }
      if (!levelMode) {
        refused.push({ site, reason: "this page was loaded before the level menu changed; reload it and ask again" });
        continue;
      }
      picks[site] = { pick: { site, level: c.level, searchTool, route: levelMode }, choice: c };
    }
    const runs: { key: string; body: unknown; record: RunRecord }[] = [];
    const seats: Record<string, Patch> = {};
    const events: FlowEvent[] = [];
    const existing = Object.keys(doc.seatRuns ?? {}).length;
    // A seat whose mode — the one it is actually asked in, after any hold — the catalog marks with no
    // temporary chat cannot sit in a council with others.
    const noTemp = (site: SeatSite): boolean => {
      const modes = a.noTemporary?.[site];
      const route = picks[site]!.pick.route ?? BW_SEAT_ROUTE[site];
      return Array.isArray(modes) && modes.some((m) => typeof m === "string" && m === route);
    };
    for (const g of groupRuns(plan.how, (Object.keys(picks) as SeatSite[]), noTemp)) {
      let body: unknown;
      try {
        body = councilRunBody(a.brief, g.sites.map((s) => picks[s]!.pick));
      } catch (e) {
        for (const s of g.sites) refused.push({ site: s, reason: e instanceof Error ? e.message : String(e) });
        continue;
      }
      const key = `r${existing + runs.length + 1}`;
      const peers = Object.fromEntries(g.sites.map((s) => [BW_PEER_ID[s], s]));
      runs.push({ key, body, record: { key, template: BW_TEMPLATE, sites: g.sites, peers, askedAt: now, seen: "starting", ...(g.alone ? { alone: true } : {}), ...(g.why ? { aloneWhy: g.why } : {}) } });
      for (const site of g.sites) {
        const prev = doc.seats?.[site];
        const attempt = (prev?.attempt ?? 0) + 1;
        const choice = picks[site]!.choice;
        const route = picks[site]!.pick.route ?? BW_SEAT_ROUTE[site];
        // A re-ask replaces the record whole: the last answer, error and times are deleted by name.
        seats[site] = {
          transport: "bloomwinnow", route, runKey: key, requestId: "", run: DELETE, askedAt: now, attempt, template: BW_TEMPLATE, choice,
          seen: "starting", startedAt: null, finishedAt: null, error: DELETE, answer: DELETE, aloneWhy: g.why ?? DELETE,
        };
        const tail = g.why ? g.why : g.alone ? "asked alone, outside the synthesis" : g.sites.length > 1 ? `one council of ${g.sites.length}` : "a council of one";
        events.push({ stage: "seat", source: site, outcome: "asked", at: now, reason: `${askedReason(choice, attempt, plan.how[site] ?? "first", prev?.error)}; via bloomwinnow, ${route} mode; ${tail}`.slice(0, 200) });
      }
    }
    return {
      ...(runs.length ? { patch: { seats, seatRuns: Object.fromEntries(runs.map((r) => [r.key, r.record])), seatBrief: a.brief }, events } : {}),
      result: { runs, refused },
    };
  });
  const client = d.client;
  const started = await Promise.all(
    planned.runs.map(async (r) => {
      try {
        const v = await client.start(r.body);
        const run = { cid: v.cid, tid: v.tid };
        return {
          patch: { seatRuns: { [r.key]: { run, seen: "running", status: v.status } }, seats: Object.fromEntries(r.record.sites.map((s) => [s, { run, requestId: `${v.cid}/${v.tid}`, seen: "waiting" }])) },
          events: r.record.sites.map((s) => ({ stage: "seat" as const, source: s, outcome: "started", at: d.now() })),
        };
      } catch (e) {
        const error = startError(e);
        const at = iso(d.now());
        return {
          patch: { seatRuns: { [r.key]: { seen: "failed", error, finishedAt: at } }, seats: Object.fromEntries(r.record.sites.map((s) => [s, { seen: "failed", error, finishedAt: at }])) },
          events: r.record.sites.map((s) => ({ stage: "seat" as const, source: s, outcome: "failed", at: d.now(), status: error.code, ...(error.message ? { reason: error.message.slice(0, 200) } : {}) })),
        };
      }
    })
  );
  for (const s of started) await d.store.merge(s.patch, s.events);
  return { status: "ok", asked: planned.runs.flatMap((r) => r.record.sites), refused: planned.refused };
}

// ---------- the status read ----------

/** A run as the panel needs it. */
export interface RunView {
  key: string;
  sites: string[];
  alone: boolean;
  aloneWhy?: string;
  askedAt: number;
  /** "starting", "running", "done", "failed". */
  state: string;
  /** bloomwinnow's turn status as last read; `parked` and `waking` are long and normal (§14.4). */
  status: string | null;
  wakeAt: string | null;
  outcome: RunOutcome | null;
  error?: SeatError;
}

export interface BwStatus {
  /** Each bloomwinnow-asked site's state now, with its place in its run's ranking once ranked. */
  sites: Record<string, SeatRead & { runKey?: string; rank?: number; of?: number; majorityGrade?: string | null; alone?: boolean; aloneWhy?: string }>;
  runs: RunView[];
}

const recFinal = (r: { answer?: unknown; error?: unknown } | undefined) => !!r && (!!r.answer || !!r.error);
const runFinal = (r: RunRecord) => r.seen === "done" || r.seen === "failed";

function unconfirmed(): SeatError {
  return errorOf("unconfirmed", "the run's start was never confirmed; if one started, it is in bloomwinnow's history, marked with googlong's key");
}

/**
 * The status read for this search's bloomwinnow runs. `doc` is the search as the caller just read
 * it (ownership already checked). Each unfinished run is read once; a source's answer is copied as
 * its response turns ok, while the run goes on; the run's outcome is copied when it finishes.
 * `parked` and `waking` are normal (a turn waits on the browser between legs, up to an hour):
 * never treated as stalled. A read that fails changes nothing; the next poll reads again.
 */
export async function bwStatus(d: FlowDeps, doc: SearchDoc): Promise<BwStatus> {
  const now = d.now();
  const seats = { ...(doc.seats ?? {}) };
  const runs = { ...(doc.seatRuns ?? {}) };
  const seatPatch: Record<string, Patch> = {};
  const runPatch: Record<string, Patch> = {};
  const events: FlowEvent[] = [];

  await Promise.all(
    Object.values(runs).map(async (r) => {
      if (runFinal(r)) return;
      if (!r.run) {
        if (r.seen === "starting" && now - r.askedAt > START_LOST_MS) {
          const error = unconfirmed();
          runPatch[r.key] = { seen: "failed", error, finishedAt: iso(now) };
          for (const s of r.sites) if (!recFinal(seats[s]) && seats[s]?.runKey === r.key) {
            seatPatch[s] = { seen: "failed", error, finishedAt: iso(now) };
            events.push({ stage: "seat", source: s, outcome: "failed", at: now, status: error.code });
          }
        }
        return;
      }
      if (!d.client) return;
      let v;
      try {
        v = await d.client.read(r.run.cid, r.run.tid);
      } catch (e) {
        console.warn("bloomwinnow read failed", e instanceof Error ? e.message : String(e));
        return;
      }
      for (const [peerId, site] of Object.entries(r.peers)) {
        const rec = seats[site];
        if (!rec || rec.runKey !== r.key || recFinal(rec)) continue;
        const read = sourceRead(v, peerId);
        if (read.state === rec.seen) continue;
        seatPatch[site] = {
          seen: read.state, startedAt: read.startedAt, finishedAt: read.finishedAt,
          ...(read.answer ? { answer: read.answer } : {}), ...(read.state === "failed" && read.error ? { error: read.error } : {}),
        };
        if (read.state === "done") events.push({ stage: "seat", source: site, outcome: "answered", at: now });
        if (read.state === "failed") events.push({ stage: "seat", source: site, outcome: "failed", at: now, status: read.error?.code, ...(read.error?.message ? { reason: read.error.message.slice(0, 200) } : {}) });
      }
      const outcome = runOutcome(v, r.peers);
      if (v.finished) {
        runPatch[r.key] = { seen: v.status === "error" ? "failed" : "done", status: v.status, outcome, finishedAt: v.finishedAt ?? iso(now) };
        events.push({ stage: "seat", source: r.alone || r.sites.length === 1 ? r.sites[0]! : "synthesis", outcome: outcome.output?.from === "synthesis" ? "synthesised" : "finished", at: now, ...(outcome.noSynthesis ? { reason: outcome.noSynthesis.slice(0, 200) } : {}) });
      } else if (v.status !== r.status || (v.parked?.wakeAt ?? null) !== (r.wakeAt ?? null)) {
        runPatch[r.key] = { status: v.status, wakeAt: v.parked?.wakeAt ?? DELETE };
      }
    })
  );
  if (Object.keys(seatPatch).length || Object.keys(runPatch).length) {
    await d.store.merge({ ...(Object.keys(seatPatch).length ? { seats: seatPatch } : {}), ...(Object.keys(runPatch).length ? { seatRuns: runPatch } : {}) }, events);
  }
  for (const [k, p] of Object.entries(runPatch)) runs[k] = { ...runs[k]!, ...(p as Partial<RunRecord>) };
  for (const [s, p] of Object.entries(seatPatch)) seats[s] = { ...seats[s]!, ...(p as Partial<SeatRecord>) };

  const sites: BwStatus["sites"] = {};
  for (const [site, rec] of Object.entries(seats)) {
    if (rec.transport !== "bloomwinnow") continue;
    const run = rec.runKey ? runs[rec.runKey] : undefined;
    const ranked = run?.outcome?.ranking.find((x) => x.site === site);
    const read: SeatRead = rec.answer
      ? { state: "done", startedAt: rec.startedAt ?? null, finishedAt: rec.finishedAt ?? null, answer: rec.answer }
      : rec.error
        ? { state: "failed", startedAt: rec.startedAt ?? null, finishedAt: rec.finishedAt ?? null, error: rec.error }
        : { state: rec.seen ?? "starting", startedAt: rec.startedAt ?? null, finishedAt: rec.finishedAt ?? null };
    sites[site] = {
      ...read,
      ...(rec.runKey ? { runKey: rec.runKey } : {}),
      ...(run?.alone ? { alone: true } : {}),
      ...(run?.aloneWhy ? { aloneWhy: run.aloneWhy } : {}),
      ...(ranked && (run?.outcome?.ranking.length ?? 0) > 1 ? { rank: ranked.rank, of: run!.outcome!.ranking.length, majorityGrade: ranked.majorityGrade } : {}),
    };
  }
  const list: RunView[] = Object.values(runs)
    .sort((a, b) => a.askedAt - b.askedAt || a.key.localeCompare(b.key))
    .map((r) => ({
      key: r.key, sites: r.sites, alone: !!r.alone, ...(r.aloneWhy ? { aloneWhy: r.aloneWhy } : {}), askedAt: r.askedAt,
      state: r.seen === "starting" || r.seen === "running" || r.seen === "done" || r.seen === "failed" ? r.seen : "running",
      status: r.status ?? null, wakeAt: r.status === "parked" ? r.wakeAt ?? null : null, outcome: r.outcome ?? null, ...(r.error ? { error: r.error } : {}),
    }));
  return { sites, runs: list };
}

export const bwModeFor = (site: string): string => (BW_SEAT_ROUTE as Record<string, string>)[site] ?? "chat";
export const bwNotes = (): Record<string, string> => ({ ...BW_ROUTE_NOTE }) as Record<string, string>;
export const WORK_HOLD_SITE = "chatgpt.com";
/** The one mode the hold keeps from being asked; the site's other modes, and its levels in them, stay. */
export const WORK_HOLD_MODE = "work";
export const WORK_HOLD_NOTE = "asked in ChatGPT's chat mode for now: after a Work turn the browser cannot yet be trusted to put your own ChatGPT settings back";
export const heldModeFor = (hold: boolean) => (site: string): string => (hold && site === WORK_HOLD_SITE ? "chat" : bwModeFor(site));
export const heldNotes = (hold: boolean): Record<string, string> => (hold ? { ...bwNotes(), [WORK_HOLD_SITE]: WORK_HOLD_NOTE } : bwNotes());
export const heldRoutes = (hold: boolean, routes: Record<string, unknown>): Record<string, unknown> => (hold ? { ...routes, [WORK_HOLD_SITE]: "chat" } : routes);

/** The sites with a held mode: a level there is asked only when it is outside that mode. */
export const heldSites = (hold: boolean): string[] => (hold ? [WORK_HOLD_SITE] : []);

/** How one level reads beside a site's name: the table's model and effort, and its mode when that is not the chat. */
export const levelLine = (l: LevelSeat): string => `${l.modelLabel}${l.effort ? ` · ${l.effort}` : ""}${l.mode === "chat" ? "" : ` · ${l.mode} mode`}`;

/**
 * The catalog as the panel is offered it through bloomwinnow, with the operator's level table: each
 * site's levels 1 to 5 in whatever mode the table names (seats by provider and `priority`, §15.14,
 * switched on 2026-11-24). `envelope` is the same `seat_catalog` answer the views were made from.
 * A site under a hold offers only its levels outside the held mode, since a level names its own
 * mode (chatgpt.com 4 and 5 are its Work mode) and the hold exists to keep that mode from being
 * asked; for the levels it lacks the panel falls back to that site's model menu.
 */
export function bwLevels<T extends { site: string; levels: Record<string, string> }>(envelope: unknown, views: T[], hold = false): (T & { levelSeats: Record<string, LevelSeat> })[] {
  const sites = Array.isArray((envelope as { sites?: unknown } | null)?.sites) ? ((envelope as { sites: unknown[] }).sites as { site?: unknown }[]) : [];
  return views.map((v) => {
    const all = levelSeats(sites.find((x) => x?.site === v.site));
    const table = heldSites(hold).includes(v.site) ? Object.fromEntries(Object.entries(all).filter(([, l]) => l.mode !== WORK_HOLD_MODE)) : all;
    return { ...v, levels: Object.fromEntries(Object.entries(table).map(([k, l]) => [k, levelLine(l)])), levelSeats: table };
  });
}

/** Where a site is asked while the mini's catalog says its usual mode is refusing requests. */
export const bwFallbackFor = (site: string): { mode: string; note: string } | null => (BW_FALLBACK as Record<string, { mode: string; note: string }>)[site] ?? null;
