/**
 * A dev-only page that draws result cards in every length tier with a working slider, so the
 * estimates can be looked at without signing in (PLAN, "Every hit gets a length"). Open it with
 * `npm --prefix web run dev`, then `/harness/lengths.html`.
 *
 * It runs the app's own length code — `lengthRows` (measured, then stated or catalogue, then the
 * class figure, then unknown), `lengthOutside` (the range rule), `EstimateTime` (the card's line),
 * `RangeSlider` and the app's stylesheet — over invented hits (`fixtures/lengths-hits.json`). It
 * imports nothing that reaches the network: no `firebase.ts`, no callable. The cards are the app's
 * markup cut down to the title and the meta line; the full card lives in App.tsx behind sign-in.
 * Vite builds `index.html` only, so none of this ships.
 *
 * Query parameters: `?theme=dark|light`, `?wpm=` (default 238, the app's).
 */
import { Fragment, StrictMode, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/index.css";
import RangeSlider from "../src/RangeSlider.tsx";
import { EstimateTime } from "../src/LengthTime.tsx";
import { fmtMinutes, fmtNotch } from "../src/minutes.ts";
import { lengthOutside, lengthRows, type EstimateState, type LengthAnswer, type LengthRow } from "../src/lengthEstimate.ts";
import type { SearchResultItem } from "../src/types.ts";
import fixture from "./fixtures/lengths-hits.json";

const params = new URLSearchParams(location.search);
const WPM = Number(params.get("wpm")) || 238;
document.documentElement.classList.toggle(
  "dark",
  params.get("theme") === "dark" || (params.get("theme") !== "light" && matchMedia("(prefers-color-scheme: dark)").matches)
);

interface FixtureHit {
  url: string;
  title: string;
  kind: SearchResultItem["kind"] | null;
  source: string;
  show?: string;
  minutes?: number;
  how?: string;
  estimate?: LengthAnswer | null;
  pending?: boolean;
}
const HITS = fixture.hits as unknown as FixtureHit[];
const results: SearchResultItem[] = HITS.map(
  (h) => ({ url: h.url, title: h.title, kind: h.kind ?? undefined, source: h.source, show: h.show, author: null, publishedDate: null, domain: new URL(h.url).hostname }) as unknown as SearchResultItem
);
const byUrl = new Map(HITS.map((h) => [h.url, h]));
const estimates: Record<string, EstimateState> = Object.fromEntries(
  HITS.filter((h) => h.estimate !== undefined).map((h) => [h.url, { status: "done", answer: h.estimate ?? null } as EstimateState])
);

const TIER_NAME: Record<string, string> = { stated: "stated", catalogue: "catalogue", class: "class figure" };

function Card({ x, dimmed }: { x: LengthRow; dimmed: boolean }) {
  const h = byUrl.get(x.r.url)!;
  let time: React.ReactNode;
  if (x.est) time = <EstimateTime est={x.est} />;
  else if (x.m >= 0) time = <span className="time">{fmtMinutes(x.m)}{h.how ? ` · ${h.how}` : ""}</span>;
  else if (h.pending) time = <span className="time unmeasured">measuring…</span>;
  else time = <span className="time unmeasured">length unknown</span>;
  const tier = x.est ? TIER_NAME[x.est.tier] : x.m >= 0 ? "measured" : h.pending ? "pending" : "unknown";
  const meta = [
    <span key="d" className="domain">{x.r.domain}</span>,
    <span key="k" className="chip">{x.r.kind ?? "page"}</span>,
    <span key="t" className="chip">{tier}</span>,
    <Fragment key="time">{time}</Fragment>,
  ];
  return (
    <li className={`result${dimmed ? " dimmed" : ""}`}>
      <a href={x.r.url} className="title" onClick={(e) => e.preventDefault()}>
        {x.r.title}
      </a>
      <div className="meta">
        {meta.map((node, i) => (
          <Fragment key={i}>
            {i > 0 && <span className="sep"> · </span>}
            {node}
          </Fragment>
        ))}
      </div>
    </li>
  );
}

export function Harness() {
  const [floor, setFloor] = useState<number | null>(null);
  const [ceiling, setCeiling] = useState<number | null>(null);
  const [hide, setHide] = useState(false);
  const rows = useMemo(() => {
    const rows = lengthRows(results, {
      minutesOf: (r) => byUrl.get(r.url)?.minutes ?? null,
      wordsOf: () => 0,
      estimates,
      pending: (r) => byUrl.get(r.url)?.pending === true,
      wpm: WPM,
    });
    // The app's "longest" order: minutes, longest first; unknown (-1) last.
    return rows.sort((a, b) => b.m - a.m || a.rank - b.rank);
  }, []);
  const notches = useMemo(() => [...new Set(rows.filter((x) => x.m >= 0).map((x) => x.m))].sort((a, b) => a - b), [rows]);
  const floorIndex = floor === null ? 0 : Math.max(0, notches.findIndex((n) => n >= floor));
  const ceilIndex = ceiling === null ? notches.length - 1 : Math.max(floorIndex, notches.findLastIndex((n) => n <= ceiling));
  const dimmed = (x: LengthRow) => lengthOutside(x, floor, ceiling);
  const shown = rows.filter((x) => !hide || !dimmed(x));
  return (
    <main className="app" style={{ maxWidth: 820, margin: "0 auto", padding: "16px" }}>
      <h1 style={{ fontSize: 18 }}>lengths harness · invented hits · {WPM} wpm</h1>
      <p className="muted">
        Every hit on one axis: measured as today; stated without “≈”; a catalogue’s or a class figure with “≈” and its source; the rest “length
        unknown”, last, never hidden by the slider. An estimate is hidden only when its whole range lies outside the window (hover a card’s time
        for the range).
      </p>
      <div className="rangerow">
        <RangeSlider
          notches={notches}
          floorIndex={floorIndex}
          ceilIndex={ceilIndex}
          onChange={(which, i) => (which === "floor" ? setFloor(i === 0 ? null : notches[i]) : setCeiling(i === notches.length - 1 ? null : notches[i]))}
          onCommit={() => {}}
          format={fmtNotch}
        />
        <span className="rangelabel muted">
          {fmtNotch(notches[floorIndex])} to {fmtNotch(notches[ceilIndex])} · {rows.filter(dimmed).length} dimmed
        </span>
        <label className="muted" style={{ marginLeft: 12 }}>
          <input type="checkbox" checked={hide} onChange={(e) => setHide(e.target.checked)} /> hide dimmed
        </label>
      </div>
      <ol className="results">
        {shown.map((x) => (
          <Card key={x.r.url} x={x} dimmed={dimmed(x)} />
        ))}
      </ol>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Harness />
  </StrictMode>
);
