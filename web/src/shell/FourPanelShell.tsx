import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "./icons";
import { isHorizontal, opposite, SIDES, type MainInfo, type PanelInfo, type Side, type Sizes, type Viewport } from "./types";
import { useIsMobile } from "./useIsMobile";
import { useShellLayout } from "./useShellLayout";

export interface FourPanelShellProps {
  left: (info: PanelInfo) => ReactNode;
  top: (info: PanelInfo) => ReactNode;
  right: (info: PanelInfo) => ReactNode;
  bottom: (info: PanelInfo) => ReactNode;
  main: (info: MainInfo) => ReactNode;
  /** Extra controls after the L and T arrows in main's top-left cluster (the theme toggle goes here). */
  topLeftExtra?: (info: MainInfo) => ReactNode;
  /** Extra controls before the B and R arrows in main's bottom-right cluster. */
  bottomRightExtra?: (info: MainInfo) => ReactNode;
  /** Fired when the user finishes dragging a panel edge or arrow (not on taps or programmatic changes). */
  onUserResize?: (side: Side) => void;
  /**
   * The panels the first layout opens, decided once the viewport is known. Not in bloomwinnow,
   * which opens on an empty main: googlong's main is empty until a search, so the search row has to
   * be on screen from the first frame, and on a desktop the history and the agentic panel beside it.
   */
  initialOpen?: (info: { isMobile: boolean; viewport: Viewport }) => Side[];
  /** Hand the parent the main area's info as it changes, for controls outside the render props. */
  onMain?: (info: MainInfo) => void;
  /** The least an open panel may be, in px (T's search row). Keep the object's identity while it is unchanged. */
  minSizes?: Partial<Sizes>;
}

const METRICS = {
  desktop: { tab: 40, gap: 12, inset: 16, icon: 20, strip: 8 },
  mobile: { tab: 34, gap: 8, inset: 10, icon: 18, strip: 16 },
};

const Z = { L: 14, T: 13, R: 12, B: 11 } as const;

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

