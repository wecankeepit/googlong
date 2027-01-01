import { useEffect, useRef, useState } from "react";
import { DomainAgentResult } from "./DomainAgentResult";
import { runDomainSearch, type DomainAgentResponse, type DomainAgentStep } from "./domainAgent";
import DomainSearch, { type FullReadStatus } from "./DomainSearch";
import KeywordResults from "./KeywordResults";
import { callsFor, flowFor, initialFlow, reduce, type FlowEvent } from "./domainFlow.ts";
import { agentLine, fullReadLine, type AgentStatus } from "./domainTimes.ts";
import { scopeField } from "./domainMap.ts";
import { scopeKey, type Scope } from "./scope.ts";

/** The agent's panel: mounted only after "Ask the agent", it runs on mount and streams its steps. */
function AgentSection({ domain, q, language, wpm, scope, onStatus }: { domain: string; q: string; language: string; wpm: number; scope: Scope | null; onStatus: (s: AgentStatus) => void }) {
  const [steps, setSteps] = useState<DomainAgentStep[]>([]);
  const [result, setResult] = useState<DomainAgentResponse | null>(null);
  const [agent, setAgent] = useState<AgentStatus | null>(null);
  const report = useRef(onStatus);
  useEffect(() => {
    report.current = onStatus;
  });
  const key = `${domain}\n${q}\n${language}\n${scopeKey(scope)}`;

  useEffect(() => {
    const abort = new AbortController();
    let cancelled = false;
    const t0 = Date.now();
    const set = (s: AgentStatus) => {
      setAgent(s);
      report.current(s);
    };
    (async () => {
      try {
        set({ state: "running" });
        const r = await runDomainSearch(
          { domain, question: q, language, ...scopeField(scope) },
          (s) => {
            if (!cancelled) setSteps((prev) => [...prev, s]);
          },
          abort.signal
        );
        if (cancelled) return;
        setResult(r);
        set({ state: "done", ms: Date.now() - t0, usd: r.costDollars + (r.gradeCostDollars ?? 0) });
      } catch (e) {
        if (cancelled) return;
        set({ state: "error", message: e instanceof Error ? e.message : String(e) });
      }
    })();
    return () => {
      cancelled = true;
      abort.abort();
    };
    // Keyed on the value: a rebuilt props object must not start a second run.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  return (
    <>
      <h2 className="railTitle">The agent</h2>
      <DomainAgentResult
        question={q}
        steps={steps}
        result={result}
        running={agent?.state === "running"}
        error={agent?.state === "error" ? `The agent's search failed: ${agent.message}` : null}
        wpm={wpm}
      />
    </>
  );
}

export default function DomainResults({ domain, query, language = "en", wpm = 238, scope = null }: { domain: string; query: string; language?: string; wpm?: number; scope?: Scope | null }) {
  const q = query.trim();
  const key = `${domain}\n${q}\n${language}\n${scopeKey(scope)}`;
  // What the reader has asked for beyond the keyword search; a new search starts from nothing asked.
  const [asked, setAsked] = useState(initialFlow(key));
  const flow = flowFor(asked, key);
  const ask = (e: FlowEvent) => setAsked(reduce(flow, e));
  const calls = callsFor(flow, !!domain && !!q);
  // Each method's own status, for the line that sets their seconds and dollars side by side.
  const [status, setStatus] = useState<{ key: string; agent: AgentStatus | null; full: FullReadStatus | null }>({ key, agent: null, full: null });
  const now = status.key === key ? status : { key, agent: null, full: null };
  const fresh = { key, agent: null, full: null };
  const setAgent = (agent: AgentStatus) => setStatus((p) => ({ ...(p.key === key ? p : fresh), agent }));
  const setFull = (full: FullReadStatus) => setStatus((p) => ({ ...(p.key === key ? p : fresh), full }));
  const { agent, full } = now;

  if (!domain || !q) return null;
  return (
    <div className="domainResults">
      <KeywordResults domain={domain} query={q} scope={scope} wpm={wpm} />
      {!calls.includes("agent") || !calls.includes("fullEstimate") ? (
        <div className="domainActions kwAsk">
          {!calls.includes("agent") && (
            <button type="button" onClick={() => ask({ type: "askAgent" })} title="a model reads the site's search results for you, and quotes the lines that answer; paid on your Gemini key">
              Ask the agent (about half a cent)
            </button>
          )}
          {!calls.includes("fullEstimate") && (
            <button type="button" onClick={() => ask({ type: "readAll" })} title="a model reads every page and grades it against your query, on your plan when it can; its estimate comes first, and it asks before anything is paid">
              Read every page
            </button>
          )}
        </div>
      ) : null}
      {(calls.includes("agent") || calls.includes("fullEstimate")) && (
        <p className="meta domainTimes" title="each method's own seconds and dollars for this query, measured in this browser">
          {calls.includes("agent") && <span>{agentLine(agent)}</span>}
          {calls.includes("agent") && calls.includes("fullEstimate") && <span className="sep"> · </span>}
          {calls.includes("fullEstimate") && <span>{fullReadLine(full)}</span>}
        </p>
      )}
      {calls.includes("agent") && <AgentSection domain={domain} q={q} language={language} wpm={wpm} scope={scope} onStatus={setAgent} />}
      {calls.includes("fullEstimate") && (
        <>
          <h2 className="railTitle">Every page, read whole</h2>
          <DomainSearch domain={domain} query={q} language={language} wpm={wpm} onStatus={setFull} scope={scope} />
        </>
      )}
    </div>
  );
}
