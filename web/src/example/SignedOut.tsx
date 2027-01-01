/**
 * A finished example, at /?example: the app itself over one site, for someone who wants to see it before they search.
 *
 * It shows what the app does with what it finds: a list ordered and filtered by how long each thing takes
 * to read, and the map of a domain it has listed, both over paulgraham.com. It is the app's own shell,
 * slider, map and facet engine (`functions/src/facets.ts`, the file the server runs), in the browser.
 * Nothing here calls a function, so it costs nothing and can't fail with one.
 */
import { useCallback, useMemo, useRef, useState } from "react";
import { DomainMapView, type SelectionInfo } from "../DomainMapView.tsx";
import { ZoomTrail } from "../ZoomTrail.tsx";
import RangeSlider from "../RangeSlider.tsx";
import { Wordmark } from "../ShellParts.tsx";
import { FourPanelShell, MeasuredPanel, useTheme, type MainInfo, type Side } from "../shell";
import { Cross, Moon, Sun } from "../shell/icons.tsx";
import { autoMapHeight, freshnessLine, type ArchiveField } from "../domainMap.ts";
import { NO_SELECTION, copyText, headResponse, startWords, trailWithin, viewFromSearch, type FacetsResponse, type View, type Zoom } from "../facetView.ts";
import { FILL_SETTLE_MS, LIVE_TILES, useMapFill } from "../useMapFill.ts";
import { fmtMinutes, fmtNotch } from "../minutes.ts";
import { TILE_BUDGET, memoryEngine, type FacetRow } from "../../../functions/src/facets.ts";
import listing from "./paulgraham-rows.json";
import { exampleHits } from "./hits.ts";

/** Words a minute, the app's own figure until a reader sets theirs. */
const WPM = 238;
const COPY_LIMIT = 1000;

const archive = listing.archive as unknown as ArchiveField;
const engine = memoryEngine(listing.rows as unknown as FacetRow[]);
const ALL = exampleHits(listing.rows, WPM);
const NOTCHES = [...new Set(ALL.map((h) => Math.round(h.minutes)))].sort((a, b) => a - b);
/** How long you have, one press each: only lengths that leave something out and something in. */
const HAVE = [5, 10, 15, 30].filter((m) => NOTCHES[0] <= m && m < NOTCHES[NOTCHES.length - 1]);
/** The slider's last notch within that many minutes. */
const upTo = (m: number) => NOTCHES.findLastIndex((n) => n <= m);
const TRY = ["startup", "ideas", "how to", "work"];

type Order = "longest" | "shortest" | "a to z";

/** The height of .mapClose (index.css). */
const MAP_CLOSE_PX = 48;

