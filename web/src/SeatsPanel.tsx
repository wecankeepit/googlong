import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { seatAskFn, seatCatalogFn, seatStatusFn } from "./firebase";
import { Markdown } from "./Markdown";
import { SeatPicks } from "./SeatPicks";
import { useSeatPicks } from "./useSeatPicks";
import { resourcesFor, safeUrl } from "./resources";
import {
  SEAT_SITES, TAKES_MINUTES, askAgainLabel, askedLine, bwBudgetLine, bwRunsLeftLine, byLine, canAskAgain, canRetry, choiceFor, domainOf, errorLine, extraLinks, linkMarks, noTemporaryOf, routesOf, searchToolsOf, siteLinksNote,
  linksNote, outputHeading, rankLabel, runLine, sentLine, stateLine, turnsLeftLine, urlKey, urlsInText, writerLine,
  type SeatAnswer, type SeatCatalog, type SeatChoice, type SeatRun, type SeatSiteStatus,
} from "./seats";

/** The http(s) addresses found in a text, as links marked as read from it. */
function TextLinks({ text, resultKeys, safe = false }: { text: string; resultKeys: Set<string>; safe?: boolean }) {
  // `safe`: only addresses `safeUrl` accepts (the bloomwinnow answers; the direct route is unchanged).
  const urls = safe ? urlsInText(text).filter((u) => safeUrl(u)) : urlsInText(text);
  if (urls.length === 0) return null;
  return (
    <ol className="found fromText">
      {urls.map((u) => (
        <li key={u}>
          <a href={u} target="_blank" rel="noopener noreferrer">{u}</a>{" "}
          <span className="muted">{domainOf(u)} · taken from the answer's text</span>
          {resultKeys.has(urlKey(u)) && <span className="muted"> · also in the results</span>}
        </li>
      ))}
    </ol>
  );
}

/**
 * An answer written to `url-surfacing/2`: its resources as cards in the result style (title linked,
 * the What and Why lines under it, a mark where the address is also among the main results), the
 * unconfirmed ones apart without links; when fewer than two parse, the rendered text and the
 * addresses found in it. `sourceKeys`, for a synthesis: the addresses the sources gave, so a card
 * whose address none of them gave says so.
 */
/** Links the site's page showed beyond the addresses written in its answer, and a line when their read failed. */
function SiteLinks({ answer, resultKeys }: { answer: SeatAnswer; resultKeys: Set<string> }) {
  const more = extraLinks(answer, safeUrl);
  const note = siteLinksNote(answer);
  if (more.length === 0 && !note) return null;
  return (
    <>
      {more.length > 0 && (
        <>
          <p className="muted railNote">also linked on the site's answer page</p>
          <ol className="found">
            {more.map((l) => (
              <li key={l.url}>
                <a href={l.url} target="_blank" rel="noopener noreferrer">{l.label || l.url}</a>{" "}
                <span className="muted">{domainOf(l.url)}</span>
                {resultKeys.has(urlKey(l.url)) && <span className="muted"> · also in the results</span>}
              </li>
            ))}
          </ol>
        </>
      )}
      {note && <p className="muted railNote">{note}</p>}
    </>
  );
}

