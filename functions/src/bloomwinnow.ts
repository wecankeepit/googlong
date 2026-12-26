import { MODEL_LABEL_MAX, SEAT_SITES, type SeatAnswer, type SeatError, type SeatLink, type SeatRead, type SeatSite } from "./seats.js";

export const BW_BASE = "https://bloomwinnow.web.app/v1";

/**
 * The longest prompt bloomwinnow takes (run.ts `MAX_PROMPT`, string length after its trim). Over
 * it the ask is refused on our side with a sentence; never cut.
 */
export const BW_PROMPT_MAX = 100_000;

export function bwPromptRefusal(prompt: string): string | null {
  const n = prompt.trim().length;
  if (n === 0) return "An empty prompt is not sent.";
  if (n > BW_PROMPT_MAX) return `This prompt is ${n} characters, over the ${BW_PROMPT_MAX} bloomwinnow takes; it was not sent, and it is never cut to fit.`;
  return null;
}

// ---------- the prompt (the operator's ruling 2 of 2026-11-18) ----------

/**
 * The wrapper for THIS transport (the direct route keeps `url-surfacing/1`). The operator's to
 * edit: change the wording, change the name. The reader's words go into the brackets byte-verbatim.
 * The last paragraph is there because bloomwinnow's synthesis writer sees this prompt as context and
 * its fixed task says nothing about URLs (bloomwinnow prompts.ts `synthesisMessages`).
 */
export const BW_TEMPLATE = "url-surfacing/2";
export const URL_SURFACING_2 = `I'm looking for the best resources on the internet about this: [{brief}]

Search the web, then reply with a numbered list of the 8 to 12 most relevant resources, most relevant first. Count anything worth real time: articles, essays, papers, books, reports, videos, podcasts, primary documents. Prefer the original source over a page that reports on it.

For each resource give exactly these four lines:
Title: the resource's own title, with its author or publisher and its year where known
URL: the full address written out as plain text on this line, starting with https:// — not only as a link, a citation marker or a footnote
What: one sentence on what this is: its form, who made it, and roughly how long it takes to read, watch or hear
Why: one sentence on what in it bears on my request and why it would repay the time, in terms of what it actually contains

List only resources you found in this search and whose address you have seen; never guess or reconstruct an address. If you know of something relevant but could not confirm its address, put it at the end under the heading "Unconfirmed", without a URL. No introduction and no closing remarks.

If you are combining or revising several answers to this request, the result must keep this same numbered four-line form, with every URL written out in full exactly as it was given.`;

/** The brief inside the template, byte-verbatim (split/join: a `$` in it is text, not a pattern). */
export const bwWrap = (brief: string) => URL_SURFACING_2.split("{brief}").join(brief);

// ---------- the council ----------

/**
 * The mode each site is asked in, until seats are named by provider and level. chatgpt.com `work`
 * is its agentic mode; claude.ai's cowork and chat are one mode, `chat`; gemini.google.com's `task`
 * is a long mode bloomwinnow refuses ("long-running modes are not built yet", §14.2a), so `chat`.
 */
export const BW_SEAT_ROUTE: Record<SeatSite, string> = {
  "chatgpt.com": "work",
  "claude.ai": "chat",
  "gemini.google.com": "chat",
};

/**
 * The modes a site may be asked in. The page sends the mode its catalog view named (`work`, or the
 * fallback while the mini publishes `work` as refusing); anything else is asked in `BW_SEAT_ROUTE`.
 */
export const BW_ROUTES: Record<SeatSite, string[]> = {
  "chatgpt.com": ["work", "chat"],
  "claude.ai": ["chat"],
  "gemini.google.com": ["chat"],
};

/** The mode one seat is asked in: the page's, when it is one the site may be asked in. */
export const bwRoute = (site: SeatSite, asked?: string | null): string => (asked && BW_ROUTES[site].includes(asked) ? asked : BW_SEAT_ROUTE[site]);

