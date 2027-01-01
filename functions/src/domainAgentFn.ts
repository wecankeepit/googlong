/**
 * `domainAgent`: the callable behind the domain page's main panel — agentic search over one
 * domain's corpus (domainAgent.ts), streamed step by step, then graded by googlong's own grader so
 * the list carries the same letters and reasons as an ordinary search.
 *
 * A second-generation callable is a Cloud Run service, so this is Firebase-native: the index is
 * copied (or built) into the instance's /tmp on first request and reused while the instance lives.
 *
 * **What would force a separate Cloud Run service or job later**, not built tonight:
 * - corpus size: the index lives in /tmp, which is instance memory. Memory is set to 2 GiB here;
 *   a 300M-token domain (~1.2 GB of text, plus FTS5 overhead) needs ~4–8 GiB and a build longer
 *   than a request — a Cloud Run job at clone time that writes `index.fts5.sqlite`, and a service
 *   with ephemeral disk instead of /tmp;
 * - ripgrep or other binaries: callables cannot ship a native binary alongside the Node runtime;
 *   `grep` is an in-process regex, capped, which is fine at ≤ 2,000 documents;
 * - the build itself: today it runs lazily inside the first request (seconds at fixture size).
 */
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { defineSecret } from "firebase-functions/params";
import { FieldValue } from "firebase-admin/firestore";
import { addUsage, db, firstWords, requireAllowed, sha1 } from "./common.js";
import { bucketStore, openCorpus, type CorpusIndex } from "./domainCorpus.js";
import { DEFAULT_CAPS, geminiDriver, runDomainAgent, type AgentHit, type AgentResult, type AgentStep } from "./domainAgent.js";
import { gradeAll, type GradeCandidate } from "./grade.js";
import { PAID_ASK_FIRST } from "./plans.js";
import { MODELS } from "./gemini.js";
import { parseScope, scopeKey, type Scope } from "./scope.js";

const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");

/** Fixed by the cloner (manager's brief, 2026-11-17). */
export const CORPUS_BUCKET = "domain-corpora-000000000000";
/** The pilot's recommendation; see docs/domain-agent-pilot.md. Overridable per request for testing. */
export const DEFAULT_AGENT_MODEL = "gemini-3.5-flash-lite";
export const AGENT_MODELS = new Set(["gemini-2.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.5-flash-lite"]);
const INDEX_CACHE = "/tmp/domain-index";

export interface DomainAgentRequest {
  domain: string;
  question: string;
  model?: string;
  /** The reader's language, for the grader's rationales. */
  language?: string;
  /** The person pressed for this search knowing what it costs. Without it nothing runs: it is paid on the Gemini key (plans.ts, `PAID_ASK_FIRST`). */
  paid?: boolean;
  /** Skip the second stage (grading). */
  noGrade?: boolean;
  /** Search only this part of the corpus (scope.ts). Absent: the whole corpus. Malformed: refused. */
  scope?: Scope;
}

export interface DomainAgentChunk {
  step?: AgentStep;
  /** `docs` is the corpus version's count; `docsInScope` what the tools will see. */
  index?: { origin: string; docs: number; ms: number; scope: Scope; docsInScope: number };
}

export interface DomainAgentResponse extends Omit<AgentResult, "steps"> {
  runId: string;
  domain: string;
  corpusVersion: number;
  steps: AgentStep[];
  grades?: Record<string, { grade: string; why: string }>;
  gradeCostDollars?: number;
}

/**
 * The bounded second stage: googlong's own grader (`gradeAll`) over the documents the agent
 * listed, so the list carries the same letters and reasons as an ordinary search. The grader is
 * called, not reimplemented. It reads the first 1,200 words of the corpus copy of each document —
 * what it reads of a stored page — and is kept apart from the web search's grade cache
 * (`ignoreCache`, `noWrite`): same rubric, but a different body text, so neither world should
 * answer for the other.
 */
export async function gradeHits(
  question: string,
  lang: string,
  index: CorpusIndex,
  hits: AgentHit[],
  apiKey: string
): Promise<{ grades: Record<string, { grade: string; why: string }>; costDollars: number; ms: number }> {
  // Only in-scope candidates reach the grader; the agent's hits already are, and this says so in code.
  const candidates: GradeCandidate[] = hits.filter((h) => index.contains(h.id)).map((h) => ({
    url: h.url,
    title: h.title,
    kind: "page",
    words: h.words,
    snippet: firstWords(index.text(h.id) ?? "", 1_200),
  }));
  const g = await gradeAll(question, lang, candidates, apiKey, { ignoreCache: true, noWrite: true, shuffle: sha1(question) });
  return { grades: g.grades, costDollars: g.costDollars, ms: g.ms };
}

