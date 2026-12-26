/**
 * The agentic domain search: a lean loop in which a cheap model searches one domain's corpus with
 * four tools and returns a ranked list of documents with the evidence it read.
 *
 * Shape, from docs/domain-search-research.md (Part D) and the manager's brief:
 *
 * - **Four corpus tools** — `search` (FTS5 BM25 under googlong's grammar), `grep` (a regex over
 *   the candidates, or the whole corpus when asked, capped), `read` (numbered lines), `list` (urls).
 *   Plus one control tool, `submit_results`, which ends the loop. No shell.
 * - **Hard caps** on turns, seconds and dollars, enforced before every model call, with a forced
 *   final `submit_results` turn reserved inside the caps. A run that hits a cap says which cap stopped
 *   it and lists the documents it had opened as unjudged — never as results.
 * - **The output is a search result, not an essay.** A ranked list: url, title, words, minutes, and
 *   for each document the evidence the agent actually read — quoted lines with their line number.
 *   **Quotes are verified in code** against the lines the tools showed the agent; a quote that was
 *   never shown is dropped and counted. A document the agent never opened is listed only as
 *   "matched, not read". An id that no tool ever returned is an invention and is dropped.
 * - **Zero means zero.** An empty search is reported to the model as empty, and a run that found
 *   nothing returns an empty list and says so; nothing is papered over with a guess.
 * - **Every step is recorded** (`onStep`), for streaming and for the trace panel.
 *
 * The model is pluggable through `ModelDriver`; tonight only Gemini has a key (gemini.ts).
 */
import { geminiTurn, priceOf, type FunctionDeclaration, type GeminiContent, type GeminiPart } from "./gemini.js";
import { DEFAULT_WPM, type CorpusIndex } from "./domainCorpus.js";
import { normalize } from "./query.js";
import { isWhole, type Scope } from "./scope.js";

export interface AgentCaps {
  turns: number;
  seconds: number;
  dollars: number;
}

export const DEFAULT_CAPS: AgentCaps = { turns: 12, seconds: 90, dollars: 0.1 };

export interface AgentStep {
  /** ms since the run started. */
  t: number;
  turn: number;
  kind: "model" | "tool" | "stop";
  name?: string;
  args?: Record<string, unknown>;
  /** One line for the trace panel. */
  summary: string;
  ms?: number;
  costDollars?: number;
  tokensIn?: number;
  tokensOut?: number;
}

export interface Evidence {
  line: number;
  quote: string;
}

export interface AgentHit {
  id: string;
  url: string;
  title: string;
  words: number;
  minutes: number;
  status: "read" | "matched, not read";
  evidence: Evidence[];
  /** Quotes the model submitted that no tool had shown it. Dropped from `evidence`. */
  unverifiedQuotes: number;
  /** Those quotes, as submitted, so the reader can see what was rejected. */
  droppedQuotes: Evidence[];
}

export interface AgentResult {
  question: string;
  model: string;
  hits: AgentHit[];
  /** At most a short statement of what was and was not found, from the model; "" if none. */
  statement: string;
  /**
   * "submitted" when the model finished; otherwise the cap or failure that stopped it.
   * "empty-scope": the scope held no document, so no model was called and nothing was spent.
   */
  stoppedBy: "submitted" | "turns" | "seconds" | "dollars" | "error" | "no-submit" | "empty-scope";
  /** The scope every tool was limited to, normalised; `{prefixes: []}` is the whole corpus. */
  scope: Scope;
  /** Documents inside the scope (the whole corpus's count when the scope is whole). */
  docsInScope: number;
  /** Set only when the scope matched no document: the sentence saying so. */
  scopeEmpty: string | null;
  error?: string;
  turns: number;
  toolCalls: number;
  ms: number;
  costDollars: number;
  tokensIn: number;
  tokensOut: number;
  steps: AgentStep[];
  /** Ids the model submitted that no tool ever returned. */
  inventedIds: string[];
  /**
   * When a cap stopped the run before it submitted: the documents it had opened, **unjudged** —
   * listed so the reader sees what was looked at, never presented as results.
   */
  openedUnjudged: { id: string; url: string; title: string }[];
}

