/**
 * The right panel's seats, on the reader's side: what onebrowser's seat route returns
 * (`functions/src/seats.ts`, contract §5 and §5.12 — agreed, not built on 2026-11-17), as lines.
 *
 * Every sentence here is held to the same discipline as `duo.ts`: say what the record says and no
 * more. A failure whose record does not say whether the prompt reached the site claims neither way;
 * "nothing was sent" is said only where `detail.sent` is `false`, and "may have reached" only where
 * it is `true`. onebrowser's own error sentence is shown as given — §5.3 makes it theirs, written for
 * the operator, never page text — with its code and kind beside it as open strings.
 */

export const SEAT_SITES = ["gemini.google.com", "claude.ai", "chatgpt.com"] as const;

/** One of a site's chat-mode models, as the catalog lists it. */
export interface SeatModel {
  label: string;
  names: string | null;
  /** `[]` at the top level; `["More models"]` inside that submenu. */
  path: string[];
  locked: boolean;
}

export interface SeatSiteView {
  site: string;
  drivable: boolean;
  reason: string | null;
  /** 1-5 → how that level reads here: the level table's model (and, through bloomwinnow, its effort and mode). */
  levels: Record<string, string>;
  /** Through bloomwinnow: 1-5 → the mode and search tool the level table names, sent with an ask at that level. */
  levelSeats?: Record<string, { mode: string; modelLabel: string; effort: string | null; searchTool: string | null }>;
  /** Top-level models first, then submenu entries. */
  models: SeatModel[];
  defaultModel: string | null;
  searchTool: string | null;
  readAt: string | null;
  /** The mode the site is asked in (`chat`; chatgpt.com `work` through bloomwinnow). Absent from older servers. */
  mode?: string;
  /**
   * The modes the catalog marks `temporary: false` (chatgpt.com `work` today): a seat asked in one goes
   * alone when others are asked with it, since bloomwinnow cannot grade it with them. Absent from older servers.
   */
  noTemporaryModes?: string[];
  /** One plain line about the mode (gemini asked in chat, not task). */
  note?: string | null;
}

export interface SeatHealth {
  taking: boolean | null;
  busy: boolean | null;
  driver: { ok: boolean; why?: string } | null;
  budget: { used: number; limit: number } | null;
  googlong: { used: number; limit: number } | null;
}

export interface SeatCatalog {
  status: string;
  sites: SeatSiteView[];
  health: SeatHealth | null;
  reason?: string;
  /** Which transport an ask goes through: onebrowser directly, or the bloomwinnow API. */
  transport?: "onebrowser" | "bloomwinnow";
  /** Through bloomwinnow: this key's daily run ceiling and the runs started today; null when unread. */
  bwKey?: { dailyLimit: number; usedToday: number } | null;
}

export interface SeatLink {
  url: string;
  label: string;
}

export interface SeatAnswer {
  text: string;
  /** Whether the answer carried a `links` key. Absent on answers stored before the field was recorded. */
  linksRead?: boolean;
  links: SeatLink[];
  linksTruncated: boolean;
  /** "text": the answer came through an API that returns text only; its addresses are read from it. */
  linksFrom?: "text";
  by: Record<string, unknown> | null;
  steps: { status: string; at: string }[];
}

export interface SeatError {
  code: string;
  message: string;
  kind: string | null;
  sent: boolean | null;
  retry: boolean;
  retryAfterSec: number | null;
}

/** What was asked for: the catalog's model label, or a level where the site has a table. */
export type SeatChoice = { modelLabel: string } | { level: number };

export interface SeatSiteStatus {
  site: string;
  state: string;
  askedAt: number;
  attempt: number;
  choice?: SeatChoice;
  startedAt: string | null;
  finishedAt: string | null;
  answer?: SeatAnswer;
  error?: SeatError;
  transport?: "onebrowser" | "bloomwinnow";
  route?: string;
  /** bloomwinnow: the run this site is a seat of; its place in that run's ranking (when ranked against others); asked alone. */
  runKey?: string;
  rank?: number;
  of?: number;
  majorityGrade?: string | null;
  alone?: boolean;
  /** Why it was asked alone, in the server's words, when not because it was asked again. */
  aloneWhy?: string;
}

