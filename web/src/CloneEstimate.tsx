/**
 * A clone's estimate, drawn (words in cloneEstimate.ts): its lines, and what to do when it is
 * refused. The buttons are the caller's, since the map draws them in its action row and the domain
 * page under its own button.
 */
import { estimateLines, refuseAdvice, type CloneEstimate } from "./cloneEstimate.ts";

export function EstimateLines({ e, whole }: { e: CloneEstimate; whole: boolean }) {
  return (
    <div className="cloneEstimate" aria-label="the clone's estimate" data-testid="cloneEstimate">
      {estimateLines(e).map((line, i) => (
        <p key={i} className={i === 0 ? "mapNote" : "muted mapNote"}>
          {line}
        </p>
      ))}
      {e.verdict === "refuse" && <p className="mapNote">{refuseAdvice(whole)}</p>}
    </div>
  );
}
