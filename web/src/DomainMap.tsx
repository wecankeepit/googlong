/**
 * The bottom panel on a domain page: the domain's files as a treemap, grouped by a facet path and
 * sized by a measure, the way the wwwtopdf prototype's treemap works (PLAN, "The map as a file
 * explorer: facet paths and measures"). The `domainFacets` callable groups the rows on the server
 * and answers with the tree; the browser never holds the rows.
 *
 * A tile's area is its measure (files, tokens, bytes, path levels or years). Every tile is one
 * colour; cloned is a modifier the reader adds to the facet path (the CLONED pill), and the
 * cloned-of-listed figures are words on a tile and on the detail line.
 *
 * The picture and its gestures are `DomainMapView.tsx`, so the dev harness can draw them over a
 * fixture; this keeps the callable, the record and every action that spends, and passes them in.
 * The view (the facet path and the measure) rides in the address as `bc` and `m`, beside `dq` and
 * `ds`; the zoom trail does not.
 *
 * Selecting is an action only when pressed: "search only these" sets the page's scope and "clone
 * only these" starts a clone limited to it, and both are offered only when the selection is
 * exactly a set of URL paths. Nothing here spends on its own. The record (and its polling) belongs
 * to DomainPage; this reads it, and asks for a re-read after it starts something.
 */
import { useEffect, useRef, useState } from "react";
import { corpusCloneEstimateFn, corpusCloneStartFn, corpusFacetsFn, domainCloneFn, domainFacetsFn, domainListFn } from "./firebase";
import { startLabel, startOrEstimate, type CloneEstimate } from "./cloneEstimate.ts";
import { EstimateLines } from "./CloneEstimate.tsx";
import { CLONE_RUNNING, n, type DomainRecord } from "./domains";
import { LISTING_RUNNING, LISTING_READS, canResume, cloneCounts, freshnessLine, listingLine, scopeField, scopeLabel, sourceNotes, type ArchiveField, type PanelRoom } from "./domainMap.ts";
import {
  NO_SELECTION,
  copyText,
  headResponse,
  selectionCounts,
  startWords,
  trailWithin,
  viewFromSearch,
  withView,
  type FacetUrlsResponse,
  type FacetsResponse,
  type View,
  type Zoom,
} from "./facetView.ts";
import { DomainMapView, type SelectionInfo } from "./DomainMapView.tsx";
import { ZoomTrail } from "./ZoomTrail.tsx";
import { FILL_SETTLE_MS, LIVE_TILES, useMapFill } from "./useMapFill.ts";
import type { Scope } from "./scope.ts";

const DEFAULT_CAP = 2000;
/** At most this many URLs go to the clipboard from one "copy"; the server allows more, the clipboard does not need them. */
export const COPY_LIMIT = 1000;

export interface DomainMapProps {
  domain: string;
  rec: DomainRecord | null;
  wpm: number;
  /** The map's natural height in px: what the content asks for before the panel is dragged. */
  height: number;
  /** The panel's size, room and whether it was dragged; null while closed (PLAN, "The map is always in view, and scales with the panel"). */
  panel?: PanelRoom | null;
  /** "search only these": the page's scope becomes this one. */
  onSearchScope: (scope: Scope) => void;
  /** Something was started: the page should read the record again now. */
  onChanged: () => void;
}

