/**
 * The loss report of a clone run (PLAN, "The loss report"): what was planned and not kept, grouped by
 * reason, by the folder the losses gather in, and by the shape of their file names. Nothing in it knows a
 * domain: it is how a pattern like fda.gov's advisory-committee slide decks (one page per slide, each under
 * the floor of words, 2026-12-22) is seen on any site without someone looking by hand.
 *
 * A key is the listing's: a host and a path (`fda.gov/ohrms/dockets/ac/05/slides/x_files/slide0001.htm`),
 * maybe with a query. Its folder is everything before the last `/`; its file name is the rest.
 */

export interface LossItem {
  key: string;
  reason: string;
}

export interface LossCluster {
  /** The folder, as `host/a/b/`. */
  prefix: string;
  planned: number;
  lost: number;
  /** The losses this entry stands for: its folder's, less those of the folders reported under it. */
  own: number;
  /** The reasons of all its losses, most first (at most 3). */
  reasons: [string, number][];
  /** The shapes of the lost file names, most first (at most 3). */
  shapes: [string, number][];
  /** Lost keys, the first met (at most 3). */
  samples: string[];
}

export interface LossShape {
  shape: string;
  lost: number;
  planned: number;
  /** In how many folders the lost ones lie. */
  folders: number;
  sample: string;
}

export interface LossReport {
  planned: number;
  lost: number;
  reasons: [string, number][];
  /** The least loss a folder or a shape must stand for to be reported. */
  min: number;
  clusters: LossCluster[];
  shapes: LossShape[];
}

/** A reason as a count's key: word counts and long numbers folded, so "12 words" and "7 words" are one. */
export const foldReason = (r: string) =>
  r.replace(/\b\d+ words\b/g, "n words").replace(/\d{4,}/g, "n").replace(/\s+/g, " ").trim().slice(0, 100) || "unknown";

