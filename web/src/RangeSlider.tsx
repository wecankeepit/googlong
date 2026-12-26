import { useRef } from "react";

/**
 * Dual-handle slider over an arbitrary ascending list of values ("notches").
 * Positions are indices into `notches`; the parent owns the absolute values so the
 * track can be recomputed as results arrive without the handles losing their meaning.
 * Custom rather than two overlaid <input type="range"> so that a press anywhere on the
 * track grabs the nearer handle, including when both sit on the same notch.
 */
export interface RangeSliderProps {
  notches: number[];
  floorIndex: number;
  ceilIndex: number;
  /** `commit` is true for a single atomic change (a key press), false mid-drag. */
  onChange: (which: "floor" | "ceil", index: number, commit: boolean) => void;
  onCommit: () => void;
  format: (minutes: number) => string;
}

export default function RangeSlider({
  notches,
  floorIndex,
  ceilIndex,
  onChange,
  onCommit,
  format,
}: RangeSliderProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragging = useRef<"floor" | "ceil" | null>(null);
  const last = notches.length - 1;

  if (last < 0) return null;

  const pct = (i: number) => (last > 0 ? (i / last) * 100 : 0);

  function indexAt(clientX: number): number {
    const el = trackRef.current;
    if (!el || last <= 0) return 0;
    const rect = el.getBoundingClientRect();
    const f = rect.width > 0 ? (clientX - rect.left) / rect.width : 0;
    return Math.max(0, Math.min(last, Math.round(f * last)));
  }

  // The left handle may never pass the right one, and vice versa.
  function move(which: "floor" | "ceil", index: number, commit: boolean) {
    if (which === "floor") onChange("floor", Math.min(index, ceilIndex), commit);
    else onChange("ceil", Math.max(index, floorIndex), commit);
  }

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (last <= 0) return;
    const i = indexAt(e.clientX);
    const dFloor = Math.abs(i - floorIndex);
    const dCeil = Math.abs(i - ceilIndex);
    // On a tie (both handles on one notch) the press direction decides.
    const which = dFloor < dCeil ? "floor" : dCeil < dFloor ? "ceil" : i <= floorIndex ? "floor" : "ceil";
    dragging.current = which;
    trackRef.current?.setPointerCapture(e.pointerId);
    move(which, i, false);
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    if (dragging.current) move(dragging.current, indexAt(e.clientX), false);
  }

  function endDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragging.current) return;
    dragging.current = null;
    if (trackRef.current?.hasPointerCapture(e.pointerId)) {
      trackRef.current.releasePointerCapture(e.pointerId);
    }
    onCommit();
  }

  function onHandleKeyDown(which: "floor" | "ceil", index: number) {
    return (e: React.KeyboardEvent<HTMLDivElement>) => {
      let next = index;
      if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = index - 1;
      else if (e.key === "ArrowRight" || e.key === "ArrowUp") next = index + 1;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = last;
      else return;
      e.preventDefault();
      // Commit inline: the new value goes to state and to the URL in one call, so the
      // URL can never trail the handle by a step.
      move(which, Math.max(0, Math.min(last, next)), true);
    };
  }

  const handle = (which: "floor" | "ceil", index: number, label: string) => (
    <div
      className={`rs-handle rs-${which}`}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={notches[0]}
      aria-valuemax={notches[last]}
      aria-valuenow={notches[index]}
      aria-valuetext={format(notches[index])}
      style={{ left: `${pct(index)}%` }}
      onKeyDown={onHandleKeyDown(which, index)}
      onPointerDown={(e) => e.currentTarget.focus()}
    />
  );

  return (
    <div
      className="rs-track"
      ref={trackRef}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <div className="rs-rail" />
      <div
        className="rs-fill"
        style={{ left: `${pct(floorIndex)}%`, right: `${100 - pct(ceilIndex)}%` }}
      />
      {handle("floor", floorIndex, "shortest reading time to show")}
      {handle("ceil", ceilIndex, "longest reading time to show")}
    </div>
  );
}
