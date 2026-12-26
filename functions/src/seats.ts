
/** The three sites a seat runs on. Our own input set, so a closed list is right here. */
export const SEAT_SITES = ["gemini.google.com", "claude.ai", "chatgpt.com"] as const;
export type SeatSite = (typeof SEAT_SITES)[number];
export const isSeatSite = (x: unknown): x is SeatSite => typeof x === "string" && (SEAT_SITES as readonly string[]).includes(x);

/** §5.12: the route's deadline, from the write. */
export const SEAT_DEADLINE_MS = 20 * 60 * 1000;

/**
 * The longest brief `seatAsk` will send, in UTF-8 bytes. Over it the ask is refused with a sentence;
 * the brief is **never truncated**, since a cut brief is a different question.
 *
 * How the number was picked: the brief is written once onto the search document (`seatBrief`), and
 * that document is the tight one under Firestore's 1 MiB limit. It already carries the results, the
 * stripped per-source lists and the trace (up to 400 events a visit at ~200 B, 20 visits), and it
 * will carry up to three answers. 32 KiB is 1/32 of the limit: far above any brief googlong makes
 * (a query, a picker's reading, or the words typed — a few hundred bytes), and small enough that the
 * brief can never be the field that pushes the document over. The queue document holds the brief
 * once more, wrapped, with the whole 1 MiB to itself.
 */
export const SEAT_BRIEF_MAX_BYTES = 32 * 1024;

/** Null when the brief may be sent; otherwise the sentence the reader sees. Judged on the raw text. */
export function briefRefusal(brief: string): string | null {
  if (!/\S/u.test(brief)) return "An empty brief is not sent.";
  const bytes = Buffer.byteLength(brief, "utf8");
  if (bytes > SEAT_BRIEF_MAX_BYTES) {
    return `This brief is ${Math.ceil(bytes / 1024)} KiB, over the ${SEAT_BRIEF_MAX_BYTES / 1024} KiB a seat ask may carry; it was not sent, and it is never cut to fit.`;
  }
  return null;
}

/** The longest model label accepted from the page. The catalog's are a few words. */
export const MODEL_LABEL_MAX = 100;

export const SEAT_TEMPLATE = "url-surfacing/1";
export function wrapBrief(brief: string): string {
  return `find the most relevant resource titles and URLs on the internet that are relevant to this query: [${brief}]`;
}

/**
 * Exactly one selection, as §5.1 requires: the catalog's model label for the chat mode (what the
 * panel sends), or a level 1-5 where the site's catalog has a level table. There is no default — the
 * page names the model for every site it asks — and no `effort`: the site's control is left as
 * found, and `by` says what it was.
 */
export type SeatChoice = { level: number } | { modelLabel: string };

/** The page's choice for one site, checked. A string is the refusal's sentence. */
export function parseChoice(raw: unknown): SeatChoice | string {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!o) return "no model was chosen for this site";
  const keys = Object.keys(o);
  if (keys.length !== 1 || !(keys[0] === "modelLabel" || keys[0] === "level")) return "a choice is exactly one of a model label or a level";
  if (keys[0] === "modelLabel") {
    const label = o.modelLabel;
    if (typeof label !== "string" || !/\S/u.test(label)) return "the model label is empty";
    if (label.length > MODEL_LABEL_MAX) return `the model label is over ${MODEL_LABEL_MAX} characters`;
    return { modelLabel: label };
  }
  const level = o.level;
  if (!(typeof level === "number" && Number.isInteger(level) && level >= 1 && level <= 5)) return "level must be 1 to 5";
  return { level };
}

/** How a choice reads in the panel and the trace: the label as the catalog gives it, or "level n". */
export const choiceText = (c: SeatChoice) => ("modelLabel" in c ? c.modelLabel : `level ${c.level}`);

