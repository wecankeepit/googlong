/**
 * The facet query: a domain's files grouped by a facet path and sized by a measure, the way the
 * wwwtopdf prototype's treemap groups its rows (its `data/aggregate.ts`), answered on the server so
 * the browser never holds the rows (PLAN, "The map as a file explorer: facet paths and measures").
 *
 * **Pure and shared.** This file imports nothing. The `domainFacets` callable runs it over a
 * domain's map pages (`domainMap.ts` reads and caches them), and the web's dev harness
 * (`web/harness/map.tsx`) runs the same file over a fixture, so what the harness draws is what the
 * server answers. The web app also imports its vocabulary (the kinds, the measures, the labels),
 * so the pills and the server cannot disagree about a name. Keep it free of Node and of the DOM,
 * and keep to erasable TypeScript (no enums, no parameter properties): the web typechecks it too.
 *
 * **The engine is behind `FacetEngine`.** `memoryEngine` groups an array of rows in memory; a
 * columnar engine (DuckDB over Parquet, as wwwtopdf ended up with) can replace it by answering the
 * same `query` and `urls`. Its ceiling is in PLAN.
 */

// ---------- the rows ----------

/** One file of a domain as the map holds it (`domainMap.ts` `MapPage` is this). */
export interface FacetRow {
  /** The identity's host (`www.` folded). */
  h: string;
  /** Its path and query (`pathOfUrl`, what a scope matches). */
  p: string;
  /** Its URL: canonical, never carrying a credential. */
  u: string;
  /** 1 when the listing lists it; whether Common Crawl, the Wayback Machine and the sitemap do. */
  a: 0 | 1;
  cc: 0 | 1;
  wb: 0 | 1;
  sm: 0 | 1;
  /** The newest capture month the archives list ("YYYY-MM"); null when they do not list it. */
  m: string | null;
  /** The sitemap's lastmod month; null when it gives none. */
  sl: string | null;
  /** The cloned capture's month; null when not cloned. */
  cm: string | null;
  /** Words of the cloned text; null when not cloned. */
  w: number | null;
  /** Query variants folded into this page. */
  v: number;
  /** Estimated tokens of the cloned text (the manifest's `tokensEst`); null when not cloned. Absent on aggregates before "m3". */
  k?: number | null;
  /** Which archive supplied the cloned text; null when not cloned. */
  ts?: "cc" | "wb" | null;
  /** The archive record's length in bytes: the listing's merged length (`ArchiveLine.len`, from 2026-11-25), else `wbLen`; else null. */
  bl?: number | null;
  /**
   * The file's type, lower-cased without parameters (`mimeBase`); "unknown" when an archive gave a
   * type that says nothing (`unk`); null when no source gave one (a file only a sitemap names), whose
   * class is then guessed from its address (`mg`). Absent on aggregates before "m4".
   */
  mt?: string | null;
  /** 1 when the class is a guess from the address, not a type an archive gave. */
  mg?: 1;
  /**
   * A cube row (PLAN, "Step 4a"): this row is one real file standing for `g.n` files that share every
   * value the engine reads down to the cube's URL resolution (`cubeRows`), and `g` holds their sums.
   * Absent: the row is one file.
   */
  g?: FacetWeight;
}

/** The measures a cube row sums (files is `n`). */
export type SummedMeasure = Exclude<Measure, "files">;

/** What a cube row stands for: its files and their sums, so every count the engine makes is a sum. */
export interface FacetWeight {
  n: number;
  a: number;
  t: number;
  c: number;
  cc: number;
  wb: number;
  sm: number;
  st: number;
  w: number;
  /** Each measure's sum over the files, and how many of them have a value above 0. */
  x: Record<SummedMeasure, number>;
  xv: Record<SummedMeasure, number>;
  /** The deepest of the files' URL path levels (`urlParts`), for the URL facet's depth. */
  dl: number;
  /** Their class, and whether they can hold text: keys, carried so the row needs no file's address. */
  cl: ContentClass;
  tx: 0 | 1;
}

// ---------- the vocabulary ----------

export type FacetKind = "url" | "time" | "source" | "text" | "length" | "mime" | "words";
export type Measure = "files" | "tokens" | "bytes" | "depth" | "age";

/** The kinds in their palette order. `words` is modelled and not yet available. */
export const FACET_KINDS: readonly FacetKind[] = ["url", "time", "source", "text", "length", "mime", "words"];
export const MEASURES: readonly Measure[] = ["files", "tokens", "bytes", "depth", "age"];
/** Kinds in the model that no data can answer yet: the server refuses them and the palette leaves them out. */
export const NOT_YET: readonly FacetKind[] = ["words"];

export const KIND_LABEL: Record<FacetKind, string> = {
  url: "URL",
  time: "TIME",
  source: "SOURCE",
  text: "CLONED",
  length: "LENGTH",
  mime: "MIME",
  words: "WORDS",
};

/** What a pill means, said in its title. */
export const KIND_SAYS: Record<FacetKind, string> = {
  url: "host, then each level of the path",
  time: "the newest capture: year, then month",
  source: "which archives list the file: each source, or each exact combination",
  text: "cloned or not: whether the file's text is in the corpus, then which archive supplied it",
  length: "bands of the cloned text's length in words",
  mime: "the file's type: its class (web pages, documents, images, …), then the exact MIME type",
  words: "the words in its URL (not yet extracted)",
};

/**
 * The most resolution a kind has, whatever the data. `url`'s real depth is the data's (the
 * response's `facets.url.max`). `time` has year and month: the map holds capture months today;
 * day and finer are levels 3 and on once the listing's full timestamps reach the rows.
 */
export const KIND_MAX: Record<FacetKind, number> = { url: 32, time: 2, source: 2, text: 2, length: 1, mime: 2, words: 200 };
/** The levels of the `time` kind, in order; a value at level d is the first `TIME_CHARS[d - 1]` characters of a timestamp. */
export const TIME_LEVELS = ["year", "month"] as const;
const TIME_CHARS = [4, 7];

export interface MeasureInfo {
  /** The unit, as a pill and the detail line write it. */
  unit: string;
  /** One file's worth, in the singular. */
  one: string;
  /** What the area is, in a sentence. */
  says: string;
}

export const MEASURE_INFO: Record<Measure, MeasureInfo> = {
  files: { unit: "files", one: "file", says: "each file counts 1" },
  tokens: { unit: "tokens", one: "token", says: "estimated tokens of the cloned text; a file not cloned has none, so no area" },
  bytes: { unit: "bytes", one: "byte", says: "the archive record's length, where the listing gives one; a file without one has no area" },
  depth: { unit: "path levels", one: "path level", says: "levels below the site's root in the file's URL path; the home page has 0, so no area" },
  age: { unit: "years", one: "year", says: "years from 1 January 2000 to the file's newest capture; a file with no capture date has no area" },
};

export interface FacetStep {
  kind: FacetKind;
  depth: number;
}

/** One level of the expanded path: a kind at one resolution (`url:3` is three levels). */
export interface FacetLevel {
  k: FacetKind;
  d: number;
}

/**
 * The path as levels. A hierarchical kind (`url`, `time`) at depth N is N levels, each refining the
 * one before, so a month's tiles sit inside their year's group, as wwwtopdf's `expandBreadcrumb`
 * does. `source` at depth 2 is a different partition, not a refinement, and `text` and `length`
 * are flat: one level each.
 */
export function expandPath(path: readonly FacetStep[], base: Partial<Record<"url" | "time", number>> = {}): FacetLevel[] {
  const out: FacetLevel[] = [];
  for (const s of path) {
    if (s.kind === "url" || s.kind === "time") {
      // Levels every file shares are hoisted (`sharedLevels`): the pill's depth 1 is the first that differs.
      // Time has no level past months yet: files that share their month are drawn as that month.
      const b = Math.min(base[s.kind] ?? 0, s.kind === "time" ? TIME_LEVELS.length - 1 : Infinity);
      for (let d = 1; d <= s.depth; d++) out.push({ k: s.kind, d: b + d });
    } else out.push({ k: s.kind, d: s.depth });
  }
  return out;
}

/**
 * How many leading levels of a hierarchical kind every one of these rows shares: the host hoist
 * generalised. A zoom into "paulgraham/" has every file at URL level 1 = paulgraham/, so drawing
 * level 1 again would be one tile; its URL facet starts at level 2 instead. A zoom into a year at
 * `time:1` starts at months. Levels keep their real depth (`FacetLevel.d`), so `within`, the scope
 * rule and copy mean what they meant.
 */