/**
 * Where a site is asked when the mini's catalog says its mode is refusing requests, and the line
 * the panel shows. chatgpt.com `work` refuses every request not allowed to act for the operator
 * (catalog `refusing.unless: "acting"`), and acting through the API is switched off at bloomwinnow
 * (§15.15), so until one of the two changes the site is asked in its chat mode.
 */
export const BW_FALLBACK: Partial<Record<SeatSite, { mode: string; note: string }>> = {
  "chatgpt.com": { mode: "chat", note: "asked in ChatGPT's chat mode: its Work mode takes only requests allowed to act for you, which the bloomwinnow API does not send yet" },
};

/** The one plain line the panel shows for a site not asked in its agentic mode. */
export const BW_ROUTE_NOTE: Partial<Record<SeatSite, string>> = {
  "gemini.google.com": "asked in Gemini's chat mode: its task mode is a long mode the browser does not drive yet",
};

/** Each site's seat id in the council: stable, so a response's `peerId` names its site. */
export const BW_PEER_ID: Record<SeatSite, string> = { "chatgpt.com": "chatgpt", "claude.ai": "claude", "gemini.google.com": "gemini" };

/**
 * `council.level` is bloomwinnow's GRADING CADENCE (§1.6, run-types `Level`): 2 = every grader
 * grades once, when all answers are in; 1 = progressive batches as answers arrive, which can cost
 * extra seat turns. It is NOT the operator's 1–5 scale for a press: that travels as `priority`, on
 * each seat named by provider (`bwSeat`).
 */
export const GRADING_CADENCE = 2;

/** The provider bloomwinnow knows each site's subscription by (its §15.14 `sub`). */
export const BW_SUB: Record<SeatSite, "openai" | "anthropic" | "google"> = { "chatgpt.com": "openai", "claude.ai": "anthropic", "gemini.google.com": "google" };

interface BwSeatCommon {
  id: string;
  /** Ask for the links the site's answer shows, as data (§15.13). Sent on every seat. */
  links: true;
  tools?: string[];
}

/** A seat named by site, mode and model label: the reader chose the model by hand. */
export interface BwLabelSeat extends BwSeatCommon {
  root: string;
  route: string;
  model: string;
}

/**
 * A seat named by provider and the operator's level (§15.14, switched on 2026-11-24). bloomwinnow
 * reads the mini's level table at the request and takes mode, model and effort from it. `mode` is
 * the mode the page's catalog read named for this level: sent so that a table changed since then is
 * refused in words ("in mode work, not chat") rather than run with a judge or a tool chosen for
 * another mode. No effort is sent; the level's own stands.
 */
export interface BwLevelSeat extends BwSeatCommon {
  sub: "openai" | "anthropic" | "google";
  priority: number;
  mode: string;
}

export type BwSeat = BwLabelSeat | BwLevelSeat;

/** What the page picks for one site: a level of the operator's scale, or a model label chosen by hand. */
export interface SeatPick {
  site: SeatSite;
  /** The model label, for a seat chosen by hand. Exactly one of this and `level`. */
  modelLabel?: string;
  /** 1 to 5, for a seat asked at a level. */
  level?: number;
  searchTool?: string | null;
  /** By hand: the mode to ask in, already through `bwRoute` (absent means `BW_SEAT_ROUTE`). By level: the mode the catalog's table named. */
  route?: string | null;
}

/**
 * **The one place a seat is spelled.** By level: `{sub, priority, mode}`, bloomwinnow resolving the
 * model and effort from the operator's table at the mini. By hand: `{root: "<site>@bridge", route,
 * model: "label:<the reader's pick>"}`. `tools`: chatgpt.com names the catalog's search tool by its
 * label (as the direct route sends it); the others none (gemini's chat takes `acceptSiteSearch`
 * from its catalog by itself).
 *
 * **No judge is named.** Since 2026-11-24 19:54Z bloomwinnow drops a `judge` sent on a subscription
 * seat and grades every seat as itself, on its own mode and model (handshake 848fd63). googlong used
 * to name chatgpt.com's chat mode as the judge for a Work seat; that workaround is gone, and a seat
 * whose mode cannot grade with others is asked alone instead (`groupRuns`, seatflow.ts).
 */
