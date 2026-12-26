/**
 * Norag search on decision models: every page read by itself, by a model that only judges.
 *
 * The method is unchanged (noragsearch.ts): no retrieval step, no keyword prefilter, every document
 * read. What changes is who reads and how. The first engine put forty pages in one call to a small
 * text model, and a page's letter moved with its neighbours: between shuffles of one corpus the A
 * group overlapped 0.60. Here a page is judged alone, so there is nothing to shuffle, nothing to
 * salvage from broken JSON and no second round to steady the first.
 *
 *   1. **Judge.** One request a page: its text and three questions. A page longer than the model takes
 *      is judged in overlapping windows and keeps its best window's judgement; nothing is cut off.
 *   2. **Second opinion.** Pages the first model was unsure of, where the answer could change what the
 *      reader sees, are judged again by a second model. The page then shows both letters, and the
 *      app's own rule (the worse of two decides) orders them. Being unsure never demotes a page.
 *   3. **Evidence.** For the pages the reader will see, the model picks which of the page's own
 *      passages bears most on the question. The passage is shown word for word. No model writes
 *      anything, so there is no reason to disbelieve and no page text reaches a program with tools.
 *
 * Read as a stream: a page's text is dropped as soon as it is judged, so memory holds what is in
 * flight and never the corpus.
 */
import { RUBRIC, RUBRIC_VERSION, bodyOf, candidateHeader, type Grade } from "./grade.js";
import { sha1 } from "./common.js";
import { normalize } from "./query.js";
import { WHOLE, inScope, isWhole, scopeKey, type Scope } from "./scope.js";
import { readLines, textPath } from "./corpusLayout.js";
import { Limiter, checkedScope, jsonlGz, manifestStream, partsVersion, shardPath, type CorpusSource, type DocLine, type ManifestRow } from "./noragCorpus.js";
import { DecideError, listUsd, type Decider, type Decision, type Question } from "./decide.js";

/** Reads every page: the cheapest decision model with a published relevance record (PLAN, "Decision models and the full read"). */
export const FIRST_MODEL = "jev-1.16";
/** Reads again what the first was unsure of. */
export const SECOND_MODEL = "gemini-decision-2";
/** Bump when a question, a level or the way a letter is read from the probabilities changes. */
export const DECIDE_VERSION = "d1";

/**
 * One window. Jev answers a question over at most 32,000 tokens, state and question together; this
 * leaves room for the question and for a token count that is only an estimate.
 */
export const WINDOW_TOKENS = 24_000;
/** What two neighbouring windows share, so a passage cut by one is whole in the next. */
const OVERLAP_CHARS = 600;
/** The least the questions are taken to cost, billed once a window; a long query, repeated in each, makes them dearer. */
export const QUESTION_TOKENS = 650;
const questionTokens = (qs: Record<string, Question>) => Math.max(QUESTION_TOKENS, tokensOf(JSON.stringify(qs)));

/** Below this the first model's letter disagreed with others on two of five pages or more (docs/grader-comparison.md). */
export const SURE = 0.7;
/** Second opinions a search may ask for, the pages nearest the line first. */
export const SECOND_MAX = 200;
/** Pages given a passage: about what a reader looks through. */
export const EVIDENCE_MAX = 40;
/** What an estimate allows for the second opinions and the passages, as shares of the pages read. */
const SECOND_SHARE = 0.1;

// ---------- the questions ----------

/** RUBRIC's five lines, worst first, without their letters: the levels of the `score` question. */
export const LEVELS: string[] = RUBRIC.split("\n").map((l) => l.replace(/^[A-F] — /, "")).reverse();
const LETTERS: Grade[] = ["F", "D", "C", "B", "A"];

export function judgeQuestions(query: string): Record<string, Question> {
  return {
    grade: {
      type: "score",
      levels: LEVELS,
      instructions: `You are grading one page for a searcher who asked: ${query}

The input is the page: a bracketed line saying what it is and how long, its title and address, then its text.

Grade on substance, not on word overlap. A page that repeats the searcher's words and tells them nothing is at the bottom; a page that never uses their words but answers the question is at the top. Do not grade on length, on how well written it is, or on how authoritative the site looks, only on whether it bears on what was asked. Grade what the searcher gets for the time they would spend on the whole page. A page whose visible text is a login wall, a teaser or a navigation shell cannot be above the middle, whatever its title says.

Most pages of a site have no bearing on any one question. That is normal and not a sign of being harsh.

How well does this page serve what the searcher asked?`,
    },
    answers: {
      type: "noul",
      instructions: `A searcher asked: ${query}\n\nDoes the text of this page itself give them all or part of what they asked for?`,
    },
    sense: {
      type: "noul",
      instructions: `A searcher asked: ${query}\n\nIs this page about the same thing the searcher means, and not about something else that shares a name or words with it?`,
    },
  };
}

