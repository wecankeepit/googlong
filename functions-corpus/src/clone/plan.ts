/**
 * A clone planned from the listing's own files, and its estimate before anything is fetched (PLAN,
 * "Step 5c", item 2).
 *
 * **A selection** is a scope (path prefixes, as "clone only these" sends), the map's `within`, or the
 * whole domain. Its files are read from `files/*.parquet` (the listing's artifact), each made into the
 * map's row by `rowsOfFiles` (domainMap.ts `joinPages`, vendored), so "can hold text" is the map's own
 * value (facets.ts `valuesOf`, kind `text`: "nottext") and cannot drift from what the map draws.
 *
 * **Each file is one of:**
 * - **Common Crawl, to fetch:** its newest capture's locator (`cc_file`, `cc_offset`, `cc_length`);
 * - **a collection's, to fetch:** a file only the Wayback Machine holds of the two, which a public collection
 *   covering the domain holds too (collections.ts): its record, read in the cloud as Common Crawl's are;
 * - **Wayback, to fetch:** a replay job for the mini (`wb_at`, `wb_url`), when neither has it;
 * - **skipped, with its reason:** not text (a pointer only); a record over 5 MiB; held at the same or a
 *   newer capture; no locator (its listing predates artifact version 3); no capture at all (a sitemap
 *   names it, no archive holds it).
 * A PDF Common Crawl truncated at its 5 MiB cap is known only from the record (`WARC-Truncated`), so
 * it is counted at fetch; the estimate says so.
 *
 * **The verdict:** `ok`; `ask` above `ASK_FILES` (about 4 hours at our pace); `refuse` above
 * `REFUSE_FILES` (about 40 hours). The estimate carries the plan itself, and the run fetches exactly
 * that plan, so the estimate is what the run does, to the document.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import * as F from "../vendor/facets.js";
import { MAX_RECORD_BYTES } from "../vendor/extract.js";
import { LINE_COLUMNS, rowsOfFiles, type FileRow } from "../facets/rows.js";
import { collectionOfCrawl } from "./collections.js";

/** Ask before a selection of more documents than this: about 4 hours of Common Crawl at our pace. A tunable. */
export const ASK_FILES = 20_000;
/** Refuse a selection of more than this in one request: about 40 hours at our pace. A tunable. */
export const REFUSE_FILES = 200_000;
/** Common Crawl records a second at our pace (S5a: 230 records in 168 s, the pacer's 2 a second). */
export const CC_PER_SECOND = 1.37;
/** Wayback replays a second from the mini (its starting pace, one in flight). */
export const WB_PER_SECOND = 1;
/**
 * Common Crawl's refusals, for the hours "both ways" (2026-11-25: 18% and 24% of the cloner's records
 * refused at 2 a second, 7% that morning). Each refused record is asked again in a later pass, so a
 * share `r` refused costs 1/(1−r) requests a record; and while refusals continue the shared pace slows
 * (`CC_ADAPT`), at worst to one request every 4 s.
 */
export const CC_REFUSAL_SHARE = 0.24;
export const CC_SLOWEST_SECONDS = 4;
/** The most files a listing without locators may plan by walking Common Crawl's index instead. */
export const FALLBACK_MAX = 2_000;

export interface Selection {
  /** Path prefixes, as a scope (`/a/`); absent with `within`, or both absent: the whole domain. */
  scope?: string[];
  within?: F.WithinLayer[];
  /**
   * `"cc"`: read only what the cloud can read (Common Crawl, and the collections that cover the domain); a
   * file only the Wayback Machine holds is left for a later run (counted as `fetch.wayback.later`), so no replay job is made for the mini.
   * Absent: both archives (PLAN, "The first device clone: Common Crawl only").
   */
  sources?: "cc";
}