/** What a model must provide. Gemini's is below; another vendor is another implementation. */
export interface ModelDriver {
  model: string;
  /** $ per token in and out, for the before-the-call cap check. */
  price: { input: number; output: number };
  turn(
    history: GeminiContent[],
    opts: { system: string; tools: FunctionDeclaration[]; forceSubmit: boolean },
    signal: AbortSignal
  ): Promise<{
    content: GeminiContent;
    calls: { name: string; args: Record<string, unknown>; id?: string }[];
    text: string;
    costDollars: number;
    tokensIn: number;
    tokensOut: number;
    ms: number;
    /** The vendor's reason the turn ended, e.g. STOP, MAX_TOKENS, MALFORMED_FUNCTION_CALL. */
    finishReason?: string;
  }>;
}

export function geminiDriver(model: string, apiKey: string): ModelDriver {
  const p = priceOf(model);
  return {
    model,
    price: { input: p.input / 1e6, output: p.output / 1e6 },
    async turn(history, opts, signal) {
      const r = await geminiTurn(
        model,
        history,
        {
          system: opts.system,
          tools: opts.tools,
          // Always a tool call: the loop ends only through submit_results.
          mode: "ANY",
          allowed: opts.forceSubmit ? ["submit_results"] : undefined,
          generationConfig: { temperature: 0, maxOutputTokens: 2_048 },
        },
        apiKey,
        signal
      );
      return {
        content: r.content,
        calls: r.calls,
        text: r.text,
        costDollars: r.costDollars,
        tokensIn: r.usage.promptTokenCount ?? 0,
        tokensOut: (r.usage.candidatesTokenCount ?? 0) + (r.usage.thoughtsTokenCount ?? 0),
        ms: r.ms,
        finishReason: r.finishReason,
      };
    },
  };
}

// ---------- tools ----------

export const TOOLS: FunctionDeclaration[] = [
  {
    name: "search",
    description:
      "Keyword search over every document in this search (BM25 ranking). Google-style grammar: all bare words are " +
      'required, "quoted phrases" are exact, -word excludes, a OR b offers alternatives. Words are lightly stemmed. ' +
      "Returns the total number of matching documents and the top results with id, title, url, words, and the " +
      "first matching line. Zero results means no document contains those words: try other words, fewer words, or OR.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, e.g. canal lock \"water level\" OR sluice" },
        offset: { type: "integer", description: "Skip this many results (for the next page). Default 0." },
      },
      required: ["query"],
    },
  },
  {
    name: "grep",
    description:
      "Case-insensitive regular-expression search line by line. By default it searches only the documents that " +
      "your searches have returned so far; pass ids to choose documents, or scope \"corpus\" to search every " +
      "document in this search (slower, capped). Returns matching lines with document id and line number.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "A JavaScript regular expression, e.g. lock(s|keeper)" },
        ids: { type: "array", items: { type: "string" }, description: "Document ids to search." },
        scope: { type: "string", enum: ["candidates", "corpus"], description: "Default candidates." },
      },
      required: ["pattern"],
    },
  },
  {
    name: "read",
    description:
      "Read a document's text as numbered lines. Read before you rely on a document: only lines you have been " +
      "shown can be quoted as evidence.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        from: { type: "integer", description: "First line number to show (1-based). Default 1." },
        count: { type: "integer", description: "How many lines (max 80). Default 40." },
      },
      required: ["id"],
    },
  },
  {
    name: "list",
    description:
      "List documents by url. pattern is a substring of the url or a glob with * (e.g. */blog/2024/*). Returns " +
      "the number matching and up to 50 with id, title, url and words.",
    parameters: {
      type: "object",
      properties: { pattern: { type: "string" } },
    },
  },
  {
    name: "submit_results",
    description:
      "Finish. Submit the documents that answer the question, best first, each with 1-3 short verbatim quotes " +
      "from lines you were shown (with their line numbers). Submit an empty list if nothing in this domain " +
      "answers it — that is a correct answer, not a failure. statement: at most two short sentences saying which " +
      "documents answer and what was not found — not the answer itself; the documents are the answer.",
    parameters: {
      type: "object",
      properties: {
        results: {
          type: "array",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              quotes: {
                type: "array",
                items: {
                  type: "object",
                  properties: { line: { type: "integer" }, text: { type: "string" } },
                  required: ["line", "text"],
                },
              },
            },
            required: ["id"],
          },
        },
        statement: { type: "string" },
      },
      required: ["results", "statement"],
    },
  },
];

