/**
 * A version's tree, built from the listing's addresses and the version's own (tree.ts is the tree;
 * this is what feeds it). **In memory**: every address is held and sorted here, which suits a
 * listing of some hundred thousand addresses. A listing of millions needs its addresses sorted on
 * disk and streamed to the same builder; that feeder is not written (PLAN, "The tree by directory").
 *
 * The join is by `pageIdentity`, as the map's is, with one difference: each address the version
 * holds is its own entry (it has its own document page), so a cloned query variant of a listed page
 * is shown beside that page and is not folded into it.
 */
import { gunzipSync } from "node:zlib";
import { isParts, readChunk, readManifest, readMeta, type HeldRow, type Writer } from "../vendor/corpusLayout.js";
import type { ManifestLine } from "../vendor/clone-parts.js";
import { contentClass } from "../vendor/contentClass.js";
import type { ArchiveLine } from "../vendor/merge-sources.js";
import { canonicalUrl, pageIdentity } from "../vendor/pageIdentity.js";
import { docIdOf } from "./pages.js";
import { pathOfUrl } from "../vendor/scope.js";
import { cmpKey, segsOf, sortKeyOf, type TreeEntry, type TreeIndex } from "./tree.js";
import { treeBuilder } from "./treeWrite.js";

export type Row = ManifestLine & { key?: string; borrowed?: true };

/** A listed line as an entry (its type as the map reads it: map-rows.ts `typeOf`); null for a line the map drops too (no path). */
export function entryOfLine(l: ArchiveLine): TreeEntry | null {
  const url = canonicalUrl(l.url);
  if (pathOfUrl(url) === null) return null;
  const raw = l.mime ?? l.wbMime;
  const mime = raw !== undefined && raw !== "" ? raw : l.cc !== null || l.wb !== null ? "text/html" : undefined;
  const month = [l.cc ?? "", l.wb ?? ""].sort()[1] || null;
  return { key: pageIdentity(url), url, listed: true, cls: contentClass(mime, url).cls, month, ...(l.wbAt ? { wb: l.wbAt } : {}) };
}

const docOf = (r: Row, key: string) => ({ id: docIdOf({ id: r.id, key, url: r.url, borrowed: r.borrowed }), words: r.words, captured: r.capturedAt, title: r.title });
const classOfRow = (r: Row) => (r.engine === "pdf" ? "document" : r.engine === "text" ? "text" : "page");

/** A row of the version as an entry of its own (not listed, until a listed line of its address is folded with it); null for a row with no path. */
export function entryOfRow(r: Row): TreeEntry | null {
  const url = canonicalUrl(r.url);
  if (pathOfUrl(url) === null) return null;
  const key = r.key ?? pageIdentity(url);
  return { key, url, listed: false, cls: classOfRow(r), month: r.capturedAt ? r.capturedAt.slice(0, 7) : null, doc: docOf(r, key) };
}

/**
 * Two entries of one address as one. Listed lines come first, then the version's rows in their own
 * order: two lines keep the newest of each field; a row gives its document to a listed address (the
 * line keeps its url, type and month); of two rows the newer capture stays, the earlier among equals.
 */
export function fold(cur: TreeEntry, e: TreeEntry): void {
  if (e.doc) {
    if (!cur.doc || e.doc.captured > cur.doc.captured) cur.doc = e.doc;
    return;
  }
  if (e.month && (!cur.month || e.month > cur.month)) cur.month = e.month;
  if (e.wb && (!cur.wb || e.wb > cur.wb)) cur.wb = e.wb;
}

/** The listing's lines and the version's rows as the tree's entries, in tree order. */
export function joinEntries(lines: Iterable<ArchiveLine>, rows: Iterable<Row>): TreeEntry[] {
  const by = new Map<string, TreeEntry>();
  const take = (e: TreeEntry | null) => {
    if (!e) return;
    const cur = by.get(e.key);
    if (cur) fold(cur, e);
    else by.set(e.key, e);
  };
  for (const l of lines) take(entryOfLine(l));
  for (const r of rows) take(entryOfRow(r));
  // Tree order, then the address itself: two addresses of one place (`/a` and `/a/`) in a fixed order.
  const keyed = [...by.values()].map((e) => [sortKeyOf(segsOf(e.key)), e] as const);
  keyed.sort((a, b) => cmpKey(a[0], b[0]) || cmpKey(a[1].key, b[1].key));
  return keyed.map(([, e]) => e);
}

/** Every row a version holds, in any layout. */
export async function versionRows(r: Writer, domain: string, version: number): Promise<Row[]> {
  const meta = await readMeta(r, domain, version);
  if (!meta) throw new Error(`${domain} has no readable version ${version}`);
  if (!isParts(meta)) return (await readManifest(r, domain, version)).rows;
  const out: Row[] = [];
  for (const ch of meta.chunks) for (const x of await readChunk<HeldRow>(r, ch)) out.push(x);
  return out;
}

/** A listing's lines (`urls.jsonl.gz`) with its date; null when the run has no such file. */
export async function listingLines(r: Writer, domain: string, runId: string): Promise<{ lines: ArchiveLine[]; listedAt: string | null } | null> {
  const base = `corpora/${domain}/archive/${runId}`;
  const b = await r.read(`${base}/urls.jsonl.gz`);
  if (!b) return null;
  const lines = gunzipSync(b).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as ArchiveLine);
  const m = await r.read(`${base}/meta.json`);
  const meta = m ? (JSON.parse(m.toString("utf8")) as { listedAt?: string; finishedAt?: string; at?: string }) : {};
  return { lines, listedAt: meta.listedAt ?? meta.finishedAt ?? meta.at ?? null };
}

/**
 * Builds and writes a version's tree. A build goes to its own directory and the index is written
 * last, so a reader sees a whole tree or the one before; nothing earlier is removed.
 */
export async function buildTree(o: { store: Writer; domain: string; version: number; listingRun?: string | null; now?: Date }): Promise<TreeIndex> {
  const builtAt = (o.now ?? new Date()).toISOString();
  const listing = o.listingRun ? await listingLines(o.store, o.domain, o.listingRun) : null;
  if (o.listingRun && !listing) throw new Error(`listing ${o.listingRun} of ${o.domain} has no urls.jsonl.gz to read`);
  const entries = joinEntries(listing?.lines ?? [], await versionRows(o.store, o.domain, o.version));
  const dir = `corpora/${o.domain}/tree/v${o.version}-${builtAt.replace(/\D/g, "").slice(0, 14)}`;
  const b = treeBuilder(o.store, o.domain, o.version, dir);
  for (const e of entries) await b.add(e);
  return b.finish({ builtAt, listing: listing && o.listingRun ? { runId: o.listingRun, listedAt: listing.listedAt, rows: listing.lines.length } : null });
}
