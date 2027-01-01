/**
 * Client side of the `domainAgent` callable (functions/src/domainAgentFn.ts): the types it returns
 * and a streaming call. Self-contained on purpose — the domain page is wired in elsewhere, and
 * nothing here touches firebase.ts beyond relying on it to have initialised the default app.
 */
import { getApp } from "firebase/app";
import { getFunctions, httpsCallable } from "firebase/functions";
import "./firebase";
import type { Scope } from "./scope.ts";

export interface DomainAgentStep {
  t: number;
  turn: number;
  kind: "model" | "tool" | "stop";
  name?: string;
  args?: Record<string, unknown>;
  summary: string;
  ms?: number;
  costDollars?: number;
}

export interface DomainAgentEvidence {
  line: number;
  quote: string;
}

export interface DomainAgentHit {
  id: string;
  url: string;
  title: string;
  words: number;
  minutes: number;
  status: "read" | "matched, not read";
  evidence: DomainAgentEvidence[];
  unverifiedQuotes: number;
  droppedQuotes?: DomainAgentEvidence[];
}

export interface DomainAgentResponse {
  runId: string;
  domain: string;
  corpusVersion: number;
  question: string;
  model: string;
  hits: DomainAgentHit[];
  statement: string;
  stoppedBy: "submitted" | "turns" | "seconds" | "dollars" | "error" | "no-submit" | "empty-scope";
  error?: string;
  turns: number;
  toolCalls: number;
  ms: number;
  costDollars: number;
  steps: DomainAgentStep[];
  inventedIds: string[];
  openedUnjudged: { id: string; url: string; title: string }[];
  grades?: Record<string, { grade: string; why: string }>;
  gradeCostDollars?: number;
  /**
   * The scope the agent's tools were limited to (normalised; no prefixes is the whole corpus), how
   * many documents it held, and a sentence when it held none — then nothing ran or was spent.
   * Optional here so a response from before the scope change still reads.
   */
  scope?: Scope;
  docsInScope?: number;
  scopeEmpty?: string | null;
}

export interface DomainAgentRequest {
  domain: string;
  question: string;
  model?: string;
  language?: string;
  noGrade?: boolean;
  /** The reader pressed for it knowing the cost; without it the server refuses, since this one is paid on the Gemini key. */
  paid?: boolean;
  /** Only these branches of the corpus (PLAN, "The domain map"); absent is the whole corpus. */
  scope?: Scope;
}

export interface DomainAgentChunk {
  step?: DomainAgentStep;
  /** `docs` is the whole corpus; `docsInScope` what the scope holds. */
  index?: { origin: string; docs: number; ms: number; scope?: Scope; docsInScope?: number };
}

export const domainAgentFn = httpsCallable<DomainAgentRequest, DomainAgentResponse, DomainAgentChunk>(
  getFunctions(getApp(), "us-central1"),
  "domainAgent",
  // The agent caps itself at 90 s; the grader and a first-request index build need the rest.
  { timeout: 180_000 }
);

/**
 * Run one domain search, reporting each step as it streams. Resolves with the final response;
 * rejects with the callable's error. `signal` aborts the stream (the server stops at its caps).
 */
export async function runDomainSearch(
  req: DomainAgentRequest,
  onStep: (s: DomainAgentStep) => void,
  signal?: AbortSignal
): Promise<DomainAgentResponse> {
  // Called by one button only, whose words name the cost.
  const res = await domainAgentFn.stream({ ...req, paid: true }, { signal });
  const settled = res.data.then(
    (d) => ({ ok: true as const, d }),
    (e) => ({ ok: false as const, e })
  );
  for await (const chunk of res.stream) {
    if (chunk.step) onStep(chunk.step);
  }
  const s = await settled;
  if (!s.ok) throw s.e;
  return s.d;
}
