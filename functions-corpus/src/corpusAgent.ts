/**
 * `corpusAgent`: the domain page's agent on the exact index (PLAN, "Step 6d"). The same request, the
 * same streamed chunks and the same answer as `domainAgent` (functions/src/domainAgentFn.ts, whose
 * contract is vendored as agent-contract.ts), and the same loop (domainAgent.ts, vendored whole),
 * with three things of its own: the index (read/exactIndex.ts), the search tool, and the instructions.
 *
 * **Off by default.** The page calls `domainAgent`; this answers only when `AGENT_ENGINE=exact` is set
 * for this codebase, and refuses otherwise in words (`agentEngineOn`, pinned by a test).
 *
 * **Which tools carry over** (the agent's `runTool`, decided from its code):
 * - `read` and `list`: unchanged. They answer about one document or about URLs, never rank.
 * - `grep` over the candidates or given ids: unchanged. Over "corpus" it read the first 3,000
 *   documents and said only how many it searched; here it runs only when the search holds 3,000 or
 *   fewer, and otherwise says why and how to get candidates. A silent first-3,000 is a cap.
 * - `submit_results`: unchanged.
 * - `search`: **changed.** The old one is BM25 over FTS5 with Porter stems, its total a lower bound
 *   past 5,000 candidates, its page the top ten by score. This one is the exact answer (googlong's
 *   gate: bare words required by their light-stem variants, "phrases" as written, -word, OR): every
 *   match counted, in URL order, a page of ten at a time. When there are more matches than the page it
 *   says the exact total, the counts by first path segment, and how to narrow (a word, a phrase, an
 *   exclusion, or `prefix`, a new argument that searches within one path). Never a silent top ten.
 *
 * **Not here: grading.** domainAgent grades the listed documents with googlong's grader (grade.ts),
 * which needs the app's Firestore cache and text loader; it cannot be vendored. The answer has no
 * `grades` (the contract's field is optional); `noGrade` is accepted and changes nothing.
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import * as logger from "firebase-functions/logger";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { requireAllowed } from "./vendor/allow.js";
import { DEFAULT_CAPS, TOOLS, geminiDriver, runDomainAgent, runTool, scopeLine, type AgentResult, type RunState } from "./vendor/domainAgent.js";
import { lineTerms, linesOf, type CorpusIndex } from "./vendor/agent-corpus.js";
import { AGENT_MODELS, DEFAULT_AGENT_MODEL, type DomainAgentChunk, type DomainAgentRequest, type DomainAgentResponse } from "./vendor/agent-contract.js";
import { MODELS, type FunctionDeclaration } from "./vendor/gemini.js";
import { isWhole, parseScope, scopeKey, type Scope } from "./vendor/scope.js";
import { monthKey } from "./vendor/usage-key.js";
import type { ObjectStore } from "./vendor/objectStore.js";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { exactIndex, pathOf, type ExactIndex } from "./read/exactIndex.js";
import { readVersionIndex } from "./read/tiers.js";
import { SEGMENT_CACHE, connection, localSegment } from "./read/localSegments.js";
import { ensureApp } from "./app.js";

const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

/** Whether the exact agent answers: `AGENT_ENGINE=exact` for this codebase; off when unset. */
export function agentEngineOn(env: Record<string, string | undefined> = process.env): boolean {
  return (env.AGENT_ENGINE ?? "").trim().toLowerCase() === "exact";
}

/** A page of results the model is shown at a time. */
export const PAGE = 10;
/** grep over every document runs only when a search holds at most this many (the agent's own bound). */
export const GREP_CORPUS_DOCS = 3_000;

/** The language the model writes its statement in, by name, from the reader's setting. */
export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return "English";
  }
}

/** The exact search tool, replacing the agent's ranked one; the other tools are the agent's own. */
export const EXACT_TOOLS: FunctionDeclaration[] = [
  {
    name: "search",
    description:
      "Exact keyword search over every document in this search. Not ranked: it returns every matching document, " +
      "counted exactly, in URL order, ten at a time; the first page is not the best page. Grammar: every bare word " +
      'is required (a bare word also matches its singular or plural; quote it to match only that form), "a quoted phrase" ' +
      "must appear as written, -word excludes, a OR b accepts either. Nothing is added: no synonyms, no related " +
      "words; offer them yourself with OR. Returns the exact total, the page with id, title, url, words and the " +
      "first matching line, and when there are more: the counts by path and how to narrow. Zero means no document " +
      "contains those words.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: 'Keywords, e.g. canal lock "water level" OR sluice -boat' },
        offset: { type: "integer", description: "Skip this many results (the next page). Default 0." },
        prefix: { type: "string", description: "Search only documents whose URL path begins with this, e.g. /news/2024/ (from byPath)." },
      },
      required: ["query"],
    },
  },
  ...TOOLS.filter((t) => t.name !== "search"),
];

