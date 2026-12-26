import { useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * Wraps a panel's content and reports its natural height, so the panel can follow it
 * (bloomwinnow's MeasuredPanel). The top panel holds the search row, whose height changes with the
 * settings, the range rows and the picker; this is what keeps it exactly as tall as what is in it.
 *
 * Both heights include the panel's own border, or the panel would be a pixel short of its content and
 * scroll. `onFirstRow` reports the least useful height: the first child, with the same padding.
 */
export function MeasuredPanel({ onHeight, onFirstRow, className, children }: { onHeight: (px: number) => void; onFirstRow?: (px: number) => void; className?: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const first = el.firstElementChild;
    const report = () => {
      const panel = el.parentElement;
      const border = panel ? panel.offsetHeight - panel.clientHeight : 0;
      onHeight(el.offsetHeight + border);
      if (onFirstRow && first) onFirstRow(Math.ceil(first.getBoundingClientRect().bottom - el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingBottom)) + border);
    };
    report();
    const ro = new ResizeObserver(report);
    ro.observe(el);
    if (onFirstRow && first) ro.observe(first);
    return () => ro.disconnect();
  }, [onHeight, onFirstRow]);
  return (
    <div ref={ref} className={className}>
      {children}
    </div>
  );
}
