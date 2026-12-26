import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { SNAP_CLOSED_PX, closesAt, constrain, defaultSize } from "./layout.ts";
import type { Side, Sizes, Viewport } from "./types";

const EMPTY: Sizes = { L: 0, T: 0, R: 0, B: 0 };
const NO_MINS: Partial<Sizes> = {};

export function useShellLayout(viewport: Viewport, mins: Partial<Sizes> = NO_MINS) {
  const [requested, setSizes] = useState<Sizes>(EMPTY);
  const [held, setHeld] = useState<Side | null>(null);
  const sizes = useMemo(() => constrain(requested, viewport, { mins, held }), [requested, viewport, mins, held]);
  const lastOpen = useRef<Partial<Sizes>>({});
  const vpRef = useRef(viewport);
  const minsRef = useRef(mins);
  useLayoutEffect(() => {
    vpRef.current = viewport;
    minsRef.current = mins;
  }, [viewport, mins]);

  /**
   * A panel following its content. **It asks and pushes nobody:** the request is stored as it is, and
   * what fits is derived (T before B). Pushing here is what cut the search bar: the map's first
   * measurement, taller than the room, squeezed T for good, since T's own content never changed.
   */
  const setSize = useCallback((side: Side, px: number) => {
    setSizes((s) => (s[side] === px ? s : { ...s, [side]: px }));
  }, []);

  /** A panel under the reader's pointer: it does push its opposite, down to the opposite's least. */
  const dragSize = useCallback((side: Side, px: number) => {
    setHeld(side);
    setSizes((s) => constrain({ ...s, [side]: px }, vpRef.current, { winner: side, mins: minsRef.current, held: side }));
  }, []);

  const remember = useCallback((side: Side, px: number) => {
    if (px >= SNAP_CLOSED_PX) lastOpen.current[side] = px;
  }, []);

  const toggle = useCallback(
    (side: Side) => {
      setSizes((s) => {
        if (s[side] > 0) {
          remember(side, s[side]);
          return constrain({ ...s, [side]: 0 }, vpRef.current, { winner: side, mins: minsRef.current });
        }
        const px = lastOpen.current[side] ?? defaultSize(side, vpRef.current);
        return constrain({ ...s, [side]: px }, vpRef.current, { winner: side, mins: minsRef.current });
      });
    },
    [remember]
  );

  const open = useCallback((side: Side, px?: number) => {
    setSizes((s) => {
      if (px === undefined && s[side] > 0) return s;
      const target = px ?? lastOpen.current[side] ?? defaultSize(side, vpRef.current);
      // B opens by itself on a domain page, so it takes the room T leaves rather than pushing it.
      if (side === "B") return { ...s, B: target };
      return constrain({ ...s, [side]: target }, vpRef.current, { winner: side, mins: minsRef.current });
    });
  }, []);

  const closeAll = useCallback(() => {
    setSizes((s) => {
      for (const side of ["L", "T", "R", "B"] as Side[]) remember(side, s[side]);
      return EMPTY;
    });
  }, [remember]);

  /** Called when a drag ends: snap closed what is too small to use, remember open sizes. */
  const settle = useCallback(
    (side: Side) => {
      setHeld(null);
      setSizes((s) => {
        const least = minsRef.current[side] ?? 0;
        if (closesAt(s[side], least)) return s[side] === 0 ? s : { ...s, [side]: 0 };
        const px = Math.max(s[side], least);
        remember(side, px);
        return px === s[side] ? s : { ...s, [side]: px };
      });
    },
    [remember]
  );

  return { sizes, setSize, dragSize, toggle, open, closeAll, settle };
}
