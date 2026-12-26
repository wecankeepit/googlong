/**
 * The map as a file explorer, on the reader's side (PLAN, "The map as a file explorer: facet paths
 * and measures"): the view in the address bar, the pills' moves, the nested layout, the words a
 * tile says, and a selection as a zoom (`within`) or as a scope. Pure, so `web/test/facetView.test.mjs`
 * holds it without a browser; `FacetControls.tsx` and `DomainMapView.tsx` only draw it.
 *
 * The vocabulary — kinds, measures, units, value labels — is imported from the server's own
 * `functions/src/facets.ts`, the same file the `domainFacets` callable runs, so a pill and the
 * server cannot disagree about a name. (Vite serves that directory to the dev harness:
 * `vite.config.ts`.)
 */
import {
  FACET_KINDS,
  KIND_LABEL,
  KIND_MAX,
  MEASURES,
  MEASURE_INFO,
  NOT_YET,
  count,
  splitUrlValue,
  valueLabel,
  type FacetAnswer,
  type FacetKind,
  type FacetLevel,
  type FacetNode,
  type FacetStep,
  type Measure,
  type WithinLayer,
  type WithinPath,
  type WithinStep,
} from "../../functions/src/facets.ts";
import { parseScope, type Scope } from "./scope.ts";
import type { MapHead } from "./domainMap.ts";
import { squarify, type Box } from "./treemap.ts";

export type { FacetAnswer, FacetKind, FacetLevel, FacetNode, FacetStep, Measure, WithinLayer, WithinPath, WithinStep };
export { KIND_LABEL, MEASURES, MEASURE_INFO, count };

/** `domainFacets`'s request (functions/src/facets.ts `FacetRequest`). */
export interface FacetsRequest {
  domain: string;
  path: FacetStep[];
  measure: Measure;
  within?: WithinLayer[];
  mode?: "tree" | "urls";
  limit?: number;
}
export interface FacetsAsOf {
  listedAt: string | null;
  corpusVersion: number | null;
  corpusBuiltAt: string | null;
}
/**
 * `cloneNote`: from corpusFacets when its cubes carry an older corpus version than the domain's
 * current one (PLAN, "Step 4c"); the figures are then as of `asOf.corpusVersion`, and the note says so.
 */
export type FacetsResponse = FacetAnswer & { domain: string; asOf: FacetsAsOf; denominator: "listed" | "none"; mode: "tree"; clone?: "not joined"; cloneNote?: string };
export interface FacetUrlsResponse {
  domain: string;
  asOf: FacetsAsOf;
  mode: "urls";
  urls: string[];
  files: number;
  limit: number;
}

const nf = new Intl.NumberFormat("en-US");
const n = (x: number) => nf.format(Math.round(x));
const plural = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;

// ---------- the view in the address bar ----------

/** The kinds a pill is offered for; `mime` and `words` are in the model, not yet in the data. */
export const SHOWN_KINDS: readonly FacetKind[] = FACET_KINDS.filter((k) => !NOT_YET.includes(k));

/**
 * The view a domain page opens on when the address names none: the URL facet at depth 1, sized by
 * files — a file explorer's first view. On paulgraham.com every one of its 842 pages is in the
 * picture: the ~500 at the root each a tile, the rest inside their directory's tile (`paulgraham/`
 * 238, `essays/` 71), and the four mistyped hosts as small tiles. Depth 2 gives all 842 a tile of
 * their own, but at the panel's size (1200 × 320) labels 1 of them against depth 1's 7 (PLAN).
 */
export const DEFAULT_PATH: readonly FacetStep[] = [{ kind: "url", depth: 1 }];
export const DEFAULT_MEASURE: Measure = "files";

export interface View {
  path: FacetStep[];
  measure: Measure;
}

/**
 * The view an address carries: `bc=url:2,time:1` (one pill a pair, in order) and `m=tokens`.
 * Absent, the default. `bc=` with nothing is an empty path, on purpose. Unknown kinds, repeated
 * kinds and depths that are not whole numbers are dropped; a depth is held to 1..the kind's most
 * (the server clamps `url` to the data's depth and says so).
 */
