
/** A corpus of up to this many pages is searched without an index, or has a small one (functions-corpus SCAN_MAX_DOCS). */
export const WARM_ABOVE_DOCS = 20_000;
/**
 * Whether opening a domain's page asks the cloud to load its index: only for a corpus whose index takes long to load,
 * and not when the address holds a search, which loads it itself.
 */
export const warmWanted = (docs: number | undefined, query: string): boolean => (docs ?? 0) > WARM_ABOVE_DOCS && !query.trim();

export type Call = "keyword" | "agent" | "fullEstimate";

export interface FlowState {
  /** The search this state is for: domain, query, language and scope. A new one starts from nothing asked. */
  key: string;
  agent: boolean;
  full: boolean;
}

export type FlowEvent = { type: "askAgent" } | { type: "readAll" };

export const initialFlow = (key: string): FlowState => ({ key, agent: false, full: false });

export function reduce(s: FlowState, e: FlowEvent): FlowState {
  if (e.type === "askAgent") return { ...s, agent: true };
  return { ...s, full: true };
}

/** The calls a search makes now. The keyword search always; each of the others only after its button. */
export function callsFor(s: FlowState, hasQuery: boolean): Call[] {
  if (!hasQuery) return [];
  const out: Call[] = ["keyword"];
  if (s.agent) out.push("agent");
  if (s.full) out.push("fullEstimate");
  return out;
}

/** The state to use for a search: the one asked for it, or a fresh one. */
export const flowFor = (asked: FlowState, key: string): FlowState => (asked.key === key ? asked : initialFlow(key));
