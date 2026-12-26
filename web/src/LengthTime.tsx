import type { MinutesEstimate } from "./lengthEstimate";
import { fmtMinutes } from "./minutes";

/**
 * An estimated length on a card (PLAN, "Every hit gets a length"). It must not read as a
 * measurement: a catalogue's or a class's figure carries "≈" and names where it came from, the name
 * a link to the evidence when there is one ("≈ 46 min · Apple Podcasts", "≈ 400 pages · 8 h ·
 * Open Library", "≈ 38 min · typical podcast"); a stated duration is the source's own figure, so it
 * has no "≈" and says who stated it. The hover gives the evidence and the range.
 */
export function EstimateTime({ est }: { est: MinutesEstimate }) {
  const source = est.url ? (
    <a href={est.url} target="_blank" rel="noreferrer" className="estsource">
      {est.label}
    </a>
  ) : (
    <span className="estsource">{est.label}</span>
  );
  const range = est.low !== est.high ? `; range ${fmtMinutes(est.low)} to ${fmtMinutes(est.high)}` : "";
  return (
    <span className={`time estimate tier-${est.tier}`} title={`${est.what}${range}`}>
      {est.tier === "stated" ? "" : "≈ "}
      {est.pages !== null ? `${est.pages.toLocaleString()} ${est.pages === 1 ? "page" : "pages"} · ` : ""}
      {fmtMinutes(est.m)} · {est.tier === "stated" ? <>stated by {source}</> : source}
    </span>
  );
}