// ---------- a page as windows ----------

/**
 * Tokens, never underestimated by much: four characters of ASCII to one, and one a character for the
 * rest. Chinese runs near one a character; accented Latin is overcounted, which only makes a window smaller.
 */
export function tokensOf(s: string): number {
  let ascii = 0;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4 + (s.length - ascii));
}

/** The text cut into overlapping pieces of at most `max` tokens, at a line or sentence end where there is one. */
export function windowsOf(text: string, max: number = WINDOW_TOKENS): string[] {
  if (tokensOf(text) <= max) return [text];
  const out: string[] = [];
  let at = 0;
  while (at < text.length) {
    let end = at;
    let t = 0;
    while (end < text.length && t < max) t += text.charCodeAt(end++) < 128 ? 0.25 : 1;
    if (end < text.length) {
      // The last tenth is where a break may be taken; past that a cut mid-line is better than a small window.
      const floor = at + Math.floor((end - at) * 0.9);
      const piece = text.slice(floor, end);
      const nl = piece.lastIndexOf("\n");
      const stop = Math.max(piece.lastIndexOf(". "), piece.lastIndexOf("。"), piece.lastIndexOf("? "), piece.lastIndexOf("! "));
      const cut = nl > 0 ? nl : stop;
      if (cut > 0) end = floor + cut + 1;
      const c = text.charCodeAt(end - 1);
      if (c >= 0xd800 && c <= 0xdbff) end--;
    }
    out.push(text.slice(at, end));
    if (end >= text.length) break;
    let next = Math.max(at + 1, end - Math.min(OVERLAP_CHARS, Math.floor((end - at) / 4)));
    const c = text.charCodeAt(next);
    if (c >= 0xdc00 && c <= 0xdfff) next--;
    at = next > at ? next : end;
  }
  return out;
}

/** What the model is shown for each window of a page: the grader's own header, and which part this is. */
export function statesOf(row: ManifestRow, text: string, max: number = WINDOW_TOKENS): string[] {
  const words = typeof row.words === "number" ? row.words : 0;
  const cand = { url: row.url, title: row.title, kind: "page", words: words || null };
  const parts = windowsOf(text, max);
  if (parts.length === 1) return [bodyOf(cand, text, Infinity)];
  return parts.map((p, i) => `${candidateHeader(cand)} ${row.title || "(untitled)"}\n${row.url}\nThis is part ${i + 1} of ${parts.length} of the page.\n${p}`);
}

// ---------- reading a judgement ----------

export interface Judgement {
  grade: Grade;
  /** The average level, 0 (F) to 4 (A): what orders pages when a letter cannot. */
  score: number;
  confidence: number;
  answers: number;
  sense: number;
  model: string;
}

/**
 * The letter: the best one that at least half the probability stands at or above. Majority judgment,
 * as everywhere else in the app (order.ts), read over one judge's probabilities instead of a jury's
 * ballots. The single likeliest level was tried on the first decision model and ran a level harsh.
 */
export function letterOf(p: number[]): Grade {
  let above = 0;
  for (let i = p.length - 1; i > 0; i--) {
    above += p[i];
    if (above >= 0.5 - 1e-9) return LETTERS[i];
  }
  return LETTERS[0];
}

export function judgementOf(d: Decision): Judgement {
  const g = d.answers.grade;
  const a = d.answers.answers;
  const s = d.answers.sense;
  if (g?.type !== "score" || a?.type !== "noul" || s?.type !== "noul") throw new DecideError("bad", "a judgement without its three answers");
  return {
    grade: letterOf(g.probabilities),
    score: g.probabilities.reduce((n, p, i) => n + p * i, 0),
    confidence: Math.max(...g.probabilities),
    answers: a.p,
    sense: s.p,
    model: d.model,
  };
}

