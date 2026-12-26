import { LEVEL_NAMES, anyLevels, choiceFor, levelsOffered, type SeatSiteView } from "./seats";
import type { SeatPicksState } from "./useSeatPicks";

/**
 * One level for the press, 1 to 5, where a site's catalog has a level table; then a tick per site
 * with what that level is there (the operator's own table at the mini). A site the table has no
 * such level for, and every site when "choose models by hand" is picked, shows its model select
 * instead. Sites the catalog calls undrivable say why in its own words; a locked model is shown and
 * cannot be chosen; submenu entries come after the top level.
 */
export function SeatPicks({ views, asked, picks }: { views: SeatSiteView[]; asked: Set<string>; picks: SeatPicksState }) {
  const { ticked, models, level } = picks;
  const shown = views.filter((s) => !asked.has(s.site));
  return (
    <>
      {anyLevels(shown) && (
        <label className="seatLevel">
          level{" "}
          <select value={level ?? ""} onChange={(e) => picks.setLevel(e.target.value === "" ? null : Number(e.target.value))}>
            {levelsOffered(shown).map((n) => (
              <option key={n} value={n}>
                {n} · {LEVEL_NAMES[n]}
              </option>
            ))}
            <option value="">choose models by hand</option>
          </select>
        </label>
      )}
      <ul className="seatTicks">
        {shown.map((s) => {
          const byLevel = level !== null && !!s.levels[String(level)];
          const why = !s.drivable ? s.reason ?? "not drivable now" : choiceFor(s, level, models[s.site] ?? null) === null ? "no model in its catalog can be chosen" : null;
          const top = s.models.filter((m) => m.path.length === 0);
          const groups = [...new Set(s.models.filter((m) => m.path.length > 0).map((m) => m.path.join(" › ")))];
          const option = (m: (typeof s.models)[number]) => (
            <option key={m.label} value={m.label} disabled={m.locked}>
              {m.label}
              {m.names && m.names !== m.label ? ` (${m.names})` : ""}
              {m.locked ? " — locked on this plan" : ""}
            </option>
          );
          return (
            <li key={s.site}>
              <label className={why ? "muted" : undefined}>
                <input type="checkbox" disabled={!!why} checked={!why && ticked.includes(s.site)} onChange={(e) => picks.tick(s.site, e.target.checked)} />{" "}
                {s.site}
                {why ? ` — ${why}` : byLevel ? ` · level ${level}: ${s.levels[String(level)]}` : ""}
              </label>
              {s.drivable && s.models.length > 0 && !byLevel && (
                <select className="seatModel" aria-label={`model on ${s.site}`} value={models[s.site] ?? ""} onChange={(e) => picks.choose(s.site, e.target.value)}>
                  {top.map(option)}
                  {groups.map((g) => (
                    <optgroup key={g} label={g}>
                      {s.models.filter((m) => m.path.join(" › ") === g).map(option)}
                    </optgroup>
                  ))}
                </select>
              )}
            </li>
          );
        })}
      </ul>
    </>
  );
}
