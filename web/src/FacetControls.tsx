/**
 * The map's two rows of pills, ported from the wwwtopdf prototype's `ui/Controls.tsx` (PLAN, "The
 * map as a file explorer: facet paths and measures"):
 *
 * - the palette: the measure (one endpoint at a time, with its unit), then one pill per facet kind
 *   with its resolution ("TIME 1/2") and − / +;
 * - the facet path: the pills in use, in order, each with its resolution changed in place, moved
 *   left or right, or removed; the endpoint shows as the last pill.
 *
 * Every drag has a button beside it. A drag uses pointer events, not HTML5 drag and drop, which
 * does not fire under a finger: press a pill and move it, into the path from the palette or along
 * the path. A tap on a palette pill adds it at the end. The moves themselves are pure
 * (`facetView.ts`), and tested.
 */
import { useRef, useState, type PointerEvent } from "react";
import {
  KIND_LABEL,
  MEASURES,
  MEASURE_INFO,
  SHOWN_KINDS,
  addFacet,
  clampDepth,
  dropIndex,
  maxDepth,
  moveFacet,
  pillLabel,
  removeFacet,
  setDepth,
  shiftFacet,
  type FacetAnswer,
  type FacetKind,
  type FacetStep,
  type Measure,
} from "./facetView.ts";
import { KIND_SAYS } from "../../functions/src/facets.ts";

/** How far a press must move before it is a drag rather than a tap; a finger wobbles more than a mouse. */
const DRAG_PX = 8;

export interface FacetControlsProps {
  path: FacetStep[];
  onPath: (path: FacetStep[]) => void;
  measure: Measure;
  onMeasure: (m: Measure) => void;
  /** The last answer, for each kind's most resolution and each measure's availability; null before the first. */
  answer: Pick<FacetAnswer, "facets" | "measures" | "domainFiles"> | null;
}

interface Drag {
  pointerId: number;
  kind: FacetKind;
  /** The pill's place in the path, when it is dragged along the path; null from the palette. */
  from: number | null;
  x0: number;
  y0: number;
  active: boolean;
}

