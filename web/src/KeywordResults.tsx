/**
 * The domain page's default result (PLAN, "S12: keyword search by default"): the keyword search over
 * what is cloned of the domain, shown at once in the app's card style. It calls `corpusKeywordSearch`
 * (no model, nothing spent) and says what it found: the exact total, the order in the server's own
 * sentence, which way it was found, how long it took, and a page of twenty.
 *
 * The two paid methods are not here; DomainResults.tsx puts their buttons under this list.
 */
import "./DomainAgentResult.css";
import { useEffect, useState } from "react";
import { runKeywordSearch } from "./domainKeyword.ts";
import { scopeField, scopeLabel } from "./domainMap.ts";
import { scopeKey, type Scope } from "./scope.ts";
import { UNCHECKED_LABEL, capturedLabel, countLabel, rankOf, segmentsOf, statusLine, totalLine, type KeywordAnswer, type KeywordHit } from "./keywordView.ts";

function Hit({ h, rank }: { h: KeywordHit; rank: number }) {
  return (
    <li className="daHit kwHit">
      <div className="daHead">
        <span className="daRank">{rank}</span>
        <a className="daTitle" href={h.url} target="_blank" rel="noreferrer">
          {h.title || h.url}
        </a>
        <span className="kwCount" title="how many times your words occur in this page's title and text">
          {countLabel(h.count)}
        </span>
        {h.unchecked && <span className="kwUnchecked">{UNCHECKED_LABEL}</span>}
        <span className="daMin">{h.minutes} min</span>
      </div>
      <div className="daUrl">
        {h.url}
        {capturedLabel(h.capturedAt) && <span className="kwDate"> · captured {capturedLabel(h.capturedAt)}</span>}
      </div>
      {h.lines.length > 0 && (
        <ul className="daEvidence">
          {h.lines.map((l) => (
            <li key={l.line}>
              <span className="daLine">line {l.line}</span>
              {segmentsOf(l.text, l.ranges).map((s, i) => (s.hit ? <mark key={i}>{s.text}</mark> : <span key={i}>{s.text}</span>))}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

export default function KeywordResults({ domain, query, scope = null, wpm = 238 }: { domain: string; query: string; scope?: Scope | null; wpm?: number }) {
  const q = query.trim();
  const key = `${domain}\n${q}\n${scopeKey(scope)}`;
  // The page belongs to the search it was chosen for; a new search starts at the first page.
  const [at, setAt] = useState<{ key: string; page: number }>({ key, page: 1 });
  const page = at.key === key ? at.page : 1;
  const [state, setState] = useState<{ key: string; answer: KeywordAnswer | null; error: string | null; ms: number } | null>(null);
  const mine = state && state.key === `${key}\n${page}` ? state : null;

  useEffect(() => {
    if (!domain || !q) return;
    let cancelled = false;
    const t0 = Date.now();
    runKeywordSearch({ domain, query: q, ...scopeField(scope), page, wpm })
      .then((answer) => !cancelled && setState({ key: `${key}\n${page}`, answer, error: null, ms: Date.now() - t0 }))
      .catch((e) => !cancelled && setState({ key: `${key}\n${page}`, answer: null, error: e instanceof Error ? e.message : String(e), ms: Date.now() - t0 }));
    return () => {
      cancelled = true;
    };
    // Keyed on the value, as every search on this page is.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, page]);

  if (!domain || !q) return null;
  const a = mine?.answer ?? null;
  return (
    <section className="domainAgent kwResults" aria-busy={!mine}>
      {scope && scope.prefixes.length > 0 && <p className="meta">only in {scopeLabel(scope)}</p>}
      {!mine && <div className="daRunning">Searching {domain}…</div>}
      {mine?.error && <div className="daError">The search failed: {mine.error}</div>}
      {a && (
        <>
          <h2 className="railTitle kwTotal">{totalLine(a)}</h2>
          <p className="meta kwStatus">{statusLine(a, mine!.ms)}</p>
          {a.behind && <p className="meta kwBehind">{a.behind}</p>}
          {a.total > 0 && <p className="meta kwOrder">{a.orderSentence}</p>}
          {a.results.length > 0 && (
            <ol className="daHits" start={rankOf(a, 0)}>
              {a.results.map((h, i) => (
                <Hit key={h.url} h={h} rank={rankOf(a, i)} />
              ))}
            </ol>
          )}
          {a.pages > 1 && (
            <div className="kwPages">
              <button type="button" disabled={a.page <= 1} onClick={() => setAt({ key, page: a.page - 1 })}>
                Previous
              </button>
              <span className="meta">
                page {a.page.toLocaleString("en-US")} of {a.pages.toLocaleString("en-US")}
              </span>
              <button type="button" disabled={a.page >= a.pages} onClick={() => setAt({ key, page: a.page + 1 })}>
                Next
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