/** A finished run's one answer and how it ended, in bloomwinnow's terms (functions/src/bloomwinnow.ts `RunOutcome`). */
export interface SeatRunOutcome {
  status: string;
  finished: boolean;
  output: { from: string; text: string; site: string | null; model: string; answer: SeatAnswer } | null;
  ranking: { site: string; rank: number; majorityGrade: string | null }[];
  noSynthesis: string | null;
  lines: string[];
  error: string | null;
}

/** One bloomwinnow run on this search, as `seatStatus` reports it. */
export interface SeatRun {
  key: string;
  sites: string[];
  alone: boolean;
  askedAt: number;
  /** "starting", "running", "done", "failed". */
  state: string;
  /** bloomwinnow's turn status as last read; `parked` and `waking` are long and normal. */
  status: string | null;
  wakeAt: string | null;
  outcome: SeatRunOutcome | null;
  error?: SeatError;
}

/** The line saying which model a site was asked for — what was sent, not what the site says it used. */
export function askedLine(c: SeatChoice | undefined): string | null {
  if (!c) return null;
  return "modelLabel" in c ? `asked for ${c.modelLabel}` : `asked at level ${c.level}`;
}

/** Where the reader's last pick for a site is remembered, in this browser only. */
export const modelKey = (site: string) => `googlong.seatModel.${site}`;

/**
 * The model a site's select starts on: the reader's last pick if the catalog still lists it and it
 * is not locked, else the catalog's default (the first unlocked top-level model). A pick from a
 * catalog that has since changed falls back quietly; it is never sent.
 */
export function pickModel(view: Pick<SeatSiteView, "models" | "defaultModel">, stored: string | null): string | null {
  if (stored && view.models.some((m) => m.label === stored && !m.locked)) return stored;
  return view.defaultModel;
}

/** Whether any site's catalog has a level table; only then is a level offered at all. */
export const anyLevels = (views: SeatSiteView[]) => views.some((v) => Object.keys(v.levels).length > 0);

/**
 * The operator's scale (2026-11-18): one setting for the press, the same shorthand bloomwinnow's
 * priority uses. What each number is at each site is the operator's own table at the mini, shown
 * beside the site; these words name only the aim.
 */
export const LEVEL_NAMES: Record<number, string> = { 1: "free", 2: "speed", 3: "balance", 4: "value", 5: "intelligence" };

/** Where the last level is remembered, in this browser only; `BY_HAND` for models chosen by hand. */
export const LEVEL_KEY = "googlong.seatLevel";
export const BY_HAND = "by-hand";

/** The levels some offered site has, in order. */
export const levelsOffered = (views: SeatSiteView[]): number[] => [1, 2, 3, 4, 5].filter((n) => views.some((v) => v.levels[String(n)]));

/**
 * The level the select starts on: the reader's last one if a site still has it; models by hand if
 * that was their last choice; otherwise 3 (the middle of the scale) where a site has it, else the
 * nearest level below or above. Null (by hand) when no site has a level table.
 */
export function initialLevel(views: SeatSiteView[], stored: string | null): number | null {
  const have = levelsOffered(views);
  if (have.length === 0 || stored === BY_HAND) return null;
  const last = stored !== null && /^[1-5]$/.test(stored) ? Number(stored) : null;
  if (last !== null && have.includes(last)) return last;
  return [3, 2, 4, 1, 5].find((n) => have.includes(n)) ?? null;
}

/**
 * The choice sent for one site: its level when the reader chose a level and this site's catalog has
 * it; otherwise its model. Null when neither is available — then the site is not asked.
 */
export function choiceFor(view: SeatSiteView, level: number | null, model: string | null): SeatChoice | null {
  if (level !== null && view.levels[String(level)]) return { level };
  if (model && view.models.some((m) => m.label === model && !m.locked)) return { modelLabel: model };
  return null;
}

/** Minutes and seconds, for an elapsed time a reader glances at. */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return `${m} min ${String(s % 60).padStart(2, "0")} s`;
}

