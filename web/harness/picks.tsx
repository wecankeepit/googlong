/**
 * A dev-only page that draws the panel's level and site picks over a fixture, so the control can be
 * looked at without signing in (PLAN, "One level for the press"). Open it with
 * `npm --prefix web run dev`, then `/harness/picks.html`.
 *
 * It mounts `SeatPicks` with the app's own picks state and stylesheet over the views `seatCatalog`
 * made from the mini's catalog on the fixture's date (`fixtures/seat-views.json`). It imports
 * nothing that reaches the network, and shows under the control exactly what a press would send.
 * Vite builds `index.html` only, so none of this ships.
 */
import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import { SeatPicks } from "../src/SeatPicks.tsx";
import { useSeatPicks } from "../src/useSeatPicks.ts";
import { choiceFor, noTemporaryOf, routesOf, searchToolsOf, type SeatChoice, type SeatSiteView } from "../src/seats.ts";
import fixture from "./fixtures/seat-views.json";

const views = fixture.views as unknown as SeatSiteView[];
const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.get("theme") === "dark" || (params.get("theme") !== "light" && matchMedia("(prefers-color-scheme: dark)").matches));

export function Harness() {
  const picks = useSeatPicks();
  const { adopt } = picks;
  useEffect(() => adopt(views), [adopt]);
  const choices: Record<string, SeatChoice> = {};
  for (const v of views) {
    if (!v.drivable || !picks.ticked.includes(v.site)) continue;
    const c = choiceFor(v, picks.level, picks.models[v.site] ?? null);
    if (c) choices[v.site] = c;
  }
  const asked = views.filter((v) => v.site in choices);
  return (
    <div style={{ maxWidth: 380, margin: "24px auto", padding: "0 16px" }}>
      <p className="muted">The panel's picks over the catalog read on {fixture.readAt}. Nothing here is sent.</p>
      <SeatPicks views={views} asked={new Set()} picks={picks} />
      <p className="muted">A press would send:</p>
      <pre style={{ fontSize: 12, whiteSpace: "pre-wrap" }}>{JSON.stringify({ choices, routes: routesOf(asked, choices), searchTools: searchToolsOf(asked, choices), noTemporary: noTemporaryOf(asked) }, null, 1)}</pre>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Harness />
  </StrictMode>
);