export interface SeatBody {
  site: SeatSite;
  mode: "chat";
  level?: number;
  modelLabel?: string;
  tools: string[];
  acceptSiteSearch: true;
  chat: "ordinary";
  step: "respond";
  /** §5.1 1.3.2-draft: read the reply's own links into `response.links`. Sent on every request. */
  links: true;
  input: { role: "user"; content: string }[];
  deadline_ms: number;
  request_id: string;
}

/**
 * The §5.1 body for one site. `searchTool` is the catalog label whose `does` is `search` on the
 * site's `chat` mode — named on chatgpt.com when the catalog lists one (§5.6), never anything else.
 * Throws where `briefRefusal` or `parseChoice` refuses: an empty brief (judged on the RAW text, as
 * the old runner refused an empty query), one over the cap, or a choice that is not exactly one
 * valid selection.
 */
export function seatBody(o: { site: SeatSite; brief: string; choice: SeatChoice; searchTool?: string | null; now: number; requestId: string }): SeatBody {
  const refusal = briefRefusal(o.brief);
  if (refusal) throw new Error(refusal);
  const choice = parseChoice(o.choice);
  if (typeof choice === "string") throw new Error(choice);
  return {
    site: o.site,
    mode: "chat",
    ...choice,
    tools: o.site === "chatgpt.com" && o.searchTool ? [o.searchTool] : [],
    acceptSiteSearch: true,
    chat: "ordinary",
    step: "respond",
    links: true,
    input: [{ role: "user", content: wrapBrief(o.brief) }],
    deadline_ms: o.now + SEAT_DEADLINE_MS,
    request_id: o.requestId,
  };
}

// ---------- what a search records, and the one-ask rule ----------

/**
 * Whether this caller made a visit to this search. Every visit — a search, a refresh, a cache hit —
 * records the signed-in caller's uid on the search document's trace (`traces[].uid`), and the page
 * only shows the panel for a search it has just visited. A search document is shared by everyone who
 * runs the same words, so "made it" means "has visited it": any visit, not only the latest, and
 * never one with no uid. A document from before the trace has no visits and is nobody's.
 */
export function visitedBy(traces: unknown, uid: string | undefined): boolean {
  if (!uid || !Array.isArray(traces)) return false;
  return traces.some((v) => !!v && typeof v === "object" && (v as { uid?: unknown }).uid === uid);
}

/** One site's record on the `searches` document. Kept; the request document has the queue's TTL. */
export interface SeatRecord {
  requestId: string;
  askedAt: number;
  attempt: number;
  template: string;
  choice: SeatChoice;
  /** The last state seen by a status read, so a transition is written once. */
  seen?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  answer?: SeatAnswer;
  error?: SeatError;
  /**
   * Which transport asked: absent on records from before the switch (the direct route), "bloomwinnow"
   * for one asked through its API (`bloomwinnow.ts`). A bloomwinnow record has no queue document:
   * `requestId` is `<cid>/<tid>` once the run started, and `run` holds the two ids.
   */
  transport?: "onebrowser" | "bloomwinnow";
  run?: { cid: string; tid: string };
  /** bloomwinnow: the key of the run (`seatRuns.<key>`) this site is a seat of. */
  runKey?: string;
  /** The mode the site was asked in (bloomwinnow: `bwRoute`, the catalog view's `mode`). */
  route?: string;
}

/**
 * How each asked site came to be asked: its first ask; "retry", the press the error itself offered
 * (`retry: true`); or "again", the reader's own re-ask after a finished failure that carried no
 * retry — a new turn, which the reader is told before pressing.
 */
export type SeatAskHow = "first" | "retry" | "again";
export type SeatAskPlan = { ask: SeatSite[]; how: Partial<Record<SeatSite, SeatAskHow>>; refused: { site: string; reason: string }[] };