export function viewFromSearch(search: string): View {
  const p = new URLSearchParams(search);
  const raw = p.get("bc");
  let path: FacetStep[] = DEFAULT_PATH.map((s) => ({ ...s }));
  if (raw !== null) {
    path = [];
    for (const part of raw.split(",")) {
      const [named, d] = part.split(":");
      // The CLONED pill is the `text` kind on the wire; either name in an address means it.
      const k = named === "cloned" ? "text" : named;
      const depth = Number(d);
      if (!(SHOWN_KINDS as readonly string[]).includes(k) || !Number.isInteger(depth)) continue;
      const kind = k as FacetKind;
      if (path.some((s) => s.kind === kind)) continue;
      path.push({ kind, depth: Math.max(1, Math.min(KIND_MAX[kind], depth)) });
    }
  }
  const m = p.get("m");
  const measure = m && (MEASURES as readonly string[]).includes(m) ? (m as Measure) : DEFAULT_MEASURE;
  return { path, measure };
}

/** The view as address parameters: "bc=url:2,time:1&m=files". */
export function viewParams(v: View): string {
  return `bc=${v.path.map((s) => `${s.kind}:${s.depth}`).join(",")}&m=${v.measure}`;
}

/** An address's search with the view put in, every other parameter (`dq`, `ds`, …) kept as it was. */
export function withView(search: string, v: View): string {
  const p = new URLSearchParams(search);
  p.delete("bc");
  p.delete("m");
  const rest = p.toString();
  return `?${rest ? `${rest}&` : ""}${viewParams(v)}`;
}

/** The view parameters of an address, to carry onto a new one ("&bc=…&m=…"), or "" when it has none. */
export function keptViewParams(search: string): string {
  const p = new URLSearchParams(search);
  return p.has("bc") || p.has("m") ? `&${viewParams(viewFromSearch(search))}` : "";
}

// ---------- the pills ----------

/** A kind's most resolution: `url`'s is the data's, once an answer has said it. */
export function maxDepth(kind: FacetKind, answer?: Pick<FacetAnswer, "facets"> | null): number {
  const m = answer?.facets?.[kind]?.max;
  return typeof m === "number" && m >= 1 ? m : kind === "url" ? 4 : KIND_MAX[kind];
}

/** "TIME 1/2". */
export function pillLabel(kind: FacetKind, depth: number, max: number): string {
  return `${KIND_LABEL[kind]} ${depth}/${max}`;
}

export const clampDepth = (depth: number, max: number) => Math.max(1, Math.min(max, Math.round(depth)));

/** Add a kind at `at` (the end by default). A kind already in the path is not added twice. */
export function addFacet(path: readonly FacetStep[], kind: FacetKind, depth: number, at = path.length): FacetStep[] {
  if (path.some((s) => s.kind === kind)) return [...path];
  const next = [...path];
  next.splice(Math.max(0, Math.min(at, next.length)), 0, { kind, depth: Math.max(1, depth) });
  return next;
}

export function removeFacet(path: readonly FacetStep[], i: number): FacetStep[] {
  return path.filter((_, j) => j !== i);
}

/**
 * Move the pill at `from` to the gap before `to` (wwwtopdf's `moveSegmentTo`: `to` is a drop
 * position among the pills as they stand, 0..length).
 */
export function moveFacet(path: readonly FacetStep[], from: number, to: number): FacetStep[] {
  if (from < 0 || from >= path.length || to < 0 || to > path.length || to === from || to === from + 1) return [...path];
  const next = [...path];
  const [moved] = next.splice(from, 1);
  next.splice(to > from ? to - 1 : to, 0, moved);
  return next;
}

/** The buttons' move: one place left (-1) or right (+1). */
export function shiftFacet(path: readonly FacetStep[], i: number, delta: -1 | 1): FacetStep[] {
  return moveFacet(path, i, delta < 0 ? i - 1 : i + 2);
}