/** One site's state, as one line. `now` is the page's clock; times from the record are ISO. */
export function stateLine(st: SeatSiteStatus, now: number): string {
  const since = (iso: string | null, fallback: number) => now - (iso && Number.isFinite(Date.parse(iso)) ? Date.parse(iso) : fallback);
  // Through bloomwinnow the run view does not say whether a seat's turn has started: its response is
  // "awaiting" from the request's write to its close. So the two are never told apart here.
  // When the view carries the request's own state (`bridge.state`), "queued" and "running" are said;
  // without it, "waiting" covers both and says so.
  if (st.transport === "bloomwinnow") {
    if (st.state === "starting") return `being sent to bloomwinnow · ${elapsed(now - st.askedAt)}`;
    if (st.state === "waiting") return `waiting for the browser or running · ${elapsed(now - st.askedAt)} since asked (bloomwinnow does not say which)`;
    if (st.state === "queued") return `waiting for the browser · ${elapsed(now - st.askedAt)} since asked`;
    if (st.state === "running") return `running for ${elapsed(since(st.startedAt, st.askedAt))} · ${elapsed(now - st.askedAt)} since asked`;
    if (st.state === "failed" && st.error?.code === "ceiling") return "not asked: today's run ceiling for this key is reached";
    if (st.state === "done") return "answered";
  }
  switch (st.state) {
    case "queued":
      return `asked ${elapsed(now - st.askedAt)} ago — waiting for onebrowser to pick it up`;
    case "waiting":
      return `waiting for the browser for ${elapsed(now - st.askedAt)} — sites go one at a time, behind any other caller's`;
    case "running":
      return `in progress for ${elapsed(since(st.startedAt, st.askedAt))}`;
    case "done": {
      const start = st.startedAt && Number.isFinite(Date.parse(st.startedAt)) ? Date.parse(st.startedAt) : null;
      const end = st.finishedAt && Number.isFinite(Date.parse(st.finishedAt)) ? Date.parse(st.finishedAt) : null;
      return start !== null && end !== null ? `answered in ${elapsed(end - start)}` : "answered";
    }
    case "failed":
      return "did not finish";
    case "unknown":
      return "the request is gone and no reply was stored; what happened is not known";
    default:
      return `status “${st.state}”`;
  }
}

/**
 * What a failure says about the prompt, from `detail.sent` and nothing else. Null when the record
 * does not say — and then nothing is said either way.
 */
export function sentLine(e: SeatError): string | null {
  if (e.sent === true) return "the prompt may have reached the site";
  if (e.sent === false) return "nothing was sent to the site";
  return null;
}

/** onebrowser's sentence, with the code and kind beside it — both open strings, shown as given. */
export function errorLine(e: SeatError): string {
  const tag = e.kind ? `${e.code} · ${e.kind}` : e.code;
  return e.message ? `${e.message} (${tag})` : `(${tag})`;
}

/** Whether a manual retry may be offered: only where the error itself carries `retry: true`. */
export const canRetry = (st: SeatSiteStatus) => st.state === "failed" && st.error?.retry === true;

/**
 * Whether "ask again" may be offered: a finished failure whose error carries no retry. The reader's
 * press, never automatic; the server accepts it only where the stored state is a finished error.
 */
export const canAskAgain = (st: SeatSiteStatus) => st.state === "failed" && !!st.error && st.error.retry !== true;

/** The "ask again" button's own words: it uses another turn, and what the record says about the first prompt. */
export function askAgainLabel(e: SeatError): string {
  return e.sent === true
    ? "ask again — uses another turn; the first prompt may have reached the site"
    : "ask again — uses another turn";
}

/**
 * What happened to an answer's links, three cases told apart: the answer came without a links read
 * (no `links` key, though the request asked); the site gave none (`links: []`); or there are links,
 * shown as they are — then this says nothing. An answer stored before the distinction was recorded
 * says only that no links were recorded with it.
 */
/**
 * The links a site's own answer page showed that its text does not write out (bloomwinnow's links
 * as data, 2026-11-23): inline citations and source chips the four-line form leaves behind. One per
 * address (`urlKey`), only addresses `safe` accepts, in the site's order.
 */
