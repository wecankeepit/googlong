/**
 * The domain page's main panel: the agent's result as a search result, not an essay.
 *
 * A ranked list — title, url, minutes at the reader's speed, googlong's grade and reason when the
 * second stage ran — and under each document the evidence the agent actually read: quoted lines
 * with their line number. A document the agent never opened says "matched, not read" and carries
 * no quotes. Above the list, at most the agent's short statement of what was and was not found;
 * an empty list says so plainly. Below, the steps, for the trace.
 *
 * Self-contained and not mounted: the domain page owns the input and the call (`runDomainSearch`
 * in ./domainAgent.ts) and passes the steps as they stream and the response when it lands.
 */
import "./DomainAgentResult.css";
import type { DomainAgentHit, DomainAgentResponse, DomainAgentStep } from "./domainAgent";

const STOPPED: Record<string, string> = {
  turns: "stopped at its turn limit before it finished",
  seconds: "stopped at its time limit before it finished",
  dollars: "stopped at its spending limit before it finished",
  error: "stopped by an error",
  "no-submit": "ended without submitting a result",
  "empty-scope": "did not run: no page of the corpus is under the selected branches, so nothing was spent",
};

function minutes(words: number, wpm: number): string {
  const m = Math.max(1, Math.round(words / wpm));
  return `${m} min`;
}

function Hit({ h, rank, wpm, grade }: { h: DomainAgentHit; rank: number; wpm: number; grade?: { grade: string; why: string } }) {
  return (
    <li className="daHit">
      <div className="daHead">
        <span className="daRank">{rank}</span>
        {grade && (
          <span className={`daGrade daGrade${grade.grade}`} title={grade.why}>
            {grade.grade}
          </span>
        )}
        <a className="daTitle" href={h.url} target="_blank" rel="noreferrer">
          {h.title || h.url}
        </a>
        <span className="daMin">{minutes(h.words, wpm)}</span>
      </div>
      <div className="daUrl">{h.url}</div>
      {grade?.why && (
        <div className="daWhy">
          <b>The why:</b> {grade.why}
        </div>
      )}
      {h.status === "matched, not read" ? (
        <div className="daNotRead">matched, not read</div>
      ) : h.evidence.length > 0 ? (
        <ul className="daEvidence">
          {h.evidence.map((e, i) => (
            <li key={i}>
              <span className="daLine">line {e.line}</span>
              <q>{e.quote}</q>
            </li>
          ))}
        </ul>
      ) : (
        <div className="daNotRead">read; no quote could be verified</div>
      )}
      {h.unverifiedQuotes > 0 && (
        <div className="daDropped">
          {h.unverifiedQuotes} quote{h.unverifiedQuotes === 1 ? "" : "s"} dropped: not in the lines the agent was shown
        </div>
      )}
    </li>
  );
}

export function DomainAgentResult({
  question,
  steps,
  result,
  running,
  error,
  wpm = 238,
}: {
  question: string;
  /** Streamed steps, shown while running and kept after. */
  steps: DomainAgentStep[];
  result: DomainAgentResponse | null;
  running: boolean;
  error?: string | null;
  /** The reader's speed setting; minutes are recomputed with it. */
  wpm?: number;
}) {
  const lastStep = steps[steps.length - 1];
  return (
    <section className="domainAgent" aria-busy={running}>
      {running && (
        <div className="daRunning">
          Searching… {lastStep ? `${lastStep.summary}` : "opening the index"}
        </div>
      )}
      {error && <div className="daError">{error}</div>}
      {result && (
        <>
          {result.stoppedBy !== "submitted" && (
            <div className="daWarn">The search {STOPPED[result.stoppedBy] ?? result.stoppedBy}.</div>
          )}
          {result.scopeEmpty ? (
            <div className="daEmpty">{result.scopeEmpty}</div>
          ) : result.hits.length === 0 ? (
            <div className="daEmpty">
              Nothing in {result.domain} answers “{question}”.
              {result.statement && <div className="daStatement">{result.statement}</div>}
            </div>
          ) : (
            <>
              {result.statement && <div className="daStatement">{result.statement}</div>}
              <ol className="daHits">
                {result.hits.map((h, i) => (
                  <Hit key={h.id} h={h} rank={i + 1} wpm={wpm} grade={result.grades?.[h.url]} />
                ))}
              </ol>
            </>
          )}
          {result.openedUnjudged.length > 0 && (
            <details className="daOpened">
              <summary>Opened before it stopped, not judged ({result.openedUnjudged.length})</summary>
              <ul>
                {result.openedUnjudged.map((d) => (
                  <li key={d.id}>
                    <a href={d.url} target="_blank" rel="noreferrer">
                      {d.title || d.url}
                    </a>
                  </li>
                ))}
              </ul>
            </details>
          )}
          <div className="daMeta">
            {result.model} · {result.turns} turns · {result.toolCalls} tool calls · {(result.ms / 1000).toFixed(1)} s · $
            {(result.costDollars + (result.gradeCostDollars ?? 0)).toFixed(4)}
          </div>
        </>
      )}
      {steps.length > 0 && (
        <details className="daSteps" open={running}>
          <summary>How this search went ({steps.length} steps)</summary>
          <ol>
            {steps.map((s, i) => (
              <li key={i} className={`daStep daStep-${s.kind}`}>
                <span className="daT">{(s.t / 1000).toFixed(1)}s</span> {s.summary}
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}