/** The instructions: the agent's own, restated for an exact, unranked search, and the statement's language. */
export function exactSystem(lang: string) {
  return (domain: string, docs: number, maxTurns: number, scope: Scope = { prefixes: [] }) => `You are the search engine for one website, ${domain}, holding ${docs.toLocaleString("en-US")} documents${isWhole(scope) ? "" : " in this search"}. You find the documents that answer the user's question and show the evidence. You do not write an answer essay.
${scopeLine(scope, docs)}
The search tool is exact and unranked:
- It returns every document that matches, counted exactly, in URL order, not by relevance. Do not assume the first results are the best.
- The grammar is explicit. Every bare word is required; "a quoted phrase" must appear as written; -word excludes; a OR b accepts either. A bare word also matches its singular or plural; quote it to match only that form. No synonyms are added: offer them yourself with OR.
- Zero means zero: no document contains those words. Change the words; do not assume.
- When the total is more than a page, narrow before paging: add a distinctive word or a "phrase", exclude with -word, or search within one path with prefix (the answer gives the counts by path).

Work like this:
1. search with a few distinctive keywords (not the whole question).
2. read the promising documents (or grep inside the candidates) to confirm they answer the question. A title is not evidence.
3. submit_results with the documents that answer it, the clearest first, each with short verbatim quotes from lines you were shown.

Rules:
- Only quote lines a tool has shown you, word for word, with their line numbers. Quotes stay in the document's own language.
- Write the statement in ${languageName(lang)}.
- If nothing in this website answers the question, submit an empty list and say so. Never guess, never pad the list.
- You have at most ${maxTurns} turns. Several tool calls in one turn are allowed and save time.`;
}

/** Counts of the matching documents by their first path segment, largest first. */
export function byPath(keys: readonly string[], within = "", max = 12): { prefix: string; documents: number }[] {
  const n = new Map<string, number>();
  for (const k of keys) {
    const rest = pathOf(k).slice(within.length);
    const seg = rest.split("/")[0] ?? "";
    const p = `${within}${seg}${rest.includes("/") ? "/" : ""}`;
    n.set(p, (n.get(p) ?? 0) + 1);
  }
  return [...n].map(([prefix, documents]) => ({ prefix, documents })).sort((a, b) => b.documents - a.documents || (a.prefix < b.prefix ? -1 : 1)).slice(0, max);
}

/** The exact search tool, and grep's whole-search bound said aloud; the rest is the agent's `runTool`. */
export function exactRunTool(idx: CorpusIndex, state: RunState, name: string, args: Record<string, unknown>): { response: Record<string, unknown>; summary: string } {
  if (name === "search") {
    const q = String(args.query ?? "");
    const prefix = args.prefix ? String(args.prefix) : undefined;
    if (prefix && !prefix.startsWith("/")) return { response: { error: "prefix is a URL path beginning with /, e.g. /news/" }, summary: `search refused: prefix ${prefix}` };
    const offset = Math.max(0, Number(args.offset ?? 0) || 0);
    const r = (idx as unknown as ExactIndex).search(q, { limit: PAGE, offset, prefix });
    if ("error" in r && r.error) return { response: { error: r.error }, summary: `search ${JSON.stringify(q)}: ${r.error}` };
    for (const h of r.hits) {
      state.seen.add(h.id);
      if (!state.candidates.includes(h.id)) state.candidates.push(h.id);
    }
    const rest = r.total - offset - r.hits.length;
    return {
      response: {
        total: r.total,
        order: "URL order, not relevance",
        offset,
        ...(prefix ? { prefix } : {}),
        ...(r.total === 0 ? { note: "No document contains these words. Zero means zero." } : {}),
        ...(rest > 0
          ? {
              more: `${rest.toLocaleString("en-US")} more match exactly. To narrow: add a distinctive word or a "phrase", exclude with -word, or pass prefix with one of byPath; or page with offset ${offset + r.hits.length}.`,
              byPath: byPath("keys" in r ? (r.keys as string[]) : [], prefix ?? "/"),
            }
          : {}),
        results: r.hits.map((h) => ({ id: h.id, title: h.title, url: h.url, words: h.words, line: h.line, text: h.snippet })),
      },
      summary: `search ${JSON.stringify(q)}${prefix ? ` in ${prefix}` : ""} → ${r.total} (exact)`,
    };
  }
  if (name === "grep" && args.scope === "corpus" && !(Array.isArray(args.ids) && args.ids.length) && idx.docCount > GREP_CORPUS_DOCS) {
    return {
      response: { error: `This search holds ${idx.docCount.toLocaleString("en-US")} documents; grep over all of them runs only up to ${GREP_CORPUS_DOCS.toLocaleString("en-US")}. Search first (its candidates are what grep reads), or pass ids.` },
      summary: `grep over ${idx.docCount} documents refused`,
    };
  }
  return runTool(idx, state, name, args);
}