export function sharedLevels(ds: Dataset, idx: readonly number[], kind: "url" | "time"): number {
  if (idx.length === 0) return 0;
  const max = kind === "url" ? Math.min(ds.urlMax, ds.res ?? Infinity) : Math.min(TIME_LEVELS.length, ds.timeRes ?? Infinity);
  let b = 0;
  for (let d = 1; d <= max; d++) {
    const lv = { k: kind, d };
    const first = valuesOf(ds.rows[idx[0]], lv, ds.hoist)[0];
    if (!idx.every((i) => valuesOf(ds.rows[i], lv, ds.hoist)[0] === first)) break;
    b = d;
  }
  return b;
}

// ---------- values ----------

/** The share of a domain's files one host must hold to be hoisted: its paths become the first URL level. */
export const HOIST_SHARE = 0.9;

/**
 * A path's levels: "/a/b/x.html?q" is ["a/", "b/", "x.html?q"]; "/a/b/" is ["a/", "b/"]; a
 * directory's query is a level of its own ("/a/?q" is ["a/", "?q"]); "/" is [].
 */
export function urlParts(p: string): string[] {
  const q = p.indexOf("?");
  const path = q < 0 ? p : p.slice(0, q);
  const query = q < 0 ? "" : p.slice(q);
  const parts: string[] = [];
  let i = 1;
  while (i < path.length) {
    const j = path.indexOf("/", i);
    if (j < 0) {
      parts.push(path.slice(i));
      break;
    }
    parts.push(path.slice(i, j + 1));
    i = j + 1;
  }
  if (query) {
    if (parts.length && !parts[parts.length - 1].endsWith("/")) parts[parts.length - 1] += query;
    else parts.push(query);
  }
  return parts;
}

/** Levels below the site's root: "/" is 0, "/a/b/x.html" 3. A query is not a level. */
export function pathDepth(p: string): number {
  return urlParts(p).filter((x) => !x.startsWith("?")).length;
}

/**
 * The `url` value of a row at level d: its host and the path to that level, as one string
 * ("paulgraham.com/essays/"). Level 1 is the host, unless the row's host is hoisted: then level 1
 * is the first path level. A file shallower than d keeps its whole path, so its value stops
 * changing: it is a leaf of the levels above.
 */
export function urlValue(r: Pick<FacetRow, "h" | "p">, d: number, hoist: string | null): string {
  const parts = urlParts(r.p);
  const j = r.h === hoist ? d : d - 1;
  const prefix = j >= parts.length ? r.p : `/${parts.slice(0, j).join("")}`;
  return r.h + prefix;
}

/** The host and the path of a `url` value. */
export function splitUrlValue(v: string): { host: string; path: string } {
  const i = v.indexOf("/");
  return i < 0 ? { host: v, path: "/" } : { host: v.slice(0, i), path: v.slice(i) };
}

/** The newest capture: the newer of the archives' month and the clone's. */
export function newestMonth(r: Pick<FacetRow, "m" | "cm">): string | null {
  const a = r.m ?? "";
  const b = r.cm ?? "";
  return (a > b ? a : b) || null;
}

/** Reading-length bands for cloned files, by words; the uncloned have no length (as `domainMap.ts` `BANDS`). */
export const LENGTH_BANDS = [
  { key: "under-500", label: "under 500 words", below: 500 },
  { key: "500-1500", label: "500 to 1,500 words", below: 1_500 },
  { key: "1500-5000", label: "1,500 to 5,000 words", below: 5_000 },
  { key: "over-5000", label: "over 5,000 words", below: Infinity },
] as const;
export const NOT_CLONED = "none";
/**
 * A file that cannot hold text the corpus keeps (every type but HTML, plain text and PDF): neither
 * cloned nor waiting to be, so the cloned share is of what can be cloned.
 */
export const NOT_TEXT = "nottext";
/** The MIME facet's depth-2 value for a file whose class is a guess from its address. */
export const GUESSED = "guessed";
export const UNKNOWN = "unknown";
export const NOT_LISTED = "unlisted";

/** A row's class: from its type, "unknown" when the archive said it does not know, else guessed from its URL. */
function classOf(r: FacetRow): { cls: ContentClass; guessed: boolean } {
  if (r.g) return { cls: r.g.cl, guessed: r.mg === 1 };
  if (r.mt === UNKNOWN) return { cls: "unknown", guessed: false };
  return contentClass(r.mt ?? null, r.u);
}

/**
 * Whether a row can hold text the corpus keeps. A row from an aggregate before "m4" has no \`mt\`: the
 * listing was HTML pages then, so it can.
 */
function textable(r: FacetRow): boolean {
  if (r.g) return r.g.tx === 1;
  if (r.mt === undefined) return true;
  if (r.mt === UNKNOWN) return false;
  return canHoldText(r.mt, r.u);
}

const SOURCE_FLAGS = ["cc", "wb", "sm"] as const;
type SourceFlag = (typeof SOURCE_FLAGS)[number];
const SOURCE_WORD: Record<SourceFlag, string> = { cc: "Common Crawl", wb: "Wayback Machine", sm: "sitemap" };

function flagsOf(r: FacetRow): SourceFlag[] {
  return SOURCE_FLAGS.filter((f) => r[f] === 1);
}

/**
 * A row's values at one level. One value for every kind but `source` at depth 1, where a file
 * listed by two sources is in both groups (wwwtopdf `groupBySource`): the groups then sum to more
 * than the files, and the response says so (`overlap`). A cloned file no source lists is "unlisted".
 */
export function valuesOf(r: FacetRow, lv: FacetLevel, hoist: string | null): string[] {
  switch (lv.k) {
    case "url":
      return [urlValue(r, lv.d, hoist)];
    case "time": {
      const t = newestMonth(r);
      return [t ? t.slice(0, TIME_CHARS[Math.min(lv.d, TIME_CHARS.length) - 1]) : UNKNOWN];
    }
    case "source": {
      const f = flagsOf(r);
      if (f.length === 0) return [NOT_LISTED];
      return lv.d <= 1 ? f : [f.join("+")];
    }
    case "text":
      if (r.w === null) return [textable(r) ? NOT_CLONED : NOT_TEXT];
      return lv.d <= 1 ? ["cloned"] : [r.ts ?? UNKNOWN];
    case "length":
      if (r.w === null) return [textable(r) ? NOT_CLONED : NOT_TEXT];
      return [LENGTH_BANDS.find((b) => r.w! < b.below)!.key];
    case "mime": {
      const { cls } = classOf(r);
      if (lv.d <= 1) return [cls];
      return [r.mt && r.mt !== UNKNOWN ? r.mt : r.mt === UNKNOWN ? UNKNOWN : `${GUESSED}:${cls}`];
    }
    default:
      // words: modelled, not available (`facetAvailability`).
      return [UNKNOWN];
  }
}

/**
 * A value in words, for a tile, its name and the detail line. `hoist` is the response's hoisted
 * host: a `url` value on another host at level 1 is that host.
 */
export function valueLabel(lv: FacetLevel, v: string, hoist: string | null, under?: string | null): string {
  switch (lv.k) {
    case "url": {
      // Inside a hoisted URL level (`FacetAnswer.start.url`), a tile says only the rest of its path.
      if (under && v.startsWith(under) && v.length > under.length) return v.slice(under.length);
      const { host, path } = splitUrlValue(v);
      const inner = path === "/" ? "/" : path.slice(1);
      if (host === hoist) return inner;
      return path === "/" ? host : `${host}/${path.slice(1)}`;
    }
    case "time":
      return v === UNKNOWN ? "no capture date" : v;
    case "source":
      if (v === NOT_LISTED) return "not listed (cloned only)";
      if (lv.d <= 1) return SOURCE_WORD[v as SourceFlag] ?? v;
      return v.split("+").length === 1 ? `${SOURCE_WORD[v as SourceFlag] ?? v} only` : v.split("+").map((f) => SOURCE_WORD[f as SourceFlag] ?? f).join(" + ");
    case "text":
      if (v === NOT_TEXT) return "not text";
      if (v === NOT_CLONED) return "not cloned";
      if (v === "cloned") return "cloned";
      return v === "cc" ? "cloned from Common Crawl" : v === "wb" ? "cloned from the Wayback Machine" : "cloned, source not recorded";
    case "length":
      return v === NOT_TEXT ? "not text: no length" : v === NOT_CLONED ? "not cloned: no length" : LENGTH_BANDS.find((b) => b.key === v)?.label ?? v;
    case "mime":
      if (lv.d <= 1) return CLASS_LABEL[v as ContentClass] ?? v;
      if (v === UNKNOWN) return "type not known to the archive";
      if (v.startsWith(`${GUESSED}:`)) return `no type given: ${CLASS_LABEL[v.slice(GUESSED.length + 1) as ContentClass] ?? "unknown"} by its address (a guess)`;
      return v;
    default:
      return v;
  }
}

