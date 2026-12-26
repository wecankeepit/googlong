/**
 * A selection's estimate, written with the plan it estimates (PLAN, "Step 5c", item 2).
 *
 * The listing's artifact is opened as the map opens it (`artifact`: index and cubes, once an
 * instance), and only the files whose identity range meets the selection are read (`filesFor`): a
 * scope's prefixes on every host the URL cube names, a `within`'s tiles (facets.ts `drillRead`), or
 * every file. What the corpus holds is read from the current version's manifest chunks for the same
 * identity range (`readManifest` with a range).
 *
 * Written to the corpus bucket, under the domain's runs:
 * - `runs/{domain}/estimates/{id}.json`: the estimate;
 * - `runs/{domain}/estimates/{id}/cc.jsonl.gz` and `wb.jsonl.gz`: the plan, one item a line; and
 *   `item.jsonl.gz` when an overlay moved documents to Internet Archive items' text files.
 * A run started with this id fetches exactly these items, so the estimate is the run, to the document.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import type { MergeStore } from "../merge/store.js";
import { artifact, filesFor, NoCubes } from "../facets/answer.js";
import * as F from "../vendor/facets.js";
import { pageIdentity } from "../vendor/pageIdentity.js";
import { readManifest, type Reader } from "../vendor/corpusLayout.js";
import { fromCollections, localCaptures } from "./captures.js";
import { planSelection, type CcItem, type Estimate, type ItemText, type Plan, type Selection, type WbItem } from "./plan.js";

export const estimatePath = (domain: string, id: string) => `runs/${domain}/estimates/${id}.json`;
export const planPath = (domain: string, id: string, tier: "cc" | "wb" | "item") => `runs/${domain}/estimates/${id}/${tier}.jsonl.gz`;

/**
 * Rows as gzipped lines, a slice at a time: one string of a whole domain's plan passes the longest a string
 * can be (fda.gov, 1.4 million records, 2026-12-25). The slices are gzip members, which read as one stream.
 */
export function gzLines(rows: readonly unknown[], slice = 100_000): Buffer {
  const out: Buffer[] = [];
  for (let i = 0; i < rows.length; i += slice) out.push(gzipSync((i ? "\n" : "") + rows.slice(i, i + slice).map((x) => JSON.stringify(x)).join("\n")));
  return out.length ? Buffer.concat(out) : gzipSync("");
}

/** The identity prefixes a selection reads: null for the whole domain. */
export function prefixesOf(sel: Selection, hosts: string[]): string[] | null {
  if (sel.scope?.length) return hosts.flatMap((h) => sel.scope!.map((p) => `${h}${p}`));
  if (sel.within?.length) return F.drillRead(sel.within)?.rows ?? null;
  return null;
}

/** A selection checked before it is planned: a refusal is a sentence. */
export function checkSelection(raw: unknown): Selection | { refused: string } {
  const s = (raw ?? {}) as { scope?: unknown; within?: unknown; sources?: unknown };
  if (s.sources !== undefined && s.sources !== "cc") return { refused: `a selection's sources are "cc" (Common Crawl only) or absent (both archives)` };
  const src: Pick<Selection, "sources"> = s.sources === "cc" ? { sources: "cc" } : {};
  if (s.scope !== undefined && s.within !== undefined) return { refused: "a selection is a scope or a zoom of the map, not both" };
  if (s.scope !== undefined) {
    if (!Array.isArray(s.scope) || s.scope.length > 50 || !s.scope.every((p) => typeof p === "string" && p.startsWith("/") && p.length <= 600)) {
      return { refused: "a scope is up to 50 paths, each starting with /" };
    }
    return s.scope.length ? { scope: s.scope as string[], ...src } : { ...src };
  }
  if (s.within !== undefined) {
    const w = F.parseWithin(s.within);
    if (typeof w === "string") return { refused: w };
    return w.length ? { within: w, ...src } : { ...src };
  }
  return { ...src };
}