export function FacetControls({ path, onPath, measure, onMeasure, answer }: FacetControlsProps) {
  const [paletteDepth, setPaletteDepth] = useState<Partial<Record<FacetKind, number>>>({});
  const [drop, setDrop] = useState<number | null>(null);
  const [dragging, setDragging] = useState<FacetKind | null>(null);
  const drag = useRef<Drag | null>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const used = new Set(path.map((s) => s.kind));
  const max = (k: FacetKind) => maxDepth(k, answer);
  const depthOf = (k: FacetKind) => clampDepth(paletteDepth[k] ?? 1, max(k));

  /** Where a pointer at (x, y) would drop into the path, or null when it is not over the path's row. */
  const dropAt = (x: number, y: number): number | null => {
    const row = rowRef.current;
    if (!row) return null;
    const r = row.getBoundingClientRect();
    if (y < r.top - 24 || y > r.bottom + 24 || x < r.left - 24 || x > r.right + 24) return null;
    const mids = [...row.querySelectorAll<HTMLElement>("[data-pill-index]")].map((el) => {
      const b = el.getBoundingClientRect();
      return b.left + b.width / 2;
    });
    return dropIndex(mids, x);
  };

  const onDown = (kind: FacetKind, from: number | null) => (e: PointerEvent<HTMLElement>) => {
    // A drag starts on the pill's name or its edge, never on its − + ‹ › × buttons.
    const btn = (e.target as Element).closest("button");
    if (e.button !== 0 || (btn && !btn.classList.contains("pillName"))) return;
    if (from === null && used.has(kind)) return;
    drag.current = { pointerId: e.pointerId, kind, from, x0: e.clientX, y0: e.clientY, active: false };
  };
  const onMove = (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (!d.active) {
      if ((e.clientX - d.x0) ** 2 + (e.clientY - d.y0) ** 2 < DRAG_PX * DRAG_PX) return;
      d.active = true;
      setDragging(d.kind);
      // Captured only once it is a drag: a capture from the press would take a tap's click away
      // from the name's button, which is what adds the pill.
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        /* the pointer is gone */
      }
    }
    setDrop(dropAt(e.clientX, e.clientY));
  };
  const onUp = (cancelled: boolean) => (e: PointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    setDragging(null);
    const at = d.active && !cancelled ? dropAt(e.clientX, e.clientY) : null;
    setDrop(null);
    // A tap is the name button's click (it adds a palette pill at the end); only a drag is handled here.
    if (cancelled || !d.active || at === null) return;
    onPath(d.from === null ? addFacet(path, d.kind, depthOf(d.kind), at) : moveFacet(path, d.from, at));
  };
  const pointer = (kind: FacetKind, from: number | null) => ({
    onPointerDown: onDown(kind, from),
    onPointerMove: onMove,
    onPointerUp: onUp(false),
    onPointerCancel: onUp(true),
  });

  const info = MEASURE_INFO[measure];
  return (
    <div className="facetControls">
      <div className="facetRow" role="group" aria-label="measure and facets">
        <span className="mapControl" role="group" aria-label="size tiles by">
          <span className="muted">size by</span>
          {MEASURES.map((m) => {
            const a = answer?.measures?.[m];
            const off = !!a && !a.available;
            const share = a && answer && m !== "files" && a.available ? ` (${a.withValue.toLocaleString("en-US")} of ${answer.domainFiles.toLocaleString("en-US")} files have one)` : "";
            return (
              <button
                key={m}
                type="button"
                className={`tiertab${measure === m ? " on" : ""}`}
                aria-pressed={measure === m}
                disabled={off && measure !== m}
                title={`${MEASURE_INFO[m].unit}: ${MEASURE_INFO[m].says}${share}${off && a?.note ? `. Not available: ${a.note}` : ""}`}
                onClick={() => onMeasure(m)}
              >
                {MEASURE_INFO[m].unit}
              </button>
            );
          })}
        </span>
        <span className="mapControl facetPalette" role="group" aria-label="facets to group by">
          {SHOWN_KINDS.map((k) => {
            const avail = answer?.facets?.[k];
            const off = used.has(k) || (!!avail && !avail.available);
            const d = depthOf(k);
            const m = max(k);
            return (
              <span
                key={k}
                className={`pill${off ? " pillOff" : ""}${dragging === k ? " pillDragging" : ""}`}
                title={used.has(k) ? `${KIND_LABEL[k]} is in the path` : avail && !avail.available ? `${KIND_LABEL[k]}: ${avail.note ?? "not available"}` : `${KIND_LABEL[k]}: ${KIND_SAYS[k]}. Tap or drag it into the path; set its resolution first with − and +.`}
                {...(off ? {} : pointer(k, null))}
              >
                <button type="button" aria-label={`less ${KIND_LABEL[k]} resolution`} disabled={off || d <= 1} onClick={() => setPaletteDepth((p) => ({ ...p, [k]: d - 1 }))}>
                  −
                </button>
                <button type="button" className="pillName" disabled={off} aria-label={`add ${pillLabel(k, d, m)} to the path`} onClick={() => onPath(addFacet(path, k, d))}>
                  {pillLabel(k, d, m)}
                </button>
                <button type="button" aria-label={`more ${KIND_LABEL[k]} resolution`} disabled={off || d >= m} onClick={() => setPaletteDepth((p) => ({ ...p, [k]: d + 1 }))}>
                  +
                </button>
              </span>
            );
          })}
        </span>
      </div>
      <div ref={rowRef} className={`facetRow facetPath${drop !== null ? " dropping" : ""}`} role="group" aria-label="facet path: the groups, outermost first">
        <span className="muted">group by</span>
        {path.length === 0 && <span className="muted">nothing: one tile for every file. Add a facet above.</span>}
        {path.map((s, i) => {
          const m = max(s.kind);
          return (
            <span key={s.kind} className="pillSlot">
              {drop === i && <span className="dropMark" aria-hidden="true" />}
              <span className={`pill pillActive${dragging === s.kind ? " pillDragging" : ""}`} data-pill-index={i} {...pointer(s.kind, i)}>
                <button type="button" aria-label={`move ${KIND_LABEL[s.kind]} left`} disabled={i === 0} onClick={() => onPath(shiftFacet(path, i, -1))}>
                  ‹
                </button>
                <button type="button" aria-label={`remove ${KIND_LABEL[s.kind]}`} onClick={() => onPath(removeFacet(path, i))}>
                  ×
                </button>
                <strong className="pillName" title={KIND_SAYS[s.kind]}>
                  {pillLabel(s.kind, Math.min(s.depth, m), m)}
                </strong>
                <button type="button" aria-label={`less ${KIND_LABEL[s.kind]} resolution`} disabled={s.depth <= 1} onClick={() => onPath(setDepth(path, i, Math.min(s.depth, m) - 1, m))}>
                  −
                </button>
                <button type="button" aria-label={`more ${KIND_LABEL[s.kind]} resolution`} disabled={s.depth >= m} onClick={() => onPath(setDepth(path, i, s.depth + 1, m))}>
                  +
                </button>
                <button type="button" aria-label={`move ${KIND_LABEL[s.kind]} right`} disabled={i === path.length - 1} onClick={() => onPath(shiftFacet(path, i, 1))}>
                  ›
                </button>
              </span>
            </span>
          );
        })}
        {drop !== null && drop >= path.length && <span className="dropMark" aria-hidden="true" />}
        <span className="pill pillEndpoint" title={`Each tile's area: ${info.says}`}>
          <strong>= {info.unit}</strong>
        </span>
      </div>
    </div>
  );
}