export function FourPanelShell({ left, top, right, bottom, main, topLeftExtra, bottomRightExtra, onUserResize, initialOpen, onMain, minSizes }: FourPanelShellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [viewport, setViewport] = useState<Viewport>({ width: 0, height: 0 });
  const isMobile = useIsMobile();
  const m = isMobile ? METRICS.mobile : METRICS.desktop;
  const { sizes, setSize, dragSize, toggle, open, closeAll, settle } = useShellLayout(viewport, minSizes);
  const [tlWidth, setTlWidth] = useState(0);
  const [brWidth, setBrWidth] = useState(0);

  useLayoutEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const measure = () => setViewport({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The first layout, once: only when the viewport is first known, and never again.
  // Before the first paint, so that the page isn't seen moving.
  const laidOut = useRef(false);
  useLayoutEffect(() => {
    if (laidOut.current || viewport.width === 0 || !initialOpen) return;
    laidOut.current = true;
    for (const side of initialOpen({ isMobile, viewport })) open(side);
  }, [viewport, isMobile, initialOpen, open]);

  // ---- drag handling -------------------------------------------------
  const drag = useRef<{ side: Side; pointerId: number; startPos: number; startSize: number; moved: boolean } | null>(null);

  const onPointerDown = useCallback(
    (side: Side) => (e: React.PointerEvent<HTMLElement>) => {
      if (e.button !== 0 && e.pointerType === "mouse") return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = {
        side,
        pointerId: e.pointerId,
        startPos: isHorizontal(side) ? e.clientX : e.clientY,
        startSize: sizes[side],
        moved: false,
      };
    },
    [sizes]
  );

  const onPointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      const pos = isHorizontal(d.side) ? e.clientX : e.clientY;
      const delta = pos - d.startPos;
      if (!d.moved && Math.abs(delta) < 4) return;
      d.moved = true;
      // L and T grow toward +x/+y; R and B grow toward -x/-y.
      const sign = d.side === "L" || d.side === "T" ? 1 : -1;
      dragSize(d.side, d.startSize + sign * delta);
    },
    [dragSize]
  );

  const endDrag = useCallback(
    (toggleOnTap: boolean) => (e: React.PointerEvent<HTMLElement>) => {
      const d = drag.current;
      if (!d || d.pointerId !== e.pointerId) return;
      drag.current = null;
      if (d.moved) {
        settle(d.side);
        onUserResize?.(d.side);
      } else if (toggleOnTap) toggle(d.side);
    },
    [settle, toggle, onUserResize]
  );

  useEffect(() => {
    const cancel = () => {
      const d = drag.current;
      if (d) {
        drag.current = null;
        settle(d.side);
      }
    };
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [settle]);

  // ---- geometry ---------------------------------------------------------
  const { width: W, height: H } = viewport;
  const { L, T, R, B } = sizes;
  const mainRect = { left: L, top: T, width: Math.max(0, W - L - R), height: Math.max(0, H - T - B) };

  /** On a phone the round controls get a strip of their own above and below the text, which would
   *  otherwise scroll under them. Not where the panels leave main too little room for that. */
  const lane = isMobile && mainRect.height >= 240 ? m.tab + 2 * m.inset : 0;
  const mainBox = { ...mainRect, top: T + lane, height: mainRect.height - 2 * lane };

  const panelStyle: Record<Side, React.CSSProperties> = {
    L: { left: 0, top: 0, bottom: 0, width: L },
    T: { left: L, top: 0, right: 0, height: T },
    R: { top: T, right: 0, bottom: 0, width: R },
    B: { left: L, right: R, bottom: 0, height: B },
  };

  /** Position of each panel's inner boundary line along its axis. */
  const boundary: Record<Side, number> = { L, T, R: W - R, B: H - B };

  const stripStyle = (side: Side): React.CSSProperties => {
    const s = m.strip;
    if (side === "L" || side === "R") return { left: boundary[side] - s / 2, top: 0, bottom: 0, width: s, cursor: "col-resize" };
    return { top: boundary[side] - s / 2, left: 0, right: 0, height: s, cursor: "row-resize" };
  };

  /** Cluster anchors: main's top-left and bottom-right corners, inset, clamped on screen.
   *  Cluster widths are measured, since extras may hold any number of controls. */
  const mainInfo: MainInfo = { rect: mainRect, sizes, viewport, isMobile, closeAll, toggle, open, setSize };
  useEffect(() => {
    onMain?.(mainInfo);
  });
  const tlExtra = topLeftExtra?.(mainInfo);
  const brExtra = bottomRightExtra?.(mainInfo);
  const measure = (set: (w: number) => void) => (el: HTMLDivElement | null) => {
    if (el) set(el.offsetWidth);
  };
  const tlRef = measure((w) => w !== tlWidth && setTlWidth(w));
  const brRef = measure((w) => w !== brWidth && setBrWidth(w));
  /** Extras size themselves with var(--tab) so they match the arrows. */
  const tabVar = { "--tab": `${m.tab}px` } as React.CSSProperties;
  const topLeftStyle: React.CSSProperties = {
    ...tabVar,
    left: clamp(L + m.inset, 0, Math.max(0, W - tlWidth)),
    top: clamp(T + m.inset, 0, Math.max(0, H - m.tab)),
    gap: m.gap,
  };
  const bottomRightStyle: React.CSSProperties = {
    ...tabVar,
    right: clamp(R + m.inset, 0, Math.max(0, W - brWidth)),
    bottom: clamp(B + m.inset, 0, Math.max(0, H - m.tab)),
    gap: m.gap,
  };

  const icon = (side: Side) => {
    const isOpen = sizes[side] > 0;
    const size = m.icon;
    switch (side) {
      case "L":
        return isOpen ? <ChevronLeft size={size} /> : <ChevronRight size={size} />;
      case "R":
        return isOpen ? <ChevronRight size={size} /> : <ChevronLeft size={size} />;
      case "T":
        return isOpen ? <ChevronUp size={size} /> : <ChevronDown size={size} />;
      case "B":
        return isOpen ? <ChevronDown size={size} /> : <ChevronUp size={size} />;
    }
  };

  const renderers: Record<Side, (info: PanelInfo) => ReactNode> = { L: left, T: top, R: right, B: bottom };
  const names: Record<Side, string> = { L: "past searches", T: "search", R: "answers from several AIs", B: "map" };

  const info = (side: Side): PanelInfo => ({
    side,
    size: sizes[side],
    fraction: (isHorizontal(side) ? W : H) ? sizes[side] / (isHorizontal(side) ? W : H) : 0,
    room: Math.max(0, (isHorizontal(side) ? W : H) - sizes[opposite(side)]),
    open: sizes[side] > 0,
    viewport,
    isMobile,
    toggle: () => toggle(side),
    setSize: (px) => setSize(side, px),
  });

  const arrowButton = (side: Side) => (
    <button
      key={side}
      type="button"
      aria-label={`${sizes[side] > 0 ? "close" : "open"} ${names[side]}`}
      className="shellCircle"
      style={{ touchAction: "none", cursor: isHorizontal(side) ? "col-resize" : "row-resize" }}
      onPointerDown={onPointerDown(side)}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag(true)}
      onPointerCancel={endDrag(false)}
      // A key or an assistant presses without a pointer.
      onClick={(e) => { if (e.detail === 0) toggle(side); }}
    >
      {icon(side)}
    </button>
  );

  return (
    <div ref={rootRef} className="shellRoot">
      {/* main */}
      <div role="main" className={lane ? "shellMain laned" : "shellMain"} style={{ ...mainBox, zIndex: 0 }}>
        {W > 0 && main(mainInfo)}
      </div>

      {/* panels */}
      {SIDES.map((side) => (
        <div
          key={side}
          className={`shellPanel shellPanel${side}`}
          style={{ ...panelStyle[side], zIndex: Z[side] }}
          role="region"
          aria-label={names[side]}
          aria-hidden={sizes[side] === 0}
        >
          {sizes[side] > 0 && renderers[side](info(side))}
        </div>
      ))}

      {/* drag strips along each boundary (invisible, wide hit area) */}
      {SIDES.map((side) => (
        <div
          key={`strip-${side}`}
          className="shellStrip"
          style={{ ...stripStyle(side), zIndex: 20 + Z[side], touchAction: "none" }}
          onPointerDown={onPointerDown(side)}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag(false)}
          onPointerCancel={endDrag(false)}
        />
      ))}

      {/* control clusters */}
      <div ref={tlRef} className="shellCluster" style={{ ...topLeftStyle, zIndex: 50 }}>
        {arrowButton("L")}
        {arrowButton("T")}
        {tlExtra}
      </div>
      <div ref={brRef} className="shellCluster" style={{ ...bottomRightStyle, zIndex: 50 }}>
        {brExtra}
        {arrowButton("B")}
        {arrowButton("R")}
      </div>
    </div>
  );
}