/** A row's measure: null when it has none (no area), as `MEASURE_INFO` says. */
export function measureOf(r: FacetRow, m: Measure): number | null {
  switch (m) {
    case "files":
      return 1;
    case "tokens":
      return r.w === null ? null : typeof r.k === "number" ? r.k : null;
    case "bytes":
      return typeof r.bl === "number" && r.bl >= 0 ? r.bl : null;
    case "depth":
      return pathDepth(r.p);
    case "age": {
      const t = newestMonth(r);
      if (!t) return null;
      const y = Number(t.slice(0, 4));
      const mo = Number(t.slice(5, 7)) || 1;
      // The middle of the month, from 1 January 2000; before 2000 is 0.
      return Math.max(0, y - 2000 + (mo - 0.5) / 12);
    }
  }
}

// ---------- the request ----------

export interface WithinValue {
  k: FacetKind;
  d: number;
  v: string;
}
/** The "N more" of a group: the children at that level that are none of the kept ones. */
export interface WithinNot {
  k: FacetKind;
  d: number;
  not: string[];
}
export type WithinStep = WithinValue | WithinNot;
/** A tile, as the steps from the root to it (AND). */
export type WithinPath = WithinStep[];
/** A selection: any of these tiles (OR). */
export type WithinLayer = WithinPath[];

export interface FacetRequest {
  domain: string;
  path: FacetStep[];
  measure: Measure;
  /**
   * Layers, each a list (OR) of tile paths (AND along a path); the layers are ANDed. One layer per
   * zoom in the trail, so a zoom inside a zoom never multiplies paths out. Absent: every file.
   */
  within?: WithinLayer[];
  /** "tree" (the default) or "urls": the URLs inside `within`, up to `limit`. */
  mode?: "tree" | "urls";
  limit?: number;
}

export const WITHIN_MAX_LAYERS = 12;
export const WITHIN_MAX_PATHS = 50;
export const WITHIN_MAX_STEPS = 40;
export const WITHIN_MAX_VALUES = 10_000;
export const WITHIN_MAX_CHARS = 600;
export const URLS_MAX = 5_000;
export const PATH_MAX = 6;

const isKind = (x: unknown): x is FacetKind => typeof x === "string" && (FACET_KINDS as readonly string[]).includes(x);
const isDepth = (x: unknown, max: number): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1 && x <= max;
const isValue = (x: unknown): x is string => typeof x === "string" && x.length <= WITHIN_MAX_CHARS && !/[\u0000-\u001f]/u.test(x);

/** A facet path the query accepts, or the sentence saying why not. One pill per kind; at most `PATH_MAX`. */
export function parseFacetPath(raw: unknown): FacetStep[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "a facet path is a list of {kind, depth}";
  if (raw.length > PATH_MAX) return `a facet path has at most ${PATH_MAX} facets`;
  const out: FacetStep[] = [];
  for (const s of raw) {
    const kind = (s as { kind?: unknown })?.kind;
    const depth = (s as { depth?: unknown })?.depth;
    if (!isKind(kind)) return `a facet is one of ${FACET_KINDS.join(", ")}`;
    if (NOT_YET.includes(kind)) return `${kind} is not available yet: ${KIND_SAYS[kind]}`;
    if (!isDepth(depth, KIND_MAX[kind])) return `${kind}'s resolution is a whole number from 1 to ${KIND_MAX[kind]}`;
    if (out.some((x) => x.kind === kind)) return `${kind} is in the facet path twice`;
    out.push({ kind, depth });
  }
  return out;
}

export function parseMeasure(raw: unknown): Measure | string {
  if (raw === undefined || raw === null) return "files";
  return typeof raw === "string" && (MEASURES as readonly string[]).includes(raw) ? (raw as Measure) : `a measure is one of ${MEASURES.join(", ")}`;
}

/**
 * `within`, strictly: every kind and depth known, every value a short string with no control
 * characters, and the sizes bounded. A refusal is a sentence; nothing malformed is ever read as
 * "every file", which would widen what a zoom or a copy covers without saying so.
 */
export function parseWithin(raw: unknown): WithinLayer[] | string {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return "within is a list of layers";
  if (raw.length > WITHIN_MAX_LAYERS) return `within holds at most ${WITHIN_MAX_LAYERS} layers`;
  let values = 0;
  const out: WithinLayer[] = [];
  for (const layer of raw) {
    if (!Array.isArray(layer) || layer.length === 0) return "each layer of within is a non-empty list of tile paths";
    if (layer.length > WITHIN_MAX_PATHS) return `a layer of within holds at most ${WITHIN_MAX_PATHS} tiles`;
    const paths: WithinLayer = [];
    for (const path of layer) {
      if (!Array.isArray(path)) return "a tile path is a list of steps";
      if (path.length > WITHIN_MAX_STEPS) return `a tile path has at most ${WITHIN_MAX_STEPS} steps`;
      const steps: WithinPath = [];
      for (const s of path) {
        if (!s || typeof s !== "object" || Array.isArray(s)) return "a step is {k, d, v} or {k, d, not}";
        const { k, d, v, not } = s as { k?: unknown; d?: unknown; v?: unknown; not?: unknown };
        if (!isKind(k)) return `a step's kind is one of ${FACET_KINDS.join(", ")}`;
        if (!isDepth(d, KIND_MAX[k])) return `a ${k} step's depth is a whole number from 1 to ${KIND_MAX[k]}`;
        if (v !== undefined && not === undefined) {
          if (!isValue(v)) return `a step's value is a string of at most ${WITHIN_MAX_CHARS} characters with no control characters`;
          values++;
          steps.push({ k, d, v });
        } else if (not !== undefined && v === undefined) {
          if (!Array.isArray(not) || !not.every(isValue)) return "a step's \"not\" is a list of values";
          values += not.length;
          steps.push({ k, d, not: [...not] });
        } else return "a step has a value (v) or a list to exclude (not), not both and not neither";
        if (values > WITHIN_MAX_VALUES) return `within holds at most ${WITHIN_MAX_VALUES} values`;
      }
      paths.push(steps);
    }
    out.push(paths);
  }
  return out;
}

function stepMatches(r: FacetRow, s: WithinStep, hoist: string | null): boolean {
  const vals = valuesOf(r, { k: s.k, d: s.d }, hoist);
  if ("v" in s) return vals.includes(s.v);
  return vals.some((x) => !s.not.includes(x));
}

/** Whether a row is inside `within`: in every layer, on some path, every step. */
export function inWithin(r: FacetRow, within: readonly WithinLayer[], hoist: string | null): boolean {
  return within.every((layer) => layer.some((path) => path.every((s) => stepMatches(r, s, hoist))));
}

// ---------- the answer ----------

/**
 * A group of files, as the response carries it. Short keys: a few thousand of these is the answer.
 * `v` is the value at level `l` of the response's `levels` (labels are `valueLabel`'s). Counts are
 * of files (whatever the measure); `x` is the measure's sum, the tile's area. A count that is 0 is
 * left out of the answer (`count` reads it back), which keeps a 3,000-tile answer near 400 KB.
 */
export interface FacetNode {
  v: string;
  /** The index into `levels` of the facet these siblings were grouped by; -1 at the root. */
  l: number;
  /** Files; of them, listed by any source, cloned, in Common Crawl, in the Wayback Machine, in the sitemap; changed since cloned. */
  f: number;
  a?: number;
  /** Of the listed files, those that can hold text (HTML, plain text, PDF): the cloned share's denominator. */
  t?: number;
  c?: number;
  cc?: number;
  wb?: number;
  sm?: number;
  st?: number;
  /** The measure's sum: the area. */
  x: number;
  /** Words of the cloned text, for the detail line's reading time. */
  w?: number;
  /** One file: its URL. */
  u?: string;
  /** 1 when the tile's files are exactly the files under its path prefix on every host: it can be a scope. */
  e?: 1;
  /** The "N more" tile: how many sibling groups it folds; `v` is "". */
  o?: number;
  k?: FacetNode[];
}

export type CountKey = "a" | "t" | "c" | "cc" | "wb" | "sm" | "st" | "w";
/** A node's count, 0 when the answer left it out. */
export const count = (n: FacetNode, key: CountKey): number => n[key] ?? 0;

const COUNT_KEYS: readonly CountKey[] = ["a", "t", "c", "cc", "wb", "sm", "st", "w"];
/** Leave out the counts that are 0, everywhere in the tree. */
function compact(n: FacetNode): FacetNode {
  // `t` stays at 0 where files are listed: a group of listed images has none that can hold text, and
  // an answer without `t` at all is one from before 2026-11-25 (the page then counts against `a`).
  for (const key of COUNT_KEYS) if (n[key] === 0 && !(key === "t" && (n.a ?? 0) > 0)) delete n[key];
  n.k?.forEach(compact);
  return n;
}

