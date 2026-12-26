/**
 * A dev-only page that draws the domain map over a fixture, so its pills, its picture and its
 * gestures can be looked at without signing in (PLAN, "The map as a file explorer: facet paths and
 * measures"). Open it with `npm --prefix web run dev`, then `/harness/map.html`.
 *
 * It runs the server's own facet engine (`functions/src/facets.ts`, the file `domainFacets` runs)
 * over paulgraham.com's 842 map pages (`../src/example/paulgraham-rows.json`: the listing of 2026-11-24
 * joined with corpus version 4 by `joinPages`), so what it draws is what the server would answer.
 * It imports nothing that reaches the network: no `firebase.ts`, no callable. Opening a page, and
 * the two buttons that would spend, say what they would do instead. Vite builds `index.html` only,
 * so none of this ships.
 *
 * Query parameters: `?bc=url:2,time:1&m=tokens` (the view, as the app's address carries it; the
 * pills keep it in the address here too), `?theme=dark|light`, `?budget=` (the tile budget, to see
 * folding on a small domain: `?budget=60`), and the bottom panel, which behaves as the app's does
 * (`useMapFill`, PLAN "The map is always in view, and scales with the panel"):
 * - `?room=` the panel's room: the window less the top panel (default: this window's height). A
 *   short room is a short window or a tall top panel;
 * - `?dragged=1&panel=560` a panel the reader has dragged to 560 px: the map fills it; without
 *   `dragged` the panel follows its content (the map's natural height, `autoMapHeight` of the room,
 *   or `?height=`) and never grows past the room, where the map shrinks instead.
 * The same three are controls on the page; the dashed box is the panel.
 *
 * `?clone=ask|refuse|held|refusals|mini`: the corpus engine's scenarios (PLAN, "Step 5d";
 * cloneScenarios.ts). With an estimate scenario, "clone only these" draws that estimate in the
 * reserved region with its buttons, as the app does when the server answers `estimateFirst`; with a
 * run scenario, the run's lines are drawn above the map, as the domain page draws them. Without
 * `clone`, the harness is the default engine's page, as before.
 */
import { StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { DomainMapView, type SelectionInfo } from "../src/DomainMapView.tsx";
import { ZoomTrail } from "../src/ZoomTrail.tsx";
import { FILL_SETTLE_MS, LIVE_TILES, useMapFill } from "../src/useMapFill.ts";
import { autoMapHeight, freshnessLine, scopeLabel, type ArchiveField } from "../src/domainMap.ts";
import { NO_SELECTION, copyText, headResponse, startWords, trailWithin, viewFromSearch, withView, type FacetsResponse, type View, type Zoom } from "../src/facetView.ts";
import { TILE_BUDGET, memoryEngine, type FacetRow } from "../../functions/src/facets.ts";
import fixture from "../src/example/paulgraham-rows.json";
import { EstimateLines } from "../src/CloneEstimate.tsx";
import { runLines, startLabel, type CloneEstimate } from "../src/cloneEstimate.ts";
import { cloneLine } from "../src/domains.ts";
import { ESTIMATES, RUNS } from "./cloneScenarios.ts";

const SCENARIOS = ["", "ask", "refuse", "held", "refusals", "mini"] as const;
type Scenario = (typeof SCENARIOS)[number];

const archive = fixture.archive as unknown as ArchiveField;
const engine = memoryEngine(fixture.rows as unknown as FacetRow[]);
/** The app's reading speed when the reader has not set one. */
const WPM = 238;

const params = new URLSearchParams(location.search);
/** `?height=` fixes the map's natural height; by default it is the app's, from the room. */
const HEIGHT = Number(params.get("height")) || null;
const PANEL = Number(params.get("panel")) || 560;
const DRAGGED = params.get("dragged") === "1";
const ROOM = Number(params.get("room")) || null;
const BUDGET = Number(params.get("budget")) || TILE_BUDGET;

// The theme as the app keeps it: `.dark` on <html>.
document.documentElement.classList.toggle("dark", params.get("theme") === "dark" || (params.get("theme") !== "light" && matchMedia("(prefers-color-scheme: dark)").matches));

export function Harness() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  const [view, setViewState] = useState<View>(() => viewFromSearch(location.search));
  const [trail, setTrail] = useState<Zoom[]>([]);
  const [selection, setSelection] = useState(NO_SELECTION);
  const [said, setSaid] = useState<string | null>(null);
  const [panel, setPanel] = useState(PANEL);
  const [dragged, setDragged] = useState(DRAGGED);
  const [room, setRoom] = useState(() => ROOM ?? Math.max(200, window.innerHeight - 80));
  const [scenario, setScenarioState] = useState<Scenario>(() => (SCENARIOS as readonly string[]).includes(params.get("clone") ?? "") ? (params.get("clone") as Scenario) : "");
  /** The estimate drawn for the selection, once "clone only these" is pressed under an estimate scenario. */
  const [shown, setShown] = useState<{ words: string; e: CloneEstimate } | null>(null);
  const setScenario = (x: Scenario) => {
    setScenarioState(x);
    setShown(null);
    const p = new URLSearchParams(location.search);
    if (x) p.set("clone", x);
    else p.delete("clone");
    history.replaceState(null, "", `${location.pathname}?${p}`);
  };
  const run = scenario === "refusals" || scenario === "mini" ? RUNS[scenario] : null;
  const setView = (v: View) => {
    setViewState(v);
    setSelection(NO_SELECTION);
    history.replaceState(null, "", `${location.pathname}${withView(location.search, v)}`);
  };
  const answer = useMemo<FacetsResponse>(() => {
    const a = engine.query(view.path, view.measure, trailWithin(trail), BUDGET);
    return { ...a, domain: fixture.domain, asOf: fixture.asOf, denominator: "listed", mode: "tree" };
  }, [view, trail]);
  const { ref, height } = useMapFill({ dragged, size: panel, room }, HEIGHT ?? autoMapHeight(room), answer.tiles > LIVE_TILES ? FILL_SETTLE_MS : 0);

  const theme = () => {
    document.documentElement.classList.toggle("dark", !dark);
    setDark(!dark);
  };
  const copy = async (sel: SelectionInfo) => {
    const within = sel.layer ? [...trailWithin(trail), sel.layer] : trailWithin(trail);
    const u = engine.urls(within, 1000);
    try {
      await navigator.clipboard.writeText(copyText(`${fixture.domain}: ${sel.words}`, u.urls, u.files, 1000));
      return `Copied: ${sel.words}, and ${u.urls.length} of ${u.files} URLs.`;
    } catch {
      return `The harness found ${u.files} URLs for the selection; this browser refused the clipboard.`;
    }
  };

  return (
    <main style={{ padding: "12px 0" }}>
      <p className="muted" style={{ margin: "0 16px 8px", fontSize: 12 }}>
        Dev harness: the domain map over paulgraham.com's map pages, through the server's facet engine (no sign-in, no network).{" "}
        <button type="button" className="small" onClick={theme}>
          {dark ? "light theme" : "dark theme"}
        </button>{" "}
        <label>
          <input type="checkbox" checked={dragged} onChange={(e) => setDragged(e.target.checked)} /> dragged
        </label>{" "}
        <label>
          panel{" "}
          <input type="number" aria-label="dragged panel height in px" min={0} step={20} value={panel} disabled={!dragged} onChange={(e) => setPanel(Number(e.target.value) || 0)} style={{ width: 80 }} />
        </label>{" "}
        <label>
          room (window less top panel){" "}
          <input type="number" aria-label="the panel's room in px" min={0} step={20} value={room} onChange={(e) => setRoom(Number(e.target.value) || 0)} style={{ width: 80 }} />
        </label>{" "}
        <label>
          clone scenario{" "}
          <select aria-label="the corpus engine's scenario" value={scenario} onChange={(e) => setScenario(e.target.value as Scenario)}>
            <option value="">default engine</option>
            <option value="ask">estimate: confirm</option>
            <option value="refuse">estimate: refused</option>
            <option value="held">estimate: all held</option>
            <option value="refusals">run: refusals</option>
            <option value="mini">run: waiting for the mini</option>
          </select>
        </label>{" "}
        <span data-testid="mapHeight">map {height}px</span> · <span data-testid="tiles">{answer.tiles} tiles, budget {answer.budget}</span>
      </p>
      {/* The panel: a dragged panel is its own height; otherwise it follows its content up to its room. */}
      <div data-testid="panel" style={{ ...(dragged ? { height: panel } : { maxHeight: room }), overflow: "auto", outline: "1px dashed var(--line)" }}>
        <section ref={ref} className="domainMap" aria-label="map of paulgraham.com's files" style={{ borderTop: "1px solid var(--line)" }}>
          <p className="mapHead">{freshnessLine(headResponse(answer, trail), archive)}</p>
          {run && (
            <div data-testid="runLines">
              {runLines(run, cloneLine(run, run.updatedAt)).map((line) => (
                <p key={line} className="mapNote">
                  {line}
                </p>
              ))}
            </div>
          )}
          <DomainMapView
            path={view.path}
            onPath={(path) => setView({ ...view, path })}
            measure={view.measure}
            onMeasure={(measure) => setView({ ...view, measure })}
            answer={answer}
            wpm={WPM}
            height={height}
            selection={selection}
            onSelection={setSelection}
            onZoom={(layer, label, files) => {
              setTrail((t) => [...t, { layer, label, files }]);
              setSelection(NO_SELECTION);
            }}
            onOpenPage={(url) => `The app would open ${url} in a new tab; the harness opens nothing.`}
            onCopy={copy}
            between={
              <ZoomTrail
                domain={fixture.domain}
                total={answer.domainFiles}
                trail={trail}
                starts={startWords(answer)}
                onBack={(i) => {
                  setTrail((t) => t.slice(0, i));
                  setSelection(NO_SELECTION);
                }}
              />
            }
            actions={(sel) => {
              const est = shown && shown.words === sel.words ? shown.e : null;
              const label = est ? startLabel(est) : null;
              return (
                <>
                  <button type="button" className="primary small" disabled={typeof sel.scope === "string"} title={typeof sel.scope === "string" ? sel.scope : undefined} onClick={() => typeof sel.scope !== "string" && setSaid(`The app would search only ${scopeLabel(sel.scope)}.`)}>
                    search only these
                  </button>
                  {est ? (
                    <>
                      {label && (
                        <button type="button" className="small" onClick={() => setSaid(`The app would start the plan of estimate ${est.id}${est.verdict === "ask" ? ", confirmed" : ""}: ${label}.`)}>
                          {label}
                        </button>
                      )}
                      <button type="button" className="small ghost" onClick={() => setShown(null)}>
                        not now
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="small"
                      disabled={typeof sel.scope === "string"}
                      title={typeof sel.scope === "string" ? sel.scope : undefined}
                      onClick={() => {
                        if (typeof sel.scope === "string") return;
                        if (scenario === "ask" || scenario === "refuse" || scenario === "held") setShown({ words: sel.words, e: ESTIMATES[scenario] });
                        else setSaid(`The app would clone only ${scopeLabel(sel.scope)}.`);
                      }}
                    >
                      clone only these
                    </button>
                  )}
                </>
              );
            }}
            notes={(sel) => (shown && shown.words === sel.words ? <EstimateLines e={shown.e} whole={typeof sel.scope !== "string" && sel.scope.prefixes.length === 0} /> : null)}
          />
          {said && <p className="mapNote">{said}</p>}
        </section>
      </div>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Harness />
  </StrictMode>
);