export function DomainMap({ domain, rec, wpm, height, panel = null, onSearchScope, onChanged }: DomainMapProps) {
  const [view, setView] = useState<View>(() => viewFromSearch(typeof location === "undefined" ? "" : location.search));
  const [trail, setTrail] = useState<Zoom[]>([]);
  const [resp, setResp] = useState<FacetsResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The question the last answer (or failure) was for; the map is loading while it is not this one. */
  const [answeredFor, setAnsweredFor] = useState<string | null>(null);
  const [selection, setSelection] = useState(NO_SELECTION);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  /** The corpus engine's estimate for one selection (its scope's key), drawn in the reserved region in place of the clone note (PLAN, "Step 5d"). */
  const [estimate, setEstimate] = useState<{ key: string; prefixes: string[]; e: CloneEstimate } | null>(null);
  // A large answer waits for a drag of the panel to settle before it is laid out again (`LIVE_TILES`).
  const { ref: sectionRef, height: mapHeight } = useMapFill(panel, height, (resp?.tiles ?? 0) > LIVE_TILES ? FILL_SETTLE_MS : 0);

  // The view goes into the address once the reader changes it, every other parameter kept.
  const firstView = useRef(true);
  useEffect(() => {
    if (firstView.current) {
      firstView.current = false;
      return;
    }
    window.history.replaceState(null, "", `${location.pathname}${withView(location.search, view)}`);
  }, [view]);

  // The numerator is the live corpus version and the denominator the last whole listing, so the
  // answer can only change when one of those does, or when a clone run changes state.
  const refreshKey = `${rec?.corpus?.version ?? ""}|${rec?.archive?.listedAt ?? ""}|${rec?.clone?.state ?? ""}`;
  const within = trailWithin(trail);
  // A listing too large for its URL list is mapped by the corpus codebase; the request and answer are the same.
  const large = rec?.archive?.urlsFile === false;
  const facetsFn = large ? corpusFacetsFn : domainFacetsFn;
  const question = JSON.stringify([domain, view, within, refreshKey, large]);
  const loading = answeredFor !== question;
  useEffect(() => {
    let live = true;
    // Everything asked is in `question`, so the effect depends on that one string.
    const [d, v, w, , big] = JSON.parse(question) as [string, View, Zoom["layer"][], string, boolean];
    (async () => {
      try {
        const { data } = await (big ? corpusFacetsFn : domainFacetsFn)({ domain: d, path: v.path, measure: v.measure, ...(w.length ? { within: w } : {}) });
        if (!live) return;
        if (data.mode !== "tree") throw new Error("the map answered with URLs where a tree was asked for");
        setResp(data);
        setError(null);
        // A selection names tiles of one answer; a new answer starts with none.
        setSelection(NO_SELECTION);
      } catch (e) {
        if (live) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (live) setAnsweredFor(question);
      }
    })();
    return () => {
      live = false;
    };
  }, [question]);

  const cloneRunning = !!rec?.clone && CLONE_RUNNING.has(rec.clone.state);
  const listingRunning = rec?.listing?.state === LISTING_RUNNING;
  const cap = rec?.clone?.cap ?? DEFAULT_CAP;
  const denominator = resp?.denominator ?? "none";

  const act = async (what: string, fn: () => Promise<{ data?: { refused?: string } } | unknown>) => {
    setBusy(what);
    setActionError(null);
    try {
      const r = (await fn()) as { data?: { refused?: string } } | undefined;
      if (r?.data?.refused) setActionError(r.data.refused);
      onChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const list = (action: "start" | "cancel" | "resume") =>
    act(action === "start" ? "listing" : action === "resume" ? "resuming" : "stopping", () => domainListFn({ domain, action }));
  const cloneScope = (s: Scope) =>
    act("cloning", async () => {
      const r = await startOrEstimate(
        async () => (await domainCloneFn({ domain, action: "start", ...scopeField(s) })).data,
        async () => (await corpusCloneEstimateFn({ domain, selection: s.prefixes.length ? { scope: [...s.prefixes] } : {} })).data
      );
      if ("estimate" in r) setEstimate({ key: scopeKey(s), prefixes: [...s.prefixes], e: r.estimate });
    });
  const startEstimate = (x: { prefixes: string[]; e: CloneEstimate }) =>
    act("cloning", async () => {
      await corpusCloneStartFn({ domain, selection: x.prefixes.length ? { scope: x.prefixes } : {}, estimate: x.e.id, confirm: x.e.verdict === "ask" });
      setEstimate(null);
    });

  /** "copy": the selection described, and its URLs fetched by `within` (never held in the page before). */
  const copy = async (sel: SelectionInfo): Promise<string> => {
    try {
      const w = sel.layer ? [...within, sel.layer] : within;
      const { data } = await facetsFn({ domain, path: view.path, measure: view.measure, mode: "urls", limit: COPY_LIMIT, ...(w.length ? { within: w } : {}) });
      const u = data as FacetUrlsResponse;
      await navigator.clipboard.writeText(copyText(`${domain}: ${sel.words}`, u.urls, u.files, COPY_LIMIT));
      return `Copied: ${sel.words}, and ${u.urls.length < u.files ? `the first ${n(u.urls.length)} of ${n(u.files)} URLs` : `${n(u.urls.length)} ${u.urls.length === 1 ? "URL" : "URLs"}`}.`;
    } catch (e) {
      return `The selection could not be copied: ${e instanceof Error ? e.message : String(e)}`;
    }
  };

  const zoom = (layer: Zoom["layer"], label: string, files: number) => setTrail((t) => [...t, { label, layer, files }]);

  const listing = listingLine(rec?.listing);
  const notes = sourceNotes(rec?.archive);
  const resumable = !rec?.fixture && canResume(rec?.archive, rec?.listing);

  return (
    <section ref={sectionRef} className="domainMap" aria-label={`map of ${domain}'s files`}>
      <p className="mapHead">
        {resp ? freshnessLine(headResponse(resp, trail), rec?.archive) : error ? null : `Reading the map of ${domain}…`}
        {loading && resp && <span className="muted"> · updating…</span>}
      </p>
      {notes.map((line) => (
        <p key={line} className="muted mapNote">
          {line}
        </p>
      ))}
      {resp?.cloneNote && <p className="muted mapNote">{resp.cloneNote}</p>}
      {error && <p className="error mapNote">The map could not be read: {error}</p>}

      {!rec?.fixture && (listingRunning || denominator === "none" || listing || resumable) && (
        <div className="mapListing">
          {denominator === "none" && !listingRunning && resp && <span className="muted">The archive has not been listed yet, so the map shows cloned pages only.</span>}
          {listing && <span className={listingRunning ? undefined : "muted"}>{listing}</span>}
          {listingRunning ? (
            <button type="button" className="small" disabled={busy !== null} onClick={() => void list("cancel")}>
              {busy === "stopping" ? "asking it to stop…" : "cancel the listing"}
            </button>
          ) : (
            <>
              {denominator === "none" && (
                <button type="button" className="small" disabled={busy !== null} onClick={() => void list("start")}>
                  {busy === "listing" ? "starting…" : "list this domain's files"}
                </button>
              )}
              {resumable && (
                <button type="button" className="small" disabled={busy !== null} onClick={() => void list("resume")}>
                  {busy === "resuming" ? "resuming…" : "resume the listing"}
                </button>
              )}
            </>
          )}
          {!listingRunning && (denominator === "none" || resumable) && <span className="muted">{LISTING_READS}</span>}
        </div>
      )}

      <DomainMapView
        path={view.path}
        onPath={(path) => setView((v) => ({ ...v, path }))}
        measure={view.measure}
        onMeasure={(measure) => setView((v) => ({ ...v, measure }))}
        answer={resp}
        wpm={wpm}
        height={mapHeight}
        selection={selection}
        onSelection={setSelection}
        onZoom={zoom}
        onOpenPage={(url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        }}
        onCopy={copy}
        between={<ZoomTrail domain={domain} total={resp?.domainFiles ?? null} trail={trail} starts={resp ? startWords(resp) : []} onBack={(i) => setTrail((t) => t.slice(0, i))} />}
        actions={(sel) => {
          const why = typeof sel.scope === "string" ? sel.scope : undefined;
          const est = estimate && typeof sel.scope !== "string" && estimate.key === scopeKey(sel.scope) ? estimate : null;
          const label = est ? startLabel(est.e) : null;
          return (
            <>
              <button
                type="button"
                className="primary small"
                disabled={!rec?.corpus || !!why}
                title={!rec?.corpus ? "nothing is cloned yet, so there is nothing to search" : why}
                onClick={() => typeof sel.scope !== "string" && onSearchScope(sel.scope)}
              >
                search only these
              </button>
              {!rec?.fixture && est ? (
                <>
                  {label && (
                    <button type="button" className="small" disabled={busy !== null || cloneRunning} onClick={() => void startEstimate(est)}>
                      {busy === "cloning" ? "starting…" : label}
                    </button>
                  )}
                  <button type="button" className="small ghost" disabled={busy !== null} onClick={() => setEstimate(null)}>
                    not now
                  </button>
                </>
              ) : (
                !rec?.fixture && (
                  <button
                    type="button"
                    className="small"
                    disabled={busy !== null || cloneRunning || !!why}
                    title={why}
                    onClick={() => typeof sel.scope !== "string" && void cloneScope(sel.scope)}
                  >
                    {busy === "cloning" ? "starting…" : cloneRunning ? "a clone is running" : "clone only these"}
                  </button>
                )
              )}
            </>
          );
        }}
        notes={(sel) =>
          rec?.fixture || typeof sel.scope === "string" ? null : estimate && estimate.key === scopeKey(sel.scope) ? (
            <EstimateLines e={estimate.e} whole={sel.scope.prefixes.length === 0} />
          ) : (
            <p className="muted mapNote">{cloneNote(sel, cap, rec?.archive)}</p>
          )
        }
      />
      {actionError && <p className="error mapNote">{actionError}</p>}
    </section>
  );
}

/** What "clone only these" would do, with the cap, and how many selected files each archive holds. */
function cloneNote(sel: SelectionInfo, cap: number, archive?: ArchiveField | null): string {
  const scope = sel.scope as Scope;
  const counted = cloneCounts(selectionCounts(sel.roots), archive);
  return `“clone only these” reads only pages under ${scopeLabel(scope)} from the archive, never the live site; at most ${n(cap)} pages a run.${counted}`;
}

/** One key a scope: the estimate drawn is the one asked for this selection, never another's. */
const scopeKey = (s: Scope) => JSON.stringify([...s.prefixes].sort());