export function setDepth(path: readonly FacetStep[], i: number, depth: number, max: number): FacetStep[] {
  return path.map((s, j) => (j === i ? { ...s, depth: clampDepth(depth, max) } : s));
}

/** Where a pill dropped at `x` goes: the first pill whose middle is right of `x`, else the end. */
export function dropIndex(mids: readonly number[], x: number): number {
  const i = mids.findIndex((m) => x < m);
  return i < 0 ? mids.length : i;
}

// ---------- the picture ----------

/** A tile's or a group's identity in one answer: the (level, value) pairs from the root. */
export const ROOT_ID = "";
const idOf = (parent: string, node: FacetNode) => `${parent}\u0001${node.l}:${node.o ? "*" : node.v}`;

export interface Placed {
  id: string;
  node: FacetNode;
  /** From the root (first) to this node (last). */
  chain: FacetNode[];
  ids: string[];
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layout {
  /** The tiles drawn: leaves at least `minArea` in area after the gutters. */
  leaves: Placed[];
  /** Every group and leaf by id, drawn or not, with its rectangle. */
  byId: Map<string, Placed>;
  /** Leaves too small to draw, and their files. */
  notShown: number;
  notShownFiles: number;
}

/** wwwtopdf's gutter between siblings, at every level, and its smallest tile (px²). */
export const GUTTER = 2;
export const MIN_AREA = 9;

/**
 * The whole tree laid out at once, wwwtopdf's way: each group's children squarified inside it by
 * area (`x`), every tile and group inset by half a gutter on each side, so siblings are a gutter
 * apart and a group's edge shows as the gap around it. Groups are not drawn; their leaves are.
 */
export function layoutTree(root: FacetNode, box: Box, opts: { gutter?: number; minArea?: number } = {}): Layout {
  const gutter = opts.gutter ?? GUTTER;
  const minArea = opts.minArea ?? MIN_AREA;
  const half = gutter / 2;
  const leaves: Placed[] = [];
  const byId = new Map<string, Placed>();
  let notShown = 0;
  let notShownFiles = 0;
  const visit = (node: FacetNode, chain: FacetNode[], ids: string[], b: Box) => {
    const id = ids[ids.length - 1];
    const placed: Placed = { id, node, chain, ids, x: b.x, y: b.y, w: b.w, h: b.h };
    byId.set(id, placed);
    const kids = node.k ?? [];
    if (kids.length === 0) {
      if (b.w > 0 && b.h > 0 && b.w * b.h >= minArea) leaves.push(placed);
      else {
        notShown++;
        notShownFiles += node.f;
      }
      return;
    }
    const tiles = squarify(kids.map((k, i) => ({ key: i, size: k.x })), b);
    const placedKids = new Set<number>();
    for (const t of tiles) {
      placedKids.add(t.index);
      const k = kids[t.index];
      const inner = { x: t.x + half, y: t.y + half, w: t.w - gutter, h: t.h - gutter };
      visit(k, [...chain, k], [...ids, idOf(id, k)], inner);
    }
    // A child with no area gets no tile (squarify drops it); it is not drawn, and counted.
    kids.forEach((k, i) => {
      if (placedKids.has(i)) return;
      for (const leaf of leavesOf(k)) {
        notShown++;
        notShownFiles += leaf.f;
      }
    });
  };
  visit(root, [root], [ROOT_ID], { x: box.x + half, y: box.y + half, w: box.w - gutter, h: box.h - gutter });
  return { leaves, byId, notShown, notShownFiles };
}

const leavesOf = (n: FacetNode): FacetNode[] => (!n.k || n.k.length === 0 ? [n] : n.k.flatMap(leavesOf));

// ---------- words ----------

type Words = Pick<FacetAnswer, "levels" | "hosts"> & Partial<Pick<FacetAnswer, "start">>;
/** `relative`: inside a hoisted URL level, say only the rest of the path ("x.html", not "paulgraham/x.html"): what a tile draws. */
interface WordsOpts {
  relative?: boolean;
}

/** A node's value in words, at its own level; "N more" says how many groups it folds. */
export function nodeValueLabel(answer: Words, node: FacetNode, opts: WordsOpts = {}): string {
  if (node.o) return `${n(node.o)} more`;
  if (node.l < 0) return "everything here";
  return valueLabel(answer.levels[node.l], node.v, answer.hosts.hoisted, opts.relative ? answer.start?.url?.value : null);
}

/**
 * A tile's name, wwwtopdf's path line: the value of each facet along its chain, the deepest of a
 * hierarchical kind only (a month already says its year, a path its directories), joined by " › ".
 */
export function tileName(answer: Words, chain: readonly FacetNode[], opts: WordsOpts = {}): string {
  const parts: string[] = [];
  for (let i = 1; i < chain.length; i++) {
    const node = chain[i];
    const next = chain[i + 1];
    const kind = node.l >= 0 ? answer.levels[node.l]?.k : undefined;
    const nextKind = next && next.l >= 0 ? answer.levels[next.l]?.k : undefined;
    if (!node.o && kind && nextKind === kind && (kind === "url" || kind === "time")) continue;
    parts.push(nodeValueLabel(answer, node, opts));
  }
  return parts.join(" › ") || nodeValueLabel(answer, chain[chain.length - 1], opts);
}

/**
 * What a tile draws (wwwtopdf `TreemapView` draws a leaf's whole path line): the path line where
 * it fits, else the leaf's own value, which is the part that differs between neighbours; the full
 * line stays in the tile's accessible name, its tooltip and the detail line. Each is whole or not
 * drawn (`fitText`). Both relative to where the URL facet starts.
 */
export function tileLabels(answer: Words, chain: readonly FacetNode[]): string[] {
  const full = tileName(answer, chain, { relative: true });
  const own = nodeValueLabel(answer, chain[chain.length - 1], { relative: true });
  return own === full ? [full] : [full, own];
}

/** Where the picture starts, in words, when levels every file shares are hoisted: "URLs under /paulgraham/", "months of 2006". */
export function startWords(answer: Words): string[] {
  const out: string[] = [];
  const u = answer.start?.url;
  if (u) {
    const { host, path } = splitUrlValue(u.value);
    out.push(`URLs under ${host === answer.hosts.hoisted ? path : `${host}${path}`}`);
  }
  const t = answer.start?.time;
  if (t) out.push(t.value.length > 4 ? `captured in ${t.value}` : `months of ${t.value}`);
  return out;
}

/** A measure's figure with its unit: "12,340 tokens", "2.1 MB", "37.5 years". */
export function measureText(x: number, m: Measure): string {
  if (m === "bytes") {
    const units = ["bytes", "KB", "MB", "GB", "TB"];
    let v = x;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return i === 0 ? plural(v, "byte") : `${v < 10 ? v.toFixed(1) : n(v)} ${units[i]}`;
  }
  if (m === "age") return `${x < 100 ? x.toFixed(1) : n(x)} ${x === 1 ? "year" : "years"}`;
  return plural(x, MEASURE_INFO[m].one, MEASURE_INFO[m].unit);
}

/** The cloned share of the listed files, 0 to 1, or null without a listing. */
/** Whether a CLONED group (the `text` facet) is above or at this tile: its cloned count only repeats the group. */
export function underCloned(answer: Pick<FacetAnswer, "levels"> | null | undefined, chain: readonly FacetNode[] | undefined): boolean {
  return !!answer && !!chain && chain.some((nd) => nd.l >= 0 && answer.levels[nd.l]?.k === "text");
}

/**
 * What a tile writes under its name, where there is room: cloned over listed, as words (tiles are
 * one colour), on a tile of more than one file; not under a CLONED group, where it would only repeat
 * the group ("cloned": every file; "not cloned": none).
 */
export function tileExtras(node: FacetNode, denominator: "listed" | "none", answer?: Pick<FacetAnswer, "levels"> | null, chain?: readonly FacetNode[]): string[] {
  const out: string[] = [];
  // Cloned over what can be cloned (`t`: listed files that can hold text); an answer from before
  // 2026-11-25 has no `t`, and every listed file was a page then.
  const of = node.t !== undefined ? count(node, "t") : count(node, "a");
  if ((node.f > 1 || node.o) && !underCloned(answer, chain)) out.push(denominator === "listed" ? `${n(count(node, "c"))} / ${n(of)}` : `${n(count(node, "c"))} cloned`);
  const st = count(node, "st");
  if (st) out.push(`${n(st)} changed`);
  return out;
}

/** Reading time, as the rest of the app writes minutes. */
function readingTime(words: number, wpm: number): string {
  const m = words / Math.max(1, wpm);
  if (m < 1) return "under a minute";
  if (m < 120) return `${Math.round(m)} min`;
  const h = m / 60;
  return `${h < 10 ? h.toFixed(1) : n(h)} h`;
}

/**
 * The full line for a tile: its accessible name, its tooltip and the detail line under the map.
 * e.g. "essays/ › 2005 — 12 files · 9,880 tokens · 8 of 12 listed files cloned · 9 in Common
 * Crawl, 12 in the Wayback Machine · 40 min to read what is cloned".
 */
export function facetDetail(answer: Pick<FacetAnswer, "levels" | "hosts" | "measure" | "overlap">, chain: readonly FacetNode[], denominator: "listed" | "none", opts: { wpm?: number } = {}): string {
  const node = chain[chain.length - 1];
  const parts: string[] = [];
  if (node.o) parts.push(`${plural(node.o, "group")} folded together; zoom in to see them`);
  parts.push(plural(node.f, "file"));
  if (answer.measure !== "files") parts.push(measureText(node.x, answer.measure));
  const a = count(node, "a");
  const c = count(node, "c");
  const cloned = underCloned(answer, chain);
  if (denominator === "listed") {
    // Under a CLONED group the path already says it: the count of listed files, not "N of them cloned".
    // The share is of the listed files that can hold text (HTML, plain text, PDF); the rest are said apart.
    const t = node.t !== undefined ? count(node, "t") : a;
    const rest = a - t;
    const share = c === 0 ? `none of ${plural(t, "text file")} cloned` : `${n(c)} of ${plural(t, "text file")} cloned`;
    // When every listed file can hold text (and on answers from before 2026-11-25) the old words say the same.
    const old = c === 0 ? `none of ${plural(a, "listed file")} cloned` : `${n(c)} of ${plural(a, "listed file")} cloned`;
    parts.push(cloned ? plural(a, "listed file") : node.t === undefined || rest === 0 ? old : `${share}; ${plural(rest, "other listed file")}, not text`);
    parts.push(`${n(count(node, "cc"))} in Common Crawl, ${n(count(node, "wb"))} in the Wayback Machine${count(node, "sm") ? `, ${n(count(node, "sm"))} in the sitemap` : ""}`);
  } else parts.push(cloned ? "the archive has not been listed" : `${n(c)} cloned; the archive has not been listed`);
  const st = count(node, "st");
  if (st) parts.push(`${n(st)} changed since cloned`);
  const w = count(node, "w");
  if (opts.wpm && w > 0) parts.push(`${readingTime(w, opts.wpm)} to read what is cloned`);
  if (node.u) parts.push(node.u);
  return `${tileName(answer, chain)} — ${parts.join(" · ")}`;
}

/** What the map's head line says about the measure: its unit, and how many files have no area under it. */
export function measureNote(answer: Pick<FacetAnswer, "measure" | "totals" | "unit" | "empty">): string | null {
  const { measure, totals } = answer;
  if (measure === "files") return null;
  const without = totals.files - totals.withValue;
  const says = MEASURE_INFO[measure].says;
  return `Sized by ${answer.unit}: ${says}.${without > 0 ? ` ${plural(without, "file")} of ${n(totals.files)} ${without === 1 ? "has" : "have"} none here.` : ""}`;
}

// ---------- selection ----------

/**
 * The selection, wwwtopdf's way: the tiles chosen, and, after repeat clicks on one tile, how many
 * levels its outline has widened (0 is the tile itself).
 */
export interface Selection {
  ids: Set<string>;
  anchor: string | null;
  step: number;
}
export const NO_SELECTION: Selection = { ids: new Set(), anchor: null, step: 0 };

/**
 * After a click (or Space) on a tile. Additive (Shift, Cmd, Ctrl, or multiselect on) adds the tile
 * or takes it away. A plain click selects the tile alone; a plain click on the tile that is the
 * whole selection widens the outline to its group, then that group's group, up to everything;
 * once more returns to the tile alone. `levels` is how many groups enclose the tile, the root
 * included.
 */
export function clickSelection(sel: Selection, id: string, levels: number, additive: boolean): Selection {
  if (additive) {
    const ids = new Set(sel.ids);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    return { ids, anchor: null, step: 0 };
  }
  if (sel.anchor === id && sel.ids.size === 1 && sel.ids.has(id) && sel.step < levels) return { ids: sel.ids, anchor: id, step: sel.step + 1 };
  return { ids: new Set([id]), anchor: id, step: 0 };
}

/** A drag: the tiles it touched, added to the selection or replacing it. */
export function dragSelection(sel: Selection, touched: readonly string[], additive: boolean): Selection {
  return { ids: new Set(additive ? [...sel.ids, ...touched] : touched), anchor: null, step: 0 };
}

/** The nodes the selection stands for: the widened group when there is one, else each selected tile. */
export function selectionRoots(sel: Selection, byId: ReadonlyMap<string, Placed>): Placed[] {
  if (sel.anchor && sel.step > 0 && sel.ids.size === 1) {
    const p = byId.get(sel.anchor);
    if (p) {
      const at = Math.max(0, p.ids.length - 1 - sel.step);
      const g = byId.get(p.ids[at]);
      if (g) return [g];
    }
  }
  return [...sel.ids].map((id) => byId.get(id)).filter((p): p is Placed => !!p);
}

/**
 * A node as `within` steps, from the root: each node's (level, value); the "N more" tile as its
 * level and every value its kept siblings have, so opening it is exactly the folded groups.
 */
export function stepsTo(answer: Pick<FacetAnswer, "levels">, chain: readonly FacetNode[]): WithinPath {
  const out: WithinPath = [];
  for (let i = 1; i < chain.length; i++) {
    const node = chain[i];
    const lv = answer.levels[node.l];
    if (!lv) continue;
    if (node.o) {
      const siblings = (chain[i - 1].k ?? []).filter((s) => !s.o).map((s) => s.v);
      out.push({ k: lv.k, d: lv.d, not: siblings });
    } else out.push({ k: lv.k, d: lv.d, v: node.v });
  }
  return out;
}

/** The selection as one `within` layer: any of its tiles. The root alone is no layer at all (null). */
export function selectionLayer(answer: Pick<FacetAnswer, "levels">, roots: readonly Placed[]): WithinLayer | null {
  if (roots.length === 0) return null;
  const paths = roots.map((p) => stepsTo(answer, p.chain));
  if (paths.some((p) => p.length === 0)) return null;
  return paths;
}

/**
 * The selection as a scope, when it is one exactly: every tile marked by the server as its path
 * prefix's files on every host (`e`). Otherwise the sentence saying why not: a selection that
 * cannot be said as path prefixes is never approximated by one.
 */
export function selectionScope(roots: readonly Placed[]): Scope | string {
  if (roots.length === 0) return "nothing is selected";
  const prefixes: string[] = [];
  for (const p of roots) {
    if (!p.node.e) {
      return p.node.o
        ? "“N more” folds groups together; zoom in and select them to search or clone them."
        : "A scope is a set of URL paths, and this selection is not exactly one: select tiles of the URL facet (first in the path), whose files no other host or longer path shares.";
    }
    if (p.node.l < 0) return parseScope({ prefixes: ["/"] });
    prefixes.push(splitUrlValue(p.node.v).path);
  }
  return parseScope({ prefixes });
}

/** The selection in words: its tiles' names, at most `max` of them. */
export function selectionWords(answer: Pick<FacetAnswer, "levels" | "hosts">, roots: readonly Placed[], max = 6): string {
  const names = roots.slice(0, max).map((p) => (p.node.l < 0 ? "everything here" : tileName(answer, p.chain)));
  const more = roots.length > max ? ` and ${n(roots.length - max)} more` : "";
  return names.join(", ") + more;
}

/** Files in the selection: summed over its tiles (a file in two source tiles counts twice, as the tiles do). */
export function selectionFiles(roots: readonly Placed[]): number {
  return roots.reduce((s, p) => s + p.node.f, 0);
}

/** What "copy" puts on the clipboard: the selection described, then its URLs, and whether they were cut at the limit. */
export function copyText(description: string, urls: readonly string[], files: number, limit: number): string {
  const head = `${description}\n${plural(files, "file")}${files > urls.length ? `; the first ${n(urls.length)} URLs (at most ${n(limit)} are copied)` : ""}`;
  return `${head}\n\n${urls.join("\n")}\n`;
}

/**
 * How many selected files each archive holds, for "clone only these": summed over the selection's
 * tiles, which a scope requires to be URL tiles that do not nest.
 */
export function selectionCounts(roots: readonly Placed[]): { cloneable: number; archived: number; inWayback: number } {
  let cloneable = 0;
  let archived = 0;
  let inWayback = 0;
  const chosen = new Set(roots.map((p) => p.id));
  for (const p of roots) {
    // A tile inside another selected tile adds nothing (the scope drops its prefix too).
    if (p.ids.slice(0, -1).some((id) => chosen.has(id))) continue;
    cloneable += count(p.node, "cc");
    archived += count(p.node, "a");
    inWayback += count(p.node, "wb");
  }
  return { cloneable, archived, inWayback };
}

// ---------- the zoom trail ----------

/** One zoom: the selection it kept, in words and as a `within` layer, and the files it held. */
export interface Zoom {
  label: string;
  layer: WithinLayer;
  files: number;
}

/** The `within` a trail sends: one layer per zoom. */
export const trailWithin = (trail: readonly Zoom[]): WithinLayer[] => trail.map((z) => z.layer);

/**
 * The answer in the shape the head line reads (`freshnessLine` in domainMap.ts): what the archives
 * list and what is cloned, across the domain's hosts, inside the zoom when there is one.
 */
export function headResponse(answer: FacetsResponse, trail: readonly Zoom[] = []): MapHead {
  const t = answer.totals;
  const listed = answer.denominator === "listed";
  const last = trail.length ? trail[trail.length - 1].label : "";
  const zoom = last.length > 60 ? `${last.slice(0, 59)}…` : last;
  // Where the picture starts, once levels every file shares are hoisted: "2006 › paulgraham/ (URLs under /paulgraham/, months of 2006)".
  const starts = startWords(answer).join(", ");
  return {
    path: zoom ? `${zoom}${starts ? ` (${starts})` : ""}` : starts || "/",
    host: null,
    hosts: answer.hosts.count,
    asOf: answer.asOf,
    denominator: answer.denominator,
    total: {
      archived: listed ? t.listed : null,
      cloned: t.cloned,
      words: 0,
      ...(listed
        ? { bySource: { cc: t.bySource.cc, wayback: t.bySource.wayback, both: t.bySource.both, sitemapOnly: t.bySource.sitemapOnly, inCc: t.inCc, inWayback: t.inWayback, inSitemap: t.inSitemap, distinct: t.listed } }
        : {}),
      stale: t.stale,
    },
    ...(answer.clone ? { clone: answer.clone } : {}),
  };
}

/** The level a tile belongs to, as a facet level (null at the root). */
export function levelOf(answer: Pick<FacetAnswer, "levels">, node: FacetNode): FacetLevel | null {
  return node.l >= 0 ? answer.levels[node.l] ?? null : null;
}
