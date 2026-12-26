/**
 * The domain map's rows: every page of a domain — what the archives and the site's sitemaps list
 * (the denominator, `listing.ts`) joined with what the live corpus version holds (the numerator) —
 * stored once per (listing, corpus version), and the facet query that groups them (`facets.ts`;
 * PLAN, "The map as a file explorer: facet paths and measures", and before it "The domain map").
 *
 * **Stored once, read whole.** For each pair (listing, corpus version) the pages are joined once —
 * when a listing finishes, when a version is published, or on the first read that finds none — and
 * written under `corpora/{domain}/map/{tag}/`:
 * - `index.json`: a few hundred bytes: the pair, the hosts and the page count;
 * - `pages/NNNNN.jsonl.gz`: every page, `PAGE_CHUNK` a file, sorted by host and path.
 * The facet query reads every chunk once per instance and keeps the rows as an engine
 * (`facetEngine`), so a second question about the same domain reads nothing.
 *
 * **Hosts.** A page's host is its identity's (`pageIdentity`: `www.` folded). How hosts are drawn —
 * a dominant host hoisted, the others one tile each — is the facet query's (`facets.ts`).
 *
 * Until 2026-11-24 this file also built directory nodes and answered the `domainMap` callable one
 * level at a time; the facet query replaced both.
 */
import { mimeBase } from "./contentClass.js";
import { readManifest } from "./corpusLayout.js";
import { CORPUS_BUCKET, type ManifestLine } from "./clone.js";
import { readArchive, type ArchiveLine } from "./listing.js";
import { gcsStore, readJson, readJsonl, removePrefix, writeJsonl, type ObjectStore } from "./objectStore.js";
import { bareIdentity, canonicalUrl, pageIdentity, splitIdentity } from "./pageIdentity.js";
import { pathOfUrl } from "./scope.js";
import { memoryEngine, parseFacetRequest, type FacetEngine, type FacetRow, type FacetsAsOf, type FacetsResponse, type FacetUrlsResponse } from "./facets.js";

export const PAGE_CHUNK = 10_000;

// ---------- the pages ----------

/** One page as the map holds it: the facet query's row (`facets.ts` `FacetRow`). */
export type MapPage = FacetRow;

/** A manifest line as the map reads it; `source` and `tokensEst` are absent from test rows written before the facets. */
type ManifestRow = Pick<ManifestLine, "url" | "capturedAt" | "words"> & Partial<Pick<ManifestLine, "source" | "tokensEst">>;

/**
 * The listing and the corpus manifest joined on `pageIdentity`, so tracking, credential, `www.`,
 * scheme and port variants of one page are one page. A cloned query variant whose bare page is
 * listed counts as that page, as the listing folds it. A cloned page the listing does not hold is
 * kept (`a: 0`): it counts as cloned and not as archived, so in a group `cloned` can exceed
 * `archived`. Two manifest rows of one page keep the newer capture. Every URL is passed through
 * `canonicalUrl` again, so a listing written before credentials were dropped stores none here.
 */