/**
 * Which of the pressed sites may be asked, decided from the search's own record.
 *
 * **One ask per search per site; no automatic retry, ever.** A site already asked is refused,
 * whatever state it is in — a second press must not spend a second turn. The one exception is a
 * manual retry the reader pressed for that site, and only where its error carries `retry: true`
 * (§5.3: onebrowser says trying again can help and nothing was sent, or `site_error` kind `page`).
 *
 * **"ask again" (2026-11-17, after the first real press):** a failure with no `retry` — chatgpt.com's
 * `failed` kind `empty`, `sent: true`, whose own sentence says trying again can help — was a dead
 * end. The reader may now ask that site again by a press that says it uses another turn. Accepted
 * only where the stored state is a **finished error**: never a site still pending or running (no
 * error stored yet), never one answered. Still never automatic: nothing here retries by itself.
 */
export function planSeatAsk(
  seats: Record<string, SeatRecord | undefined> | undefined,
  sites: unknown[],
  retry: unknown[] = [],
  again: unknown[] = []
): SeatAskPlan {
  const out: SeatAskPlan = { ask: [], how: {}, refused: [] };
  for (const s of new Set(sites)) {
    if (!isSeatSite(s)) {
      out.refused.push({ site: String(s), reason: "not a seat site" });
      continue;
    }
    const rec = seats?.[s];
    if (!rec) {
      out.ask.push(s);
      out.how[s] = "first";
      continue;
    }
    if (again.includes(s)) {
      if (rec.error && !rec.answer) {
        out.ask.push(s);
        out.how[s] = "again";
      } else {
        out.refused.push({ site: s, reason: rec.answer ? "already answered for this search" : "not finished yet; asking again is offered only after a failure" });
      }
      continue;
    }
    if (retry.includes(s) && rec.error?.retry === true) {
      out.ask.push(s);
      out.how[s] = "retry";
      continue;
    }
    out.refused.push({
      site: s,
      reason: rec.error ? (rec.error.retry === true ? "already asked; press retry to ask again" : "already asked, and this error is not one to retry") : "already asked for this search",
    });
  }
  return out;
}

/**
 * The trace's "asked" reason: the model asked for, the attempt, and — for the reader's own re-ask —
 * that it was theirs, after a failure whose record says the first prompt may have reached the site.
 */
export function askedReason(choice: SeatChoice, attempt: number, how: SeatAskHow, prev?: SeatError): string {
  const parts = [choiceText(choice)];
  if (attempt > 1) parts.push(`attempt ${attempt}`);
  if (how === "retry") parts.push("the reader's retry, offered by the error");
  if (how === "again") {
    parts.push(
      prev?.sent === true
        ? "the reader's own re-ask after a failure that may have reached the site"
        : prev?.sent === false
          ? "the reader's own re-ask after a failure that sent nothing"
          : "the reader's own re-ask after a failure"
    );
  }
  return parts.join("; ").slice(0, 200);
}

// ---------- reading a request document ----------

export interface SeatLink {
  url: string;
  label: string;
}

export interface SeatAnswer {
  text: string;
  /**
   * Whether the answer carried a `links` key at all. A `done` answer can come back without one even
   * though the request said `links: true` (gemini, 2026-11-18); that is not "the site gave no links",
   * and the two are never folded together.
   */
  linksRead: boolean;
  links: SeatLink[];
  linksTruncated: boolean;
  /**
   * "text" when the answer came through an API that returns text only (bloomwinnow): the panel lists
   * the addresses written in it. Absent on answers through onebrowser's own route.
   */
  linksFrom?: "text";
  by: Record<string, unknown> | null;
  /** §5.2's `trace`: each status with the time its proof arrived. */
  steps: { status: string; at: string }[];
}

/** §5.3's error object, every name an open string: the lists in §5.3 are today's. */
export interface SeatError {
  code: string;
  message: string;
  kind: string | null;
  /** `detail.sent`: true when the input may have reached the site. Null when the error does not say. */
  sent: boolean | null;
  retry: boolean;
  retryAfterSec: number | null;
}