export function extraLinks(a: SeatAnswer, safe: (u: string) => unknown): SeatLink[] {
  const seen = new Set(urlsInText(a.text).map(urlKey));
  const out: SeatLink[] = [];
  for (const l of a.links) {
    if (!safe(l.url)) continue;
    const k = urlKey(l.url);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

/** For an answer whose seat asked for links as data: what to say when there is nothing to list. Null otherwise. */
export function siteLinksNote(a: SeatAnswer): string | null {
  if (a.linksFrom === "text") return null;
  if (a.linksRead === false) return "the site's links were asked for and could not be read; the addresses above are those written in the answer";
  if (a.linksTruncated) return "the site's list of links was cut at 50";
  return null;
}

export function linksNote(a: SeatAnswer): string | null {
  if (a.links.length > 0) return null;
  if (a.linksFrom === "text") return "bloomwinnow returns the answer as text; the addresses below are read from it";
  if (a.linksRead === false) return "this answer came without a links read";
  if (a.linksRead === true) return "the site gave no links";
  return "no links were recorded with this answer";
}

/**
 * The http(s) addresses written in an answer's text — markdown links and bare addresses — in the
 * order they appear, once each. Shown only where the answer brought no links of its own, and marked
 * as taken from the text: they are the model's words, not anchors the page held.
 */
export function urlsInText(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`()\]]+(?:\([^\s<>"'`()]*\)[^\s<>"'`()\]]*)*/giu)) {
    const url = m[0].replace(/[.,;:!?*_~]+$/u, "");
    try {
      const u = new URL(url);
      if (u.protocol !== "http:" && u.protocol !== "https:") continue;
    } catch {
      continue;
    }
    if (seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * The `by` line: what the site says it used. Model names, effort, whether search was on, the chat
 * kind and memory — each only where the record holds it.
 */
export function byLine(by: Record<string, unknown> | null): string {
  if (!by) return "";
  const s = (x: unknown) => (typeof x === "string" && x ? x : null);
  const tools = Array.isArray(by.tools) ? (by.tools as unknown[]).filter((x): x is string => typeof x === "string") : null;
  const parts = [
    s(by.names) ?? s(by.label) ?? s(by.modelLabel),
    s(by.effort) ? `effort ${by.effort}` : null,
    tools ? (tools.includes("search") ? "web search on" : "no web search") : null,
    s(by.chat) ? `${by.chat} chat` : null,
    s(by.memory) ? `memory ${by.memory}` : null,
  ];
  return parts.filter(Boolean).join(" · ");
}

/** A URL in the form two lists are compared in: host without `www.`, no fragment, no trailing slash. */
export function urlKey(raw: string): string {
  try {
    const u = new URL(raw);
    u.hash = "";
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.hostname.replace(/^www\./, "").toLowerCase()}${path}${u.search}`;
  } catch {
    return raw.trim().toLowerCase();
  }
}

export function domainOf(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/**
 * For every link, how many sites cited it and whether the main results already hold it. A link two
 * sites cite is the one thing in the panel that is more than one model's say-so; a link already in
 * the results is not news. Both are marked, neither is a grade.
 */
export function linkMarks(sites: SeatSiteStatus[], resultUrls: string[]): { citedBy: Map<string, string[]>; inResults: Set<string> } {
  const citedBy = new Map<string, string[]>();
  for (const st of sites) {
    for (const l of st.answer?.links ?? []) {
      const k = urlKey(l.url);
      const who = citedBy.get(k) ?? [];
      if (!who.includes(st.site)) who.push(st.site);
      citedBy.set(k, who);
    }
  }
  const results = new Set(resultUrls.map(urlKey));
  const inResults = new Set([...citedBy.keys()].filter((k) => results.has(k)));
  return { citedBy, inResults };
}

/** The honest line under the button. */
export const TAKES_MINUTES =
  "Each site takes 3 to 4 minutes, and they go one at a time — longer when the browser is busy with another caller.";

/**
 * What a press through bloomwinnow will draw and how long it takes, said before the press: a council
 * of n bridge seats is 2n+1 of the mini's seat turns (each answers and grades; the top one writes),
 * one at a time at 3 to 4 minutes each, and ONE bloomwinnow run. One site is a council of one.
 */
export function bwBudgetLine(sites: string[]): string {
  const n = sites.length;
  if (n === 0) return "";
  const claude = sites.includes("claude.ai");
  if (n === 1) {
    return `One source: one bloomwinnow run and one of the mini's seat turns (bloomwinnow checks that 3 are left), about 4 minutes; nothing to synthesise from one source.${claude ? " The claude.ai seat's answer is a turn on your Claude allowance." : ""}`;
  }
  const turns = 2 * n + 1;
  const lands = Array.from({ length: n }, (_, i) => 4 * (i + 1));
  const at = lands.length > 1 ? `${lands.slice(0, -1).join(", ")} and ${lands[lands.length - 1]}` : String(lands[0]);
  return `${n} sources: one bloomwinnow run and ${turns} of the mini's 150 seat turns a day, one at a time at 3 to 4 minutes each. Sources land at about ${at} minutes; the synthesis at about ${turns * 3} to ${turns * 4}.${claude ? " The claude.ai seat answers, grades and may write: each a turn on your Claude allowance." : ""}`;
}

/** The key's runs left today, from `GET /v1/key`; null when unread. */
export function bwRunsLeftLine(k: { dailyLimit: number; usedToday: number } | null | undefined): string | null {
  if (!k) return null;
  return `${Math.max(0, k.dailyLimit - k.usedToday)} of ${k.dailyLimit} bloomwinnow runs left today`;
}

/** A run still going: what bloomwinnow says it is doing, and when a parked turn next wakes. */
export function runLine(r: SeatRun, now: number): string {
  const since = `${elapsed(now - r.askedAt)} since asked`;
  if (r.state === "starting") return `being sent to bloomwinnow · ${since}`;
  if (r.state === "failed") return r.error?.code === "ceiling" ? "not asked: today's run ceiling for this key is reached" : "the run did not start";
  if (r.state === "done") return "";
  const wake = r.wakeAt && Number.isFinite(Date.parse(r.wakeAt)) ? Date.parse(r.wakeAt) : null;
  switch (r.status) {
    case "parked":
      return `waiting on the browser between steps${wake !== null ? ` · next check ${wake > now ? `in ${elapsed(wake - now)}` : "due now"}` : ""} · ${since}`;
    case "waking":
      return `picking up again · ${since}`;
    case "grading":
      return `the seats are grading each other's answers · ${since}`;
    case "synthesizing":
      return `the top-ranked seat is writing the synthesis · ${since}`;
    case "responding":
      return `sources answering · ${since}`;
    case "queued":
      return `queued at bloomwinnow · ${since}`;
    default:
      return `${r.status ? `status “${r.status}”` : "started"} · ${since}`;
  }
}

/** The heading over a run's one answer: a synthesis, or the top answer standing (§13.4). */
export function outputHeading(o: SeatRunOutcome): string | null {
  if (!o.output) return null;
  if (o.output.from === "synthesis") return "Synthesis";
  if (o.output.from === "stands") return "The top answer stands";
  return null;
}

/** Who wrote it, by site and model as bloomwinnow names them. */
export function writerLine(o: SeatRunOutcome): string | null {
  if (!o.output || o.output.from !== "synthesis") return null;
  const model = o.output.model.startsWith("label:") ? o.output.model.slice(6) : o.output.model;
  return `written by ${o.output.site ?? "a seat"}${model ? ` (${model})` : ""}, the top-ranked seat that could write`;
}

/** A source's place in its run's ranking, with bloomwinnow's majority grade where it gives one. */
export function rankLabel(st: Pick<SeatSiteStatus, "rank" | "of" | "majorityGrade">): string | null {
  if (!st.rank || !st.of) return null;
  return `ranked ${st.rank} of ${st.of}${st.majorityGrade ? ` · majority grade ${st.majorityGrade}` : ""}`;
}

/**
 * Per site, the modes its catalog marks with no temporary chat, sent with an ask the way `routes`
 * is: the server compares each seat's final mode (after any hold) with this list, and a seat in one
 * goes alone when others are asked with it. Sites with none are left out.
 */
export function noTemporaryOf(views: SeatSiteView[]): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const v of views) if (v.noTemporaryModes?.length) out[v.site] = v.noTemporaryModes;
  return out;
}