export default function SignedOut({ onSignIn, error }: { onSignIn: () => void; error: string | null }) {
  const { theme, toggleTheme } = useTheme();
  const [words, setWords] = useState("");
  const [order, setOrder] = useState<Order>("longest");
  const [range, setRange] = useState<{ floor: number; ceil: number }>({ floor: 0, ceil: NOTCHES.length - 1 });

  const found = useMemo(() => {
    const asked = words.toLowerCase().split(/\s+/).filter(Boolean);
    const hits = ALL.filter((h) => asked.every((w) => h.title.toLowerCase().includes(w)));
    return hits.sort((a, b) => (order === "a to z" ? a.title.localeCompare(b.title) : order === "longest" ? b.minutes - a.minutes : a.minutes - b.minutes));
  }, [words, order]);
  const inRange = (m: number) => Math.round(m) >= NOTCHES[range.floor] && Math.round(m) <= NOTCHES[range.ceil];
  const shown = found.filter((h) => inRange(h.minutes));

  const shell = useRef<MainInfo | null>(null);
  const onMain = useCallback((info: MainInfo) => {
    shell.current = info;
  }, []);
  /** T and B follow their content until someone drags them, as in the app. */
  const dragged = useRef(new Set<Side>());
  const [mapDragged, setMapDragged] = useState(false);
  const follow = (side: Side) => (px: number) => {
    const m = shell.current;
    if (m && !dragged.current.has(side) && m.sizes[side] > 0 && Math.abs(m.sizes[side] - px) > 1) m.setSize(side, px);
  };
  const [topRow, setTopRow] = useState(0);
  const least = useMemo(() => ({ T: topRow }), [topRow]);
  const opens = useCallback(({ isMobile }: { isMobile: boolean }): Side[] => (isMobile ? ["T"] : ["L", "T"]), []);

  /** The map stays closed until asked for, since beside it an ordinary window has room for one result. */
  const about = (
    <>
      <h1 className="lead">Search for things worth reading, sorted by how long they take to read, watch or hear.</h1>
      <p className="muted">This is a finished example: {ALL.length} essays from paulgraham.com, and a map of that whole site.</p>
      <button type="button" className="small" data-story="map" onClick={() => shell.current?.toggle("B")}>
        Show or hide the map
      </button>
      <p className="muted" data-story="sources">
        A real search asks up to eight free sources at once, with no account: Wikipedia, papers, books, podcasts, videos, the Internet Archive, TV news and
        small websites. AI grades what comes back. With keys of your own it asks Google, YouTube and films too.
      </p>
      <a href="/">Search for something of your own</a>
      <button type="button" className="small" onClick={onSignIn}>
        Sign in with Google
      </button>
      {error && <p className="error">{error}</p>}
    </>
  );

  return (
    <FourPanelShell
      initialOpen={opens}
      onMain={onMain}
      minSizes={least}
      onUserResize={(side) => {
        dragged.current.add(side);
        if (side === "B") setMapDragged(true);
      }}
      topLeftExtra={(info) => (
        <>
          <button type="button" className="shellCircle" onClick={toggleTheme} aria-label={theme === "dark" ? "light theme" : "dark theme"}>
            {theme === "dark" ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button type="button" className="shellCircle" onClick={info.closeAll} aria-label="close all panels">
            <Cross size={18} />
          </button>
        </>
      )}
      left={() => (
        <div className="leftBody exampleAbout">
          <Wordmark />
          {about}
        </div>
      )}
      top={() => (
        <MeasuredPanel onHeight={follow("T")} onFirstRow={setTopRow} className="topBody">
          <form className="searchbar" onSubmit={(e) => e.preventDefault()}>
            <input type="search" value={words} onChange={(e) => setWords(e.target.value)} placeholder="search these essays by title…" aria-label="search these essays by title" autoComplete="off" />
            <select value={order} onChange={(e) => setOrder(e.target.value as Order)} aria-label="order">
              {(["longest", "shortest", "a to z"] as const).map((o) => (
                <option key={o}>{o}</option>
              ))}
            </select>
          </form>
          <div className="rangerow">
            <RangeSlider
              notches={NOTCHES}
              floorIndex={range.floor}
              ceilIndex={range.ceil}
              onChange={(which, i) => setRange((r) => ({ ...r, [which]: i }))}
              onCommit={() => {}}
              format={fmtNotch}
            />
            <span className="rangelabel muted">
              {fmtNotch(NOTCHES[range.floor])} to {fmtNotch(NOTCHES[range.ceil])} · {shown.length} of {found.length} shown
            </span>
          </div>
          <div className="haverow" role="group" aria-label="how long you have">
            <span className="muted">I have</span>
            {[...HAVE.map((m) => ({ label: fmtNotch(m), ceil: upTo(m) })), { label: "any time", ceil: NOTCHES.length - 1 }].map(({ label, ceil }) => (
              <button key={label} type="button" className="small" aria-pressed={range.floor === 0 && range.ceil === ceil} onClick={() => setRange({ floor: 0, ceil })}>
                {label}
              </button>
            ))}
          </div>
        </MeasuredPanel>
      )}
      right={() => (
        <div className="leftBody exampleAbout">
          <p>In your own copy of googlong, this panel holds what several AIs found for the same search, side by side with the results.</p>
        </div>
      )}
      bottom={(info) => (
        <MeasuredPanel onHeight={follow("B")}>
          {/* On a phone the open map covers the button that opened it, and the round buttons lie over its first lines. */}
          {info.isMobile && (
            <div className="mapClose">
              <button type="button" className="small" onClick={() => shell.current?.toggle("B")}>
                Close the map
              </button>
            </div>
          )}
          <ExampleMap
            room={info.room - (info.isMobile ? MAP_CLOSE_PX : 0)}
            size={info.size - (info.isMobile ? MAP_CLOSE_PX : 0)}
            dragged={mapDragged}
            natural={autoMapHeight(info.viewport.height)}
          />
        </MeasuredPanel>
      )}
      main={(info) => (
        <div className="mainBody">
          {info.isMobile && info.sizes.L === 0 && !words && <div className="leftBody exampleAbout">{about}</div>}
          {!words && (
            <p className="muted exampleTry">
              Try{" "}
              {TRY.map((w) => (
                <button key={w} type="button" className="small ghost" onClick={() => setWords(w)}>
                  {w}
                </button>
              ))}
            </p>
          )}
          <ol className="results">
            {shown.map((h) => (
              <li key={h.url} className="result">
                <a href={h.url} className="title" target="_blank" rel="noreferrer">
                  {h.title}
                </a>
                <div className="meta">
                  <span className="time">{fmtMinutes(h.minutes)}</span>
                  <span className="sep"> · </span>
                  <span>{h.words.toLocaleString("en-US")} words</span>
                  <span className="sep"> · </span>
                  <span className="domain">paulgraham.com</span>
                </div>
              </li>
            ))}
          </ol>
          {shown.length === 0 && (
            <p className="muted">
              {found.length > 0 ? "Everything found is outside the lengths you chose." : "No title here has those words."}{" "}
              <button
                type="button"
                className="linkish"
                onClick={() => {
                  setWords("");
                  setRange({ floor: 0, ceil: NOTCHES.length - 1 });
                }}
              >
                show all
              </button>
            </p>
          )}
        </div>
      )}
    />
  );
}

/** The domain map, answered here instead of by `domainFacets`. */
function ExampleMap({ room, size, dragged, natural }: { room: number; size: number; dragged: boolean; natural: number }) {
  const [view, setView] = useState<View>(() => viewFromSearch(""));
  const [trail, setTrail] = useState<Zoom[]>([]);
  const [selection, setSelection] = useState(NO_SELECTION);
  const show = (v: View) => {
    setView(v);
    setSelection(NO_SELECTION);
  };
  const answer = useMemo<FacetsResponse>(
    () => ({ ...engine.query(view.path, view.measure, trailWithin(trail), TILE_BUDGET), domain: listing.domain, asOf: listing.asOf, denominator: "listed", mode: "tree" }),
    [view, trail]
  );
  const { ref, height } = useMapFill({ dragged, size, room }, natural, answer.tiles > LIVE_TILES ? FILL_SETTLE_MS : 0);
  const copy = async (sel: SelectionInfo) => {
    const u = engine.urls(sel.layer ? [...trailWithin(trail), sel.layer] : trailWithin(trail), COPY_LIMIT);
    try {
      await navigator.clipboard.writeText(copyText(`${listing.domain}: ${sel.words}`, u.urls, u.files, COPY_LIMIT));
      return `Copied ${u.urls.length} of ${u.files} addresses.`;
    } catch {
      return "This browser did not allow copying.";
    }
  };
  return (
    <section ref={ref} className="domainMap" aria-label="map of paulgraham.com's files">
      <p className="mapHead">{freshnessLine(headResponse(answer, trail), archive)}</p>
      <DomainMapView
        path={view.path}
        onPath={(path) => show({ ...view, path })}
        measure={view.measure}
        onMeasure={(measure) => show({ ...view, measure })}
        answer={answer}
        wpm={WPM}
        height={height}
        selection={selection}
        onSelection={setSelection}
        onZoom={(layer, label, files) => {
          setTrail((t) => [...t, { layer, label, files }]);
          setSelection(NO_SELECTION);
        }}
        onOpenPage={(url) => {
          window.open(url, "_blank", "noopener,noreferrer");
        }}
        onCopy={copy}
        between={
          <ZoomTrail
            domain={listing.domain}
            total={answer.domainFiles}
            trail={trail}
            starts={startWords(answer)}
            onBack={(i) => {
              setTrail((t) => t.slice(0, i));
              setSelection(NO_SELECTION);
            }}
          />
        }
        actions={() => null}
      />
    </section>
  );
}