export const corpusAgent = onCall<DomainAgentRequest, Promise<DomainAgentResponse>, DomainAgentChunk>(
  { region: "us-central1", secrets: [GEMINI_API_KEY], heartbeatSeconds: 4, timeoutSeconds: 180, memory: "4GiB", cpu: 2, concurrency: 1 },
  async (request, stream) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    if (!agentEngineOn()) throw new HttpsError("failed-precondition", "the exact agent is off (AGENT_ENGINE is not \"exact\"); the page uses domainAgent");
    const domain = String(request.data?.domain ?? "").trim().toLowerCase();
    const question = String(request.data?.question ?? "").trim().slice(0, 1_000);
    if (!/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain)) throw new HttpsError("invalid-argument", "domain required");
    if (!question) throw new HttpsError("invalid-argument", "question required");
    const model = request.data?.model && AGENT_MODELS.has(request.data.model) ? request.data.model : DEFAULT_AGENT_MODEL;
    if (!MODELS[model]) throw new HttpsError("internal", `${model} not in gemini.ts`);
    const lang = String(request.data?.language ?? "en").slice(0, 35) || "en";
    const scope = parseScope(request.data?.scope);
    if (typeof scope === "string") throw new HttpsError("invalid-argument", scope);

    await ensureApp();
    const { getFirestore, FieldValue } = await import("firebase-admin/firestore");
    const db = getFirestore();
    const version = ((await db.collection("domains").doc(domain).get()).data() as { corpus?: { version?: number } } | undefined)?.corpus?.version;
    if (!version) throw new HttpsError("not-found", `no corpus for ${domain}`);
    const st = objectStoreOf(await bucketStore(CORPUS_BUCKET));
    const t0 = Date.now();
    const vi = await readVersionIndex(st, domain, version);
    if (!vi) throw new HttpsError("failed-precondition", `version ${version} of ${domain} has no index yet (corpusIndex writes it after a publish)`);
    for (const s of vi.segments) await localSegment(st, domain, s.name, SEGMENT_CACHE);
    const index = await exactIndex({ c: await connection(), reader: st, indexDir: (n) => join(SEGMENT_CACHE, domain, n), domain, version, scope, lineTerms, linesOf });
    await stream?.sendChunk({ index: { origin: `exact (${index.mode})`, docs: index.corpusDocs, ms: Date.now() - t0, scope, docsInScope: index.docCount } }).catch(() => {});

    const run: AgentResult = await runDomainAgent({
      question, domain, index: index as unknown as CorpusIndex, driver: geminiDriver(model, GEMINI_API_KEY.value()), caps: DEFAULT_CAPS,
      tools: EXACT_TOOLS, system: exactSystem(lang), runTool: exactRunTool,
      onStep: (step) => stream?.sendChunk({ step }).then(() => {}).catch(() => {}),
    });
    const runId = createHash("sha1").update(`${domain}\n${question}\n${Date.now()}\n${Math.random()}`).digest("hex");
    const response: DomainAgentResponse = { ...run, runId, domain, corpusVersion: version };
    if (run.turns > 0) await db.collection("usage").doc(monthKey()).set({ geminiCalls: FieldValue.increment(run.turns), geminiCostDollars: FieldValue.increment(run.costDollars) }, { merge: true }).catch(() => {});
    await db
      .collection("domainAgentRuns")
      .doc(runId)
      .set({ ...response, engine: "exact", indexMode: index.mode, indexCost: index.cost, scopeKey: scopeKey(run.scope), uid: request.auth?.uid ?? null, createdAt: FieldValue.serverTimestamp() })
      .catch((e) => logger.warn("corpusAgent run write failed", e instanceof Error ? e.message : e));
    return response;
  }
);