/** What the level table names for a site asked at a level; null for a site asked by model, or with no table read. */
const levelSeatOf = (v: SeatSiteView, c: SeatChoice | undefined) => (c && "level" in c ? (v.levelSeats?.[String(c.level)] ?? null) : null);

/**
 * The mode each site is asked in, sent with an ask: for a site asked at a level, the mode its level
 * table names for that level; otherwise the mode the catalog view listed its models from.
 */
export function routesOf(views: SeatSiteView[], choices: Record<string, SeatChoice> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of views) {
    const mode = levelSeatOf(v, choices[v.site])?.mode ?? v.mode;
    if (mode) out[v.site] = mode;
  }
  return out;
}

/** The search tool named for each site, by label: that of the level's own mode for a site asked at a level. */
export function searchToolsOf(views: SeatSiteView[], choices: Record<string, SeatChoice> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const v of views) {
    const l = levelSeatOf(v, choices[v.site]);
    const tool = l ? l.searchTool : v.searchTool;
    if (tool) out[v.site] = tool;
  }
  return out;
}

/** What a panel ask will spend, from `health.seats.googlong`; null when health did not say. */
export function turnsLeftLine(h: SeatHealth | null): string | null {
  const g = h?.googlong;
  if (!g) return null;
  return `${Math.max(0, g.limit - g.used)} of ${g.limit} panel turns left today`;
}