/** One record of a public crawl to read in the cloud: Common Crawl's, or a collection's (`crawl` says which: collections.ts). */
export interface CcItem {
  key: string;
  file: string;
  offset: number;
  length: number;
  crawl: string;
  month: string;
  cls: string;
}
export interface WbItem {
  key: string;
  url: string;
  ts: string;
  original: string;
  month: string;
  cls: string;
  /**
   * The publisher's own addresses for this document, in the order to try them, when the Archive cannot
   * serve its capture (contract home-fetch §10): its current twin first, then the original. Given by an
   * estimate's overlay, never derived by the worker or by onebrowser.
   */
  primary?: string[];
}

export interface ItemText {
  key: string;
  /** The domain's address the document stands for (the Wayback item's). */
  url: string;
  /** The archive.org identifier, and the item's file this is the document of (provenance). */
  item: string;
  file: string;
  /** The item's text file to read (for a scanned PDF, the Archive's own OCR: `<name>_djvu.txt`). */
  text: string;
  /** When the item was published (ISO), the document's `capturedAt`. */
  at: string;
  month: string;
  cls: string;
}

/** A plan: Common Crawl records, Wayback captures, and documents read from Internet Archive items' text files. */
export interface Plan {
  estimate: Estimate;
  cc: CcItem[];
  wb: WbItem[];
  items?: ItemText[];
}

export type SkipKind = "notText" | "tooLarge" | "held" | "noLocator" | "noCapture";