/**
 * A seat document's state, as the page needs it. `queued` is our own write not yet claimed;
 * `waiting` is claimed and waiting for the runner (§5.9); then `running`, `done`, `failed`. A status
 * this code does not know is kept as given, never folded into a known one; `unknown` means the
 * document is gone (its TTL) and no answer was stored.
 */
export type SeatState = "queued" | "waiting" | "running" | "done" | "failed" | "unknown" | (string & {});

export interface SeatRead {
  state: SeatState;
  startedAt: string | null;
  finishedAt: string | null;
  answer?: SeatAnswer;
  error?: SeatError;
}

const str = (x: unknown) => (typeof x === "string" ? x : "");
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

export function parseSeatAnswer(envelope: unknown): SeatAnswer | null {
  const e = obj(envelope);
  const r = obj(e?.response);
  if (!r) return null;
  const links = Array.isArray(r.links)
    ? (r.links as unknown[]).map(obj).filter((l): l is Record<string, unknown> => !!l && typeof l.url === "string" && /^https?:\/\//i.test(l.url as string)).map((l) => ({ url: l.url as string, label: str(l.label) }))
    : [];
  const steps = Array.isArray(e?.trace) ? (e!.trace as unknown[]).map(obj).filter(Boolean).map((t) => ({ status: str(t!.status), at: str(t!.at) })).filter((t) => t.status) : [];
  return { text: str(r.text), linksRead: Array.isArray(r.links), links, linksTruncated: r.linksTruncated === true, by: obj(r.by), steps };
}

export function parseSeatError(envelope: unknown): SeatError {
  const err = obj(obj(envelope)?.error) ?? {};
  const detail = obj(err.detail) ?? {};
  const after = typeof err.retryAfterSec === "number" ? err.retryAfterSec : typeof detail.retryAfter === "number" ? detail.retryAfter : null;
  return {
    code: str(err.code) || "error",
    message: str(err.message),
    kind: typeof detail.kind === "string" ? detail.kind : null,
    sent: typeof detail.sent === "boolean" ? detail.sent : null,
    retry: err.retry === true || obj(envelope)?.retry === true,
    retryAfterSec: after,
  };
}

/** A request document → its state. `doc` undefined means the document no longer exists. */
export function readSeatDoc(doc: Record<string, unknown> | undefined): SeatRead {
  if (!doc) return { state: "unknown", startedAt: null, finishedAt: null };
  const status = str(doc.status);
  const startedAt = typeof doc.startedAt === "string" ? doc.startedAt : null;
  const finishedAt = typeof doc.finishedAt === "string" ? doc.finishedAt : null;
  const base = { startedAt, finishedAt };
  switch (status) {
    case "pending":
      return { state: "queued", ...base };
    case "working":
      return { state: "waiting", ...base };
    case "running":
      return { state: "running", ...base };
    case "done": {
      const answer = parseSeatAnswer(doc.response);
      // A `done` with no answer we can read is not an answer; it is said as a failure we cannot name.
      return answer ? { state: "done", ...base, answer } : { state: "failed", ...base, error: { code: "unreadable", message: "", kind: null, sent: null, retry: false, retryAfterSec: null } };
    }
    case "error":
      return { state: "failed", ...base, error: parseSeatError(doc.response) };
    default:
      return { state: status || "unknown", ...base };
  }
}

export const isFinal = (s: SeatState) => s === "done" || s === "failed";

// ---------- the trace ----------

export interface SeatTraceEvent {
  stage: "seat";
  source: string;
  outcome: string;
  /** Epoch ms of the transition, made relative to the visit by the caller. */
  at: number;
  ms?: number;
  status?: string;
  reason?: string;
}

/**
 * The trace events for one site's move from `prev` to `next`: claimed, running, then finished or
 * failed, each once. A failure carries its code as status and onebrowser's sentence as reason; a
 * finished turn carries how long it ran.
 */
export function seatTransitions(site: string, prev: string | undefined, next: SeatRead, now: number): SeatTraceEvent[] {
  const order = ["queued", "waiting", "running", "done", "failed"];
  const was = prev ? order.indexOf(prev) : 0;
  const out: SeatTraceEvent[] = [];
  const at = (iso: string | null) => (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : now);
  if (was < 1 && order.indexOf(next.state) >= 1) out.push({ stage: "seat", source: site, outcome: "claimed", at: now });
  if (was < 2 && order.indexOf(next.state) >= 2 && next.startedAt) out.push({ stage: "seat", source: site, outcome: "running", at: at(next.startedAt) });
  if (next.state === "done" && prev !== "done") {
    // The turn's own steps (§5.2 `trace`: opened, selected, sent, generating …), each at the time its
    // proof arrived — the running statuses, from the record, not from our polling.
    for (const step of next.answer?.steps ?? []) {
      if (step.status === "finished") continue;
      out.push({ stage: "seat", source: site, outcome: step.status, at: at(step.at) });
    }
    const end = at(next.finishedAt);
    const start = next.startedAt ? at(next.startedAt) : null;
    out.push({ stage: "seat", source: site, outcome: "finished", at: end, ...(start !== null ? { ms: end - start } : {}) });
  }
  if (next.state === "failed" && prev !== "failed" && next.error) {
    out.push({ stage: "seat", source: site, outcome: "failed", at: at(next.finishedAt), status: next.error.kind ? `${next.error.code}/${next.error.kind}` : next.error.code, ...(next.error.message ? { reason: next.error.message.slice(0, 200) } : {}) });
  }
  if (next.state === "unknown" && prev !== "unknown") out.push({ stage: "seat", source: site, outcome: "unknown", at: now, reason: "the request is gone and no answer was stored" });
  if (!order.includes(next.state) && next.state !== "unknown" && prev !== next.state) out.push({ stage: "seat", source: site, outcome: next.state, at: now });
  return out;
}

// ---------- the catalog ----------

/** One of the chat mode's models, as the catalog lists it (§5.4). */
export interface SeatModel {
  label: string;
  /** What the site calls the model, where the picker says; null for a router such as "Default". */
  names: string | null;
  /** The submenu it sits in: `[]` at the top level, `["More models"]` under that entry. */
  path: string[];
  /** On the operator's plan, refused `unavailable` kind `locked` (§5.1). Shown, never chosen. */
  locked: boolean;
}

/** One level of a site's level table (§5.4 `levels`), with the search tool of the mode it names. */
export interface LevelSeat {
  mode: string;
  modelLabel: string;
  effort: string | null;
  /** That mode's tool whose `does` is search, by label, when the catalog lists one. */
  searchTool: string | null;
}

export interface SeatSiteView {
  site: string;
  drivable: boolean;
  reason: string | null;
  /** 1-5 → how that level reads in the panel: the catalog's model label (and, through bloomwinnow, its effort and mode). */
  levels: Record<string, string>;
  /**
   * 1-5 → what the catalog's level table names, in whatever mode it names it, for a transport that
   * asks by level across modes (bloomwinnow's `priority`). Absent on the direct route, whose
   * `levels` holds only the levels of the mode it asks in.
   */
  levelSeats?: Record<string, LevelSeat>;
  /** The chat mode's models: top-level entries first, then submenu entries, each group in catalog order. */
  models: SeatModel[];
  /** The first unlocked top-level model, else the first unlocked one; null when none can be chosen. */
  defaultModel: string | null;
  /** The chat mode's tool whose `does` is search, by label, when the catalog lists one. */
  searchTool: string | null;
  readAt: string | null;
  /** The mode the models are listed from: `chat`, or the mode a transport asks the site in. */
  mode: string;
  /**
   * The modes the catalog marks `temporary: false`: modes that run only in an ordinary chat, where
   * bloomwinnow cannot grade or synthesise (chatgpt.com `work` today). A seat asked in one is asked
   * alone, never in a council with others (`groupRuns`, seatflow.ts). Read from the field, never
   * from a site or mode name; a mode that does not say is not listed.
   */
  noTemporaryModes: string[];
  /** One plain line about the mode, when there is something to say (gemini asked in chat, not task). */
  note: string | null;
}

/**
 * `seat_catalog`'s answer as the panel needs it. A site is drivable only if the mode it is asked in
 * is. `modeFor` names that mode per site (default `chat`, onebrowser's own route); bloomwinnow's
 * transport asks chatgpt.com in `work`, so its models are that mode's. `notes` adds a line per site.
 *
 * **A mode the catalog says it is refusing is not offered.** The mini publishes `refusing` on a mode
 * every request to which it will turn away (chatgpt.com `work` on 2026-11-22: its connector tool is
 * on by default and only a request allowed to act may leave it on; all three seats of the first real
 * run failed, this one for that published reason). `fallbackFor` names the mode a site is asked in
 * instead, with the line that says so; with no usable fallback the site is shown not drivable with
 * the mini's own sentence. The view's `mode` is the mode actually asked, and travels with the ask.
 */
export function catalogView(
  envelope: unknown,
  modeFor: (site: string) => string = () => "chat",
  notes: Record<string, string> = {},
  fallbackFor: (site: string) => { mode: string; note: string } | null = () => null
): SeatSiteView[] {
  const sites = Array.isArray(obj(envelope)?.sites) ? ((obj(envelope)!.sites as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[]) : [];
  return sites.map((s) => {
    const cat = obj(s.catalog) ?? {};
    const byMode = Array.isArray(s.byMode) ? (s.byMode as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[] : [];
    const modes = Array.isArray(cat.modes) ? (cat.modes as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[] : [];
    const refusingIn = (id: string) => obj(modes.find((m) => m.id === id)?.refusing);
    const asked = modeFor(str(s.site));
    const refused = refusingIn(asked);
    const alt = refused ? fallbackFor(str(s.site)) : null;
    const altOk = !!alt && alt.mode !== asked && modes.some((m) => m.id === alt.mode) && !refusingIn(alt.mode) && byMode.find((m) => m.mode === alt.mode)?.drivable === true;
    const want = altOk ? alt!.mode : asked;
    const chatMode = byMode.find((m) => m.mode === want);
    const stuck = !!refused && !altOk;
    const drivable = s.drivable === true && (chatMode ? chatMode.drivable === true : true) && !stuck;
    const reason = drivable ? null : stuck ? str(refused!.message) || `this site's ${asked} mode is refusing requests` : str(chatMode && chatMode.drivable !== true ? chatMode.reason : s.reason) || null;
    const levels: Record<string, string> = {};
    const lv = obj(cat.levels) ?? {};
    for (const [k, v] of Object.entries(lv)) {
      const o = obj(v);
      if (o && o.mode === want && /^[1-5]$/.test(k)) levels[k] = str(o.modelLabel) || `level ${k}`;
    }
    const chat = modes.find((m) => m.id === want);
    const tools = Array.isArray(chat?.tools) ? (chat!.tools as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[] : [];
    const search = tools.find((t) => t.does === "search");
    const modelsOf = (mode: Record<string, unknown> | undefined): SeatModel[] => {
      const raw = Array.isArray(mode?.models) ? ((mode!.models as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[]) : [];
      const all: SeatModel[] = raw
        .filter((m) => typeof m.label === "string" && /\S/u.test(m.label as string))
        .map((m) => ({
          label: m.label as string,
          names: typeof m.names === "string" ? m.names : null,
          path: Array.isArray(m.path) ? (m.path as unknown[]).filter((x): x is string => typeof x === "string") : [],
          locked: m.state === "locked",
        }));
      return [...all.filter((m) => m.path.length === 0), ...all.filter((m) => m.path.length > 0)];
    };
    const firstFree = (ms: SeatModel[]) => (ms.find((m) => !m.locked && m.path.length === 0) ?? ms.find((m) => !m.locked))?.label ?? null;
    const models = modelsOf(chat);
    // Off `chat` (bloomwinnow's chatgpt.com `work`), "Default" carries a ladder whose stop must be
    // chosen (bloomwinnow §14.7a) and googlong sends no effort, so it is never the default there.
    const defaultModel = want === "chat" ? firstFree(models) : firstFree(models.filter((m) => m.label !== "Default"));
    const noTemporaryModes = modes.filter((m) => m.temporary === false && typeof m.id === "string").map((m) => m.id as string);
    return {
      site: str(s.site), drivable, reason, levels, models, defaultModel, searchTool: search ? str(search.label) || null : null, readAt: str(s.readAt) || null,
      mode: want, noTemporaryModes, note: altOk ? alt!.note : (notes[str(s.site)] ?? null),
    };
  });
}

/**
 * A site's whole level table, kept to the levels a seat can be asked at now: the mini publishes
 * `levels` as `{ "1": { mode, modelLabel, effort }, … }` on each site's catalog (1.3.19-draft §5.4).
 *
 * A level is kept only where bloomwinnow would resolve it (its §15.14, subseats.ts): the mode is
 * one the catalog lists, not a coding mode (`address`), not long-running, not refusing, drivable
 * where `byMode` says; and the label is a model of that mode that is not locked. A level left out
 * here is not offered, so it cannot be chosen and then refused. Read at each `seatCatalog`; no copy
 * is kept, and bloomwinnow reads the table again itself at the request.
 */
export function levelSeats(siteEntry: unknown): Record<string, LevelSeat> {
  const s = obj(siteEntry) ?? {};
  const cat = obj(s.catalog) ?? {};
  const list = (x: unknown) => (Array.isArray(x) ? ((x as unknown[]).map(obj).filter(Boolean) as Record<string, unknown>[]) : []);
  const modes = list(cat.modes);
  const byMode = list(s.byMode);
  const out: Record<string, LevelSeat> = {};
  for (const [k, v] of Object.entries(obj(cat.levels) ?? {})) {
    const l = obj(v);
    if (!l || !/^[1-5]$/.test(k)) continue;
    const mode = str(l.mode);
    const modelLabel = str(l.modelLabel);
    if (!mode || !modelLabel) continue;
    const m = modes.find((x) => x.id === mode);
    if (!m || m.address || m.long === true || obj(m.refusing)) continue;
    const driven = byMode.find((x) => x.mode === mode);
    if (driven && driven.drivable !== true) continue;
    const model = list(m.models).find((x) => x.label === modelLabel);
    if (!model || model.state === "locked") continue;
    const search = list(m.tools).find((t) => t.does === "search");
    out[k] = { mode, modelLabel, effort: str(l.effort) || null, searchTool: search ? str(search.label) || null : null };
  }
  return out;
}

/** `health.seats` (§5.12), defensively: everything optional, nothing assumed. */
export interface SeatHealth {
  taking: boolean | null;
  busy: boolean | null;
  driver: { ok: boolean; why?: string } | null;
  budget: { used: number; limit: number } | null;
  googlong: { used: number; limit: number } | null;
}

export function seatHealth(envelope: unknown): SeatHealth | null {
  const s = obj(obj(envelope)?.seats);
  if (!s) return null;
  const pair = (x: unknown) => {
    const o = obj(x);
    return o && typeof o.used === "number" && typeof o.limit === "number" ? { used: o.used, limit: o.limit } : null;
  };
  const d = obj(s.driver);
  return {
    taking: typeof s.taking === "boolean" ? s.taking : null,
    busy: typeof s.busy === "boolean" ? s.busy : null,
    driver: d && typeof d.ok === "boolean" ? { ok: d.ok, ...(typeof d.why === "string" ? { why: d.why } : {}) } : null,
    budget: pair(s.budget),
    googlong: pair(s.googlong),
  };
}