const pathOf = (key: string) => {
  const q = key.search(/[?#]/);
  return { path: q < 0 ? key : key.slice(0, q), query: q < 0 ? "" : key.slice(q + 1) };
};

/** The folders of a key, outermost first: `["fda.gov/", "fda.gov/a/", "fda.gov/a/b/"]`. */
export function foldersOf(key: string): string[] {
  const segs = pathOf(key).path.split("/");
  segs.pop();
  const out: string[] = [];
  let at = "";
  for (const s of segs) out.push((at += `${s}/`));
  return out;
}

/**
 * A file name's shape: digits folded to `#`, letters lower-cased, a query kept by its parameter names.
 * `slide0099.htm` and `Slide12.HTM` are both `slide#.htm`; `view.php?id=3&p=2` is `view.php?id&p`.
 */
export function shapeOf(key: string): string {
  const { path, query } = pathOf(key);
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase().replace(/\d+/g, "#") || "(folder page)";
  const params = query ? query.split("&").map((p) => p.split("=")[0]).filter(Boolean).sort() : [];
  return params.length ? `${name}?${[...new Set(params)].join("&")}` : name;
}

interface Node {
  planned: number;
  lost: number;
  reasons: Map<string, number>;
  shapes: Map<string, number>;
  samples: string[];
  children: Map<string, Node>;
}
const node = (): Node => ({ planned: 0, lost: 0, reasons: new Map(), shapes: new Map(), samples: [], children: new Map() });
const bump = (m: Map<string, number>, k: string) => m.set(k, (m.get(k) ?? 0) + 1);
const top = (m: Map<string, number>, n: number): [string, number][] => [...m].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n);

/**
 * The report. `planned` is every key the run set out to read; `lost` those it did not keep, with why (a key
 * lost but not planned is counted too). `min` defaults to 20 losses or 0.2% of them, whichever is more.
 */
export function lossReport(planned: Iterable<string>, lost: Iterable<LossItem>, o: { min?: number; clusters?: number; shapes?: number } = {}): LossReport {
  const root = node();
  const shapeStats = new Map<string, { lost: number; planned: number; folders: Set<string>; sample: string }>();
  const walk = (key: string, f: (n: Node) => void) => {
    let n = root;
    for (const seg of foldersOf(key)) {
      let c = n.children.get(seg);
      if (!c) n.children.set(seg, (c = node()));
      f((n = c));
    }
  };
  let nPlanned = 0;
  for (const key of planned) {
    nPlanned++;
    walk(key, (n) => n.planned++);
    const s = shapeOf(key);
    const st = shapeStats.get(s) ?? { lost: 0, planned: 0, folders: new Set<string>(), sample: key };
    st.planned++;
    shapeStats.set(s, st);
  }
  const reasons = new Map<string, number>();
  let nLost = 0;
  for (const x of lost) {
    nLost++;
    const why = foldReason(x.reason);
    const s = shapeOf(x.key);
    bump(reasons, why);
    walk(x.key, (n) => {
      n.lost++;
      bump(n.reasons, why);
      bump(n.shapes, s);
      if (n.samples.length < 3) n.samples.push(x.key);
    });
    const st = shapeStats.get(s) ?? { lost: 0, planned: 0, folders: new Set<string>(), sample: x.key };
    if (st.lost === 0) st.sample = x.key;
    st.lost++;
    const fs = foldersOf(x.key);
    if (st.folders.size < 100_000) st.folders.add(fs[fs.length - 1] ?? "");
    shapeStats.set(s, st);
  }
  const min = o.min ?? Math.max(20, Math.ceil(nLost * 0.002));

  // A folder is reported when the losses it holds, less those of the folders reported under it, reach `min`:
  // the deepest folder that explains a loss is named, and a parent only for what its children leave. But
  // three or more folders directly under one that lose the same kind of file for the same reason (a deck
  // per folder) are one pattern: they are folded into that folder, named once. Only direct children: a
  // pattern spread wider (decks under every year, every centre) would fold up to the host and lose where it
  // is; the shapes say it is one pattern instead (fda.gov's chunk E, 2026-12-22).
  const signature = (c: LossCluster) => `${c.shapes[0]?.[0]}\u0000${c.reasons[0]?.[0]}`;
  const pick = (n: Node, prefix: string): LossCluster[] => {
    if (n.lost < min) return [];
    let under: LossCluster[] = [];
    const direct = new Set<LossCluster>();
    for (const [seg, c] of n.children) {
      const got = pick(c, seg);
      const own = got.find((x) => x.prefix === seg);
      if (own) direct.add(own);
      under.push(...got);
    }
    const bySig = new Map<string, number>();
    for (const c of direct) bySig.set(signature(c), (bySig.get(signature(c)) ?? 0) + 1);
    under = under.filter((c) => !direct.has(c) || (bySig.get(signature(c)) ?? 0) < 3);
    const own = n.lost - under.reduce((a, c) => a + c.own, 0);
    if (own >= min) under.push({ prefix, planned: n.planned, lost: n.lost, own, reasons: top(n.reasons, 3), shapes: top(n.shapes, 3), samples: n.samples });
    return under;
  };
  const clusters: LossCluster[] = [];
  for (const [seg, c] of root.children) clusters.push(...pick(c, seg));
  clusters.sort((a, b) => b.own - a.own || (a.prefix < b.prefix ? -1 : 1));

  const shapes = [...shapeStats]
    .filter(([, s]) => s.lost >= min)
    .map(([shape, s]) => ({ shape, lost: s.lost, planned: s.planned, folders: s.folders.size, sample: s.sample }))
    .sort((a, b) => b.lost - a.lost || (a.shape < b.shape ? -1 : 1));

  return { planned: nPlanned, lost: nLost, reasons: top(reasons, 20), min, clusters: clusters.slice(0, o.clusters ?? 40), shapes: shapes.slice(0, o.shapes ?? 20) };
}

const n = (x: number) => x.toLocaleString("en-US");
const pct = (a: number, b: number) => (b ? `${Math.round((100 * a) / b)}%` : "–");

/** The report as plain text, for a person. */
export function renderLossReport(r: LossReport, title: string): string {
  const out = [`Loss report: ${title}`, `${n(r.lost)} of ${n(r.planned)} planned documents not kept (${pct(r.lost, r.planned)}).`, ""];
  out.push("By reason:");
  for (const [why, k] of r.reasons) out.push(`  ${n(k).padStart(9)}  ${why}`);
  out.push("", `Where the losses gather (folders standing for at least ${n(r.min)} losses each, most first):`);
  if (!r.clusters.length) out.push("  none: the losses are scattered");
  for (const c of r.clusters) {
    const under = c.own < c.lost ? `, ${n(c.own)} outside the folders listed under it` : "";
    out.push(`  ${c.prefix}`);
    out.push(`    lost ${n(c.lost)} of ${n(c.planned)} planned (${pct(c.lost, c.planned)})${under}`);
    out.push(`    why: ${c.reasons.map(([w, k]) => `${w} (${pct(k, c.lost)})`).join("; ")}`);
    out.push(`    names like: ${c.shapes.map(([s, k]) => `${s} (${n(k)})`).join(", ")}`);
    out.push(`    e.g. ${c.samples.join("  ")}`);
  }
  out.push("", "File-name shapes lost (a shape spread over many folders is one kind of page, wherever it sits):");
  if (!r.shapes.length) out.push("  none");
  for (const s of r.shapes) out.push(`  ${s.shape}: lost ${n(s.lost)} of ${n(s.planned)} planned (${pct(s.lost, s.planned)}), in ${n(s.folders)} folder${s.folders === 1 ? "" : "s"}; e.g. ${s.sample}`);
  return out.join("\n") + "\n";
}
