import { isHorizontal, opposite, type Side, type Sizes, type Viewport } from "./types.ts";

/**
 * The shell's arithmetic, apart from React so node can test it: what each panel gets, given what was
 * asked for, the window, and the least an open panel may be.
 */

/** Below this many px a released drag snaps the panel closed. */
export const SNAP_CLOSED_PX = 16;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

function axisLength(side: Side, vp: Viewport) {
  return isHorizontal(side) ? vp.width : vp.height;
}

export function defaultSize(side: Side, vp: Viewport) {
  const axis = axisLength(side, vp);
  const target = isHorizontal(side)
    ? clamp(Math.round(axis * 0.3), 200, 400)
    : clamp(Math.round(axis * 0.25), 120, 300);
  return Math.min(target, axis);
}

export interface Rules {
  /** The side the user is actively changing; it pushes its opposite. */
  winner?: Side;
  /** The least an open panel may be: the top panel's search row (PLAN, "The search bar belongs to T"). */
  mins?: Partial<Sizes>;
  /** The side under the pointer: it may pass below its least on the way to closed. */
  held?: Side | null;
}

/**
 * Two constraints. Opposite panels cannot overlap: `winner` pushes its opposite, and with no winner
 * the lower-priority side gives way (R before L, B before T). And **an open panel with a least size
 * is never pushed or squeezed under it**: T with half a search bar in it reads as a bar outside T.
 * A closed panel stays closed.
 */
export function constrain(sizes: Sizes, vp: Viewport, { winner, mins = {}, held = null }: Rules = {}): Sizes {
  const next = { ...sizes };
  for (const side of ["L", "T", "R", "B"] as Side[]) {
    const least = next[side] > 0 && side !== held ? (mins[side] ?? 0) : 0;
    next[side] = clamp(Math.max(next[side], least), 0, axisLength(side, vp));
  }
  const pairs: [Side, Side][] = [
    ["L", "R"],
    ["T", "B"],
  ];
  for (const [hi, lo] of pairs) {
    const axis = axisLength(hi, vp);
    if (next[hi] + next[lo] <= axis) continue;
    const w = winner === hi || winner === lo ? winner : hi;
    const l = opposite(w);
    const least = Math.min(next[l], mins[l] ?? 0);
    next[l] = Math.max(least, axis - next[w]);
    next[w] = axis - next[l];
  }
  return next;
}

/** A drag released under half a panel's least size (or a sliver, for a panel with none) closes it. */
export const closesAt = (px: number, least = 0) => px < Math.max(SNAP_CLOSED_PX, least / 2);
