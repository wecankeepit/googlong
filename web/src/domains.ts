/**
 * Domain pages on the reader's side: your-project-id.web.app/<domain> (PLAN, "Domain corpora").
 *
 * `domainFromPath` is the same rule as `functions/src/domains.ts` — the tests on both sides hold the
 * same cases — kept as a copy so the page decides its view without a call.
 */

import type { ArchiveField, ListingField } from "./domainMap.ts";
import type { CorpusCloneFields } from "./cloneEstimate.ts";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const FILE_EXT = /\.(html?|js|mjs|css|map|png|jpe?g|gif|svg|ico|txt|json|xml|webmanifest|woff2?|ttf|pdf)$/i;

export function normaliseDomain(raw: string): string | null {
  const host = raw.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (host.length > 253) return null;
  const labels = host.split(".");
  if (labels.length < 2 || !labels.every((l) => LABEL.test(l))) return null;
  const tld = labels[labels.length - 1];
  if (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]+$/.test(tld)) return null;
  return host;
}

/** The domain a path names, or null: one segment, at least one dot, valid labels; `www.` folded. */
export function domainFromPath(pathname: string): string | null {
  let seg: string;
  try {
    seg = decodeURIComponent(pathname).replace(/^\/+|\/+$/g, "");
  } catch {
    return null;
  }
  if (!seg || seg.includes("/") || FILE_EXT.test(seg)) return null;
  return normaliseDomain(seg);
}

// ---------- what the record holds (functions/src/domains.ts, as stored) ----------

export interface CrawlLine {
  crawl: string;
  counted: "read" | "sampled" | "blocks";
  blocks: number;
  capturesAtLeast: number | null;
  complete: boolean;
  captures: number;
  urls: number;
  htmlPages: number;
  htmlBytes: number;
}

export interface Inventory {
  domain: string;
  at: number;
  newest: {
    crawl: string;
    captures: number;
    urls: number;
    htmlPages: number;
    htmlBytes: number;
    complete: boolean;
    blocks: number;
    blocksRead: number;
    capturesAtLeast: number | null;
    proof: { before: string | null; after: string | null };
  };
  crawls: CrawlLine[];
  crawlsNotRead: number;
  htmlUnion: number | null;
  newestWithHtml: string | null;
  wayback: { status: string; indexPages: number | null; successUrls: number | null; empty: boolean | null; reason: string | null };
  estimates: {
    pages: [number, number];
    tokens: [number, number];
    cloneDollars: [number, number];
    cloneSeconds: [number, number];
    readDollars: [number, number];
    readSeconds: [number, number];
  };
  partial: boolean;
  seconds: number;
}

/**
 * A clone run as the record mirrors it (the agreed `clone` field, plus `capped` and `error`). A
 * corpus run adds its own fields (`CorpusCloneFields`: engine, pass, refused, the mini's jobs); the
 * default cloner's runs have none of them.
 */
export interface CloneField extends CorpusCloneFields {
  runId: string;
  state: string;
  requested: number;
  fetched: number;
  kept: number;
  failed: number;
  startedAt: number;
  updatedAt: number;
  cap: number;
  capped?: boolean;
  error?: string;
}

/** A published, whole version (the agreed `corpus` field). */
export interface CorpusField {
  version: number;
  docs: number;
  words: number;
  tokensEst: number;
  builtAt: string;
  path: string;
}

export const CLONE_RUNNING = new Set(["listing", "fetching", "publishing"]);

/** One line for a run's state, from the record's own counts. */
export function cloneLine(c: CloneField, now: number): string {
  const since = duration((now - c.startedAt) / 1000);
  switch (c.state) {
    case "listing":
      return `listing the domain's pages in Common Crawl's index — ${n(c.requested)} found so far, ${since} in`;
    case "fetching":
      return `fetching pages from Common Crawl: ${n(c.fetched)} of ${n(c.requested)} tried, ${n(c.kept)} kept, ${n(c.failed)} without usable text — ${since} in`;
    case "publishing":
      return `writing the corpus: ${n(c.kept)} pages — ${since} in`;
    case "done":
      return `finished: ${n(c.kept)} of ${n(c.requested)} pages kept${c.capped ? `; stopped at the cap of ${n(c.cap)} pages, so the domain holds more` : ""}`;
    case "cancelled":
      return `cancelled after ${n(c.fetched)} pages; the corpus was not changed`;
    case "failed":
      return `failed${c.error ? `: ${c.error}` : ""}; the corpus was not changed`;
    default:
      return `state “${c.state}”`;
  }
}

export interface DomainRecord {
  domain: string;
  state: string;
  clone?: CloneField;
  corpus?: CorpusField;
  inventory?: Inventory;
  inventoriedAt?: number;
  inventoryError?: { message: string; at: number };
  /** A listing of the domain's pages in the archives, while it runs and after (PLAN, "The domain map"). */
  listing?: ListingField;
  /** The last whole listing: the map's denominator. */
  archive?: ArchiveField;
  /**
   * Set on a test corpus that is not one domain's pages (noragsearch's fixture, `example.test`):
   * what it is, in a sentence the page shows instead of the archives line. The page then offers no
   * count and no clone, which would read the archives for a name that is not a site.
   */
  fixture?: string;
}

// ---------- how figures read ----------

const nf = new Intl.NumberFormat("en-US");
export const n = (x: number) => nf.format(Math.round(x));

/** A count, rounded to two significant figures past 10,000, so an estimate does not look like a count. */
export function approx(x: number): string {
  if (x < 10_000) return n(x);
  const p = 10 ** (Math.floor(Math.log10(x)) - 1);
  return n(Math.round(x / p) * p);
}

export function range(lo: number, hi: number, fmt: (x: number) => string = approx): string {
  return fmt(lo) === fmt(hi) ? fmt(lo) : `${fmt(lo)} to ${fmt(hi)}`;
}

export function dollars(x: number): string {
  if (x === 0) return "$0";
  if (x < 0.01) return "under $0.01";
  return x < 100 ? `$${x.toFixed(2)}` : `$${approx(x)}`;
}

export function duration(sec: number): string {
  if (sec < 1) return "under a second";
  if (sec < 90) return `${Math.round(sec)} s`;
  if (sec < 90 * 60) return `${Math.round(sec / 60)} min`;
  if (sec < 48 * 3600) return `${(sec / 3600).toFixed(sec < 36_000 ? 1 : 0)} h`;
  return `${Math.round(sec / 86_400)} days`;
}

export function bytes(b: number): string {
  if (b < 1e6) return `${Math.round(b / 1e3)} KB`;
  if (b < 1e9) return `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} MB`;
  return `${(b / 1e9).toFixed(1)} GB`;
}

/** The Wayback line, from what the read could and could not get. */
export function waybackLine(w: Inventory["wayback"]): string {
  if (w.status === "ok") {
    return w.empty ? "the Wayback Machine holds nothing for this domain" : `${n(w.successUrls ?? 0)} distinct URLs with a successful capture in the Wayback Machine`;
  }
  if (w.status === "pages-only") {
    const pages = w.indexPages ?? 0;
    return `the Wayback Machine's index spans ${n(pages)} pages for this domain (about ${approx(pages * 5_000)} captures, at about 5,000 a page); distinct URLs not counted: ${w.reason ?? "too many to page"}`;
  }
  if (w.status === "refused") return `the Wayback Machine refused the count: ${w.reason ?? "no reason given"}`;
  return `the Wayback Machine could not be read: ${w.reason ?? "no reason given"}`;
}