export function bwSeat(p: SeatPick): BwSeat {
  const byLevel = p.level !== undefined;
  if (byLevel && !(Number.isInteger(p.level) && p.level! >= 1 && p.level! <= 5)) throw new Error("level must be 1 to 5");
  if (byLevel && !(p.route && /\S/u.test(p.route))) throw new Error("a seat asked at a level names the mode its level table gave");
  if (!byLevel && (!p.modelLabel || !/\S/u.test(p.modelLabel) || p.modelLabel.length > MODEL_LABEL_MAX)) throw new Error("no valid model label for this site");
  const route = byLevel ? p.route! : bwRoute(p.site, p.route);
  const common = {
    id: BW_PEER_ID[p.site],
    // Every seat asks for its answer's links as data (§15.13). The operator's ruling, 2026-11-23:
    // an answer through a subscription's own browser "need[s] to be complete, including the url
    // sourcing". On gemini.google.com that means the mini opens each source chip (about 45 s each,
    // at most five), so a turn there can run about four minutes longer; the ruling accepts that.
    links: true as const,
    ...(p.site === "chatgpt.com" && p.searchTool ? { tools: [p.searchTool] } : {}),
  };
  return byLevel
    ? { ...common, sub: BW_SUB[p.site], priority: p.level!, mode: route }
    : { ...common, root: `${p.site}@bridge`, route, model: `label:${p.modelLabel}` };
}

/**
 * The body of one run: `url-surfacing/2` around the brief, and a council of the picked sites as
 * bridge seats, grading at cadence 2. No `cid`, no `wait`, no secretary (nothing is gated, §15.3).
 */
export function councilRunBody(brief: string, picks: SeatPick[]): { prompt: string; council: { peers: BwSeat[]; level: number } } {
  if (picks.length === 0) throw new Error("no seat to ask");
  const prompt = bwWrap(brief);
  const refusal = bwPromptRefusal(prompt);
  if (refusal) throw new Error(refusal);
  return { prompt, council: { peers: picks.map((p) => bwSeat(p)), level: GRADING_CADENCE } };
}

/** Seat turns a council of n bridge seats draws from the mini's day: two per seat and one to write (§14.8). */
export const seatTurnsFor = (n: number) => (n > 0 ? 2 * n + 1 : 0);

// ---------- the client ----------

export class BloomwinnowError extends Error {
  constructor(
    message: string,
    /** HTTP status, or 0 when nothing came back (a network failure, a timeout). */
    readonly status: number,
    readonly code: string
  ) {
    super(message);
  }
  /** Whether the failed POST may have started a run anyway: a 4xx did not; a 504 "nothing was started" did not; else unknown. */
  get mayHaveStarted(): boolean | null {
    if (this.status >= 400 && this.status < 500) return false;
    if (this.status === 504 && /nothing was started/i.test(this.message)) return false;
    return null;
  }
}

export type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface BwClient {
  start(body: unknown): Promise<BwRunView>;
  read(cid: string, tid: string): Promise<BwRunView>;
  /** `GET /v1/key`: this key's daily ceiling and the runs it started today (UTC). Spends nothing. */
  keyInfo(): Promise<{ dailyLimit: number; usedToday: number } | null>;
}

export interface BwResponse {
  peerId: string;
  eventId: string;
  model: string;
  path: string;
  status: string;
  text: string;
  error?: string;
  /**
   * While the seat waits on the bridge, its request's own state (apiview.ts `withBridgeState`):
   * `queued` (behind other requests) and `open` (offered, not taken) are waiting for the browser;
   * `working` and `running` are the mini on it. Absent: the view does not say.
   */
  bridge?: { state: string; openedAt?: string; startedAt?: string };
  /**
   * The links the site's answer showed, when the seat asked (§15.13). Absent: not asked, or the
   * answer carried no `links` key. `linksRead: false` beside an empty list: asked, and the read failed.
   */
  links?: SeatLink[];
  linksRead?: boolean;
  linksTruncated?: boolean;
}

