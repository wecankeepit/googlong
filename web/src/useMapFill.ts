/**
 * The map's height inside the bottom panel (PLAN, "The map is always in view, and scales with the
 * panel"): the whole map in view whatever the panel's height, laid out again when it changes, by
 * the pure rule `mapHeightFor` (domainMap.ts). A hook of its own so the dev harness draws with the
 * same rule the app does.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { mapHeightFor, type PanelRoom } from "./domainMap.ts";

/** How long the panel's size must stand still before a large map is laid out again for it. */
export const FILL_SETTLE_MS = 150;
/**
 * Up to this many tiles the map follows a drag of the panel live. Laying out and fitting labels
 * takes 1 to 8 ms in node for 523 to 3,000 tiles (PLAN); what the browser then spends redrawing a
 * few thousand SVG tiles is not measured, so a larger answer waits for the drag to settle.
 */
export const LIVE_TILES = 1_000;

/**
 * `panel` is the panel's size and room (null while closed); `natural` the map's own height (what
 * the content asks for before any drag); `settleMs` how long a size must stand before the map takes
 * it (0: at once). Put `ref` on the element whose whole height the panel shows (the map's section).
 */
export function useMapFill(panel: PanelRoom | null, natural: number, settleMs = FILL_SETTLE_MS): { ref: RefObject<HTMLElement | null>; height: number } {
  // The panel as one string, so the settle timer restarts only when the panel changes.
  const key = keyOf(panel);
  const [settled, setSettled] = useState(key);
  useEffect(() => {
    if (settleMs <= 0 || key === settled) return;
    const id = setTimeout(() => setSettled(key), settleMs);
    return () => clearTimeout(id);
  }, [key, settled, settleMs]);
  const used = settleMs <= 0 ? panel : fromKey(settled);
  // What the panel must keep besides the map: the section's height less the map's. That is the lines
  // above the map and, under it, the reserved region (the detail line and the selection), whose
  // height is fixed in index.css whether or not anything is selected: so a click that selects, or a
  // pointer that changes the detail line, never changes it, and never moves a tile.
  const ref = useRef<HTMLElement | null>(null);
  const [around, setAround] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => {
      const box = el.querySelector<HTMLElement>(".mapBox");
      if (!box) return setAround(null);
      setAround(Math.ceil(el.getBoundingClientRect().height - box.getBoundingClientRect().height));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, height: mapHeightFor(used, around, natural) };
}

const keyOf = (p: PanelRoom | null) => (p ? `${p.dragged ? 1 : 0}|${p.size}|${p.room}` : "");
function fromKey(k: string): PanelRoom | null {
  if (!k) return null;
  const [d, size, room] = k.split("|");
  return { dragged: d === "1", size: Number(size), room: Number(room) };
}