export interface Estimate {
  domain: string;
  listing: string;
  artifact: number;
  selection: Selection;
  files: number;
  fetch: {
    cc: {
      docs: number; byClass: Record<string, number>; bytes: number;
      /** At our measured pace with Common Crawl serving as it did in S5a. */
      hours: number;
      /** With `share` of requests refused: asked again (`retried`), and if the pace falls to its slowest (`slowest`). */
      refused: { share: number; retried: number; slowest: number };
      /** Of `docs` and `bytes`, those from other public collections, by the collection's id; absent when none. */
      collections?: Record<string, { name: string; docs: number; bytes: number }>;
    };
    wayback: {
      docs: number; byClass: Record<string, number>; hours: number; where: "home";
      /** With `sources: "cc"`: files only the Wayback Machine holds, left for a later run. */
      later?: number;
    };
    /** Read from Internet Archive items' text files in the cloud (an overlay's `item`); absent when none. */
    item?: { docs: number; items: string[] };
  };
  skipped: Record<SkipKind, number>;
  /** An overlay applied after planning (estimate.ts `applyOverlay`): dropped as held elsewhere, given primary addresses, and moved to an item's text file. */
  overlay?: { name: string; skipped: number; primary: number; item?: number };
  /** Known only at fetch: S5a's share of Common Crawl's PDF captures it truncated at its cap. */
  truncatedPdfShare: number;
  mode: "files" | "index-walk";
  verdict: "ok" | "ask" | "refuse";
  sentence: string;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;
const pathOfId = "substr(id, strpos(id, '/'))";

/** The selection as a SQL filter on the files' identities: a scope's prefixes on any host, a `within`'s tile prefixes. */
function filterOf(sel: Selection): string {
  if (sel.scope?.length) return sel.scope.map((p) => `starts_with(${pathOfId}, ${lit(p)})`).join(" OR ");
  if (sel.within?.length) {
    const read = F.drillRead(sel.within);
    if (read) return read.rows.map((p) => `starts_with(id, ${lit(p)})`).join(" OR ");
  }
  return "TRUE";
}

/** Plan a selection from the artifact's files: the estimate, and the items the run will fetch. */
export async function planSelection(o: {
  c: DuckDBConnection;
  files: string[];
  domain: string;
  listing: string;
  artifact: number;
  selection: Selection;
  /** What the corpus holds: identity → capturedAt (ISO); empty for none. */
  held: Map<string, string>;
  /** The domain's hoisted host, for an exact `within` (the map's own). */
  hoist?: string | null;
  /** `ASK_FILES` and `REFUSE_FILES` unless a test says otherwise. */
  askFiles?: number;
  refuseFiles?: number;
  /** Of files only the Wayback Machine holds, those a collection holds too, by key (captures.ts `fromCollections`). */
  collections?: (wanted: readonly WbItem[]) => Promise<ReadonlyMap<string, CcItem>>;
}): Promise<{ estimate: Estimate; cc: CcItem[]; wb: WbItem[] }> {
  const cols = [...LINE_COLUMNS, "cc_file", "cc_offset", "cc_length"];
  const where = filterOf(o.selection);
  const rows = o.files.length ? (await o.c.runAndReadAll(`SELECT ${cols.join(", ")} FROM read_parquet([${o.files.map(lit).join(", ")}]) WHERE ${where}`)).getRows() : [];
  const cc: CcItem[] = [];
  const onlyWb: WbItem[] = [];
  const skipped: Record<SkipKind, number> = { notText: 0, tooLarge: 0, held: 0, noLocator: 0, noCapture: 0 };
  const ccClass: Record<string, number> = {};
  const wbClass: Record<string, number> = {};
  let bytes = 0;
  let files = 0;
  const ccOnly = o.selection.sources === "cc";
  for (const x of rows) {
    const f = Object.fromEntries(cols.map((k, i) => [k, x[i]])) as FileRow & { cc_file: string | null; cc_offset: bigint | number | null; cc_length: bigint | number | null };
    const [row] = rowsOfFiles([f]);
    if (!row) continue;
    // A `within` is applied exactly, as the map applies it (its prefixes were only the read).
    if (o.selection.within?.length && !F.inWithin(row, o.selection.within, o.hoist ?? null)) continue;
    files++;
    // Can it hold text: the map's own value, from the same row.
    if (F.valuesOf(row, { k: "text", d: 1 }, null)[0] === F.NOT_TEXT) {
      skipped.notText++;
      continue;
    }
    const cls = F.valuesOf(row, { k: "mime", d: 1 }, null)[0];
    const id = String(f.id);
    const heldAt = o.held.get(id) ?? "";
    const cMonth = f.cc ? String(f.cc) : null;
    const wMonth = f.wb_at ? `${String(f.wb_at).slice(0, 4)}-${String(f.wb_at).slice(4, 6)}` : null;
    if (cMonth) {
      if (heldAt && heldAt.slice(0, 7) >= cMonth) {
        skipped.held++;
        continue;
      }
      if (!f.cc_file) {
        skipped.noLocator++;
        continue;
      }
      const length = Number(f.cc_length);
      if (length > MAX_RECORD_BYTES) {
        skipped.tooLarge++;
        continue;
      }
      cc.push({ key: id, file: String(f.cc_file), offset: Number(f.cc_offset), length, crawl: String(f.crawl ?? ""), month: cMonth, cls });
      ccClass[cls] = (ccClass[cls] ?? 0) + 1;
      bytes += length;
      continue;
    }
    if (wMonth && f.wb_url) {
      if (heldAt && heldAt.slice(0, 7) >= wMonth) {
        skipped.held++;
        continue;
      }
      onlyWb.push({ key: id, url: row.u, ts: String(f.wb_at), original: String(f.wb_url), month: wMonth, cls });
      continue;
    }
    skipped.noCapture++;
  }
  // What a collection holds is read in the cloud, and asks nothing of the Wayback Machine or of home.
  const moved = o.collections && onlyWb.length ? await o.collections(onlyWb) : new Map<string, CcItem>();
  const collections: NonNullable<Estimate["fetch"]["cc"]["collections"]> = {};
  for (const x of moved.values()) {
    cc.push(x);
    ccClass[x.cls] = (ccClass[x.cls] ?? 0) + 1;
    bytes += x.length;
    const c = collectionOfCrawl(x.crawl)!;
    const t = (collections[c.id] ??= { name: c.name, docs: 0, bytes: 0 });
    t.docs++;
    t.bytes += x.length;
  }
  const left = moved.size ? onlyWb.filter((x) => !moved.has(x.key)) : onlyWb;
  const later = ccOnly ? left.length : 0;
  const wb = ccOnly ? [] : left;
  for (const x of wb) wbClass[x.cls] = (wbClass[x.cls] ?? 0) + 1;
  const docs = cc.length + wb.length;
  const ccHours = cc.length / CC_PER_SECOND / 3600;
  const wbHours = wb.length / WB_PER_SECOND / 3600;
  // A listing merged before artifact version 3 kept no locators at all: the index walk finds them.
  // In a later listing, a file without one is a row carried from an older listing's part, and skipped.
  const fallback = o.artifact < 3 && skipped.noLocator > 0;
  const n = (x: number) => x.toLocaleString("en-US");
  const ask = o.askFiles ?? ASK_FILES;
  const refuse = o.refuseFiles ?? REFUSE_FILES;
  let verdict: Estimate["verdict"] = "ok";
  const ccWords = `about ${ccHours.toFixed(1)} hours, ${(ccHours / (1 - CC_REFUSAL_SHARE)).toFixed(1)} if it refuses a quarter of them as it did on 2026-11-25`;
  const extra = Object.values(collections).map((x) => `${n(x.docs)} from the ${x.name}`).join(", ");
  let sentence = ccOnly
    ? `${n(docs)} documents to read, ${extra ? `${n(cc.length - moved.size)} from Common Crawl and ${extra}` : "all from Common Crawl"} (${ccWords}); ${n(later)} only the Wayback Machine holds are left for a later run; ${n(files - docs - later)} of the ${n(files)} files skipped`
    : `${n(docs)} documents to read: ${n(cc.length - moved.size)} from Common Crawl${extra ? ` and ${extra}` : ""} (${ccWords}), ${n(wb.length)} from the Wayback Machine on the mini (about ${wbHours.toFixed(1)} hours); ${n(files - docs)} of the ${n(files)} files skipped`;
  if (docs > refuse) {
    verdict = "refuse";
    sentence = `this selection has ${n(docs)} documents to read, more than one request may ask for (${n(refuse)}, about ${Math.round(refuse / CC_PER_SECOND / 3600)} hours); choose a part of it`;
  } else if (docs > ask) {
    verdict = "ask";
    sentence = `${sentence}; more than ${n(ask)}: confirm to start`;
  } else if (fallback && skipped.noLocator > FALLBACK_MAX) {
    verdict = "refuse";
    sentence = `this listing predates the files' Common Crawl locators (artifact version ${o.artifact}): list the domain again to plan a selection this large (${n(skipped.noLocator)} files) from its files`;
  } else if (fallback) {
    sentence = `this listing predates the files' Common Crawl locators: the ${n(skipped.noLocator)} files will be found by walking Common Crawl's index for the selection, as before`;
  }
  const estimate: Estimate = {
    domain: o.domain, listing: o.listing, artifact: o.artifact, selection: o.selection, files,
    fetch: {
      cc: {
        docs: cc.length, byClass: ccClass, bytes, hours: +ccHours.toFixed(2),
        refused: { share: CC_REFUSAL_SHARE, retried: +(ccHours / (1 - CC_REFUSAL_SHARE)).toFixed(2), slowest: +((cc.length * CC_SLOWEST_SECONDS) / (1 - CC_REFUSAL_SHARE) / 3600).toFixed(2) },
        ...(moved.size ? { collections } : {}),
      },
      wayback: { docs: wb.length, byClass: wbClass, hours: +wbHours.toFixed(2), where: "home", ...(ccOnly ? { later } : {}) },
    },
    skipped, truncatedPdfShare: 0.065, mode: fallback ? "index-walk" : "files", verdict, sentence,
  };
  return { estimate, cc, wb };
}