function Answer({ text, resultKeys, sourceKeys }: { text: string; resultKeys: Set<string>; sourceKeys?: Set<string> }) {
  const parsed = resourcesFor(text);
  if (!parsed) {
    return (
      <>
        <Markdown text={text} />
        <TextLinks text={text} resultKeys={resultKeys} safe />
      </>
    );
  }
  return (
    <>
      <ol className="results seatResources">
        {parsed.listed.map((r, i) => {
          const meta: string[] = [];
          if (r.url) meta.push(domainOf(r.url));
          else meta.push(r.rawUrl ? "the address given is not one googlong links" : "no address given");
          if (r.url && resultKeys.has(urlKey(r.url))) meta.push("also in the results");
          if (r.url && sourceKeys && !sourceKeys.has(urlKey(r.url))) meta.push("not in any source's answer");
          return (
            <li key={`${i}-${r.title}`} className="result">
              {r.url ? (
                <a href={r.url} target="_blank" rel="noopener noreferrer" className="title">{r.title}</a>
              ) : (
                <span className="title">{r.title}</span>
              )}
              <div className="meta">
                {meta.map((m, k) => (
                  <Fragment key={k}>
                    {k > 0 && <span className="sep"> · </span>}
                    {m}
                  </Fragment>
                ))}
              </div>
              {r.what && <p className="snippet">{r.what}</p>}
              {r.why && <p className="snippet why">{r.why}</p>}
            </li>
          );
        })}
      </ol>
      {parsed.unconfirmed.length > 0 && (
        <>
          <p className="muted railNote">Unconfirmed — named without an address it could confirm:</p>
          <ul className="found">
            {parsed.unconfirmed.map((r, i) => (
              <li key={`${i}-${r.title}`}>
                {r.title}
                {r.what ? <span className="muted"> — {r.what}</span> : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** How often a pending ask is read back, and for how long at most: a council turn can take an hour (§14.4). */
const POLL_MS = 30_000;
const POLL_CEILING_MS = 75 * 60 * 1000;

const runPending = (r: SeatRun) => r.state === "starting" || r.state === "running";

/**
 * The right panel: the panel's answers for this search, and "add panel search" for the sites not
 * yet asked.
 *
 * A search sent from the picker with a panel row chosen asks by itself when it completes; that ask
 * is App's, made once, and this panel is told through `refresh` to read the asks back and through
 * `autoNote` what was refused. Every other way in — skip panel search, a reload, the history, a
 * cached search re-opened — asks nothing, and the sites can be asked here, by a press.
 *
 * Through bloomwinnow one press is one council run: each source's block as its answer arrives,
 * then the synthesis (or the top answer standing) under its own heading with the seat that wrote
 * it, each source's place in the ranking, and bloomwinnow's own lines for what went partly. The
 * record holds the run's ids, so leaving and coming back resumes the reading.
 */
export function SeatsPanel({
  searchKey,
  brief: initialBrief,
  resultUrls,
  refresh = 0,
  autoNote = null,
}: {
  searchKey: string;
  brief: string;
  resultUrls: string[];
  /** Bumped by App after its automatic ask, so the asks are read back and polled. */
  refresh?: number;
  /** What App's automatic ask was refused, in the server's or onebrowser's own words. */
  autoNote?: string | null;
}) {
  const [catalog, setCatalog] = useState<SeatCatalog | null>(null);
  const [sites, setSites] = useState<SeatSiteStatus[]>([]);
  const [runs, setRuns] = useState<SeatRun[]>([]);
  const picks = useSeatPicks();
  const { adopt } = picks;
  const [brief, setBrief] = useState(initialBrief);
  const [asking, setAsking] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const pollUntil = useRef(0);

  const take = useCallback((data: { sites?: SeatSiteStatus[]; runs?: SeatRun[] }) => {
    setSites(data.sites ?? []);
    setRuns(data.runs ?? []);
  }, []);

  const read = useCallback(async () => {
    try {
      const { data } = await seatStatusFn({ key: searchKey });
      take(data);
      return data.sites ?? [];
    } catch (e) {
      console.warn("seatStatus failed", e);
      return null;
    }
  }, [searchKey, take]);

  /** Polling runs until this moment; a press, App's ask, or an unfinished ask on arrival sets it. */
  const armPoll = useCallback(() => {
    pollUntil.current = Date.now() + POLL_CEILING_MS;
  }, []);

  // The catalog once per panel, and this search's asks once; polling only while one is unfinished.
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { data } = await seatCatalogFn();
        if (!live) return;
        setCatalog(data);
        adopt(data.sites ?? []);
      } catch {
        if (live) setCatalog({ status: "unavailable", sites: [], health: null, reason: "the catalog could not be read" });
      }
    })();
    (async () => {
      try {
        const { data } = await seatStatusFn({ key: searchKey });
        if (!live) return;
        take(data);
        if ((data.sites ?? []).some((x) => x.state !== "done" && x.state !== "failed") || (data.runs ?? []).some(runPending)) armPoll();
      } catch (e) {
        console.warn("seatStatus failed", e);
      }
    })();
    return () => {
      live = false;
    };
  }, [searchKey, armPoll, adopt, take]);

  // App asked by itself: read the asks back now, and keep reading while they run.
  useEffect(() => {
    if (refresh === 0) return;
    armPoll();
    let live = true;
    (async () => {
      try {
        const { data } = await seatStatusFn({ key: searchKey });
        if (live) take(data);
      } catch (e) {
        console.warn("seatStatus failed", e);
      }
    })();
    return () => {
      live = false;
    };
  }, [refresh, armPoll, searchKey, take]);

  // A parked turn is not a stalled one: the poll goes on while any run is unfinished.
  const pending = sites.some((s) => s.state !== "done" && s.state !== "failed" && s.state !== "unknown") || runs.some(runPending);
  const viaBw = catalog?.transport === "bloomwinnow" || sites.some((s) => s.transport === "bloomwinnow");
  useEffect(() => {
    if (!pending) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => {
      if (Date.now() > pollUntil.current) return;
      void read();
    }, POLL_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [pending, read]);

  const asked = new Set(sites.map((s) => s.site));
  const offered = (catalog?.sites ?? []).filter((s) => (SEAT_SITES as readonly string[]).includes(s.site));

  const ask = async (choices: Record<string, SeatChoice>, text: string, retry: string[] = [], again: string[] = []) => {
    const which = Object.keys(choices);
    if (which.length === 0) return;
    setAsking(true);
    setNote(null);
    try {
      const { data } = await seatAskFn({ key: searchKey, sites: which, brief: text, choices, ...(retry.length ? { retry } : {}), ...(again.length ? { again } : {}), searchTools: searchToolsOf(offered, choices), noTemporary: noTemporaryOf(offered), routes: routesOf(offered, choices) });
      if (data.status === "off") setNote("Panel search is not switched on yet.");
      else if (data.refused.length) setNote(data.refused.map((r) => `${r.site}: ${r.reason}`).join("; "));
      armPoll();
      await read();
    } catch (e) {
      setNote(`The panel could not be asked: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setAsking(false);
    }
  };

  const pressed = () => {
    const out: Record<string, SeatChoice> = {};
    for (const v of offered) {
      if (!v.drivable || asked.has(v.site) || !picks.ticked.includes(v.site)) continue;
      const c = choiceFor(v, picks.level, picks.models[v.site] ?? null);
      if (c) out[v.site] = c;
    }
    return out;
  };
  const briefBlank = !/\S/u.test(brief);

  const marks = useMemo(() => linkMarks(sites, resultUrls), [sites, resultUrls]);
  const resultKeys = useMemo(() => new Set(resultUrls.map(urlKey)), [resultUrls]);
  const runOf = (key: string | undefined) => runs.find((r) => r.key === key);
  /** The addresses each run's sources gave, so a synthesis card can say when none of them did. */
  const sourceKeysOf = (r: SeatRun) => new Set(sites.filter((s) => s.runKey === r.key && s.answer).flatMap((s) => urlsInText(s.answer!.text).map(urlKey)));

  return (
    <section className="seats" aria-label="the panel for this search">
      <h2 className="railTitle">Panel</h2>
      {catalog === null && <p className="muted railNote">reading what the panel offers…</p>}
      {catalog?.status === "off" && <p className="muted railNote">Panel search is not switched on yet: onebrowser's seat route is not live.</p>}
      {catalog?.status === "unavailable" && (
        <p className="muted railNote">What the panel offers could not be read{catalog.reason ? `: ${catalog.reason}` : ""}.</p>
      )}
      {autoNote && <p className="muted railNote">{autoNote}</p>}
      {viaBw && <p className="muted railNote">Sources answer one at a time, a few minutes each; the seats then grade each other and the top-ranked one writes the synthesis.</p>}
      {viaBw && offered.filter((s) => s.note).map((s) => <p key={s.site} className="muted railNote">{s.site}: {s.note}</p>)}
      {catalog?.status === "ok" && offered.some((s) => !asked.has(s.site)) && (
        <div className="seatAsk">
          <h3 className="railSub">add panel search</h3>
          <label className="seatBrief">
            <span className="muted">ask the panel for</span>
            <textarea value={brief} rows={3} onChange={(e) => setBrief(e.target.value)} />
          </label>
          <SeatPicks views={offered} asked={asked} picks={picks} />
          <button type="button" className="primary" disabled={asking || briefBlank || Object.keys(pressed()).length === 0} onClick={() => void ask(pressed(), brief)}>
            {asking ? "asking…" : "add panel search"}
          </button>
          {briefBlank && <p className="muted railNote">The brief is empty.</p>}
          <p className="muted railNote">{viaBw ? bwBudgetLine(Object.keys(pressed())) || TAKES_MINUTES : TAKES_MINUTES}</p>
          {(turnsLeftLine(catalog.health) || bwRunsLeftLine(catalog.bwKey)) && (
            <p className="muted railNote">
              {[turnsLeftLine(catalog.health), viaBw ? bwRunsLeftLine(catalog.bwKey) : null].filter(Boolean).join(" · ")}
              {catalog.health?.busy ? " · the browser is busy with another turn now" : ""}
            </p>
          )}
        </div>
      )}
      {note && <p className="muted railNote">{note}</p>}

      {sites.map((st) => {
        const run = runOf(st.runKey);
        const single = run && run.sites.length === 1;
        return (
          <article key={st.site} className="seatBlock">
            <h3 className="railSub">
              {st.site}
              {rankLabel(st) && <span className="muted"> · {rankLabel(st)}</span>}
            </h3>
            <p className="muted railNote">
              {stateLine(st, now)}
              {askedLine(st.choice) ? ` · ${askedLine(st.choice)}` : ""}
            </p>
            {single && (
              <p className="muted railNote">
                {st.aloneWhy ?? (st.alone || runs.length > 1 ? "asked alone, outside the synthesis" : "one source, so there is nothing to synthesise")}
              </p>
            )}
            {st.state === "failed" && st.error && st.error.code !== "ceiling" && (
              <>
                <p className="railNote">{errorLine(st.error)}</p>
                {sentLine(st.error) && <p className="muted railNote">{sentLine(st.error)}</p>}
                {canRetry(st) && st.choice && (
                  <button type="button" className="small" disabled={asking} onClick={() => void ask({ [st.site]: st.choice! }, brief, [st.site])}>
                    try again
                  </button>
                )}
                {canAskAgain(st) && st.choice && (
                  <button type="button" className="small" disabled={asking} onClick={() => void ask({ [st.site]: st.choice! }, brief, [], [st.site])}>
                    {st.transport === "bloomwinnow" ? "ask again alone — a new run, outside the synthesis" : askAgainLabel(st.error)}
                  </button>
                )}
              </>
            )}
            {st.state === "done" && st.answer && (
              <>
                {byLine(st.answer.by) && <p className="muted railNote">{byLine(st.answer.by)}</p>}
                {st.transport === "bloomwinnow" ? (
                  <>
                    <Answer text={st.answer.text} resultKeys={resultKeys} />
                    <SiteLinks answer={st.answer} resultKeys={resultKeys} />
                  </>
                ) : (
                  <>
                    <Markdown text={st.answer.text} />
                    {st.answer.links.length > 0 && (
                      <ol className="found">
                        {st.answer.links.map((l) => {
                          const k = urlKey(l.url);
                          const by = marks.citedBy.get(k) ?? [];
                          return (
                            <li key={l.url}>
                              <a href={l.url} target="_blank" rel="noopener noreferrer">{l.label || l.url}</a>{" "}
                              <span className="muted">{domainOf(l.url)}</span>
                              {by.length > 1 && <span className="corroborated" title={by.join(", ")}> · cited by {by.length} sites</span>}
                              {marks.inResults.has(k) && <span className="muted"> · also in the results</span>}
                            </li>
                          );
                        })}
                      </ol>
                    )}
                    {st.answer.linksTruncated && <p className="muted railNote">The site's list of links was cut at onebrowser's limit.</p>}
                    {linksNote(st.answer) && (
                      <>
                        <p className="muted railNote">{linksNote(st.answer)}</p>
                        <TextLinks text={st.answer.text} resultKeys={resultKeys} />
                      </>
                    )}
                  </>
                )}
              </>
            )}
          </article>
        );
      })}

      {runs
        .filter((r) => r.sites.length > 1)
        .map((r) => {
          const o = r.outcome;
          const heading = o ? outputHeading(o) : null;
          return (
            <article key={r.key} className="seatBlock">
              <h3 className="railSub">{heading ?? "Synthesis"}</h3>
              {!o && <p className="muted railNote">{runLine(r, now)}</p>}
              {o && writerLine(o) && <p className="muted railNote">{writerLine(o)}</p>}
              {o?.noSynthesis && <p className="muted railNote">{o.noSynthesis}</p>}
              {o?.output && heading && <Answer text={o.output.text} resultKeys={resultKeys} sourceKeys={sourceKeysOf(r)} />}
              {o?.output && heading && <SiteLinks answer={o.output.answer} resultKeys={resultKeys} />}
              {o && o.lines.length > 0 && (
                <ul className="found">
                  {o.lines.map((l, i) => (
                    <li key={i} className="muted">{l}</li>
                  ))}
                </ul>
              )}
            </article>
          );
        })}
    </section>
  );
}
