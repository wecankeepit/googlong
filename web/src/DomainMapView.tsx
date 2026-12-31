/**
 * The domain map's picture and its gestures (PLAN, "The map as a file explorer: facet paths and
 * measures"; before it, "Labels and selection, the wwwtopdf way"): the pills, the whole nested
 * hierarchy of the facet path drawn at once, the detail line and the selection bar. It holds no
 * callable and no record — `DomainMap.tsx` asks the server and owns every action that spends, and
 * passes them in — so the dev harness (`web/harness/map.tsx`) draws it over a fixture without
 * signing in.
 *
 * As in wwwtopdf: groups are squarified inside their parents, a gutter apart, and only the leaves
 * are drawn; a leaf's label is its path line (each facet's value, joined by " › "), whole or not at
 * all (`fitText.ts`); a leaf under 9 px² is not drawn and is counted. A click selects, a repeat click
 * widens the outline to the enclosing group, Shift/Cmd-click or multiselect adds and removes, a drag
 * selects what it touches, and a double-click or Enter zooms into the tile (or opens a single page).
 */
import { useMemo, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import {
  NO_SELECTION,
  clickSelection,
  count,
  dragSelection,
  facetDetail,
  layoutTree,
  measureNote,
  selectionLayer,
  selectionRoots,
  selectionScope,
  selectionWords,
  selectionFiles,
  stepsTo,
  tileExtras,
  tileLabels,
  tileName,
  type FacetsResponse,
  type FacetStep,
  type Measure,
  type Placed,
  type Selection,
  type WithinLayer,
} from "./facetView.ts";
import { dragRect, tilesTouched, type Rect } from "./domainMap.ts";
import { FacetControls } from "./FacetControls.tsx";
import { sansWidth, tileText, type WidthModel } from "./fitText.ts";
import type { Scope } from "./scope.ts";

export const HINT =
  "Click a tile to select it; click it again to widen to its group. Shift- or Cmd-click, or multiselect, adds and removes; dragging across tiles selects them. Double-click or Enter zooms in (a single page opens).";

/** The same on a touch screen, which has no Shift, Cmd or Enter. */
export const TOUCH_HINT =
  "Tap a tile to select it; tap it again to widen to its group. With multiselect on, a tap adds or removes, and dragging across tiles adds them. A double tap zooms in (a single page opens).";

const onTouch = () => matchMedia("(hover: none) and (pointer: coarse)").matches;

/** How far the pointer must move before a press is a drag rather than a click (a finger wobbles more than a mouse). */
const DRAG_PX = 6;
/** How long after a drag ends its release is not also a click. */
const DRAG_CLICK_MS = 400;

/** The label's weight, as `.mapLabel` sets it; the width model must measure the same font. */
const LABEL_WEIGHT = 600;
/** Kerning and rounding make a string a little narrower or wider than its characters summed. */
const WIDTH_SLACK = 1.04;

/** Character widths measured once from the page's own font with a canvas; the rough table where a canvas cannot. */
function pageWidthModel(): WidthModel {
  try {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return sansWidth;
    ctx.font = `${LABEL_WEIGHT} 100px ${getComputedStyle(document.documentElement).fontFamily}`;
    const cache = new Map<string, number>();
    return (ch) => {
      let w = cache.get(ch);
      if (w === undefined) {
        w = (ctx.measureText(ch).width / 100) * WIDTH_SLACK;
        if (!(w > 0)) w = sansWidth(ch);
        cache.set(ch, w);
      }
      return w;
    };
  } catch {
    return sansWidth;
  }
}

/** What the selection bar's actions are handed: the selection as a zoom layer, as a scope (or why not), in words. */
export interface SelectionInfo {
  roots: Placed[];
  layer: WithinLayer | null;
  scope: Scope | string;
  words: string;
  files: number;
}

export interface DomainMapViewProps {
  path: FacetStep[];
  onPath: (path: FacetStep[]) => void;
  measure: Measure;
  onMeasure: (m: Measure) => void;
  /** The answer to draw, or null while there is none. */
  answer: FacetsResponse | null;
  wpm: number;
  /** The map's own height in px. */
  height: number;
  selection: Selection;
  onSelection: (next: Selection) => void;
  /** Zoom into tiles: redraw inside them. */
  onZoom: (layer: WithinLayer, label: string, files: number) => void;
  /** Open a single page on its site. A sentence returned is shown on the detail line. */
  onOpenPage: (url: string) => string | void;
  /** Drawn between the controls and the map: the zoom trail and the notes. */
  between?: ReactNode;
  /** The selection bar's actions that spend (search only these, clone only these). */
  actions?: (sel: SelectionInfo) => ReactNode;
  /** "copy": the selection described and its URLs, fetched by `within`. */
  onCopy?: (sel: SelectionInfo) => Promise<string | void>;
  /** Said under the selection bar's buttons. */
  notes?: (sel: SelectionInfo) => ReactNode;
}

export function DomainMapView(props: DomainMapViewProps) {
  const { answer, wpm, height, selection } = props;
  const [multiselect, setMultiselect] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  // A new answer starts with the hint, not the last answer's figures (adjusted during render).
  const [shown, setShown] = useState(answer);
  if (shown !== answer) {
    setShown(answer);
    setDetail(null);
    setSaid(null);
  }

  const boxRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const model = useMemo(() => pageWidthModel(), []);
  const denominator = answer?.denominator ?? "none";
  const layout = useMemo(() => (answer && width > 0 ? layoutTree(answer.root, { x: 0, y: 0, w: width, h: height }) : null), [answer, width, height]);
  const leaves = useMemo(() => layout?.leaves ?? [], [layout]);
  const line = (p: Placed) => (answer ? facetDetail(answer, p.chain, denominator, { wpm }) : "");

  const select = (next: Selection) => {
    setSaid(null);
    props.onSelection(next);
  };
  const roots = layout ? selectionRoots(selection, layout.byId) : [];
  const info: SelectionInfo | null =
    answer && roots.length
      ? { roots, layer: selectionLayer(answer, roots), scope: selectionScope(roots), words: selectionWords(answer, roots), files: selectionFiles(roots) }
      : null;

  /** A double-click or Enter: a single page opens on its site; anything else is zoomed into. */
  const open = (p: Placed) => {
    if (!answer) return;
    if (p.node.u && p.node.f === 1) {
      const s = props.onOpenPage(p.node.u);
      if (typeof s === "string") setSaid(s);
      return;
    }
    const path = stepsTo(answer, p.chain);
    if (path.length === 0) return;
    props.onZoom([path], tileName(answer, p.chain), p.node.f);
  };
  const choose = (p: Placed, additive: boolean) => {
    setDetail(line(p));
    select(clickSelection(selection, p.id, p.ids.length - 1, additive || multiselect));
  };

  // ---- the pointer: a click selects, a double-click zooms, a drag selects what it touches ----

  const drag = useRef<{ id: number; x0: number; y0: number; additive: boolean; active: boolean } | null>(null);
  const [band, setBand] = useState<Rect | null>(null);
  const clickAfterDragUntil = useRef(0);
  /** The selection before the first click of a double-click, put back when the double-click zooms. */
  const beforeClick = useRef<Selection | null>(null);

  const local = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  const onPointerDown = (e: PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || !e.isPrimary) return;
    const p = local(e);
    drag.current = { id: e.pointerId, x0: p.x, y0: p.y, additive: e.shiftKey || e.metaKey || e.ctrlKey || multiselect, active: false };
  };
  const onPointerMove = (e: PointerEvent<SVGSVGElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    const p = local(e);
    if (!d.active) {
      if ((p.x - d.x0) ** 2 + (p.y - d.y0) ** 2 < DRAG_PX * DRAG_PX) return;
      d.active = true;
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* the pointer is already gone */
      }
    }
    setBand(dragRect(d.x0, d.y0, p.x, p.y));
  };
  const endDrag = (e: PointerEvent<SVGSVGElement>, cancelled: boolean) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.id) return;
    drag.current = null;
    setBand(null);
    if (!d.active) return;
    clickAfterDragUntil.current = performance.now() + DRAG_CLICK_MS;
    if (cancelled) return;
    const p = local(e);
    const touched = tilesTouched(leaves.map((l) => ({ key: l.id, x: l.x, y: l.y, w: l.w, h: l.h })), dragRect(d.x0, d.y0, p.x, p.y));
    select(dragSelection(selection, touched, d.additive));
    setDetail(touched.length ? `${touched.length.toLocaleString("en-US")} ${touched.length === 1 ? "tile" : "tiles"} ${d.additive ? "added to the selection" : "selected"} by dragging` : "The drag touched no tile.");
  };

  const onTileClick = (p: Placed) => (e: MouseEvent) => {
    if (performance.now() < clickAfterDragUntil.current) return;
    // The second click of a double-click is the double-click's, not a repeat click that widens.
    if (e.detail > 1) return;
    beforeClick.current = selection;
    choose(p, e.shiftKey || e.metaKey || e.ctrlKey);
  };
  const onTileDoubleClick = (p: Placed) => () => {
    if (beforeClick.current) select(beforeClick.current);
    beforeClick.current = null;
    open(p);
  };
  const onTileKey = (p: Placed) => (e: KeyboardEvent) => {
    if (e.key === "Enter") {
      e.preventDefault();
      open(p);
    } else if (e.key === " ") {
      e.preventDefault();
      choose(p, e.shiftKey);
    }
  };

  const widened = selection.anchor && selection.step > 0 && roots.length === 1 ? roots[0] : null;
  const selectedIds = new Set(selection.ids);
  const note = answer ? measureNote(answer) : null;
  const single = roots.length === 1 && roots[0].node.u && roots[0].node.f === 1 ? roots[0] : null;
  const zoomable = info?.layer && !(roots.length === 1 && roots[0].node.f === 1);

  return (
    <>
      <FacetControls path={props.path} onPath={props.onPath} measure={props.measure} onMeasure={props.onMeasure} answer={answer} />
      <div className="mapControls">
        <span className="mapControl">
          <button
            type="button"
            className={`tiertab${multiselect ? " on" : ""}`}
            aria-pressed={multiselect}
            title="When on, a click or a tap adds a tile to the selection or takes it away, without holding Shift or Cmd; and dragging on a touch screen selects instead of scrolling"
            onClick={() => setMultiselect((m) => !m)}
          >
            multiselect
          </button>
        </span>
        {note && <span className="muted mapNote">{note}</span>}
      </div>

      {props.between}

      <div ref={boxRef} className={`mapBox${multiselect ? " multiselect" : ""}`} style={{ height }}>
        {width > 0 && answer && leaves.length === 0 && (
          <p className="muted mapEmpty">
            {answer.totals.files === 0 ? "Nothing to draw here yet: nothing is cloned and the archive has not been listed." : `Nothing here has a size in ${answer.unit}.`}
          </p>
        )}
        {width > 0 && answer && leaves.length > 0 && (
          <svg
            width={width}
            height={height}
            className="mapSvg"
            role="group"
            aria-label={`${leaves.length.toLocaleString("en-US")} tiles of ${answer.totals.files.toLocaleString("en-US")} files, sized by ${answer.unit}; every tile is one colour, and a tile's words say how many of its files are cloned`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(e) => endDrag(e, false)}
            onPointerCancel={(e) => endDrag(e, true)}
          >
            <rect className="mapBackdrop" width={width} height={height} />
            {leaves.map((p) => {
              const nd = p.node;
              const sel = selectedIds.has(p.id);
              const w = Math.max(0, p.w);
              const h = Math.max(0, p.h);
              const full = line(p);
              const name = `${full}${sel ? " · selected" : ""}`;
              const stale = count(nd, "st");
              // The whole path line where it fits, else the leaf's own value (`tileLabels`); whole or nothing either way.
              const extras = tileExtras(nd, denominator, answer, p.chain);
              const text = tileLabels(answer, p.chain).reduce<ReturnType<typeof tileText>>((got, label) => got ?? tileText(label, extras, w, h, model), null);
              return (
                <g
                  key={p.id}
                  transform={`translate(${p.x},${p.y})`}
                  className={`mapTile${sel ? " selected" : ""}${nd.o ? " other" : ""}${stale ? " stale" : ""}`}
                  tabIndex={0}
                  role="button"
                  aria-label={name}
                  onClick={onTileClick(p)}
                  onDoubleClick={onTileDoubleClick(p)}
                  onKeyDown={onTileKey(p)}
                  onMouseEnter={() => setDetail(full)}
                  onFocus={() => setDetail(full)}
                >
                  <title>{full}</title>
                  <rect className="mapTileBg" width={w} height={h} />
                  <rect className="mapTileEdge" width={w} height={h} />
                  {stale > 0 && w > 8 && h > 8 && <rect className="mapStaleEdge" x={3} y={3} width={w - 6} height={h - 6} />}
                  {text && (
                    // A nested svg clips to the tile, so a width the model got wrong cannot spill.
                    <svg width={w} height={h} className="mapText" aria-hidden="true">
                      <text className="mapLabel" style={{ fontSize: text.name.fontSize }}>
                        {text.name.lines.map((l, i) => (
                          <tspan key={i} x={text.name.padX} y={text.name.padY + i * text.name.lineHeight + text.name.fontSize * 0.8}>
                            {l}
                          </tspan>
                        ))}
                      </text>
                      {text.extra && (
                        <text className="mapFigures" style={{ fontSize: text.extra.fontSize }}>
                          {text.extra.lines.map((l, i) => (
                            <tspan key={i} x={text.name.padX} y={text.extra!.y + i * text.extra!.lineHeight + text.extra!.fontSize * 0.9}>
                              {l}
                            </tspan>
                          ))}
                        </text>
                      )}
                    </svg>
                  )}
                </g>
              );
            })}
            {/* Drawn after every tile, so no neighbour paints over a selected tile's edge. */}
            <g className="mapOverlay" aria-hidden="true">
              {widened ? (
                <rect className="mapSelectedEdge" x={widened.x + 1} y={widened.y + 1} width={Math.max(0, widened.w - 2)} height={Math.max(0, widened.h - 2)} />
              ) : (
                leaves.filter((p) => selectedIds.has(p.id)).map((p) => <rect key={p.id} className="mapSelectedEdge" x={p.x + 1.5} y={p.y + 1.5} width={Math.max(0, p.w - 3)} height={Math.max(0, p.h - 3)} />)
              )}
              {band && band.w > 0 && band.h > 0 && <rect className="mapBand" x={band.x} y={band.y} width={band.w} height={band.h} />}
            </g>
          </svg>
        )}
      </div>
      {/* The reserved region (PLAN, "The map is always in view, and scales with the panel"): always
          drawn, at one height set in index.css whether or not anything is selected, so a selection
          never takes room from the map and never moves a tile. Each line that can run long scrolls
          inside its own box (a finger can scroll it) instead of growing. */}
      <div className="mapReserve" data-testid="mapReserve">
      <p className="mapDetail" aria-live="polite">
        {said ?? detail ?? (onTouch() ? TOUCH_HINT : HINT)}
        {layout && layout.notShown > 0 && (
          <span className="muted">
            {" "}
            ({layout.notShown.toLocaleString("en-US")} not shown: {layout.notShown === 1 ? "a tile" : "tiles"} too small to draw, {layout.notShownFiles.toLocaleString("en-US")} {layout.notShownFiles === 1 ? "file" : "files"}; zoom in to see {layout.notShown === 1 ? "it" : "them"})
          </span>
        )}
      </p>

      {!info ? (
        <div className="mapSelection" role="region" aria-label="the selection">
          <p className="mapSelected muted">selected: nothing yet</p>
          <div className="mapActions" />
          <div className="mapNotes" />
        </div>
      ) : (
        <div className="mapSelection" role="region" aria-label="the selection">
          <p className="mapSelected">
            selected: <strong>{info.words}</strong> <span className="muted">({info.files.toLocaleString("en-US")} {info.files === 1 ? "file" : "files"})</span>
          </p>
          <div className="mapActions">
            {props.actions?.(info)}
            {zoomable && (
              <button type="button" className="small" title="redraw the map inside the selection" onClick={() => info.layer && props.onZoom(info.layer, info.words, info.files)}>
                zoom in
              </button>
            )}
            {single && (
              <button type="button" className="small" title="open this page on its site, in a new tab" onClick={() => open(single)}>
                open
              </button>
            )}
            {props.onCopy && (
              <button
                type="button"
                className="small ghost"
                onClick={() => {
                  void props.onCopy!(info).then((s) => setSaid(typeof s === "string" ? s : null));
                }}
              >
                copy
              </button>
            )}
            <button type="button" className="small ghost" onClick={() => select(NO_SELECTION)}>
              clear
            </button>
          </div>
          <div className="mapNotes" tabIndex={0} aria-label="notes on the selection">
            {typeof info.scope === "string" && <p className="muted mapNote">Search and clone take a set of URL paths. {info.scope}</p>}
            {props.notes?.(info)}
          </div>
        </div>
      )}
      </div>
    </>
  );
}