/** A run as `GET /v1/runs/{cid}/{tid}` answers (§15.3; apiview.ts `runView`), the fields googlong reads. */
export interface BwRunView {
  cid: string;
  tid: string;
  status: string;
  finished: boolean;
  startedAt?: string;
  finishedAt?: string;
  error?: unknown;
  output: ({ from: string; text: string; peerId: string; model: string } & LinksRead) | null;
  responses: BwResponse[];
  ranking: { peerId: string; model: string; rank: number; majorityGrade?: string }[];
  synthesis?: { writerPeerId: string; model: string };
  stands?: { peerId: string; reason: string };
  dropped: { peerId: string; kind: string; reason: string }[];
  substitutions: { seat: string; from: string; to: string; reason: string; detail?: string }[];
  partial: string[];
  unjudged?: string;
  skipped: { graderPeerId: string; peerId: string; reason: string }[];
  answersOnly: string[];
  generating: { peerId: string; outcome?: string }[];
  /** While the turn is parked between legs (§14.4): when it next wakes. */
  parked?: { wakeAt: string };
}

const ID = /^[A-Za-z0-9_-]{1,64}$/;

/** The HTTP client. `key` is read only when a call is made, never at module load, and is never logged or put in an error. */
export function bwClient(o: { fetch: Fetch; key: () => string; base?: string; startTimeoutMs?: number; readTimeoutMs?: number }): BwClient {
  const base = o.base ?? BW_BASE;
  const call = async (method: string, path: string, body: unknown, timeoutMs: number): Promise<BwRunView> => {
    const view = runViewOf(await raw(method, path, body, timeoutMs));
    if (!view) throw new BloomwinnowError("bloomwinnow answered without a run", 200, "unreadable");
    return view;
  };
  const raw = async (method: string, path: string, body: unknown, timeoutMs: number): Promise<Record<string, unknown> | null> => {
    const key = o.key();
    if (!key) throw new BloomwinnowError("no bloomwinnow API key is set", 0, "no-key");
    let res: { status: number; text(): Promise<string> };
    try {
      res = await o.fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new BloomwinnowError(`bloomwinnow could not be reached: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300), 0, "network");
    }
    const got = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = got ? JSON.parse(got) : null;
    } catch {
      json = null;
    }
    const j = json && typeof json === "object" ? (json as Record<string, unknown>) : null;
    if (res.status < 200 || res.status >= 300) {
      const err = j?.error && typeof j.error === "object" ? (j.error as Record<string, unknown>) : null;
      const msg = typeof err?.message === "string" ? err.message : `HTTP ${res.status}`;
      throw new BloomwinnowError(msg.slice(0, 300), res.status, typeof err?.code === "string" ? err.code : `http-${res.status}`);
    }
    return j;
  };
  return {
    keyInfo: async () => {
      const j = await raw("GET", "/key", undefined, o.readTimeoutMs ?? 10_000);
      return j && typeof j.dailyLimit === "number" && typeof j.usedToday === "number" ? { dailyLimit: j.dailyLimit, usedToday: j.usedToday } : null;
    },
    start: (body) => call("POST", "/runs", body, o.startTimeoutMs ?? 55_000),
    read: (cid, tid) => {
      if (!ID.test(cid) || !ID.test(tid)) return Promise.reject(new BloomwinnowError("not a run id", 0, "bad-id"));
      return call("GET", `/runs/${cid}/${tid}`, undefined, o.readTimeoutMs ?? 20_000);
    },
  };
}

const str = (x: unknown) => (typeof x === "string" ? x : "");
const objs = (x: unknown): Record<string, unknown>[] => (Array.isArray(x) ? x.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r)) : []);
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);

type LinksRead = { links?: SeatLink[]; linksRead?: boolean; linksTruncated?: boolean };

/**
 * A response's (or the output's) links fields, defensively. No `links` key gives nothing: "not
 * asked" is never turned into an empty list. Only http(s) addresses of sane length are kept, at
 * most 50, which is bloomwinnow's own bound.
 */
export function linksOf(r: Record<string, unknown>): LinksRead {
  if (!Array.isArray(r.links)) return {};
  const links = objs(r.links)
    .filter((l) => typeof l.url === "string" && /^https?:\/\/\S+$/iu.test(l.url) && l.url.length <= 2000)
    .slice(0, 50)
    .map((l) => ({ url: l.url as string, label: str(l.label).slice(0, 300) }));
  return { links, linksRead: r.linksRead !== false, ...(r.linksTruncated === true ? { linksTruncated: true } : {}) };
}

/** The view, defensively: null when it has no run ids. Fields absent from the view read as empty. */
export function runViewOf(j: Record<string, unknown> | null): BwRunView | null {
  if (!j || !ID.test(str(j.cid)) || !ID.test(str(j.tid))) return null;
  const out = obj(j.output);
  const syn = obj(j.synthesis);
  const stands = obj(j.stands);
  return {
    cid: str(j.cid),
    tid: str(j.tid),
    status: str(j.status),
    finished: j.finished === true,
    ...(typeof j.startedAt === "string" ? { startedAt: j.startedAt } : {}),
    ...(typeof j.finishedAt === "string" ? { finishedAt: j.finishedAt } : {}),
    ...(j.error !== undefined ? { error: j.error } : {}),
    output: out ? { from: str(out.from), text: str(out.text), peerId: str(out.peerId), model: str(out.model), ...linksOf(out) } : null,
    responses: objs(j.responses).map((r) => {
      const b = obj(r.bridge);
      return {
        peerId: str(r.peerId), eventId: str(r.eventId), model: str(r.model), path: str(r.path), status: str(r.status), text: str(r.text),
        ...(typeof r.error === "string" ? { error: r.error } : {}),
        ...linksOf(r),
        ...(b && typeof b.state === "string" ? { bridge: { state: b.state, ...(typeof b.openedAt === "string" ? { openedAt: b.openedAt } : {}), ...(typeof b.startedAt === "string" ? { startedAt: b.startedAt } : {}) } } : {}),
      };
    }),
    ...(obj(j.parked) && typeof obj(j.parked)!.wakeAt === "string" ? { parked: { wakeAt: obj(j.parked)!.wakeAt as string } } : {}),
    ranking: objs(j.ranking)
      .filter((r) => typeof r.rank === "number")
      .map((r) => ({ peerId: str(r.peerId), model: str(r.model), rank: r.rank as number, ...(typeof r.majorityGrade === "string" ? { majorityGrade: r.majorityGrade } : {}) })),
    ...(syn ? { synthesis: { writerPeerId: str(syn.writerPeerId), model: str(syn.model) } } : {}),
    ...(stands ? { stands: { peerId: str(stands.peerId), reason: str(stands.reason) } } : {}),
    dropped: objs(j.dropped).map((d) => ({ peerId: str(d.peerId), kind: str(d.kind), reason: str(d.reason) })),
    substitutions: objs(j.substitutions).map((s) => ({ seat: str(s.seat), from: str(s.from), to: str(s.to), reason: str(s.reason), ...(typeof s.detail === "string" ? { detail: s.detail } : {}) })),
    partial: Array.isArray(j.partial) ? (j.partial as unknown[]).filter((x): x is string => typeof x === "string") : [],
    ...(typeof j.unjudged === "string" && j.unjudged ? { unjudged: j.unjudged } : {}),
    skipped: objs(j.skipped).map((s) => ({ graderPeerId: str(s.graderPeerId), peerId: str(s.peerId), reason: str(s.reason) })),
    answersOnly: Array.isArray(j.answersOnly) ? (j.answersOnly as unknown[]).filter((x): x is string => typeof x === "string") : [],
    generating: objs(j.generating).map((g) => ({ peerId: str(g.peerId), ...(typeof g.outcome === "string" ? { outcome: g.outcome } : {}) })),
  };
}

// ---------- reading a run onto the record ----------

const USABLE = new Set(["ok", "salvaged"]);

export const errorOf = (code: string, message: string, sent: boolean | null = null): SeatError => ({ code, message: message.slice(0, 500), kind: null, sent, retry: false, retryAfterSec: null });

const runErrorText = (e: unknown) => (typeof e === "string" ? e : obj(e) ? str(obj(e)!.message) || JSON.stringify(e).slice(0, 300) : "");

/**
 * An answer in the record's shape. With no `links` key (the seat did not ask, or the answer carried
 * none) the addresses are those written in the text: `linksFrom: "text"`. With one, the links are
 * the site's own, and `linksRead: false` says the read was asked for and failed.
 */
const answerOf = (text: string, model: string, path: string, l: LinksRead = {}): SeatAnswer => ({
  text,
  ...(l.links ? { linksRead: l.linksRead !== false, links: l.links, linksTruncated: l.linksTruncated === true } : { linksRead: false, links: [], linksTruncated: false, linksFrom: "text" as const }),
  by: { label: model.startsWith("label:") ? model.slice(6) : model, path }, steps: [],
});

/**
 * One source's state in a run, from its seat's response. A usable response with text → `done`
 * (copied as it turns ok, while the run goes on). An `error` counts only once the run has finished
 * (bloomwinnow sends a bridge call once more when trying again can help, §14.7b) or once the seat
 * is in `dropped` (§9.3: its respond ended in error and it leaves the matrix). Else `waiting`.
 */
export function sourceRead(v: BwRunView, peerId: string): SeatRead {
  const base = { startedAt: v.startedAt ?? null, finishedAt: null as string | null };
  const r = v.responses.find((x) => x.peerId === peerId);
  if (r && USABLE.has(r.status) && /\S/u.test(r.text)) return { state: "done", ...base, finishedAt: v.finished ? v.finishedAt ?? null : null, answer: answerOf(r.text, r.model, r.path, r) };
  const dropped = v.dropped.find((d) => d.peerId === peerId);
  if (dropped && (!r || !USABLE.has(r.status))) return { state: "failed", ...base, finishedAt: v.finishedAt ?? null, error: errorOf(`not graded · ${dropped.kind}`, dropped.reason || r?.error || "") };
  if (!v.finished) {
    // When the view carries the request's own state, say it; otherwise "waiting" (queued or running, unknown).
    const b = r?.bridge;
    if (b && (b.state === "queued" || b.state === "open")) return { state: "queued", ...base };
    if (b && (b.state === "working" || b.state === "running")) return { state: "running", ...base, startedAt: b.startedAt ?? b.openedAt ?? null };
    return { state: "waiting", ...base };
  }
  if (r?.status === "error") return { state: "failed", ...base, finishedAt: v.finishedAt ?? null, error: errorOf("seat_error", r.error || "") };
  if (r && USABLE.has(r.status)) return { state: "failed", ...base, finishedAt: v.finishedAt ?? null, error: errorOf("empty", "the answer came back empty") };
  return { state: "failed", ...base, finishedAt: v.finishedAt ?? null, error: errorOf(v.status === "error" ? "run_error" : "unreadable", runErrorText(v.error) || "the run finished without this source's answer") };
}

/** A finished run's one answer and how the run ended, in bloomwinnow's own terms. */
export interface RunOutcome {
  status: string;
  finished: boolean;
  /** `from`: "synthesis" (the writer's), "stands" (the top answer stands, §13.4), "response" (the best or only answer). */
  output: { from: string; text: string; site: string | null; model: string; answer: SeatAnswer } | null;
  /** Each seat's place, as bloomwinnow ranks it; its majority grade where it gives one (its letters, not ours). */
  ranking: { site: string; rank: number; majorityGrade: string | null }[];
  /** Why a finished run has no synthesis; null when it has one or is still going. */
  noSynthesis: string | null;
  /** The honest partial outcomes, one plain line each. */
  lines: string[];
  error: string | null;
}

/**
 * How the run stands. `sites` maps a seat id to its site. Lines come from the view's own fields:
 * `dropped` (§9.3), `substitutions` (§13.4), `partial` (§13.9), `unjudged` and `answersOnly` and
 * `skipped` (§13.3), `generating` (§13.6), `stands` (§13.4), `error`.
 */
export function runOutcome(v: BwRunView, sites: Record<string, string>): RunOutcome {
  const site = (peerId: string) => sites[peerId] ?? peerId;
  const lines: string[] = [];
  for (const d of v.dropped) lines.push(`${site(d.peerId)}: not graded · ${d.kind}${d.reason ? ` — ${d.reason}` : ""}`);
  for (const s of v.substitutions) lines.push(`${site(s.seat)}: ${s.from} replaced by ${s.to} (${s.reason}${s.detail ? `, ${s.detail}` : ""})`);
  for (const p of v.partial) lines.push(p);
  if (v.unjudged) lines.push(v.unjudged);
  if (v.answersOnly.length) lines.push(`${v.answersOnly.map(site).join(", ")}: answers only (does not grade)`);
  if (v.skipped.length) lines.push(`${v.skipped.length} grade${v.skipped.length === 1 ? "" : "s"} not asked: ${[...new Set(v.skipped.map((s) => s.reason))].join("; ")}`);
  for (const g of v.generating) lines.push(`${site(g.peerId)}: still generating${g.outcome ? ` (${g.outcome})` : ""}`);
  const error = v.status === "error" ? runErrorText(v.error) || "the run ended in error" : null;
  const output = v.output && /\S/u.test(v.output.text) ? { from: v.output.from, text: v.output.text, site: v.output.peerId ? site(v.output.peerId) : null, model: v.output.model, answer: answerOf(v.output.text, v.output.model, "", v.output) } : null;
  const n = Object.keys(sites).length;
  let noSynthesis: string | null = null;
  if (v.finished && output?.from !== "synthesis") {
    if (error) noSynthesis = `the run ended in error: ${error}`;
    else if (n === 1) noSynthesis = "one source, so there is nothing to synthesise";
    else if (v.unjudged) noSynthesis = `not judged: ${v.unjudged}`;
    else if (v.stands) noSynthesis = `the top answer stands: no seat could write the synthesis${v.stands.reason ? ` (${v.stands.reason})` : ""}`;
    else if (v.ranking.length === 1 && !v.ranking[0]!.majorityGrade) noSynthesis = "only one gradable answer, so nothing to compare or synthesise (#1 · only gradable answer)";
    else noSynthesis = "the run finished without a synthesis";
  }
  return {
    status: v.status,
    finished: v.finished,
    output,
    ranking: [...v.ranking].sort((a, b) => a.rank - b.rank).map((r) => ({ site: site(r.peerId), rank: r.rank, majorityGrade: r.majorityGrade ?? null })),
    noSynthesis,
    lines,
    error,
  };
}

/** The error code a 429 on POST is recorded under: not a failed search, the day's ceiling. */
export const CEILING_CODE = "ceiling";

/** The record's error for a POST that failed, saying only what the failure says about a run. */
export function startError(e: unknown): SeatError {
  // A 429 is the key's daily ceiling (or the account's cap, §3): its own plain state, nothing started.
  if (e instanceof BloomwinnowError && e.status === 429) return errorOf(CEILING_CODE, `today's run ceiling for this key is reached${e.message ? ` (bloomwinnow: ${e.message})` : ""}`, false);
  if (e instanceof BloomwinnowError) {
    const may = e.mayHaveStarted;
    const tail = may === null ? "; if a run started anyway, it is in bloomwinnow's history, marked with googlong's key" : "";
    return errorOf(e.code, `${e.message}${tail}`, may);
  }
  return errorOf("error", e instanceof Error ? e.message : String(e));
}

export const isBwSite = (x: unknown): x is SeatSite => typeof x === "string" && (SEAT_SITES as readonly string[]).includes(x);
