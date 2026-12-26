import { useCallback, useEffect, useRef, useState } from "react";
import { corpusCloneEstimateFn, corpusCloneStartFn, domainCloneFn, domainInfoFn, domainInventoryFn } from "./firebase";
import { runLines, startLabel, startOrEstimate, type CloneEstimate } from "./cloneEstimate.ts";
import { EstimateLines } from "./CloneEstimate.tsx";
import { LISTING_RUNNING } from "./domainMap.ts";
import { CLONE_RUNNING, approx, bytes, cloneLine, dollars, duration, n, range, waybackLine, type DomainRecord } from "./domains";

/** How often a running clone is read back. A run is minutes; the record changes once a batch. */
const CLONE_POLL_MS = 10_000;

const plural = (x: number, one: string) => `${n(x)} ${x === 1 ? one : `${one}s`}`;

/**
 * your-project-id.web.app/<domain>: the page for one domain's own corpus (PLAN, "Domain corpora").
 *
 * For a domain with no record, the button that counts its pages in the archives' indexes; for one
 * counted, the figures and the estimates drawn from them, each labelled as what it is; then "clone
 * this domain" (or "update the clone" when a corpus exists), only when the reader presses it. While
 * a run goes, its progress from the record, read back every 10 s, and a cancel. A published corpus
 * shows its version and size.
 */