/** The one line that tells the model where it may look; "" for the whole corpus. */
export function scopeLine(scope: Scope, docs: number): string {
  if (isWhole(scope)) return "";
  return `This search is limited to the ${docs.toLocaleString("en-US")} documents whose url path begins with ${scope.prefixes.map((p) => JSON.stringify(p)).join(" or ")}; every tool sees only those, so do not look for others.\n`;
}

export const SYSTEM = (domain: string, docs: number, maxTurns: number, scope: Scope = { prefixes: [] }) => `You are the search engine for one website, ${domain}, holding ${docs.toLocaleString("en-US")} documents${isWhole(scope) ? "" : " in this search"}. You find the documents that answer the user's question and show the evidence. You do not write an answer essay.
${scopeLine(scope, docs)}
Work like this:
1. search with a few distinctive keywords (not the whole question). If a search returns 0, it means no document contains those words: change the words (synonyms, fewer words, OR), do not assume.
2. read the most promising documents (or grep inside the candidates) to confirm they really answer the question. A title is not evidence.
3. submit_results with the documents that answer it, best first, each with short verbatim quotes from lines you were shown.

Rules:
- Only quote lines a tool has shown you, word for word, with their line numbers.
- If nothing in this website answers the question, submit an empty list and say so. Never guess, never pad the list.
- You have at most ${maxTurns} turns. Several tool calls in one turn are allowed and save time.`;

/** A regex the model may run in-process: short, and without the nested quantifiers that backtrack. */
export function safePattern(pattern: string): RegExp | string {
  if (typeof pattern !== "string" || !pattern.trim()) return "empty pattern";
  if (pattern.length > 160) return "pattern longer than 160 characters";
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern)) return "nested quantifiers are not allowed";
  try {
    return new RegExp(pattern, "iu");
  } catch (e) {
    return `invalid regular expression: ${e instanceof Error ? e.message : e}`;
  }
}

const GREP_LINES = 40;
const GREP_CORPUS_DOCS = 3_000;
const READ_MAX = 80;

export interface RunState {
  /** Every id any tool returned. */
  seen: Set<string>;
  /** Candidate ids from searches, in order of first appearance. */
  candidates: string[];
  /** id → line numbers shown by read or grep. */
  shown: Map<string, Set<number>>;
}

function show(state: RunState, id: string, line: number) {
  let s = state.shown.get(id);
  if (!s) state.shown.set(id, (s = new Set()));
  s.add(line);
}