export interface FacetTotals {
  files: number;
  listed: number;
  cloned: number;
  inCc: number;
  inWayback: number;
  inSitemap: number;
  stale: number;
  /** Exclusive among the sources: only Common Crawl, only Wayback, both, sitemap only, cloned but not listed. */
  bySource: { cc: number; wayback: number; both: number; sitemapOnly: number; unlisted: number };
  /** The measure's sum over the files, and how many files have a value (the rest have no area). */
  value: number;
  withValue: number;
}

export interface FacetAvailability {
  available: boolean;
  /** The most resolution this kind has in this data. */
  max: number;
  /** Why it is not available, or what its resolution is limited by. */
  note?: string;
}

export interface MeasureAvailability {
  available: boolean;
  /** Files with a value under this measure, of all the domain's files. */
  withValue: number;
  note?: string;
}

export interface FacetAnswer {
  path: FacetStep[];
  measure: Measure;
  unit: string;
  levels: FacetLevel[];
  root: FacetNode;
  totals: FacetTotals;
  /** The domain's files, before `within`. */
  domainFiles: number;
  facets: Record<FacetKind, FacetAvailability>;
  measures: Record<Measure, MeasureAvailability>;
  hosts: { count: number; hoisted: string | null; others: number };
  /**
   * Where the hierarchical facets start: the levels every file here shares, hoisted, and their
   * value ("paulgraham.com/paulgraham/", "2006"); null when nothing is hoisted (or the kind is not
   * in the path).
   */
  start: { url: { levels: number; value: string } | null; time: { levels: number; value: string } | null };
  /** A file listed by two sources is in both of their groups (`source` at depth 1), so groups sum to more than the files. */
  overlap: boolean;
  /** Tiles in the answer (leaves, "N more" included), the budget, and what was folded. */
  tiles: number;
  budget: number;
  folded: { groups: number; tiles: number };
  /** Groups with no area under the measure, left out, and their files. */
  empty: { groups: number; files: number };
}

/** At most this many tiles in one answer: a few hundred KB of JSON, and an SVG a tablet can draw. */
export const TILE_BUDGET = 3_000;

// ---------- the dataset ----------

/** Rows prepared once for many queries: the hoisted host, the depth of the URL facet, and every path sorted (for exact scopes). */
export interface Dataset {
  rows: FacetRow[];
  hoist: string | null;
  hosts: [string, number][];
  urlMax: number;
  /** Every row's path, sorted: a prefix's files on every host are one binary search. */
  paths: string[];
  /** The files the rows stand for: the rows themselves, or a cube's `n` summed. */
  files: number;
  /** Cube rows: the files (cumulative) up to each of `paths`, and the deepest URL and time levels they answer exactly. */
  cum?: Float64Array;
  res?: number;
  timeRes?: number;
  /** Filled on first use: they read every row. */
  facets?: Record<FacetKind, FacetAvailability>;
  measures?: Record<Measure, MeasureAvailability>;
}

/**
 * `cut`: the rows are a cube's (`cubeRows` at that cut), each standing for its `g.n` files. Absent:
 * each row is one file.
 */
export function prepare(rows: FacetRow[], cut?: CubeCut): Dataset {
  const count = new Map<string, number>();
  let files = 0;
  for (const r of rows) {
    const n = r.g ? r.g.n : 1;
    count.set(r.h, (count.get(r.h) ?? 0) + n);
    files += n;
  }
  const hosts = [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const hoist = hosts.length > 0 && hosts[0][1] >= HOIST_SHARE * files ? hosts[0][0] : null;
  let urlMax = 1;
  for (const r of rows) {
    const n = (r.g ? r.g.dl : urlParts(r.p).length) + (r.h === hoist ? 0 : 1);
    if (n > urlMax) urlMax = n;
  }
  if (cut === undefined) {
    const paths = rows.map((r) => r.p).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return { rows, hoist, hosts, urlMax: Math.min(urlMax, KIND_MAX.url), paths, files };
  }
  // A cube row's path is its key's; to the cube's resolution its prefixes are every one of its files'.
  const order = rows.map((r, i) => [r.p, r.g ? r.g.n : 1, i] as const).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[2] - b[2]));
  const cum = new Float64Array(order.length + 1);
  order.forEach((o, i) => (cum[i + 1] = cum[i] + o[1]));
  // The hoisted host's level 1 is its first path level; another host's is the host itself.
  const res = hoist ? cut.path : cut.path + 1;
  return { rows, hoist, hosts, urlMax: Math.min(urlMax, KIND_MAX.url), paths: order.map((o) => o[0]), files, cum, res, timeRes: cut.time };
}

/**
 * The files a drill-down read (PLAN, "Step 4b"), as a dataset that answers as the whole domain's
 * would: `rows` hold every file inside the question's `within` (and may hold more), `paths` every
 * file's path, on any host, under the prefixes the read covered (so a tile's exact mark counts the
 * same files the row engine's would), and the domain-wide facts — the hoist, the hosts, the URL
 * facet's depth, the file count, what each facet and measure has — come from the domain's cube.
 */
export function drillDataset(rows: FacetRow[], paths: string[], domain: Dataset): Dataset {
  return {
    rows,
    hoist: domain.hoist,
    hosts: domain.hosts,
    urlMax: domain.urlMax,
    paths: [...paths].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    files: domain.files,
    facets: (domain.facets ??= facetAvailability(domain)),
    measures: (domain.measures ??= measureAvailability(domain)),
  };
}

/** A question a cube cannot answer exactly: it needs the files (PLAN, "Step 4a"). */
export class NeedsFiles extends Error {}