export async function estimateClone(o: {
  listingStore: MergeStore;
  corpus: Reader & { write(path: string, data: Buffer | string, contentType?: string): Promise<void> };
  domain: string;
  listing: string;
  /** The corpus's current version, or null when it has none. */
  version: number | null;
  selection: Selection;
  id: string;
  /**
   * What is known about some keys beyond the listing (2026-12-22): `skip`, a document the corpus holds
   * under another address (drop it); `primary`, the publisher's own addresses to try when the Archive
   * cannot serve it (home-fetch §10). Applied to the plan after it is made; the selection is unchanged.
   */
  overlay?: { name: string; rows: ReadonlyMap<string, OverlayRow> };
}): Promise<Plan | { refused: string }> {
  const dir = `corpora/${o.domain}/archive/${o.listing}/`;
  let a;
  try {
    a = await artifact(o.listingStore, dir);
  } catch (e) {
    if (e instanceof NoCubes) return { refused: "this listing was merged before its files had a map (artifact version 1): list the domain again to plan a clone from its files" };
    throw e;
  }
  const hosts = a.domain.hosts.map(([h]) => h);
  const prefixes = prefixesOf(o.selection, hosts);
  const files = await filesFor(o.listingStore, a, prefixes);
  const held = new Map<string, string>();
  const holds = async (range?: { low: string; high: string }) => {
    if (o.version === null) return;
    const { rows } = await readManifest(o.corpus, o.domain, o.version, range);
    for (const r of rows) {
      const key = r.key;
      if (key && (!held.has(key) || held.get(key)! < r.capturedAt)) held.set(key, r.capturedAt);
    }
  };
  await holds(prefixes?.length ? { low: [...prefixes].sort()[0], high: `${[...prefixes].sort().at(-1)}\u{10FFFF}` } : undefined);
  // The public collections that cover the domain, where its captures in them have been read (corpusCollections.ts).
  // A document the overlay drops or reads from an Internet Archive item is not looked for in them.
  const captures = await localCaptures(o.listingStore, o.domain);
  let out: Plan;
  try {
    // A document may be held where its publisher keeps it now, outside the selection's own addresses.
    if (captures.files.length && prefixes?.length && o.overlay) {
      let low: string | null = null;
      let high = "";
      for (const row of o.overlay.rows.values()) {
        for (const u of row.primary ?? []) {
          const id = pageIdentity(u);
          if (low === null || id < low) low = id;
          if (id > high) high = id;
        }
      }
      if (low !== null) await holds({ low, high: `${high}\u{10FFFF}` });
    }
    out = await planSelection({
      c: a.c, files, domain: o.domain, listing: o.listing, artifact: a.index.artifact, selection: o.selection, held, hoist: a.domain.hoist,
      ...(captures.files.length ? {
        collections: (wanted: readonly WbItem[]) => fromCollections(a.c, captures.files, wanted.filter((x) => {
          const row = o.overlay?.rows.get(x.key);
          return !row?.skip && !itemOf(row?.item);
        }), { held, twins: (key) => o.overlay?.rows.get(key)?.primary }),
      } : {}),
    });
  } finally {
    captures.close();
  }
  if (o.overlay) applyOverlay(out, o.overlay);
  await o.corpus.write(planPath(o.domain, o.id, "cc"), gzLines(out.cc), "application/gzip");
  await o.corpus.write(planPath(o.domain, o.id, "wb"), gzLines(out.wb), "application/gzip");
  if (out.items?.length) await o.corpus.write(planPath(o.domain, o.id, "item"), gzLines(out.items), "application/gzip");
  await o.corpus.write(estimatePath(o.domain, o.id), JSON.stringify({ id: o.id, at: new Date().toISOString(), version: o.version, ...out.estimate }, null, 1), "application/json");
  return out;
}

/** A written plan, read back for the run. */
export async function readPlan(r: Reader, domain: string, id: string): Promise<(Plan & { estimate: Estimate & { id: string; version: number | null } }) | null> {
  const e = await r.read(estimatePath(domain, id));
  if (!e) return null;
  const lines = async (tier: "cc" | "wb" | "item") => {
    const b = await r.read(planPath(domain, id, tier));
    const text = b ? gunzipSync(b).toString("utf8") : "";
    return text ? text.split("\n").map((l) => JSON.parse(l)) : [];
  };
  const items: ItemText[] = await lines("item");
  return { estimate: JSON.parse(e.toString("utf8")), cc: await lines("cc"), wb: await lines("wb"), ...(items.length ? { items } : {}) };
}

/**
 * What an overlay knows about one key beyond the listing: `skip`, why to drop it ("held as <address>", or any other reason, which the estimate's sentence repeats);
 * `primary`, the publisher's own addresses to try when the Archive cannot serve it (home-fetch §10);
 * `item`, an Internet Archive item file that is this document (read in the cloud instead of a replay).
 */