/** `corpora/{domain}/v{n}/`, from Firestore's pointer to the live version. */
export async function corpusPrefix(domain: string): Promise<{ prefix: string; version: number }> {
  const snap = await db.collection("domains").doc(domain).get();
  const c = snap.data()?.corpus as { version?: number; path?: string } | undefined;
  if (!c?.version) throw new HttpsError("not-found", `no corpus for ${domain}`);
  const path = (c.path ?? `corpora/${domain}/v${c.version}`).replace(/^gs:\/\/[^/]+\//, "");
  return { prefix: path.endsWith("/") ? path : `${path}/`, version: c.version };
}

export const domainAgent = onCall<DomainAgentRequest, Promise<DomainAgentResponse>, DomainAgentChunk>(
  {
    region: "us-central1",
    secrets: [GEMINI_API_KEY],
    heartbeatSeconds: 4,
    // The agent's own cap is 90 s; the grader and the first-request index build need the rest.
    timeoutSeconds: 180,
    memory: "2GiB",
    concurrency: 8,
  },
  async (request, stream) => {
    requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
    const domain = String(request.data?.domain ?? "").trim().toLowerCase();
    const question = String(request.data?.question ?? "").trim().slice(0, 1_000);
    if (!/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(domain)) throw new HttpsError("invalid-argument", "domain required");
    if (!question) throw new HttpsError("invalid-argument", "question required");
    if (request.data?.paid !== true) throw new HttpsError("failed-precondition", PAID_ASK_FIRST);
    const model = request.data?.model && AGENT_MODELS.has(request.data.model) ? request.data.model : DEFAULT_AGENT_MODEL;
    if (!MODELS[model]) throw new HttpsError("internal", `${model} not in gemini.ts`);
    const lang = String(request.data?.language ?? "en").slice(0, 35) || "en";
    // Before anything is read: a malformed scope is refused in parseScope's words, never widened.
    const scope = parseScope(request.data?.scope);
    if (typeof scope === "string") throw new HttpsError("invalid-argument", scope);

    const { prefix, version } = await corpusPrefix(domain);
    const store = await bucketStore(CORPUS_BUCKET);
    const index = (await openCorpus(store, prefix, INDEX_CACHE)).scoped(scope);
    await stream
      ?.sendChunk({ index: { origin: index.origin, docs: index.corpusDocs, ms: index.buildMs, scope: index.scope, docsInScope: index.docCount } })
      .catch(() => {});

    const run = await runDomainAgent({
      question,
      domain,
      index,
      driver: geminiDriver(model, GEMINI_API_KEY.value()),
      caps: DEFAULT_CAPS,
      onStep: (step) => stream?.sendChunk({ step }).then(() => {}).catch(() => {}),
    });

    // ---- the bounded second stage: googlong's grader over what the agent listed ----
    let grades: DomainAgentResponse["grades"];
    let gradeCost = 0;
    if (!request.data?.noGrade && run.hits.length > 0) {
      try {
        const g = await gradeHits(question, lang, index, run.hits, GEMINI_API_KEY.value());
        grades = g.grades;
        gradeCost = g.costDollars;
      } catch (e) {
        console.warn("domainAgent grade failed", e instanceof Error ? e.message : e);
      }
    }

    const runId = sha1(`${domain}\n${question}\n${Date.now()}\n${Math.random()}`);
    const response: DomainAgentResponse = {
      ...run,
      runId,
      domain,
      corpusVersion: version,
      ...(grades ? { grades, gradeCostDollars: gradeCost } : {}),
    };
    if (run.turns > 0 || gradeCost > 0) {
      await addUsage({ geminiCalls: run.turns, geminiCostDollars: run.costDollars + gradeCost }).catch(() => {});
    }
    // The record carries the scope as given back (`scope`, `docsInScope`) and as one queryable string.
    await db
      .collection("domainAgentRuns")
      .doc(runId)
      .set({ ...response, scopeKey: scopeKey(run.scope), uid: request.auth?.uid ?? null, createdAt: FieldValue.serverTimestamp() })
      .catch((e) => console.warn("domainAgent run write failed", e instanceof Error ? e.message : e));
    return response;
  }
);