/** Where the ticked sites are remembered, in this browser only: one list for the picker and the right panel. */
export const TICKS_KEY = "googlong.seatTicks";

/**
 * The sites ticked when the ticks first show: the remembered list, kept to the sites the catalog
 * calls drivable; on first use (nothing stored, or something unreadable), every drivable site.
 * A stored empty list is a choice and is kept.
 */
export function initialTicks(views: SeatSiteView[], stored: string | null): string[] {
  const drivable = views.filter((v) => v.drivable).map((v) => v.site);
  if (stored !== null) {
    try {
      const a: unknown = JSON.parse(stored);
      if (Array.isArray(a)) return a.filter((x): x is string => typeof x === "string" && drivable.includes(x));
    } catch {
      // unreadable: first use
    }
  }
  return drivable;
}

/**
 * How the search on screen was reached. Only a picker submission made in this page session can
 * ask the panel by itself; every other way in gets the "add panel search" control instead.
 */
export type Reached = "picker" | "reload" | "history" | "cached-reopen" | "refresh" | "url" | "no-picker";

/** What the picker's panel box says the search will do with the panel. */
export type PanelPick = { kind: "pick" | "other"; text: string } | { kind: "skip" };

/** The catalog as the picker holds it: still being read, or the answer. */
export type CatalogState = { status: "loading" } | SeatCatalog;

export type PanelDecision =
  | { ask: { sites: string[]; choices: Record<string, SeatChoice>; brief: string; searchTools: Record<string, string>; noTemporary: Record<string, string[]>; routes: Record<string, string> } }
  | { ask: null; why: string };

/**
 * Whether the search asks the panel by itself when it completes, and with what.
 *
 * The answer is "ask" only when every one of these holds: the search was reached by a picker
 * submission in this page session; a panel row (a brief or the "other" text) was chosen, not
 * "skip panel search"; the text is not blank; the catalog was read, is on, and says the panel is
 * taking asks; and at least one ticked site is drivable with a model it can be asked for. The brief
 * is the chosen text byte for byte. Any other case asks nothing and says why — the search itself
 * goes ahead either way, as a skip.
 */
export function panelDecision(o: {
  reached: Reached;
  panel: PanelPick;
  catalog: CatalogState | null;
  ticked: string[];
  models: Record<string, string | null>;
  level: number | null;
}): PanelDecision {
  if (o.reached !== "picker") return { ask: null, why: "only a search sent from the picker asks the panel by itself" };
  if (o.panel.kind === "skip") return { ask: null, why: "skip panel search was chosen" };
  if (!/\S/u.test(o.panel.text)) return { ask: null, why: "the panel's other box is empty" };
  const c = o.catalog;
  if (!c || c.status === "loading") return { ask: null, why: "what the panel offers was still being read" };
  if (c.status === "off") return { ask: null, why: "panel search is not switched on yet" };
  if (c.status !== "ok") return { ask: null, why: `what the panel offers could not be read${"reason" in c && c.reason ? `: ${c.reason}` : ""}` };
  const taking = c.health?.taking;
  if (taking === false) return { ask: null, why: "the panel is not taking asks now" };
  if (taking !== true) return { ask: null, why: "whether the panel is taking asks could not be read" };
  const choices: Record<string, SeatChoice> = {};
  for (const v of c.sites) {
    if (!o.ticked.includes(v.site) || !v.drivable) continue;
    const ch = choiceFor(v, o.level, o.models[v.site] ?? null);
    if (!ch) continue;
    choices[v.site] = ch;
  }
  const sites = Object.keys(choices);
  if (sites.length === 0) return { ask: null, why: "no site is ticked" };
  const asked = c.sites.filter((v) => sites.includes(v.site));
  return { ask: { sites, choices, brief: o.panel.text, searchTools: searchToolsOf(asked, choices), noTemporary: noTemporaryOf(c.sites), routes: routesOf(c.sites, choices) } };
}