export function joinPages(archive: ArchiveLine[] | null, manifest: ManifestRow[]): MapPage[] {
  const byKey = new Map<string, MapPage>();
  /**
   * The file's type as the map keeps it (`FacetRow.mt`): the merged line's, else the Wayback
   * capture's; "unknown" when an archive gave a type that says nothing; "text/html" for a line an
   * archive lists from a listing written before 2026-11-25 (HTML by its filter then); null for a file
   * only a sitemap names, whose class is then a guess from its address (`mg`).
   */
  const typeOf = (l: ArchiveLine): { mt: string | null; mg?: 1 } => {
    const raw = l.mime ?? l.wbMime;
    if (raw !== undefined && raw !== "") return { mt: mimeBase(raw) ?? "unknown" };
    if (l.cc !== null || l.wb !== null) return { mt: "text/html" };
    return { mt: null, mg: 1 };
  };
  const lenOf = (l: ArchiveLine) => (typeof l.len === "number" ? l.len : typeof l.wbLen === "number" ? l.wbLen : null);
  for (const l of archive ?? []) {
    const u = canonicalUrl(l.url);
    const p = pathOfUrl(u);
    if (p === null) continue;
    const id = pageIdentity(u);
    const m = [l.cc ?? "", l.wb ?? ""].sort()[1] || null;
    const sl = typeof l.sm === "string" && l.sm ? l.sm : null;
    const cur = byKey.get(id);
    if (cur) {
      // Two lines of an old listing that are one page now: one page, the newest of each.
      cur.cc = (cur.cc || l.cc !== null ? 1 : 0) as 0 | 1;
      cur.wb = (cur.wb || l.wb !== null ? 1 : 0) as 0 | 1;
      cur.sm = (cur.sm || (l.sm !== null && l.sm !== undefined) ? 1 : 0) as 0 | 1;
      if (m && (!cur.m || m > cur.m)) cur.m = m;
      if (sl && (!cur.sl || sl > cur.sl)) cur.sl = sl;
      if (cur.bl == null) cur.bl = lenOf(l);
      if (cur.mt == null && typeOf(l).mt !== null) {
        cur.mt = typeOf(l).mt;
        delete cur.mg;
      }
      cur.v += 1 + (l.v ?? 0);
      continue;
    }
    byKey.set(id, {
      h: splitIdentity(id).host, p, u, a: 1,
      cc: l.cc !== null ? 1 : 0, wb: l.wb !== null ? 1 : 0, sm: l.sm !== null && l.sm !== undefined ? 1 : 0,
      m, sl, cm: null, w: null, v: l.v ?? 0,
      k: null, ts: null, bl: lenOf(l), ...typeOf(l),
    });
  }
  for (const r of manifest) {
    const u = canonicalUrl(r.url);
    const p = pathOfUrl(u);
    if (p === null) continue;
    const id = pageIdentity(u);
    const cm = r.capturedAt.slice(0, 7);
    // The text's own fields travel with the newer capture: words, estimated tokens, which archive supplied it.
    const text = { cm, w: r.words, k: typeof r.tokensEst === "number" ? r.tokensEst : null, ts: r.source === "wayback" ? "wb" : r.source === "cc" ? "cc" : null } as const;
    const cur = byKey.get(id) ?? (id.includes("?") ? byKey.get(bareIdentity(id)) : undefined);
    // A cloned page the listing does not hold: the cloner fetches HTML only, so it is a web page.
    if (!cur) byKey.set(id, { h: splitIdentity(id).host, p, u, a: 0, cc: 0, wb: 0, sm: 0, m: null, sl: null, v: 0, bl: null, mt: "text/html", ...text });
    else if (cur.cm === null || cm > cur.cm) Object.assign(cur, text);
  }
  return [...byKey.values()];
}

// ---------- the stored aggregate ----------

/** What the map needs from `domains/{domain}`. */
export interface MapRecord {
  /** `urlsFile` false: the listing has more files than its URL list holds (`tooLargeForMap`). */
  archive?: { runId: string; listedAt: string; urls?: number; urlsFile?: boolean } | null;
  corpus?: { version: number; builtAt: string } | null;
}

/**
 * The aggregate's tag; the suffix marks the file format, so an older aggregate is rebuilt: "m2"
 * added hosts, "m3" (2026-11-24) gave each page its estimated tokens, its text's archive and its
 * record length, for the facet query; "m4" (2026-11-25) gives each file its type (`mt`, `mg`) and
 * the listing's merged length.
 */
export const mapTag = (r: MapRecord) => `${r.archive?.runId ?? "none"}-v${r.corpus?.version ?? 0}-m4`;
const mapDir = (domain: string, tag: string) => `corpora/${domain}/map/${tag}`;
const chunkName = (n: number) => `${String(n).padStart(5, "0")}.jsonl.gz`;