export function DomainPage({ domain, onRecord, refresh = 0 }: { domain: string; onRecord?: (rec: DomainRecord | null) => void; refresh?: number }) {
  const [rec, setRec] = useState<DomainRecord | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [counting, setCounting] = useState(false);
  const [cloning, setCloning] = useState(false);
  /** The corpus engine's estimate for the whole domain, shown before anything starts (PLAN, "Step 5d"). */
  const [estimate, setEstimate] = useState<CloneEstimate | null>(null);
  const [now, setNow] = useState(() => Date.now());
  // The shell reads the record too: a corpus makes the top box search this domain (App.tsx).
  useEffect(() => onRecord?.(rec), [rec, onRecord]);

  const reread = useCallback(async () => {
    try {
      const { data } = await domainInfoFn({ domain });
      setRec(data);
    } catch (e) {
      console.warn("domainInfo failed", e);
    }
  }, [domain]);

  const running = !!rec?.clone && CLONE_RUNNING.has(rec.clone.state);
  // A listing (the map's denominator, started from the bottom panel) is polled the same way: this
  // page owns the record, and the map reads it from here through `onRecord`.
  const listing = rec?.listing?.state === LISTING_RUNNING;
  useEffect(() => {
    if (!running && !listing) return;
    const poll = setInterval(() => {
      setNow(Date.now());
      void reread();
    }, CLONE_POLL_MS);
    return () => clearInterval(poll);
  }, [running, listing, reread]);

  // The map started a clone or a listing: read the record now rather than at the next poll.
  const mountedWith = useRef(refresh);
  useEffect(() => {
    if (refresh !== mountedWith.current) void reread();
  }, [refresh, reread]);

  const clone = async (action: "start" | "cancel") => {
    setCloning(true);
    setError(null);
    try {
      if (action === "cancel") await domainCloneFn({ domain, action });
      else {
        const r = await startOrEstimate(
          async () => (await domainCloneFn({ domain, action })).data,
          async () => (await corpusCloneEstimateFn({ domain, selection: {} })).data
        );
        if ("estimate" in r) setEstimate(r.estimate);
      }
      await reread();
      setNow(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setCloning(false);
    }
  };

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const { data } = await domainInfoFn({ domain });
        if (live) setRec(data);
      } catch (e) {
        if (live) setError(`The record could not be read: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();
    return () => {
      live = false;
    };
  }, [domain]);

  const count = async () => {
    setCounting(true);
    setError(null);
    try {
      const { data } = await domainInventoryFn({ domain });
      setRec(data);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // The record may have been written before the page stopped waiting: read it back.
      try {
        const { data } = await domainInfoFn({ domain });
        setRec(data);
      } catch {
        // keep the error shown
      }
    } finally {
      setCounting(false);
    }
  };

  /** The estimate's plan, started: the corpus engine's own start, with the estimate's id. */
  const startEstimate = async (e: CloneEstimate) => {
    setCloning(true);
    setError(null);
    try {
      await corpusCloneStartFn({ domain, selection: {}, estimate: e.id, confirm: e.verdict === "ask" });
      setEstimate(null);
      await reread();
      setNow(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCloning(false);
    }
  };

  const inv = rec?.inventory;
  return (
    <section className="domainPage" aria-label={`the corpus of ${domain}`}>
      <h1 className="domainName">{domain}</h1>
      {rec?.fixture ? (
        <p className="muted">{rec.fixture}</p>
      ) : (
        <p className="muted">
          This domain's own pages, as the archives hold them: Common Crawl, the Wayback Machine and, for .gov and .mil, the End of Term Web Archive. Counting and cloning read the archives only; listing the
          domain's pages (the map below) also reads the site's own robots.txt and the sitemaps it names, and never a page of the site.
        </p>
      )}
      {rec === null && !error && <p className="muted">reading the record…</p>}
      {error && <p className="error">{error}</p>}

      {rec && !inv && !rec.fixture && (
        <div className="domainActions">
          <button type="button" className="primary" disabled={counting} onClick={() => void count()}>
            {counting ? "counting…" : "count this domain's pages in the archives"}
          </button>
          <p className="muted">
            {counting
              ? "Reading Common Crawl's newest crawls and the Wayback Machine's index — up to about two minutes."
              : "Reads the archives' indexes only, at their pace; up to about two minutes."}
          </p>
          {rec.inventoryError && <p className="muted">The last count failed: {rec.inventoryError.message}</p>}
        </div>
      )}

      {inv && (
        <>
          <h2 className="railTitle">In the archives</h2>
          <ul className="domainFigures">
            <li>
              Common Crawl's newest crawl, <code>{inv.newest.crawl}</code>:{" "}
              {inv.newest.complete
                ? `${plural(inv.newest.htmlPages, "HTML page")} among ${plural(inv.newest.urls, "URL")} (${plural(inv.newest.captures, "capture")}; ${bytes(inv.newest.htmlBytes)} of archived HTML)`
                : `too large to count in one pass: at least ${n(inv.newest.capturesAtLeast ?? 0)} captures; from ${inv.newest.blocksRead} of ${inv.newest.blocks} index blocks, about ${approx(inv.newest.htmlPages)} HTML pages`}
              .
            </li>
            {inv.newestWithHtml && inv.newestWithHtml !== inv.newest.crawl && (
              <li>
                The newest crawl holding any of its HTML pages is <code>{inv.newestWithHtml}</code>.
              </li>
            )}
            {inv.htmlUnion !== null && (
              <li>
                {n(inv.htmlUnion)} distinct HTML pages across the {inv.crawls.filter((c) => c.counted === "read").length} crawls read whole.
              </li>
            )}
            <li>{waybackLine(inv.wayback)}.</li>
            <li className="muted">
              {inv.crawls.length} crawls read, newest first; {n(inv.crawlsNotRead)} older ones not read. Index read either side of the domain:{" "}
              <code>{inv.newest.proof.before ?? "start"}</code> … <code>{inv.newest.proof.after ?? "end"}</code> — so a zero here is a zero, not a failed read.
            </li>
          </ul>

          <details className="domainCrawls">
            <summary>by crawl</summary>
            <table>
              <thead>
                <tr>
                  <th>crawl</th>
                  <th>HTML pages</th>
                  <th>captures</th>
                  <th>counted</th>
                </tr>
              </thead>
              <tbody>
                {inv.crawls.map((c) => (
                  <tr key={c.crawl}>
                    <td>
                      <code>{c.crawl}</code>
                    </td>
                    <td>{c.counted === "blocks" ? "—" : c.counted === "sampled" ? `about ${approx(c.htmlPages)}` : n(c.htmlPages)}</td>
                    <td>{c.counted === "blocks" ? `at least ${n(c.capturesAtLeast ?? 0)}` : c.counted === "sampled" ? `about ${approx(c.captures)}` : n(c.captures)}</td>
                    <td>{c.counted === "read" ? "every index block" : c.counted === "sampled" ? "a sample of blocks" : "index blocks only"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </details>

          <h2 className="railTitle">Estimates</h2>
          <ul className="domainFigures">
            <li>Pages: {range(...inv.estimates.pages)} (estimate: from the most any one crawl held to the distinct pages across the crawls read).</li>
            <li>Tokens: {range(...inv.estimates.tokens)} (estimate: 300 to 1,500 words of text a page, 1.3 tokens a word).</li>
            <li>
              Cloning once: {range(...inv.estimates.cloneDollars, dollars)} and {range(...inv.estimates.cloneSeconds, duration)} (estimate: one to four pages a second; $0.10 to $0.40 a
              thousand pages of compute and storage; the archives charge nothing).
            </li>
            <li>
              One search that reads every page: {range(...inv.estimates.readDollars, dollars)} and {range(...inv.estimates.readSeconds, duration)} (estimate: $0.10 a million tokens, 50,000 to
              200,000 tokens a second).
            </li>
          </ul>
          {inv.partial && <p className="muted">Some figures above are samples or lower bounds, and say so.</p>}
          <p className="muted">
            Counted {new Date(inv.at).toISOString().slice(0, 16).replace("T", " ")} UTC in {Math.round(inv.seconds)} s.{" "}
            <button type="button" className="linkish" disabled={counting} onClick={() => void count()}>
              {counting ? "counting…" : "count again"}
            </button>
          </p>

        </>
      )}

      {rec && (inv || rec.corpus || rec.clone) && (
        <>
          <h2 className="railTitle">Corpus</h2>
          {rec.corpus ? (
            <p>
              Version {rec.corpus.version}: {n(rec.corpus.docs)} pages, {n(rec.corpus.words)} words (about {approx(rec.corpus.tokensEst)} tokens), built{" "}
              {rec.corpus.builtAt.slice(0, 16).replace("T", " ")} UTC.
            </p>
          ) : (
            <p className="muted">Not cloned yet.</p>
          )}
          {rec.clone &&
            runLines(rec.clone, cloneLine(rec.clone, now)).map((line) => (
              <p key={line} className={running ? undefined : "muted"}>
                {line}
              </p>
            ))}
          {!rec.fixture && (
          <div className="domainActions">
            {running ? (
              <button type="button" disabled={cloning} onClick={() => void clone("cancel")}>
                {cloning ? "asking it to stop…" : "cancel this run"}
              </button>
            ) : estimate ? (
              <>
                {startLabel(estimate) && (
                  <button type="button" className="primary" disabled={cloning} onClick={() => void startEstimate(estimate)}>
                    {cloning ? "starting…" : startLabel(estimate)}
                  </button>
                )}
                <button type="button" disabled={cloning} onClick={() => setEstimate(null)}>
                  not now
                </button>
              </>
            ) : (
              <button type="button" className="primary" disabled={cloning} onClick={() => void clone("start")}>
                {cloning ? "starting…" : rec.corpus ? "update the clone" : "clone this domain"}
              </button>
            )}
            {estimate && !running && <EstimateLines e={estimate} whole />}
            <p className="muted">
              {running
                ? "The run goes on in the cloud whether or not this page is open."
                : `Reads the archived pages from Common Crawl, never the live site; at most ${n(rec.clone?.cap ?? 2000)} pages a run, at the archive's pace (about 2 pages a second).${rec.corpus ? " The current version stays until a new one is whole." : ""}`}
            </p>
          </div>
          )}
        </>
      )}
    </section>
  );
}