const shown = (g: Grade) => g === "A" || g === "B";

/**
 * Whether a second opinion could change what the reader sees: the first model was unsure and the page
 * is near the line between shown and not, or its own answers contradict each other.
 */
export function unsure(j: Judgement): boolean {
  if (j.confidence < SURE && j.score >= 1.5 && j.score <= 3.5) return true;
  if (shown(j.grade)) return j.sense < 0.5 || j.answers < 0.5;
  return j.answers >= 0.5 && j.sense >= 0.5 && j.score >= 1;
}

/** The unsure ones, nearest to the line between B and C first. */
export function secondPool<T extends { id: string; j: Judgement }>(rows: T[], max: number = SECOND_MAX): T[] {
  return rows
    .filter((r) => unsure(r.j))
    .sort((a, b) => Math.abs(a.j.score - 2.5) - Math.abs(b.j.score - 2.5) || a.id.localeCompare(b.id))
    .slice(0, max);
}

// ---------- the evidence ----------

/** Passages a page is offered as: a `choice` takes at most 255 options, one of them "none". */
export const PASSAGES_MAX = 240;
const PASSAGE_CHARS = 280;
/** A passage shown to the reader is cut at this length, at a word. */
const QUOTE_CHARS = 420;

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The text as consecutive passages, whole sentences each, few enough to be offered as options. */
export function passagesOf(text: string): string[] {
  const want = Math.max(PASSAGE_CHARS, Math.ceil(text.length / (PASSAGES_MAX * 0.8)));
  const out: string[] = [];
  let buf = "";
  const flush = () => {
    const t = buf.replace(/\s+/g, " ").trim();
    if (t) out.push(t);
    buf = "";
  };
  for (const { segment } of sentences.segment(text)) {
    buf += segment;
    if (buf.length >= want || /\n\s*$/.test(segment) && buf.trim().length >= want / 3) flush();
  }
  flush();
  // Many short lines (a table, a menu) can still be too many: neighbours are joined, none dropped.
  if (out.length <= PASSAGES_MAX) return out;
  const n = Math.ceil(out.length / PASSAGES_MAX);
  return Array.from({ length: Math.ceil(out.length / n) }, (_, i) => out.slice(i * n, i * n + n).join(" "));
}

export function evidenceAsk(query: string, title: string, passages: string[]): { state: string; questions: Record<string, Question> } {
  return {
    state: `${title}\n\n${passages.map((p, i) => `[p${i + 1}] ${p}`).join("\n")}`,
    questions: {
      passage: {
        type: "choice",
        // Labels only: the text is in the state once, and what is offered twice is billed twice.
        options: Object.fromEntries([["none", "no passage bears on it"], ...passages.map((_, i) => [`p${i + 1}`, `passage ${i + 1}`])]),
        instructions: `A searcher asked: ${query}\n\nThe input is one page as numbered passages. Which single passage, read alone, shows best what this page gives that searcher? Prefer a passage that states something over a heading, a menu or a promise of what follows. Answer "none" when no passage bears on it.`,
      },
    },
  };
}