/**
 * A listing written by corpusMerge with more files than its URL list holds (500,000) has no
 * `urls.jsonl.gz`, and this map reads that list whole. Its map is the corpus codebase's
 * `corpusFacets`, which reads the listing's cubes and files (PLAN, "Step 4b"); the page asks it for
 * such a listing, and this says so to anything that asks here instead.
 */
export function tooLargeForMap(rec: MapRecord): string | null {
  if (rec.archive?.urlsFile !== false) return null;
  const n = rec.archive.urls;
  return `this domain's listing has ${n ? n.toLocaleString("en-US") : "more than 500,000"} files, more than this map reads (500,000); its map is answered by corpusFacets`;
}

/**
 * Build and write the pages for the record's (listing, version): the chunks, then `index.json` last,
 * then the other tags removed. Reads the listing's URL list and the version's manifest once each.
 */
export async function buildMap(st: ObjectStore, domain: string, rec: MapRecord): Promise<MapIndex> {
  const large = tooLargeForMap(rec);
  if (large) throw new Error(large);
  const tag = mapTag(rec);
  let archive: ArchiveLine[] | null = null;
  if (rec.archive) {
    archive = await readArchive(st, domain, rec.archive.runId);
    if (!archive) throw new Error(`the archive listing ${rec.archive.runId} of ${domain} has no URL list`);
  }
  let manifest: ManifestRow[] = [];
  if (rec.corpus) {
    // Either layout, through the reading layer (corpusLayout.ts).
    manifest = (await readManifest(st, domain, rec.corpus.version)).rows;
  }
  const listed = archive !== null;
  const key = (p: MapPage) => `${p.h}${p.p}`;
  const pages = joinPages(archive, manifest).sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  const count = new Map<string, number>();
  for (const p of pages) count.set(p.h, (count.get(p.h) ?? 0) + 1);
  const hosts = [...count].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const dir = mapDir(domain, tag);
  for (let i = 0; i * PAGE_CHUNK < pages.length; i++) await writeJsonl(st, `${dir}/pages/${chunkName(i)}`, pages.slice(i * PAGE_CHUNK, (i + 1) * PAGE_CHUNK).map((p) => JSON.stringify(p)));
  const index: MapIndex = {
    v: 3, domain, tag, listed, listedAt: rec.archive?.listedAt ?? null, corpusVersion: rec.corpus?.version ?? null, corpusBuiltAt: rec.corpus?.builtAt ?? null,
    builtAt: new Date().toISOString(), pages: pages.length, hosts, pageChunk: PAGE_CHUNK,
  };
  await st.write(`${dir}/index.json`, JSON.stringify(index), "application/json");
  await removePrefix(st, `corpora/${domain}/map/`, (name) => name.startsWith(`${dir}/`));
  cache.set(`${domain}/${tag}`, index);
  return index;
}

/** `index.json` of one tag. */
export interface MapIndex {
  v: 3;
  domain: string;
  tag: string;
  listed: boolean;
  listedAt: string | null;
  corpusVersion: number | null;
  corpusBuiltAt: string | null;
  builtAt: string;
  pages: number;
  /** Hosts with their page counts, largest first. */
  hosts: [string, number][];
  pageChunk: number;
}

const cache = new Map<string, MapIndex>();

/** The aggregate's index for the record, built when there is none yet. */
export async function mapIndex(st: ObjectStore, domain: string, rec: MapRecord): Promise<MapIndex> {
  const tag = mapTag(rec);
  const hit = cache.get(`${domain}/${tag}`);
  if (hit) return hit;
  const ix = (await readJson<MapIndex>(st, `${mapDir(domain, tag)}/index.json`)) ?? (await buildMap(st, domain, rec));
  if (cache.size > 16) cache.delete(cache.keys().next().value!);
  cache.set(`${domain}/${tag}`, ix);
  return ix;
}

