export type Side = "L" | "T" | "R" | "B";

/** Layering priority, top-most first: left > top > right > bottom. */
export const SIDES: readonly Side[] = ["L", "T", "R", "B"] as const;

export type Sizes = Record<Side, number>;

export interface Viewport {
  width: number;
  height: number;
}

export interface PanelInfo {
  side: Side;
  /** Current size in px along the panel's axis (0 = closed). */
  size: number;
  /** The most this panel can have without pushing its opposite: the axis less the opposite panel. */
  room: number;
  /** Size as a fraction of the viewport axis. */
  fraction: number;
  open: boolean;
  viewport: Viewport;
  isMobile: boolean;
  toggle: () => void;
  setSize: (px: number) => void;
}

export interface MainInfo {
  rect: { left: number; top: number; width: number; height: number };
  sizes: Sizes;
  viewport: Viewport;
  isMobile: boolean;
  closeAll: () => void;
  toggle: (side: Side) => void;
  /** Open a panel to px (or its last/default size). No-op if already open and px is omitted. */
  open: (side: Side, px?: number) => void;
  /** Size a panel to its content: it takes what the opposite panel leaves and pushes nobody. */
  setSize: (side: Side, px: number) => void;
}

export const isHorizontal = (side: Side) => side === "L" || side === "R";

export const opposite = (side: Side): Side => (side === "L" ? "R" : side === "R" ? "L" : side === "T" ? "B" : "T");