function quoteOf(p: string): string {
  if (p.length <= QUOTE_CHARS) return p;
  const cut = p.slice(0, QUOTE_CHARS);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > QUOTE_CHARS / 2 ? cut.slice(0, sp) : cut).trimEnd()}…`;
}

// ---------- the estimate ----------

export interface DecideEstimate {
  docs: number;
  inputTokens: number;
  /** At list price: what a plan counts against its allowance, or what money would pay. */
  listUsd: number;
}

/** From the figures alone, before a byte is read. An upper bound on an ordinary corpus. */
export function estimateDecide(t: { docs: number; tokensEst: number }, first: number, second: number, query = ""): DecideEstimate {
  // A text of w windows pays for its questions w times and for w - 1 overlaps.
  const windows = t.docs + Math.floor(t.tokensEst / WINDOW_TOKENS);
  const read = t.tokensEst * 1.05 + windows * (questionTokens(judgeQuestions(query)) + 60);
  const avg = t.docs > 0 ? read / t.docs : 0;
  const again = Math.min(SECOND_MAX, Math.ceil(t.docs * SECOND_SHARE)) * avg;
  const evidence = Math.min(EVIDENCE_MAX, t.docs) * Math.min(avg * 1.4, WINDOW_TOKENS * 1.2);
  return { docs: t.docs, inputTokens: Math.round(read + again + evidence), listUsd: listUsd(read + evidence, first) + listUsd(again, second) };
}

// ---------- the run ----------

/** `closed`: the lane was switched off, or stopped answering, part way. */
export type StopReason = "ceiling" | "deadline" | "allowance" | "closed";

const STOP_WORDS: Record<StopReason, string> = {
  ceiling: "spend ceiling reached before this was read",
  deadline: "deadline reached before this was read",
  allowance: "the plan's allowance ran out before this was read",
  closed: "the reader stopped answering before this was read",
};

export interface DecideRow {
  id: string;
  url: string;
  title: string;
  grade: Grade;
  /** The second model's letter, when the first was unsure. */
  grade2?: Grade;
  score: number;
  confidence: number;
  /** The page's own words that bear most on the question; absent when no passage does, or none was asked for. */
  quote?: string;
  words: number;
  minutes: number;
  alsoAt?: string[];
}

export interface DecideProgress {
  phase: "judging" | "second" | "evidence" | "done";
  docs: number;
  judged: number;
  /** Pages in the phase under way, for the second and third. */
  of: number;
  done: number;
  listUsd: number;
  costUsd: number;
  tokens: number;
  concurrency: number;
  rateLimited: number;
}

export interface DecideResult {
  scope: Scope;
  /** Every in-scope document, exactly once: a grade or a reason. */
  graded: Map<string, DecideRow>;
  ungraded: { id: string; url: string; title: string; reason: string }[];
  spread: Record<string, number>;
  stopped: StopReason | null;
  /** When the plan's allowance returns, when that is what stopped the read. */
  resetsAt: string | null;
  second: { model: string; pool: number; judged: number; changed: number };
  evidence: { asked: number; found: number };
  /** Second opinions and passages that failed and might not have: an answer with any is shown, not kept. */
  unfinished: number;
  stats: {
    firstModel: string;
    docs: number;
    windows: number;
    calls: number;
    tokensIn: number;
    costUsd: number;
    listUsd: number;
    ms: number;
    tokensPerMinute: number;
    callMsP50: number;
    callMsP90: number;
    peak: number;
    rateLimited: number;
    transient: number;
    refused: number;
    badLines: number;
  };
}

export interface DecideOpts {
  query: string;
  decider: Decider;
  /** List prices per million input tokens, for the ceiling. */
  prices: { first: number; second: number };
  firstModel?: string;
  /** null: no second opinions (its model is not served). */
  secondModel?: string | null;
  /** In list-price dollars: what the read may take from the plan's allowance. */
  ceilingUsd: number;
  deadlineAt: number;
  concurrency?: { start: number; max: number };
  wpm?: number;
  scope?: Scope;
  onProgress?: (p: DecideProgress) => void;
  /** Test seams. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  windowTokens?: number;
}

const MAX_ATTEMPTS = 6;
/** Failed calls with no answer between them after which nobody is there: more than every request in flight failing at once. */
const DEAD_AFTER = 100;
/** The plan's key unreadable this many times running, a few seconds apart, is final (bloomwinnow's manager's figure). Every call in flight at one moment is one time. */
const KEY_TRIES = 10;
const KEY_WAIT_MS = 4_000;
/** Pages read ahead of the judge, in multiples of the requests allowed at once. */
const READ_AHEAD = 2;

class Stop extends Error {
  constructor(readonly reason: StopReason) {
    super(STOP_WORDS[reason]);
  }
}

/** Nobody answered at all: the search fails, with nothing taken from the plan. */
export class LaneClosed extends Error {}

/** Another window of the same page has already decided its fate. */
class Cancelled extends Error {}

/** `text: null` with a reason: its shard did not deliver it, or could not be read, or was not opened because the read had stopped. */
type Doc = { row: ManifestRow & { part?: string }; text: string; why?: undefined } | { row: ManifestRow & { part?: string }; text: null; why: "missing" | "unreadable" | "stopped" };

/** Every in-scope document once, its text with it, shard by shard. A shard that fails costs its own pages, never the read. */
export async function* corpusDocs(source: CorpusSource, scope: Scope, bad: { n: number }, onManifest: (docs: number, alsoAt: Map<string, string[]>) => void, halted: () => boolean = () => false): AsyncGenerator<Doc> {
  const v2 = await partsVersion(source);
  const rows = new Map<string, ManifestRow & { part?: string }>();
  const alsoAt = new Map<string, string[]>();
  for await (const row of manifestStream(source, bad, v2)) {
    if (!row || typeof row.id !== "string" || !inScope(String(row.url ?? ""), scope)) continue;
    // Layout 3 keeps a row per address and a text once: it is read once and reported under each.
    if (!rows.has(row.id)) rows.set(row.id, row);
    else {
      const at = alsoAt.get(row.id);
      if (at) at.push(String(row.url));
      else alsoAt.set(row.id, [String(row.url)]);
    }
  }
  onManifest(rows.size, alsoAt);
  const byShard = new Map<string, (ManifestRow & { part?: string })[]>();
  for (const r of rows.values()) {
    const p = v2 ? textPath(v2.domain, v2.version, { shard: Number(r.shard), part: r.part }) : shardPath(r.shard);
    const list = byShard.get(p);
    if (list) list.push(r);
    else byShard.set(p, [r]);
  }
  for (const [p, list] of [...byShard].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (halted()) {
      for (const row of list) yield { row, text: null, why: "stopped" };
      continue;
    }
    const texts = new Map<string, string>();
    let broken = false;
    try {
      if (v2) {
        // A part's shards also hold pages a later run replaced, so each document is read at its own line.
        const lines = await readLines(v2.reader, p);
        for (const r of list) {
          try {
            const d = JSON.parse(lines?.[Number(r.line)] ?? "null") as DocLine | null;
            if (d?.id === r.id) texts.set(r.id, d.text ?? "");
          } catch {
            bad.n++;
          }
        }
      } else {
        const want = new Set(list.map((r) => r.id));
        for await (const d of jsonlGz<DocLine>(await source.open(p), bad)) if (d && want.has(d.id) && !texts.has(d.id)) texts.set(d.id, d.text ?? "");
      }
    } catch (e) {
      broken = true;
      console.warn(`norag: a text shard could not be read: ${p}`, e instanceof Error ? e.message : e);
    }
    for (const row of list) {
      const text = texts.get(row.id);
      yield text === undefined ? { row, text: null, why: broken ? "unreadable" : "missing" } : { row, text };
      texts.delete(row.id);
    }
  }
}

const pct = (sorted: number[], p: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : 0);

export async function runDecide(source: CorpusSource, opts: DecideOpts): Promise<DecideResult> {
  const now = opts.now ?? Date.now;
  const t0 = now();
  const scope = opts.scope === undefined ? WHOLE : checkedScope(opts.scope);
  const first = opts.firstModel ?? FIRST_MODEL;
  const second = opts.secondModel === undefined ? SECOND_MODEL : opts.secondModel;
  const wpm = opts.wpm && opts.wpm > 0 ? opts.wpm : 238;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const conc = opts.concurrency ?? { start: 8, max: 48 };
  const windowTokens = opts.windowTokens ?? WINDOW_TOKENS;
  const limiter = new Limiter(conc.start, conc.max, 1);
  const questions = judgeQuestions(opts.query);

  let stopped: StopReason | null = null;
  let resetsAt: string | null = null;
  let inFlightUsd = 0;
  let deadCalls = 0;
  let keyFails = 0;
  let keyFailedAt = -Infinity;
  let closedWhy = "";
  /** The second model alone may stop being served: then there are no more second opinions, and the read goes on. */
  let secondOff = false;
  const callMs: number[] = [];
  const bad = { n: 0 };
  const n = { calls: 0, tokens: 0, cost: 0, list: 0, transient: 0, refused: 0, windows: 0 };
  const progress: DecideProgress = { phase: "judging", docs: 0, judged: 0, of: 0, done: 0, listUsd: 0, costUsd: 0, tokens: 0, concurrency: 0, rateLimited: 0 };
  const emit = () => opts.onProgress?.({ ...progress, listUsd: n.list, costUsd: n.cost, tokens: n.tokens, concurrency: limiter.active });

  const halt = (why: StopReason): Stop => {
    stopped ??= why;
    return new Stop(stopped);
  };
  /**
   * One decision, held to the ceiling, the deadline and the concurrency limit; waited out on a rate
   * limit, resent when the failure may pass. Throws Stop when nothing more is to be sent, and
   * Cancelled when its page no longer needs it.
   */
  const ask = async (model: string, state: string, qs: Record<string, Question>, page?: { cancelled: boolean }): Promise<Decision> => {
    const price = model === second ? opts.prices.second : opts.prices.first;
    const tokensHere = tokensOf(state) + questionTokens(qs);
    const est = listUsd(tokensHere, price);
    for (let attempt = 1; ; attempt++) {
      await limiter.acquire();
      let wait = 0;
      let held = 0;
      try {
        if (stopped) throw new Stop(stopped);
        if (page?.cancelled) throw new Cancelled();
        if (model === second && secondOff) throw new DecideError("off", "the second model is not served now");
        if (now() >= opts.deadlineAt) throw halt("deadline");
        // Against what has landed plus what is on its way: checked before queueing, a ceiling lets every queued call through.
        if (n.list + inFlightUsd + est > opts.ceilingUsd) throw halt("ceiling");
        held = est;
        inFlightUsd += held;
        const sent = now();
        const d = await opts.decider.decide(model, state, qs);
        callMs.push(now() - sent);
        deadCalls = 0;
        keyFails = 0;
        n.calls++;
        // A count the answer does not give is taken at our estimate: an unknown spend is not a zero.
        const tokens = d.tokensIn ?? tokensHere;
        n.tokens += tokens;
        n.cost += d.costUsd;
        n.list += d.listUsd ?? listUsd(tokens, price);
        limiter.success();
        return d;
      } catch (e) {
        if (!(e instanceof DecideError)) throw e;
        if (e.code === "allowance") {
          resetsAt ??= e.resetsAt;
          throw halt("allowance");
        }
        if (e.code === "off") {
          if (model === second && first !== second) {
            secondOff = true;
            throw e;
          }
          closedWhy ||= e.message;
          throw halt("closed");
        }
        if (e.code === "key") {
          n.transient++;
          limiter.pushback();
          if (now() - keyFailedAt >= KEY_WAIT_MS) {
            keyFailedAt = now();
            keyFails++;
          }
          if (keyFails >= KEY_TRIES) {
            closedWhy ||= e.message;
            throw halt("closed");
          }
          // Bounded by KEY_TRIES for the whole read, so it does not use up this page's own tries.
          attempt--;
        } else if (e.code === "rate") {
          progress.rateLimited++;
          limiter.pushback();
        } else if (e.code === "transient" || e.code === "bad") {
          if (e.code === "transient") {
            n.transient++;
            // Timed out or unreadable, it may still have been counted on the plan: taken as if it was.
            n.list += est;
          }
          if (++deadCalls >= DEAD_AFTER) {
            closedWhy ||= e.message;
            throw halt("closed");
          }
          if (e.code === "bad") throw e;
        } else throw e;
        if (attempt >= MAX_ATTEMPTS) throw e;
        wait = e.retryAfterMs ?? (e.code === "key" ? KEY_WAIT_MS : 0) + Math.round(Math.random() * Math.min(30_000, 1_000 * 2 ** Math.max(1, attempt)));
      } finally {
        inFlightUsd -= held;
        limiter.release();
      }
      if (now() + wait >= opts.deadlineAt) throw halt("deadline");
      await sleep(wait);
    }
  };

  /** A page's judgement by one model: its best window's, and that window's text. A window too large is halved. */
  const judge = async (model: string, row: ManifestRow, text: string): Promise<{ j: Judgement; window: string }> => {
    for (let max = windowTokens; ; max = Math.floor(max / 2)) {
      const windows = windowsOf(text, max);
      const page = { cancelled: false };
      let why: unknown = null;
      // Every window is waited for, and the first failure stops the ones not yet sent: none may run on after the page is settled.
      const got = await Promise.all(
        statesOf(row, text, max).map(async (s) => {
          try {
            return judgementOf(await ask(model, s, questions, page));
          } catch (e) {
            if (!(e instanceof Cancelled)) why = e instanceof Stop || why === null ? e : why;
            page.cancelled = true;
            return null;
          }
        })
      );
      if (why === null) {
        const js = got as Judgement[];
        n.windows += js.length;
        let best = 0;
        for (let i = 1; i < js.length; i++) if (js[i].score > js[best].score) best = i;
        return { j: js[best], window: windows[best] };
      }
      if (!(why instanceof DecideError) || why.code !== "too_large" || max < 2_000) throw why;
    }
  };

  /** `by`: the model asked, not the version name that answered. */
  type Held = { id: string; by: string; row: ManifestRow; j: Judgement; j2?: Judgement; quote?: string; window: string | null };
  const judged = new Map<string, Held>();
  const ungraded: DecideResult["ungraded"] = [];
  let alsoAt = new Map<string, string[]>();
  let failed: unknown = null;
  /**
   * Texts are kept only for pages a later step may read again: those shown or unsure. On a corpus
   * where that is most pages, this bound decides instead; a page past it is judged once, without a passage.
   */
  const KEPT_CHARS = 120_000_000;
  let kept = 0;

  const one = async ({ row, text, why }: Doc) => {
    const lose = (reason: string) => ungraded.push({ id: row.id, url: row.url, title: row.title, reason });
    if (why === "stopped") return void lose(STOP_WORDS[stopped ?? "closed"]);
    if (text === null) return void lose(why === "missing" ? "not found in its text shard" : "its text shard could not be read");
    if (!text.trim()) return void lose("it holds no text");
    try {
      let r: Awaited<ReturnType<typeof judge>>;
      let by = first;
      try {
        r = await judge(first, row, text);
      } catch (e) {
        if (!(e instanceof DecideError) || e.code !== "refused") throw e;
        n.refused++;
        // Refused by one provider is not refused by all: the second model is asked in its place.
        if (!second) throw e;
        by = second;
        r = await judge(second, row, text);
      }
      const keep = (shown(r.j.grade) || unsure(r.j)) && kept + r.window.length <= KEPT_CHARS;
      if (keep) kept += r.window.length;
      judged.set(row.id, { id: row.id, by, row, j: r.j, window: keep ? r.window : null });
      progress.judged++;
      emit();
    } catch (e) {
      if (e instanceof Stop) return void lose(STOP_WORDS[e.reason]);
      if (!(e instanceof DecideError)) throw e;
      lose(e.code === "bad" || e.code === "off" ? `the call failed: ${e.message.slice(0, 120)}` : e.code === "refused" ? "the model's provider refused to judge it" : e.code === "too_large" ? "too large for the model, even in parts" : `the call failed ${MAX_ATTEMPTS} times: ${e.message.slice(0, 120)}`);
    }
  };

  // The reader runs ahead of the judge by a bounded number of pages.
  const running = new Set<Promise<void>>();
  const docs = corpusDocs(
    source, scope, bad,
    (count, also) => {
      progress.docs = count;
      alsoAt = also;
      emit();
    },
    () => stopped !== null
  );
  try {
    for await (const doc of docs) {
      if (failed) break;
      const p: Promise<void> = one(doc)
        .catch((e) => {
          failed ??= e;
          stopped ??= "closed";
        })
        .finally(() => running.delete(p));
      running.add(p);
      if (running.size >= conc.max * READ_AHEAD) await Promise.race(running);
    }
  } catch (e) {
    failed ??= e;
    stopped ??= "closed";
  }
  // Whatever happened, nothing is left calling behind a returned answer or a thrown error.
  await Promise.all(running);
  if (failed) throw failed;
  if (stopped === "closed" && n.calls === 0) throw new LaneClosed(closedWhy);

  let unfinished = 0;
  /** A later step over some pages: its failures leave a page as it was. The lane going off then is no reason to lose the read. */
  const each = async (phase: "second" | "evidence", rows: Held[], f: (h: Held) => Promise<void>) => {
    if (stopped || rows.length === 0) return;
    progress.phase = phase;
    progress.of = rows.length;
    progress.done = 0;
    emit();
    await Promise.all(
      rows.map(async (h) => {
        try {
          await f(h);
        } catch (e) {
          if (!(e instanceof Stop) && !(e instanceof DecideError)) throw e;
          // Refused, too large or malformed is that page's answer; anything else may go through another time.
          if (!(e instanceof DecideError && ["refused", "too_large", "bad"].includes(e.code))) unfinished++;
        }
        progress.done++;
        emit();
      })
    );
  };

  const pool = second && !secondOff ? secondPool([...judged.values()].filter((h) => h.window !== null && h.by !== second)) : [];
  await each("second", pool, async (h) => {
    // The window the first model rated best, so both judge the same words.
    const state = statesOf(h.row, h.window!, Infinity)[0];
    h.j2 = judgementOf(await ask(second!, state, questions));
  });

  const RANK: Record<Grade, number> = { A: 1, B: 2, C: 3, D: 4, F: 5 };
  const worse = (h: Held): Grade => (h.j2 && RANK[h.j2.grade] > RANK[h.j.grade] ? h.j2.grade : h.j.grade);
  const better = (h: Held): number => Math.min(RANK[h.j.grade], h.j2 ? RANK[h.j2.grade] : RANK[h.j.grade]);
  // The page's own order (web/src/domainOrder.ts), so the passages land on the rows a reader meets first.
  const see = [...judged.values()]
    .filter((h) => shown(worse(h)) && h.window)
    .sort((a, b) => RANK[worse(a)] - RANK[worse(b)] || better(a) - better(b) || (b.row.words || 0) - (a.row.words || 0) || a.id.localeCompare(b.id))
    .slice(0, EVIDENCE_MAX);
  let found = 0;
  await each("evidence", see, async (h) => {
    const ps = passagesOf(h.window!);
    if (ps.length === 0) return;
    const ev = evidenceAsk(opts.query, h.row.title, ps);
    const a = (await ask(h.by, ev.state, ev.questions)).answers.passage;
    if (a?.type !== "choice" || a.choice === "none") return;
    h.quote = quoteOf(ps[Number(a.choice.slice(1)) - 1]);
    found++;
  });

  const graded = new Map<string, DecideRow>();
  const spread: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0, "-": ungraded.length };
  for (const h of judged.values()) {
    const words = typeof h.row.words === "number" ? h.row.words : 0;
    spread[h.j.grade]++;
    graded.set(h.id, {
      id: h.id, url: h.row.url, title: h.row.title, grade: h.j.grade,
      ...(h.j2 ? { grade2: h.j2.grade } : {}),
      score: Math.round(h.j.score * 1000) / 1000,
      confidence: Math.round(h.j.confidence * 1000) / 1000,
      ...(h.quote ? { quote: h.quote } : {}),
      words, minutes: Math.max(0, Math.round(words / wpm)),
      ...(alsoAt.has(h.id) ? { alsoAt: alsoAt.get(h.id)! } : {}),
    });
  }
  progress.phase = "done";
  emit();
  callMs.sort((a, b) => a - b);
  const ms = now() - t0;
  const twice = [...judged.values()].filter((h) => h.j2);
  return {
    scope, graded, ungraded, spread, stopped, resetsAt,
    second: { model: second ?? "", pool: pool.length, judged: twice.length, changed: twice.filter((h) => h.j2!.grade !== h.j.grade).length },
    evidence: { asked: stopped && found === 0 ? 0 : see.length, found },
    unfinished,
    stats: {
      firstModel: first, docs: progress.docs, windows: n.windows, calls: n.calls, tokensIn: n.tokens, costUsd: n.cost, listUsd: n.list, ms,
      tokensPerMinute: ms > 0 ? Math.round((n.tokens / ms) * 60_000) : 0,
      callMsP50: pct(callMs, 0.5), callMsP90: pct(callMs, 0.9), peak: limiter.peak,
      rateLimited: progress.rateLimited, transient: n.transient, refused: n.refused, badLines: bad.n,
    },
  };
}

/** Whether the same search asked again could come out fuller: such an answer is shown and not kept. */
export const incomplete = (r: DecideResult) => r.stopped !== null || r.unfinished > 0 || r.ungraded.some((u) => u.reason.startsWith("the call failed") || u.reason.startsWith("not found") || u.reason.startsWith("its text shard"));

/**
 * What an answer belongs to. No language: nothing is written, so the same search in another interface
 * language is the same answer.
 */
export function decideKey(query: string, domain: string, version: number, first: string, second: string | null, scope: Scope = WHOLE): string {
  return sha1(`${DECIDE_VERSION}\n${RUBRIC_VERSION}\n${normalize(query)}\n${domain}\nv${version}\n${first}\n${second ?? "-"}${isWhole(scope) ? "" : `\nscope\n${scopeKey(scope)}`}`);
}