/** Page lines [s, e) of the aggregate, from the chunks that hold them. */
export async function readPages(st: ObjectStore, ix: MapIndex, s: number, e: number): Promise<MapPage[]> {
  const out: MapPage[] = [];
  for (let c = Math.floor(s / ix.pageChunk); c * ix.pageChunk < e; c++) {
    const lines = (await readJsonl(st, `${mapDir(ix.domain, ix.tag)}/pages/${chunkName(c)}`)) ?? [];
    const from = Math.max(s, c * ix.pageChunk) - c * ix.pageChunk;
    const to = Math.min(e, (c + 1) * ix.pageChunk) - c * ix.pageChunk;
    for (const l of lines.slice(from, to)) out.push(JSON.parse(l) as MapPage);
  }
  return out;
}

// ---------- the facet query's rows ----------

/**
 * Every page of an aggregate, read once per instance and kept as a facet engine (`facets.ts`),
 * keyed by domain and tag: a new listing or version is a new tag, so a stale engine is never
 * asked. At most `ENGINE_CACHE_ROWS` rows are kept across domains; the oldest engine goes first.
 */
export const ENGINE_CACHE_ROWS = 1_000_000;
const engines = new Map<string, { engine: FacetEngine; rows: number }>();

export async function facetEngine(st: ObjectStore, domain: string, rec: MapRecord): Promise<{ engine: FacetEngine; ix: MapIndex }> {
  const ix = await mapIndex(st, domain, rec);
  const key = `${domain}/${ix.tag}`;
  const hit = engines.get(key);
  if (hit) {
    // Most recently used last, so the oldest is the one evicted.
    engines.delete(key);
    engines.set(key, hit);
    return { engine: hit.engine, ix };
  }
  const rows = await readPages(st, ix, 0, ix.pages);
  const engine = memoryEngine(rows);
  engines.set(key, { engine, rows: rows.length });
  let held = [...engines.values()].reduce((s, e) => s + e.rows, 0);
  for (const [k, e] of engines) {
    if (held <= ENGINE_CACHE_ROWS || k === key) break;
    engines.delete(k);
    held -= e.rows;
  }
  return { engine, ix };
}

/** The answers' shapes are facets.ts's, shared with the corpus codebase's `corpusFacets`. */
export type { FacetsAsOf, FacetsResponse, FacetUrlsResponse } from "./facets.js";

/**
 * `domainFacets` behind its auth: the request checked (a refusal is `{refused}` with its
 * sentence), then the tree or the URLs. No listing and no corpus is an empty answer, said so.
 */
export async function domainFacetsAnswer(st: ObjectStore, domain: string, rec: MapRecord, data: unknown): Promise<FacetsResponse | FacetUrlsResponse | { refused: string }> {
  const q = parseFacetRequest(data);
  if ("refused" in q) return q;
  const { path, measure, within, mode, limit } = q;
  const large = tooLargeForMap(rec);
  if (large) return { refused: large };
  const none = !rec.archive && !rec.corpus;
  const { engine, ix } = none ? { engine: memoryEngine([]), ix: null } : await facetEngine(st, domain, rec);
  const asOf: FacetsAsOf = { listedAt: ix?.listedAt ?? null, corpusVersion: ix?.corpusVersion ?? null, corpusBuiltAt: ix?.corpusBuiltAt ?? null };
  if (mode === "urls") return { domain, asOf, mode, ...engine.urls(within, limit), limit };
  return { domain, asOf, denominator: ix?.listed ? "listed" : "none", mode, ...engine.query(path, measure, within) };
}

/** Bring the record's aggregate up to date (after a listing or a publish); a no-op when it exists. */
export async function refreshMap(domain: string, rec: MapRecord): Promise<void> {
  if (!rec.archive && !rec.corpus) return;
  // Nothing to build from: the listing is larger than its URL list (tooLargeForMap says so on a read).
  if (tooLargeForMap(rec)) return;
  await mapIndex(gcsStore(CORPUS_BUCKET), domain, rec);
}