function clip(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

export function runTool(
  idx: CorpusIndex,
  state: RunState,
  name: string,
  args: Record<string, unknown>
): { response: Record<string, unknown>; summary: string } {
  if (name === "search") {
    const q = String(args.query ?? "");
    const r = idx.search(q, { limit: 10, offset: Number(args.offset ?? 0) || 0 });
    for (const h of r.hits) {
      state.seen.add(h.id);
      if (!state.candidates.includes(h.id)) state.candidates.push(h.id);
    }
    if (r.error) return { response: { error: r.error }, summary: `search ${JSON.stringify(q)}: ${r.error}` };
    return {
      response: {
        total: r.total,
        ...(r.capped ? { note: "more than 5,000 candidates; total is a lower bound" } : {}),
        ...(r.total === 0 ? { note: "No document contains these words. Zero means zero." } : {}),
        results: r.hits.map((h) => ({ id: h.id, title: h.title, url: h.url, words: h.words, line: h.line, text: h.snippet })),
      },
      summary: `search ${JSON.stringify(q)} → ${r.total}${r.capped ? "+" : ""} (${r.route})`,
    };
  }
  if (name === "grep") {
    const re = safePattern(String(args.pattern ?? ""));
    if (typeof re === "string") return { response: { error: re }, summary: `grep refused: ${re}` };
    const corpus = args.scope === "corpus";
    const asked = Array.isArray(args.ids) && args.ids.length ? (args.ids as unknown[]).map(String) : null;
    // Ids the model names are checked against the scope; the other two sources are already inside it.
    const outside = asked ? asked.filter((id) => !idx.contains(id) && idx.doc(id)) : [];
    const ids = asked
      ? asked.filter((id) => idx.contains(id))
      : corpus
        ? idx.allIds().slice(0, GREP_CORPUS_DOCS)
        : state.candidates;
    const outsideNote = outside.length ? { outOfScope: `${outside.join(", ")} ${outside.length === 1 ? "is" : "are"} outside this search's scope and ${outside.length === 1 ? "was" : "were"} not searched.` } : {};
    if (ids.length === 0) {
      return {
        response: { error: asked && outside.length ? "every id given is outside this search's scope" : "no candidates yet: search first, or pass ids, or scope corpus", ...outsideNote },
        summary: outside.length ? `grep: ${outside.length} ids out of scope` : "grep: no candidates",
      };
    }
    const out: { id: string; line: number; text: string }[] = [];
    const perDoc: Record<string, number> = {};
    let total = 0;
    for (const id of ids) {
      const ls = idx.lines(id);
      if (!ls) continue;
      ls.forEach((l, i) => {
        if (!re.test(l)) return;
        total++;
        perDoc[id] = (perDoc[id] ?? 0) + 1;
        if (out.length < GREP_LINES) {
          out.push({ id, line: i + 1, text: clip(l, 300) });
          show(state, id, i + 1);
          state.seen.add(id);
        }
      });
    }
    return {
      response: {
        matchedLines: total,
        documents: Object.keys(perDoc).length,
        searched: ids.length,
        ...(total > out.length ? { note: `showing the first ${out.length} lines` } : {}),
        ...(total === 0 ? { note: "No line matches. Zero means zero." } : {}),
        ...outsideNote,
        lines: out,
      },
      summary: `grep /${clip(String(args.pattern), 60)}/ over ${ids.length} docs → ${total} lines in ${Object.keys(perDoc).length} docs`,
    };
  }
  if (name === "read") {
    const id = String(args.id ?? "");
    const d = idx.doc(id);
    const ls = idx.lines(id);
    if (!d || !ls) return { response: { error: `no document with id ${id}` }, summary: `read ${id}: no such id` };
    if (!idx.contains(id)) {
      return {
        response: {
          error: `Document ${id} is outside this search's scope (url paths beginning ${idx.scope.prefixes.map((p) => JSON.stringify(p)).join(" or ")}), so it cannot be read here.`,
        },
        summary: `read ${id}: out of scope`,
      };
    }
    state.seen.add(id);
    const from = Math.max(1, Number(args.from ?? 1) || 1);
    const count = Math.min(READ_MAX, Math.max(1, Number(args.count ?? 40) || 40));
    const slice = ls.slice(from - 1, from - 1 + count);
    slice.forEach((_, i) => show(state, id, from + i));
    return {
      response: {
        id,
        title: d.title,
        url: d.url,
        totalLines: ls.length,
        lines: slice.map((t, i) => ({ line: from + i, text: t })),
        ...(from - 1 + count < ls.length ? { more: `lines ${from + count}–${ls.length} not shown` } : {}),
      },
      summary: `read ${id} lines ${from}–${from + slice.length - 1} of ${ls.length}`,
    };
  }
  if (name === "list") {
    const r = idx.list(String(args.pattern ?? ""), 50);
    for (const d of r.docs) state.seen.add(d.id);
    return {
      response: { total: r.total, docs: r.docs.map((d) => ({ id: d.id, title: d.title, url: d.url, words: d.words })) },
      summary: `list ${JSON.stringify(args.pattern ?? "")} → ${r.total}`,
    };
  }
  return { response: { error: `unknown tool ${name}` }, summary: `unknown tool ${name}` };
}

/** What every engine says when a scope holds no document of the corpus. */
export function emptyScopeSentence(domain: string, scope: Scope, corpusDocs: number): string {
  return (
    `No document of the ${corpusDocs.toLocaleString("en-US")} in ${domain}'s corpus has a url path beginning ` +
    `${scope.prefixes.map((p) => JSON.stringify(p)).join(" or ")}, so nothing was searched and nothing was spent.`
  );
}

const squash = (s: string) => normalize(s).replace(/\s+/g, " ").trim();

/**
 * Check submitted quotes against the lines the tools showed. A quote may run across two
 * consecutive shown lines and may skip text with an ellipsis ("…" or "..."), provided every piece
 * appears in order. A wrong line number is corrected when the text was shown elsewhere in the
 * document. Anything else — a paraphrase, text from an unread part — is dropped and returned in
 * `dropped`, so the reader can see what was rejected.
 */
export function verifyEvidence(
  idx: CorpusIndex,
  state: RunState,
  id: string,
  quotes: { line?: unknown; text?: unknown }[]
): { evidence: Evidence[]; unverified: number; dropped: Evidence[] } {
  const ls = idx.lines(id) ?? [];
  const shown = state.shown.get(id) ?? new Set<number>();
  const evidence: Evidence[] = [];
  const dropped: Evidence[] = [];
  for (const q of quotes.slice(0, 3)) {
    const text = String(q.text ?? "").trim();
    const claimed = Number(q.line);
    const pieces = squash(text.replace(/^["“]|["”]$/g, ""))
      .split(/\s*(?:…|\.\.\.)\s*/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 4);
    if (pieces.join(" ").length < 8) {
      dropped.push({ line: claimed || 0, quote: clip(text, 200) });
      continue;
    }
    const inOrder = (hay: string) => {
      let from = 0;
      for (const piece of pieces) {
        const i = hay.indexOf(piece, from);
        if (i < 0) return false;
        from = i + piece.length;
      }
      return true;
    };
    const order = [claimed, ...[...shown].sort((a, b) => a - b).filter((n) => n !== claimed)];
    const at = order.find((n) => {
      if (!shown.has(n)) return false;
      const one = squash(ls[n - 1] ?? "");
      if (inOrder(one)) return true;
      // A span counts only if the quote really starts on line n, i.e. is not wholly on n + 1.
      const next = squash(ls[n] ?? "");
      return shown.has(n + 1) && !inOrder(next) && inOrder(`${one} ${next}`);
    });
    if (at) evidence.push({ line: at, quote: clip(text, 400) });
    else dropped.push({ line: claimed || 0, quote: clip(text, 200) });
  }
  return { evidence, unverified: dropped.length, dropped };
}

export async function runDomainAgent(opts: {
  question: string;
  domain: string;
  index: CorpusIndex;
  driver: ModelDriver;
  caps?: Partial<AgentCaps>;
  wpm?: number;
  onStep?: (s: AgentStep) => void | Promise<void>;
  /**
   * Another index's tools, instructions and tool runner (functions-corpus corpusAgent.ts: the exact,
   * unranked index, PLAN "Step 6d"). Absent: this module's own, unchanged.
   */
  tools?: FunctionDeclaration[];
  system?: typeof SYSTEM;
  runTool?: typeof runTool;
}): Promise<AgentResult> {
  const caps: AgentCaps = { ...DEFAULT_CAPS, ...(opts.caps ?? {}) };
  const { index: idx, driver } = opts;
  const wpm = opts.wpm ?? DEFAULT_WPM;
  const t0 = Date.now();
  const steps: AgentStep[] = [];
  const state: RunState = { seen: new Set(), candidates: [], shown: new Map() };
  const record = async (s: Omit<AgentStep, "t">) => {
    const step = { t: Date.now() - t0, ...s };
    steps.push(step);
    await opts.onStep?.(step);
  };
  const scope: Scope = { prefixes: [...idx.scope.prefixes] };
  const scopeFields = { scope, docsInScope: idx.docCount, scopeEmpty: null as string | null };
  if (!isWhole(scope) && idx.docCount === 0) {
    // Nothing to search: answered at once, no model call, nothing spent — and said, so an empty
    // list here is never read as "nothing relevant".
    const sentence = emptyScopeSentence(opts.domain, scope, idx.corpusDocs);
    await record({ turn: 0, kind: "stop", summary: sentence });
    return {
      question: opts.question, model: driver.model, hits: [], statement: "", stoppedBy: "empty-scope",
      ...scopeFields, scopeEmpty: sentence,
      turns: 0, toolCalls: 0, ms: Date.now() - t0, costDollars: 0, tokensIn: 0, tokensOut: 0,
      steps, inventedIds: [], openedUnjudged: [],
    };
  }
  const system = (opts.system ?? SYSTEM)(opts.domain, idx.docCount, caps.turns, scope);
  const tools = opts.tools ?? TOOLS;
  const toolRun = opts.runTool ?? runTool;
  const history: GeminiContent[] = [{ role: "user", parts: [{ text: `Question: ${opts.question}` }] }];
  let cost = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let toolCalls = 0;
  let turn = 0;
  let submitted: { results?: unknown; statement?: unknown } | null = null;
  let stoppedBy: AgentResult["stoppedBy"] = "no-submit";
  let error: string | undefined;

  /** The next call's cost if the whole history is input and it writes 1,500 tokens. */
  const nextCost = () => {
    const chars = JSON.stringify(history).length + system.length + 6_000;
    return (chars / 3.5) * driver.price.input + 1_500 * driver.price.output;
  };

  while (turn < caps.turns) {
    const elapsed = (Date.now() - t0) / 1000;
    const remainingS = caps.seconds - elapsed;
    const est = nextCost();
    // The last turn, or the last affordable one, must be the submit: reserve it inside the caps.
    const lastTurn = turn === caps.turns - 1;
    const lowTime = remainingS < 20;
    const lowMoney = cost + 2 * est > caps.dollars;
    const forceSubmit = lastTurn || lowTime || lowMoney;
    if (remainingS <= 3) {
      stoppedBy = "seconds";
      break;
    }
    if (cost + est > caps.dollars) {
      stoppedBy = "dollars";
      break;
    }
    turn++;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1, remainingS - 1) * 1000);
    let r: Awaited<ReturnType<ModelDriver["turn"]>>;
    try {
      r = await driver.turn(history, { system, tools, forceSubmit }, ac.signal);
    } catch (e) {
      clearTimeout(timer);
      const msg = e instanceof Error ? e.message : String(e);
      if (ac.signal.aborted) stoppedBy = "seconds";
      else {
        stoppedBy = "error";
        error = msg.slice(0, 300);
      }
      await record({ turn, kind: "stop", summary: `model call failed: ${clip(msg, 200)}` });
      break;
    }
    clearTimeout(timer);
    cost += r.costDollars;
    tokensIn += r.tokensIn;
    tokensOut += r.tokensOut;
    history.push(r.content);
    await record({
      turn,
      kind: "model",
      summary:
        (r.calls.length
          ? r.calls.map((c) => c.name).join(", ")
          : `no tool call${r.finishReason ? ` (${r.finishReason}, ${r.tokensOut} tokens)` : ""}`) +
        (r.text ? ` · "${clip(r.text, 120)}"` : "") +
        (forceSubmit ? " · (forced to submit)" : ""),
      ms: r.ms,
      costDollars: r.costDollars,
      tokensIn: r.tokensIn,
      tokensOut: r.tokensOut,
    });
    if (r.calls.length === 0) {
      // A text answer instead of a tool call. Tell it once to use the tools; the forced mode
      // ("ANY") makes this rare.
      history.push({ role: "user", parts: [{ text: "Use the tools; finish with submit_results." }] });
      continue;
    }
    const responses: GeminiPart[] = [];
    for (const c of r.calls) {
      if (c.name === "submit_results") {
        submitted = c.args;
        continue;
      }
      toolCalls++;
      const t1 = Date.now();
      let out: ReturnType<typeof runTool>;
      try {
        // An index read by range fetches what this call reads first (CorpusIndex.prepare).
        if (idx.prepare) await idx.prepare(c.name, c.args, state.candidates);
        out = toolRun(idx, state, c.name, c.args);
      } catch (e) {
        out = { response: { error: e instanceof Error ? e.message : String(e) }, summary: `${c.name} failed` };
      }
      await record({ turn, kind: "tool", name: c.name, args: c.args, summary: out.summary, ms: Date.now() - t1 });
      responses.push({ functionResponse: { name: c.name, response: out.response, ...(c.id ? { id: c.id } : {}) } });
    }
    if (submitted) {
      stoppedBy = "submitted";
      break;
    }
    history.push({ role: "user", parts: responses });
  }
  if (!submitted && stoppedBy === "no-submit" && turn >= caps.turns) stoppedBy = "turns";

  // ---- assemble the result in code ----
  const hits: AgentHit[] = [];
  const inventedIds: string[] = [];
  const results = Array.isArray(submitted?.results) ? (submitted!.results as Record<string, unknown>[]) : [];
  const used = new Set<string>();
  for (const item of results) {
    const id = String(item?.id ?? "");
    if (!id || used.has(id)) continue;
    const d = idx.doc(id);
    // An id outside the scope cannot have been returned by a tool; checked anyway, in code.
    if (!d || !state.seen.has(id) || !idx.contains(id)) {
      inventedIds.push(id);
      continue;
    }
    used.add(id);
    const opened = state.shown.has(id);
    const v = opened
      ? verifyEvidence(idx, state, id, Array.isArray(item.quotes) ? (item.quotes as Record<string, unknown>[]) : [])
      : {
          evidence: [],
          unverified: Array.isArray(item.quotes) ? (item.quotes as unknown[]).length : 0,
          dropped: (Array.isArray(item.quotes) ? (item.quotes as Record<string, unknown>[]) : [])
            .slice(0, 3)
            .map((q) => ({ line: Number(q.line) || 0, quote: clip(String(q.text ?? ""), 200) })),
        };
    hits.push({
      id,
      url: d.url,
      title: d.title,
      words: d.words,
      minutes: Math.max(1, Math.round(d.words / wpm)),
      status: opened ? "read" : "matched, not read",
      evidence: v.evidence,
      unverifiedQuotes: v.unverified,
      droppedQuotes: v.dropped,
    });
  }
  const statement = clip(String(submitted?.statement ?? "").trim(), 400);
  await record({
    turn,
    kind: "stop",
    summary:
      stoppedBy === "submitted"
        ? `submitted ${hits.length} documents${inventedIds.length ? `, dropped ${inventedIds.length} unknown ids` : ""}`
        : `stopped by ${stoppedBy} after ${turn} turns`,
  });
  return {
    question: opts.question,
    model: driver.model,
    hits,
    statement,
    stoppedBy,
    ...scopeFields,
    ...(error ? { error } : {}),
    turns: turn,
    toolCalls,
    ms: Date.now() - t0,
    costDollars: cost,
    tokensIn,
    tokensOut,
    steps,
    inventedIds,
    openedUnjudged: submitted
      ? []
      : [...state.shown.keys()].map((id) => idx.doc(id)).filter((d): d is NonNullable<typeof d> => !!d)
          .map((d) => ({ id: d.id, url: d.url, title: d.title })),
  };
}