export interface OverlayRow {
  skip?: string;
  primary?: string[];
  item?: { id: string; file: string; text: string; at: string };
}

/** An archive.org identifier, and a file name inside an item: no scheme, no `..`, no leading slash. */
const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const okFile = (f: unknown): f is string => typeof f === "string" && f.length > 0 && f.length <= 300 && !f.startsWith("/") && !f.split("/").includes("..") && !/[\u0000-\u001f?#]/.test(f);

/** An overlay row's item, checked; null when it is not one this cloner may read. */
export function itemOf(v: unknown): OverlayRow["item"] | null {
  const x = v as { id?: unknown; file?: unknown; text?: unknown; at?: unknown } | null;
  if (!x || typeof x.id !== "string" || !ITEM_ID.test(x.id) || !okFile(x.file) || !okFile(x.text)) return null;
  const at = typeof x.at === "string" && !Number.isNaN(Date.parse(x.at)) ? new Date(x.at).toISOString() : null;
  if (!at) return null;
  return { id: x.id, file: x.file, text: x.text, at };
}

/**
 * An overlay applied to a plan: items whose key it skips are dropped from both sources; Wayback items
 * with an `item` move to the item plan (no replay job is made for them); the others get their primary
 * addresses. The estimate says so (`overlay`, `fetch.item`) and its counts and sentence follow.
 */
export function applyOverlay(out: Plan, overlay: { name: string; rows: ReadonlyMap<string, OverlayRow> }): void {
  // Why each was dropped, counted for the sentence: "held as <address>" is one reason whatever the address.
  const why = new Map<string, number>();
  const kept = (x: { key: string }) => {
    const s = overlay.rows.get(x.key)?.skip;
    if (!s) return true;
    const r = /^held as /.test(s) ? "held under another address" : s;
    why.set(r, (why.get(r) ?? 0) + 1);
    return false;
  };
  out.cc = out.cc.filter(kept);
  out.wb = out.wb.filter(kept);
  const skipped = [...why.values()].reduce((a, n) => a + n, 0);
  const items: ItemText[] = [];
  out.wb = out.wb.filter((x) => {
    const it = itemOf(overlay.rows.get(x.key)?.item);
    if (!it) return true;
    items.push({ key: x.key, url: x.url, item: it.id, file: it.file, text: it.text, at: it.at, month: it.at.slice(0, 7), cls: x.cls });
    return false;
  });
  let primary = 0;
  for (const x of out.wb) {
    const p = overlay.rows.get(x.key)?.primary?.filter((u) => /^https?:\/\//.test(u));
    if (p?.length) {
      x.primary = p;
      primary++;
    }
  }
  const e = out.estimate;
  e.fetch.cc.docs = out.cc.length;
  e.fetch.wayback.docs = out.wb.length;
  const classes = (xs: { cls: string }[]) => {
    const m: Record<string, number> = {};
    for (const x of xs) m[x.cls] = (m[x.cls] ?? 0) + 1;
    return m;
  };
  e.fetch.cc.byClass = classes(out.cc);
  e.fetch.wayback.byClass = classes(out.wb);
  if (items.length) {
    out.items = [...(out.items ?? []), ...items];
    e.fetch.item = { docs: out.items.length, items: [...new Set(out.items.map((x) => x.item))].sort() };
  }
  e.overlay = { name: overlay.name, skipped, primary, ...(items.length ? { item: items.length } : {}) };
  if (skipped || primary) {
    const drops = [...why].sort((a, b) => b[1] - a[1]).map(([r, n]) => `${n} dropped as ${r}`);
    e.sentence += `; overlay ${overlay.name}: ${[...drops, `${primary} with the publisher's own addresses to try`].join(", ")}${skipped ? `; ${(out.cc.length + out.wb.length + (out.items?.length ?? 0)).toLocaleString("en-US")} left to read` : ""}`;
  }
  if (items.length) {
    const ids = e.fetch.item!.items;
    e.sentence += `; ${items.length} read instead from the text files of ${ids.length === 1 ? `the Internet Archive item ${ids[0]}` : `${ids.length} Internet Archive items`}, in the cloud (no replay job)`;
  }
}
