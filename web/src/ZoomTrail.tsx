/**
 * The zoom trail, wwwtopdf's subsample row: every file first, then each zoom with what it kept and
 * how many files; a press on an earlier one steps back to it. It replaces the directory breadcrumb
 * (PLAN, "The map as a file explorer: facet paths and measures").
 */
import type { Zoom } from "./facetView.ts";

/** `starts`: where the picture now starts, when levels every file shares are hoisted (`startWords`). */
export function ZoomTrail({ domain, total, trail, starts = [], onBack }: { domain: string; total: number | null; trail: readonly Zoom[]; starts?: readonly string[]; onBack: (keep: number) => void }) {
  if (trail.length === 0) return null;
  const all = total === null ? `all of ${domain}` : `all of ${domain} (${total.toLocaleString("en-US")})`;
  return (
    <nav className="mapCrumbs" aria-label="zoom: the subsets drawn, outermost first">
      <span className="muted">zoom: </span>
      <button type="button" className="linkish" onClick={() => onBack(0)}>
        {all}
      </button>
      {trail.map((z, i) => (
        <span key={i}>
          <span className="muted"> › </span>
          {i === trail.length - 1 ? (
            <strong aria-current="location">
              {z.label} ({z.files.toLocaleString("en-US")})
            </strong>
          ) : (
            <button type="button" className="linkish" onClick={() => onBack(i + 1)}>
              {z.label} ({z.files.toLocaleString("en-US")})
            </button>
          )}
        </span>
      ))}
      {starts.length > 0 && <span className="muted"> · drawn from {starts.join(", ")}</span>}
    </nav>
  );
}