function lowerBound(a: readonly string[], x: string): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (a[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** How many of the domain's files, on any host, have a path that begins with `prefix`. */
export function filesUnderPrefix(ds: Dataset, prefix: string): number {
  const hi = lowerBound(ds.paths, `${prefix}￿`);
  const lo = lowerBound(ds.paths, prefix);
  return ds.cum ? ds.cum[hi] - ds.cum[lo] : hi - lo;
}

/** A prefix the scope parser takes as written (scope.ts): no whitespace or control characters, at most 500 characters. */
const scopeable = (p: string) => p.startsWith("/") && p.length <= 500 && !/[\s\u0000-\u001f]/u.test(p);

export function facetAvailability(ds: Dataset): Record<FacetKind, FacetAvailability> {
  const anyCloned = ds.rows.some((r) => r.w !== null);
  const anySource = ds.rows.some((r) => r.ts === "cc" || r.ts === "wb");
  return {
    url: { available: ds.rows.length > 0, max: ds.urlMax, note: ds.hoist ? `level 1 is ${ds.hoist}'s first path level; other hosts are one tile each` : undefined },
    time: { available: ds.rows.length > 0, max: 2, note: "the map holds capture months; days come when the listing's full timestamps do" },
    source: { available: ds.rows.length > 0, max: 2 },
    text: { available: anyCloned, max: anySource ? 2 : 1, note: anyCloned ? (anySource ? undefined : "this corpus did not record which archive supplied the text") : "nothing is cloned" },
    length: { available: anyCloned, max: 1, note: anyCloned ? undefined : "nothing is cloned" },
    mime: { available: ds.rows.length > 0, max: 2 },
    words: { available: false, max: KIND_MAX.words, note: "URL words are not extracted yet" },
  };
}

export function measureAvailability(ds: Dataset): Record<Measure, MeasureAvailability> {
  const out = {} as Record<Measure, MeasureAvailability>;
  for (const m of MEASURES) {
    let n = 0;
    for (const r of ds.rows) {
      if (r.g) {
        n += m === "files" ? r.g.n : r.g.xv[m];
        continue;
      }
      const x = measureOf(r, m);
      if (x !== null && x > 0) n++;
    }
    out[m] = {
      available: n > 0,
      withValue: n,
      note: n > 0 ? undefined : m === "tokens" ? "nothing is cloned" : m === "bytes" ? "this listing gives no record lengths (listings from 2026-11-24 do)" : "no file has a value",
    };
  }
  return out;
}

// ---------- grouping ----------

interface Acc {
  f: number;
  a: number;
  /** Listed files that can hold text: what "cloned" is a share of. */
  t: number;
  c: number;
  cc: number;
  wb: number;
  sm: number;
  st: number;
  x: number;
  w: number;
}
const acc0 = (): Acc => ({ f: 0, a: 0, t: 0, c: 0, cc: 0, wb: 0, sm: 0, st: 0, x: 0, w: 0 });
const isStale = (r: FacetRow) => r.cm !== null && r.sl !== null && r.sl > r.cm;
function addRow(g: Acc, r: FacetRow, x: number) {
  if (r.g) {
    addAcc(g, { ...r.g, f: r.g.n, x });
    return;
  }
  g.f++;
  g.a += r.a;
  g.t += r.a === 1 && (r.w !== null || textable(r)) ? 1 : 0;
  g.c += r.w !== null ? 1 : 0;
  g.cc += r.cc;
  g.wb += r.wb;
  g.sm += r.sm;
  g.st += isStale(r) ? 1 : 0;
  g.x += x;
  g.w += r.w ?? 0;
}
function addAcc(g: Acc, h: Acc) {
  g.f += h.f;
  g.a += h.a;
  g.t += h.t;
  g.c += h.c;
  g.cc += h.cc;
  g.wb += h.wb;
  g.sm += h.sm;
  g.st += h.st;
  g.x += h.x;
  g.w += h.w;
}

/** Largest first by the measure; then more files; then the value, so the same input is always the same answer. */
const byArea = (a: FacetNode, b: FacetNode) => b.x - a.x || b.f - a.f || (a.v < b.v ? -1 : a.v > b.v ? 1 : 0);

/**
 * The whole tree for `levels` over the rows at `idx`. A `url` level that would put every file of a
 * group into one child with the group's own value (files shallower than the level) is skipped for
 * that group, so a page's tile is not wrapped in copies of itself; the next facet still applies.
 */
function group(ds: Dataset, xs: Float64Array, idx: number[], levels: FacetLevel[], l: number, v: string, empty: { groups: number; files: number }): FacetNode {
  const g = acc0();
  for (const i of idx) addRow(g, ds.rows[i], xs[i]);
  const node: FacetNode = { v, l: l - 1, ...g };
  // A group with no area is left out by its parent, so what is inside it is never built or counted.
  if (!(g.x > 0)) return node;
  let at = l;
  let buckets: Map<string, number[]> | null = null;
  while (at < levels.length) {
    buckets = new Map();
    for (const i of idx) {
      for (const val of valuesOf(ds.rows[i], levels[at], ds.hoist)) {
        const b = buckets.get(val);
        if (b) b.push(i);
        else buckets.set(val, [i]);
      }
    }
    const lv = levels[at];
    if (lv.k === "url" && buckets.size === 1 && buckets.has(v) && at > 0 && levels[at - 1].k === "url") {
      at++;
      buckets = null;
      continue;
    }
    break;
  }
  if (!buckets || at >= levels.length) {
    if (g.f === 1) node.u = ds.rows[idx[0]].u;
    return node;
  }
  const kids: FacetNode[] = [];
  for (const [val, rows] of buckets) {
    const child = group(ds, xs, rows, levels, at + 1, val, empty);
    child.l = at;
    if (child.x > 0) kids.push(child);
    else {
      empty.groups++;
      empty.files += child.f;
    }
  }
  kids.sort(byArea);
  node.k = kids;
  return node;
}

/** Mark the tiles whose files are exactly a path prefix's on every host: the URL facet first, the tile at a URL level. */
function markExact(ds: Dataset, node: FacetNode, levels: FacetLevel[], urlChain: boolean) {
  for (const k of node.k ?? []) {
    const chain = urlChain && levels[k.l]?.k === "url";
    if (chain && !k.o) {
      const { path } = splitUrlValue(k.v);
      if (scopeable(path) && filesUnderPrefix(ds, path) === k.f) k.e = 1;
    }
    markExact(ds, k, levels, chain);
  }
}

/**
 * Fold to the budget, largest tiles first: the `keep` largest leaves (by area) stay with their
 * ancestors; in every group, the children holding none of them fold into one "N more" tile. Returns
 * the folded tree's tile count.
 */
function fold(root: FacetNode, keep: number): { root: FacetNode; tiles: number; groups: number; foldTiles: number } {
  const leaves: FacetNode[] = [];
  const walk = (n: FacetNode) => {
    if (!n.k || n.k.length === 0) leaves.push(n);
    else n.k.forEach(walk);
  };
  walk(root);
  const kept = new Set(leaves.sort(byArea).slice(0, keep));
  let tiles = 0;
  let groups = 0;
  let foldTiles = 0;
  const copy = (n: FacetNode): FacetNode | null => {
    if (!n.k || n.k.length === 0) {
      if (!kept.has(n)) return null;
      tiles++;
      return n;
    }
    const out: FacetNode[] = [];
    const rest = acc0();
    let restN = 0;
    for (const k of n.k) {
      const c = copy(k);
      if (c) out.push(c);
      else {
        // Folding runs before `compact`, so every count is still there.
        addAcc(rest, k as FacetNode & Acc);
        restN++;
      }
    }
    if (out.length === 0 && n !== root) return null;
    if (restN > 0) {
      out.push({ v: "", l: n.k[0].l, ...rest, o: restN });
      tiles++;
      groups += restN;
      foldTiles++;
    }
    return { ...n, k: out };
  };
  const folded = copy(root)!;
  return { root: folded, tiles, groups, foldTiles };
}

function countLeaves(n: FacetNode): number {
  return !n.k || n.k.length === 0 ? 1 : n.k.reduce((s, k) => s + countLeaves(k), 0);
}

function totalsOf(ds: Dataset, idx: number[], xs: Float64Array, xv: Float64Array): FacetTotals {
  const t: FacetTotals = {
    files: 0, listed: 0, cloned: 0, inCc: 0, inWayback: 0, inSitemap: 0, stale: 0,
    bySource: { cc: 0, wayback: 0, both: 0, sitemapOnly: 0, unlisted: 0 },
    value: 0, withValue: 0,
  };
  for (const i of idx) {
    const r = ds.rows[i];
    if (r.g) {
      // A cube row's files share their sources (a key), so the exclusive split is the row's, n times.
      const n = r.g.n;
      t.files += n;
      t.listed += r.g.a;
      t.cloned += r.g.c;
      t.inCc += r.g.cc;
      t.inWayback += r.g.wb;
      t.inSitemap += r.g.sm;
      t.stale += r.g.st;
      if (!r.a) t.bySource.unlisted += n;
      else if (r.cc && r.wb) t.bySource.both += n;
      else if (r.cc) t.bySource.cc += n;
      else if (r.wb) t.bySource.wayback += n;
      else t.bySource.sitemapOnly += n;
      t.value += xs[i];
      t.withValue += xv[i];
      continue;
    }
    t.files++;
    t.listed += r.a;
    t.cloned += r.w !== null ? 1 : 0;
    t.inCc += r.cc;
    t.inWayback += r.wb;
    t.inSitemap += r.sm;
    t.stale += isStale(r) ? 1 : 0;
    if (!r.a) t.bySource.unlisted++;
    else if (r.cc && r.wb) t.bySource.both++;
    else if (r.cc) t.bySource.cc++;
    else if (r.wb) t.bySource.wayback++;
    else t.bySource.sitemapOnly++;
    t.value += xs[i];
    if (xs[i] > 0) t.withValue++;
  }
  return t;
}

/** The facet path's tree over the dataset, inside `within`, folded to `budget` tiles. */
export function facetTree(ds: Dataset, path: FacetStep[], measure: Measure, within: readonly WithinLayer[] = [], budget = TILE_BUDGET): FacetAnswer {
  const measures = (ds.measures ??= measureAvailability(ds));
  const xs = new Float64Array(ds.rows.length);
  // Files with a value, for a cube row (a row's is 1 when its x is above 0).
  const xv = new Float64Array(ds.rows.length);
  if (ds.res !== undefined) beyondCube(ds, within);
  const idx: number[] = [];
  for (let i = 0; i < ds.rows.length; i++) {
    const r = ds.rows[i];
    if (within.length && !inWithin(r, within, ds.hoist)) continue;
    if (r.g) {
      xs[i] = measure === "files" ? r.g.n : r.g.x[measure];
      xv[i] = measure === "files" ? r.g.n : r.g.xv[measure];
    } else {
      const x = measureOf(r, measure);
      xs[i] = x !== null && x > 0 ? x : 0;
      xv[i] = xs[i] > 0 ? 1 : 0;
    }
    idx.push(i);
  }
  // The levels every file here shares are hoisted, for the kinds in the path.
  const inPath = (k: FacetKind) => path.some((s) => s.kind === k);
  const base = { url: inPath("url") ? sharedLevels(ds, idx, "url") : 0, time: inPath("time") ? sharedLevels(ds, idx, "time") : 0 };
  const all = (ds.facets ??= facetAvailability(ds));
  const facets: Record<FacetKind, FacetAvailability> = {
    ...all,
    url: { ...all.url, max: Math.max(1, all.url.max - base.url) },
    time: base.time >= TIME_LEVELS.length ? { ...all.time, max: 1, note: "every file here has the same capture month; days come when the listing's full timestamps do" } : { ...all.time, max: all.time.max - base.time },
  };
  // The URL facet's resolution is the data's: deeper than the deepest file draws nothing more.
  const clamped = path.map((s) => ({ kind: s.kind, depth: Math.min(s.depth, Math.max(1, facets[s.kind].max)) }));
  const levels = expandPath(clamped, base);
  if (ds.res !== undefined) {
    const past = levels.find((lv) => (lv.k === "url" && lv.d > ds.res!) || (lv.k === "time" && lv.d > (ds.timeRes ?? Infinity)));
    if (past) throw new NeedsFiles(`${past.k} level ${past.d} is past the cube's ${past.k === "url" ? ds.res : ds.timeRes}`);
  }
  const startOf = (k: "url" | "time") => (base[k] > 0 ? { levels: base[k], value: valuesOf(ds.rows[idx[0]], { k, d: base[k] }, ds.hoist)[0] } : null);
  const empty = { groups: 0, files: 0 };
  let root = group(ds, xs, idx, levels, 0, "", empty);
  root.l = -1;
  // The root is every file inside `within`: with no `within` it is the whole domain, a scope of "/".
  if (!within.length) root.e = 1;
  markExact(ds, root, levels, true);
  let tiles = countLeaves(root);
  let folded = { groups: 0, tiles: 0 };
  if (tiles > budget) {
    let keep = budget;
    let f = fold(root, keep);
    while (f.tiles > budget && keep > 1) {
      keep = Math.max(1, keep - (f.tiles - budget));
      f = fold(root, keep);
    }
    root = f.root;
    tiles = f.tiles;
    folded = { groups: f.groups, tiles: f.foldTiles };
  }
  return {
    path: clamped,
    measure,
    unit: MEASURE_INFO[measure].unit,
    levels,
    root: compact(root),
    totals: totalsOf(ds, idx, xs, xv),
    domainFiles: ds.files,
    facets,
    measures,
    hosts: { count: ds.hosts.length, hoisted: ds.hoist, others: ds.hosts.filter(([h]) => h !== ds.hoist).reduce((s, [, n]) => s + n, 0) },
    start: { url: startOf("url"), time: startOf("time") },
    overlap: levels.some((lv) => lv.k === "source" && lv.d === 1),
    tiles,
    budget,
    folded,
    empty,
  };
}

/** The URLs inside `within`, sorted, at most `limit`, and how many there are in all. */
export function facetUrls(ds: Dataset, within: readonly WithinLayer[], limit: number): { urls: string[]; files: number } {
  if (ds.res !== undefined) throw new NeedsFiles("the URLs are in the files, not the cube");
  const all: string[] = [];
  for (const r of ds.rows) if (!within.length || inWithin(r, within, ds.hoist)) all.push(r.u);
  all.sort();
  return { urls: all.slice(0, Math.max(0, limit)), files: all.length };
}

// ---------- the engine ----------

/** What `domainFacets` asks of an engine; `memoryEngine` is the one built. */
export interface FacetEngine {
  query(path: FacetStep[], measure: Measure, within: readonly WithinLayer[], budget?: number): FacetAnswer;
  urls(within: readonly WithinLayer[], limit: number): { urls: string[]; files: number };
}

export function memoryEngine(rows: FacetRow[]): FacetEngine {
  const ds = prepare(rows);
  return {
    query: (path, measure, within, budget) => facetTree(ds, path, measure, within, budget),
    urls: (within, limit) => facetUrls(ds, within, limit),
  };
}

// ---------- the callable's contract (domainFacets and corpusFacets answer the same) ----------

/** How current the answer is, as the map's head line says it. */
export interface FacetsAsOf {
  listedAt: string | null;
  corpusVersion: number | null;
  corpusBuiltAt: string | null;
}

/**
 * The answer in its default mode: the tree, and what it is a picture of. `clone: "not joined"`: the
 * answer is the listing's files alone, with no clone drawn on them (a large listing's map until its
 * cube joins the clone's manifest, PLAN "Step 4b"); its cloned counts are not the corpus's.
 */
export type FacetsResponse = FacetAnswer & { domain: string; asOf: FacetsAsOf; denominator: "listed" | "none"; mode: "tree"; clone?: "not joined" };
/** In mode "urls": the URLs inside `within`, sorted, at most `limit`, and how many there are. */
export interface FacetUrlsResponse {
  domain: string;
  asOf: FacetsAsOf;
  mode: "urls";
  urls: string[];
  files: number;
  limit: number;
}

/** A request, checked. */
export interface FacetQuestion {
  path: FacetStep[];
  measure: Measure;
  within: WithinLayer[];
  mode: "tree" | "urls";
  limit: number;
}

/** The request checked, or the sentence saying why not (both callables refuse alike). */
export function parseFacetRequest(data: unknown): FacetQuestion | { refused: string } {
  const d = (data ?? {}) as { path?: unknown; measure?: unknown; within?: unknown; mode?: unknown; limit?: unknown };
  const path = parseFacetPath(d.path);
  if (typeof path === "string") return { refused: path };
  const measure = parseMeasure(d.measure);
  if (!MEASURES.includes(measure as Measure)) return { refused: measure };
  const within = parseWithin(d.within);
  if (typeof within === "string") return { refused: within };
  const mode = d.mode ?? "tree";
  if (mode !== "tree" && mode !== "urls") return { refused: 'mode is "tree" or "urls"' };
  const limit = d.limit ?? 1000;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0 || limit > URLS_MAX) return { refused: `limit is a whole number from 0 to ${URLS_MAX}` };
  return { path, measure: measure as Measure, within, mode, limit };
}

// ---------- the cube (PLAN, "Step 4a") ----------

/** A `within` step deeper than the cube's URL or time resolution needs the files. */
function beyondCube(ds: Dataset, within: readonly WithinLayer[]) {
  for (const layer of within)
    for (const path of layer)
      for (const s of path) {
        if (s.k === "url" && s.d > ds.res!) throw new NeedsFiles(`a zoom at URL level ${s.d} is past the cube's ${ds.res}`);
        if (s.k === "time" && s.d > (ds.timeRes ?? Infinity)) throw new NeedsFiles(`a zoom at time level ${s.d} is past the cube's ${ds.timeRes}`);
      }
}

/**
 * Where a cube is cut: how many levels of each file's path it keeps (0: none, the host only), and
 * its time to the year (1) or the month (2).
 */
export interface CubeCut {
  path: number;
  time: 1 | 2;
}

/** A path cut to its first `levels` levels ("/a/b/c.html" at 2 is "/a/b/"); a shallower path is whole; at 0, "/". */
export function cubePath(p: string, levels: number): string {
  const parts = urlParts(p);
  return parts.length <= levels ? p : `/${parts.slice(0, levels).join("")}`;
}

/**
 * The cube's key: everything the engine reads from a file, down to the cut. Files that share it
 * share every value `valuesOf` gives at every kind and depth the cube answers, and whether they can
 * hold text; so one of them stands for all of them. The newest capture (to the year or the month) is
 * a key (time, age); the clone's band and source are (cloned:2, length); text-holding is, through the
 * cloned value (a PDF without a type is told apart from a Word file by its address only).
 */
export function cubeKey(r: FacetRow, cut: CubeCut): string {
  const lv = (k: FacetKind, d: number) => valuesOf(r, { k, d }, null)[0];
  const t = newestMonth(r) ?? "";
  return [r.h, cubePath(r.p, cut.path), cut.time === 1 ? t.slice(0, 4) : t, r.a, r.cc, r.wb, r.sm, lv("text", 2), lv("length", 1), lv("mime", 1), lv("mime", 2)].join("\u0001");
}

const SUMMED: readonly SummedMeasure[] = ["tokens", "bytes", "depth", "age"];

/**
 * A cube built a file at a time: one row a key (`cubeKey`), the first file with that key standing for
 * the rest (its path cut to the key's, its time to the cut's, its URL kept only while it is the only
 * one), with their sums. The corpus streams a listing's files through it (functions-corpus
 * `merge/cube.ts`); `prepare(rows, cut)` answers from what it gives.
 */
export function cubeBuilder(cut: CubeCut): { add(r: FacetRow): void; rows(): FacetRow[]; size(): number } {
  const out = new Map<string, FacetRow & { g: FacetWeight }>();
  return {
    add(r) {
      const key = cubeKey(r, cut);
      let c = out.get(key);
      if (!c) {
        const z = { tokens: 0, bytes: 0, depth: 0, age: 0 };
        const g: FacetWeight = { n: 0, a: 0, t: 0, c: 0, cc: 0, wb: 0, sm: 0, st: 0, w: 0, x: { ...z }, xv: { ...z }, dl: 0, cl: classOf(r).cls, tx: textable(r) ? 1 : 0 };
        const t = newestMonth(r);
        // The time the row says is the key's: a year cube's rows carry a year, no month and no clone month.
        c = { ...r, p: cubePath(r.p, cut.path), m: t && cut.time === 1 ? t.slice(0, 4) : t, cm: null, sl: null, g };
        out.set(key, c);
      } else c.u = "";
      const g = c.g;
      g.n++;
      g.a += r.a;
      g.t += r.a === 1 && (r.w !== null || textable(r)) ? 1 : 0;
      g.c += r.w !== null ? 1 : 0;
      g.cc += r.cc;
      g.wb += r.wb;
      g.sm += r.sm;
      g.st += isStale(r) ? 1 : 0;
      g.w += r.w ?? 0;
      for (const m of SUMMED) {
        const x = measureOf(r, m);
        if (x !== null && x > 0) {
          g.x[m] += x;
          g.xv[m]++;
        }
      }
      g.dl = Math.max(g.dl, urlParts(r.p).length);
    },
    rows: () => [...out.values()],
    size: () => out.size,
  };
}

/** The cube of these files (`cubeBuilder`). */
export function cubeRows(rows: readonly FacetRow[], cut: CubeCut): FacetRow[] {
  const b = cubeBuilder(cut);
  for (const r of rows) b.add(r);
  return b.rows();
}

/** The engine over a cube: the tree from its rows; the URLs, and anything past its resolution, refused (`NeedsFiles`). */
export function cubeEngine(rows: FacetRow[], cut: CubeCut): FacetEngine {
  const ds = prepare(rows, cut);
  return {
    query: (path, measure, within, budget) => facetTree(ds, path, measure, within, budget),
    urls: (within, limit) => facetUrls(ds, within, limit),
  };
}

// ---------- a drill-down past the cube (PLAN, "Step 4b") ----------

/**
 * What a drill-down must read from a listing's files to answer as the row engine would:
 * - `rows`: identity prefixes (host and path, cut before any query) whose files include every file
 *   inside `within`. They are one layer's tiles (any one layer is a superset of the question); the
 *   last layer made of URL tiles only, the reader's deepest zoom. The engine applies `within` exactly.
 * - `paths`: a path prefix whose files, on every host, are read for their paths alone: what a tile's
 *   exact mark counts (`filesUnderPrefix` is across hosts). It is the deepest directory every tile of
 *   that layer is under, so every tile the answer draws extends it.
 * Null when no layer is URL tiles only: then every file is read.
 */
export function drillRead(within: readonly WithinLayer[]): { rows: string[]; paths: string } | null {
  for (let i = within.length - 1; i >= 0; i--) {
    const tiles: { host: string; path: string }[] = [];
    for (const path of within[i]) {
      // The deepest URL value on the tile's path; a tile with none (or only "not" steps) spoils the layer.
      let best: WithinValue | null = null;
      for (const s of path) if (s.k === "url" && "v" in s && (!best || s.d > best.d)) best = s;
      if (!best) break;
      const { host, path: p } = splitUrlValue(best.v);
      tiles.push({ host, path: p.includes("?") ? p.slice(0, p.indexOf("?")) : p });
    }
    if (tiles.length !== within[i].length || tiles.length === 0) continue;
    const dirs = tiles.map((t) => t.path.slice(0, t.path.lastIndexOf("/") + 1));
    let common = dirs[0];
    for (const d of dirs) while (!d.startsWith(common)) common = common.slice(0, common.lastIndexOf("/", common.length - 2) + 1);
    return { rows: [...new Set(tiles.map((t) => `${t.host}${t.path}`))], paths: common || "/" };
  }
  return null;
}

// ---------- the cube as a file ----------

const BAND_FLOOR: Record<string, number> = { "under-500": 0, "500-1500": 500, "1500-5000": 1_500, "over-5000": 5_000 };

/** One cube row as `cube*.parquet` holds it: the key's values and the sums. */
export interface CubeRecord {
  h: string;
  p: string;
  /** The URL while the row is one file, else null. */
  u: string | null;
  /** The newest capture, to the cut ("YYYY" or "YYYY-MM"); null when none. */
  m: string | null;
  /** Sources as bits: 1 Common Crawl, 2 Wayback, 4 sitemap; 0 is a cloned file no source lists. */
  src: number;
  /** The MIME facet's level-2 value: the type, "unknown", or "guessed:{class}". */
  mime: string;
  cl: ContentClass;
  tx: 0 | 1;
  /** The clone: which archive ("cc", "wb", "unknown") and the length band; null when not cloned. */
  ts: string | null;
  band: string | null;
  n: number;
  t: number;
  c: number;
  st: number;
  w: number;
  tokens: number;
  with_tokens: number;
  bytes: number;
  with_bytes: number;
  depth: number;
  with_depth: number;
  age: number;
  with_age: number;
  dl: number;
}

/** The columns of `cube*.parquet`, in order, with DuckDB's types. */
export const CUBE_COLUMNS: readonly (readonly [keyof CubeRecord, string])[] = [
  ["h", "VARCHAR"], ["p", "VARCHAR"], ["u", "VARCHAR"], ["m", "VARCHAR"], ["src", "UTINYINT"],
  ["mime", "VARCHAR"], ["cl", "VARCHAR"], ["tx", "UTINYINT"], ["ts", "VARCHAR"], ["band", "VARCHAR"],
  ["n", "UINTEGER"], ["t", "UINTEGER"], ["c", "UINTEGER"], ["st", "UINTEGER"], ["w", "UBIGINT"],
  ["tokens", "UBIGINT"], ["with_tokens", "UINTEGER"], ["bytes", "UBIGINT"], ["with_bytes", "UINTEGER"],
  ["depth", "UINTEGER"], ["with_depth", "UINTEGER"], ["age", "DOUBLE"], ["with_age", "UINTEGER"], ["dl", "UTINYINT"],
];

/** A cube row as its record. */
export function cubeRecord(r: FacetRow): CubeRecord {
  const g = r.g!;
  return {
    h: r.h, p: r.p, u: r.u || null, m: r.m ?? null, src: r.cc | (r.wb << 1) | (r.sm << 2),
    mime: r.mt === null || r.mt === undefined ? `${GUESSED}:${g.cl}` : r.mt, cl: g.cl, tx: g.tx,
    ts: r.w === null ? null : (r.ts ?? UNKNOWN), band: r.w === null ? null : LENGTH_BANDS.find((b) => r.w! < b.below)!.key,
    n: g.n, t: g.t, c: g.c, st: g.st, w: g.w, tokens: g.x.tokens, with_tokens: g.xv.tokens, bytes: g.x.bytes, with_bytes: g.xv.bytes,
    depth: g.x.depth, with_depth: g.xv.depth, age: g.x.age, with_age: g.xv.age, dl: g.dl,
  };
}

/**
 * A record back to a cube row the engine takes: every value at every kind and depth the cube answers
 * is the key's (a cloned row's words are its band's floor; the real sum is `w`). Numbers may arrive
 * as BigInt (DuckDB) or as numbers.
 */
export function cubeRowOf(x: CubeRecord): FacetRow {
  const num = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
  const n = num(x.n);
  const src = num(x.src);
  const cc = (src & 1 ? 1 : 0) as 0 | 1;
  const wb = (src & 2 ? 1 : 0) as 0 | 1;
  const sm = (src & 4 ? 1 : 0) as 0 | 1;
  const a = (src ? 1 : 0) as 0 | 1;
  const guessed = x.mime.startsWith(`${GUESSED}:`);
  const row: FacetRow = {
    h: x.h, p: x.p, u: x.u ?? "", a, cc, wb, sm, m: x.m ?? null, sl: null, cm: null,
    w: x.band ? BAND_FLOOR[x.band] : null, v: 0, k: null, ts: x.band ? (x.ts === "cc" || x.ts === "wb" ? x.ts : null) : null, bl: null,
    mt: guessed ? null : x.mime,
    g: {
      n, a: a * n, t: num(x.t), c: num(x.c), cc: cc * n, wb: wb * n, sm: sm * n, st: num(x.st), w: num(x.w),
      x: { tokens: num(x.tokens), bytes: num(x.bytes), depth: num(x.depth), age: num(x.age) },
      xv: { tokens: num(x.with_tokens), bytes: num(x.with_bytes), depth: num(x.with_depth), age: num(x.with_age) },
      dl: num(x.dl), cl: x.cl, tx: num(x.tx) ? 1 : 0,
    },
  };
  if (guessed) row.mg = 1;
  return row;
}

// ---------- content classes (moved here so this file still imports nothing; `contentClass.ts` re-exports them) ----------

/**
 * What kind of file a listed URL is, for a map of any domain's files (PLAN, "Step 2a: every file
 * type in the listing"): the first thing the MIME facet groups by, and what decides whether a file
 * can hold text the corpus keeps.
 *
 * **Designed on its merits, after reading wwwtopdf** (the operator, 2026-11-25: wwwtopdf is the
 * starting point, never copied). wwwtopdf has two bucketings, each built for another job:
 * - `inventory/cli.py:330` `top_mime_bucket`: the part of the MIME type before the slash. Too coarse
 *   for a reader: `application/pdf` sits with `application/javascript`, and `text/html` with
 *   `text/plain` and `text/css`.
 * - `binder/kind.py` `Kind` and `_MIME_TO_KIND`: a closed enum that picks an extraction engine (pdf,
 *   html, docx, pptx, xlsx, tabular, text, code, image, audio, …), MIME first with extension as the
 *   fallback, and it raises on anything it does not know.
 * What they learned and is kept: the MIME type first and the address's extension only when there is
 * none; office formats, feeds and site assets can outnumber pages (its plan, on bmoreart.com).
 *
 * Where this differs, and why — the classes answer "what is this file for" for someone, or an agent,
 * reading the map, not "which extractor runs":
 * - **Grouped by use, not by engine.** Word, PowerPoint, PDF, PostScript and EPUB are all
 *   `document`: things a person reads as a whole. Spreadsheets, CSV, JSON, XML and YAML are `data`.
 *   The exact type is one level down (the MIME facet's depth 2), so nothing is lost.
 * - **JSON and XML are data, not text.** wwwtopdf files JSON under TEXT; an API endpoint is not
 *   prose.
 * - **Feeds stand apart** (RSS, Atom): a site's own index of itself, worth seeing as such.
 * - **The site's machinery is one class** (`code`: JavaScript, CSS, WebAssembly, source files), and
 *   fonts another, so a map can set aside what makes the site work from what the site says.
 * - **Unknown is a class**, never an error: the archives give no type, or `unk`, for real files.
 *
 * What can hold text the corpus keeps follows the operator's ruling of 2026-11-24: HTML, plain text
 * and PDF; every other type keeps a pointer to the archive's copy.
 */

export type ContentClass = "page" | "document" | "text" | "data" | "feed" | "image" | "audio" | "video" | "code" | "font" | "archive" | "binary" | "unknown";

export const CONTENT_CLASSES: readonly ContentClass[] = ["page", "document", "text", "data", "feed", "image", "audio", "video", "code", "font", "archive", "binary", "unknown"];

export const CLASS_LABEL: Record<ContentClass, string> = {
  page: "web pages",
  document: "documents",
  text: "plain text",
  data: "data",
  feed: "feeds",
  image: "images",
  audio: "audio",
  video: "video",
  code: "site code and styles",
  font: "fonts",
  archive: "archives",
  binary: "other binary files",
  unknown: "unknown type",
};

/**
 * The MIME type without parameters, lower-cased; null when there is none to read. `unk` (the
 * Wayback Machine's word for "not known"), `-`, and `warc/revisit` (a record that points at an
 * earlier capture) say nothing about the file.
 */
export function mimeBase(m: unknown): string | null {
  if (typeof m !== "string") return null;
  const b = m.split(";")[0].trim().toLowerCase();
  if (!b || b === "unk" || b === "-" || b === "warc/revisit" || b === "unknown" || !b.includes("/")) return null;
  return b;
}

const EXACT: Record<string, ContentClass> = {
  "text/html": "page",
  "application/xhtml+xml": "page",
  "application/pdf": "document",
  "application/postscript": "document",
  "application/msword": "document",
  "application/rtf": "document",
  "text/rtf": "document",
  "application/epub+zip": "document",
  "application/vnd.ms-powerpoint": "document",
  "application/vnd.ms-excel": "data",
  "text/plain": "text",
  "text/markdown": "text",
  "text/x-markdown": "text",
  "text/csv": "data",
  "text/tab-separated-values": "data",
  "application/json": "data",
  "application/ld+json": "data",
  "application/xml": "data",
  "text/xml": "data",
  "application/yaml": "data",
  "application/x-yaml": "data",
  "text/yaml": "data",
  "application/rss+xml": "feed",
  "application/atom+xml": "feed",
  "application/rdf+xml": "feed",
  "text/javascript": "code",
  "application/javascript": "code",
  "application/x-javascript": "code",
  "text/css": "code",
  "application/wasm": "code",
  "application/zip": "archive",
  "application/x-tar": "archive",
  "application/gzip": "archive",
  "application/x-gzip": "archive",
  "application/x-7z-compressed": "archive",
  "application/x-rar-compressed": "archive",
  "application/vnd.rar": "archive",
  "application/x-bzip2": "archive",
};

/** The class of a MIME type; null when there is no type to read. */
export function classOfMime(m: unknown): ContentClass | null {
  const b = mimeBase(m);
  if (!b) return null;
  if (EXACT[b]) return EXACT[b];
  if (/^application\/vnd\.(openxmlformats-officedocument\.(wordprocessingml|presentationml)|oasis\.opendocument\.(text|presentation))/.test(b)) return "document";
  if (/^application\/vnd\.(openxmlformats-officedocument\.spreadsheetml|oasis\.opendocument\.spreadsheet)/.test(b)) return "data";
  if (/\+json$/.test(b)) return "data";
  if (/\+xml$/.test(b)) return b === "image/svg+xml" ? "image" : "data";
  const top = b.split("/")[0];
  if (top === "image") return "image";
  if (top === "audio") return "audio";
  if (top === "video") return "video";
  if (top === "font" || /^application\/(x-)?font|^application\/vnd\.ms-fontobject$/.test(b)) return "font";
  if (/^text\/x-/.test(b)) return "code";
  if (top === "text") return "text";
  return "binary";
}

const BY_EXT: Record<string, ContentClass> = {
  html: "page", htm: "page", xhtml: "page", shtml: "page", php: "page", asp: "page", aspx: "page", jsp: "page", cfm: "page",
  pdf: "document", ps: "document", eps: "document", doc: "document", docx: "document", odt: "document", rtf: "document", epub: "document", ppt: "document", pptx: "document", odp: "document",
  txt: "text", md: "text", markdown: "text",
  csv: "data", tsv: "data", xls: "data", xlsx: "data", ods: "data", json: "data", xml: "data", yaml: "data", yml: "data",
  rss: "feed", atom: "feed",
  jpg: "image", jpeg: "image", png: "image", gif: "image", webp: "image", svg: "image", ico: "image", bmp: "image", tif: "image", tiff: "image", avif: "image", heic: "image",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", flac: "audio", aac: "audio",
  mp4: "video", mov: "video", webm: "video", avi: "video", mkv: "video", m4v: "video", wmv: "video",
  js: "code", mjs: "code", css: "code", wasm: "code", map: "code",
  woff: "font", woff2: "font", ttf: "font", otf: "font", eot: "font",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", "7z": "archive", rar: "archive", bz2: "archive",
  exe: "binary", dmg: "binary", bin: "binary", iso: "binary", msi: "binary", apk: "binary",
};

/**
 * The class an address suggests, when the archives give no type (a URL only a sitemap names). The
 * last path segment's extension; a path with none, or ending in "/", is a page — the usual shape of
 * a page's address. A guess, and said so wherever it is shown (`contentClass`'s `guessed`).
 */
export function classOfPath(urlOrPath: string): ContentClass {
  let path = urlOrPath;
  try {
    path = new URL(urlOrPath).pathname;
  } catch {
    path = urlOrPath.split(/[?#]/)[0];
  }
  const seg = path.split("/").pop() ?? "";
  const dot = seg.lastIndexOf(".");
  if (!seg || dot <= 0) return "page";
  return BY_EXT[seg.slice(dot + 1).toLowerCase()] ?? "unknown";
}

/** Whether a type field is present at all (an archive's "unk" is present: it says it does not know). */
const said = (m: unknown) => typeof m === "string" && m.trim() !== "";

/**
 * A file's class: from its MIME type when the archives give one; "unknown" when an archive gave a
 * type field that says nothing (`unk`, `warc/revisit`); guessed from its address only when there is
 * no type field at all — a URL only a sitemap names. The guess is marked (`guessed`).
 */
export function contentClass(mime: unknown, url: string): { cls: ContentClass; guessed: boolean } {
  const c = classOfMime(mime);
  if (c) return { cls: c, guessed: false };
  return said(mime) ? { cls: "unknown", guessed: false } : { cls: classOfPath(url), guessed: true };
}

/**
 * Whether a file of this type can hold text the corpus keeps: HTML, plain text and PDF (the
 * operator's ruling, 2026-11-24). Without a type, the address's class decides (a page, or `.txt`,
 * or `.pdf`).
 */
export function canHoldText(mime: unknown, url: string): boolean {
  const b = mimeBase(mime);
  // An archive that gave a type and said it does not know: not text the corpus can keep.
  if (!b && said(mime)) return false;
  if (b) return b === "text/html" || b === "application/xhtml+xml" || b === "text/plain" || b === "text/markdown" || b === "text/x-markdown" || b === "application/pdf";
  const c = classOfPath(url);
  if (c === "page" || c === "text") return true;
  return /\.pdf$/i.test((() => {
    try {
      return new URL(url).pathname;
    } catch {
      return url;
    }
  })());
}

/** HTML or XHTML: what the cloner fetches and what "pages" counts. */
export const isHtmlType = (m: unknown): boolean => {
  const b = mimeBase(m);
  return b === "text/html" || b === "application/xhtml+xml";
};
