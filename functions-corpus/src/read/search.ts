/**
 * Keyword search within a selection of a version, from the published files alone (PLAN, "Step 6a").
 *
 * 1. **The selection:** the version's manifest chunks for the selection's identity range
 *    (corpusLayout.ts `readManifest` with a range), filtered by its prefixes. That is every page the
 *    version holds there, each with its part and its address (`shard`, `line`).
 * 2. **The plan** (keys.ts): what the postings decide exactly, what narrows, whether text is read.
 * 3. **Each segment** (segment.ts; the version's, tiers.ts) answers the plan for its parts' selected pages; exact
 *    exclusions are subtracted; `site:` filters the URL as domainCorpus does.
 * 4. **The gate,** only when the plan says so: each candidate's text is read and `matchesQuery`
 *    decides, as it does for every hit googlong shows.
 *
 * Zero means zero; there is no ranking and no cap: every page that matches is returned, in identity
 * order. What a remote reader would fetch is counted at each step (`cost`).
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { promisify } from "node:util";
import { gunzip, gunzipSync, gzipSync } from "node:zlib";
import { matchesQuery, parseQuery } from "../vendor/query.js";
import { readMeta, textPath, type Chunk, type RangeReader, type Reader } from "../vendor/corpusLayout.js";
import { planOf, siteOk } from "./keys.js";
import { ahead } from "./copies.js";
import { addCost, docOf, evalCond, type Cost } from "./segment.js";
import { segmentDoc, segmentsFor } from "./tiers.js";

export interface Row {
  /** The text's id (sha256 of the text, as the manifest names it). */
  id: string;
  key: string;
  words: number;
  url: string;
  title: string;
  part: string;
  shard: number;
  line: number;
  tokensEst: number;
  /** When the page was captured, as the manifest has it. */
  capturedAt?: string;
  /** Layout 3: the stored line is another address's, so the segment's title and URL keys are not this row's. */
  borrowed?: true;
  /** Layout 3: the text's gzip member, by byte range in its shard (a row of layout 1 or 2 has none). */
  off?: number;
  len?: number;
}

export interface Selection {
  /** Identity prefixes (host + path, as the map's tiles and a scope over hosts give them); none: the whole version. */
  prefixes?: string[];
}

/** A manifest line as a Row: the fields a reader uses, and the member's range when the line has one. */
export function manifestRow(x: Row & { capturedAt?: string }): Row {
  return {
    id: x.id, key: x.key, words: x.words, url: x.url, title: x.title, part: x.part, shard: x.shard, line: x.line, tokensEst: x.tokensEst,
    ...(x.capturedAt ? { capturedAt: x.capturedAt } : {}),
    ...(x.borrowed ? { borrowed: true as const } : {}),
    ...(typeof x.off === "number" && typeof x.len === "number" ? { off: x.off, len: x.len } : {}),
  };
}

/** The pages a version holds in a selection, and what reading the manifest for them cost. */
export async function selectionRows(r: Reader, domain: string, version: number, sel: Selection): Promise<{ rows: Row[]; cost: Cost }> {
  const metaBuf = await r.read(`corpora/${domain}/v${version}/meta.json`);
  if (!metaBuf) throw new Error(`version ${version} of ${domain} has no meta.json`);
  const meta = JSON.parse(metaBuf.toString("utf8")) as { layout: number; chunks: Chunk[] };
  if (meta.layout !== 2 && meta.layout !== 3) throw new Error("a layout-1 version is read whole by the existing reader");
  let cost: Cost = { bytes: metaBuf.length, requests: 1 };
  const ps = sel.prefixes?.length ? [...sel.prefixes].sort() : null;
  const low = ps ? ps[0] : "";
  const high = ps ? `${ps[ps.length - 1]}\u{10FFFF}` : "\u{10FFFF}";
  const rows: Row[] = [];
  for (const ch of meta.chunks.filter((x) => x.last >= low && x.first < high)) {
    const b = await r.read(ch.path);
    if (!b) throw new Error(`manifest chunk ${ch.path} is missing`);
    cost = addCost(cost, { bytes: b.length, requests: 1 });
    for (const l of gunzipSync(b).toString("utf8").split("\n")) {
      if (!l) continue;
      const x = JSON.parse(l) as { id: string; key: string; url: string; title: string; part: string; shard: number; line: number; tokensEst: number; words: number; capturedAt?: string; borrowed?: true; off?: number; len?: number };
      if (ps && !ps.some((p) => x.key.startsWith(p))) continue;
      rows.push(manifestRow(x));
    }
  }
  void readMeta;
  return { rows, cost };
}

export interface SearchResult {
  /** The matching pages, in identity order. */
  rows: Row[];
  selected: number;
  candidates: number;
  verified: boolean;
  cost: {
    manifest: Cost;
    index: Cost;
    /** The candidates' text as the shards are today (a whole gzip shard per shard touched). */
    text: Cost;
    /** The same, were each document its own gzip member, read by range. */
    textByDocument: Cost;
  };
  /** Segments read, and whether the version's own `v{n}.json` named them (tiers.ts). */
  segments: number;
  fromVersionIndex: boolean;
}

/**
 * A shard that holds more than this many of the wanted texts is read whole instead of member by member.
 * **A guess, not a measurement:** a ranged read is a request a document (about 4 KB), a whole shard one
 * request of about 4.3 MB, so a shard of which most is wanted is cheaper whole, and one of which a
 * few documents are wanted is cheaper by range; where they cross has not been measured against the
 * live bucket (PLAN, "S13"). 32 keeps a page of 20 results on the range path and a count over
 * thousands of matches on the shard path, which is what both need.
 */
export const RANGE_MEMBERS_MAX = 32;
/** Ranged reads of one shard in flight at once. */
export const RANGE_PARALLEL = 16;
/** Shards read at once, as they are stored; each is unpacked only in its turn. */
export const SHARDS_AT_ONCE = 4;
const UNZIP_AHEAD = 3;
const unzip = promisify(gunzip) as (b: Buffer) => Promise<Buffer>;

const canRange = (r: Reader): r is RangeReader => typeof (r as Partial<RangeReader>).readRange === "function";

/**
 * The texts of these pages, by part and shard. A layout-3 shard from which few texts are wanted is
 * read by range, each text's own gzip member (`off`, `len`), when the reader can (`readRange`):
 * a few KB, not the shard. Every other shard (layout 1 or 2, a reader without ranges, or most of the
 * shard wanted) is read once, whole. Either way the text is the stored line's, and a member that is
 * not the document the row names, or a range the object does not hold, throws.
 */
export async function* texts(r: Reader, domain: string, version: number, rows: Row[], cost: { text: Cost; textByDocument: Cost }, opt: { rangeMembersMax?: number } = {}) {
  const by = new Map<string, Row[]>();
  for (const x of rows) {
    const k = `${x.part}\u0000${x.shard}`;
    let list = by.get(k);
    if (!list) by.set(k, (list = []));
    list.push(x);
  }
  const rangeMax = opt.rangeMembersMax ?? RANGE_MEMBERS_MAX;
  const read = async (group: Row[]): Promise<{ group: Row[]; path: string; members?: { rs: Row[]; b: Buffer }[]; whole?: Buffer }> => {
    const path = textPath(domain, version, group[0] as never);
    if (canRange(r) && group.every((x) => typeof x.off === "number" && typeof x.len === "number")) {
      const members = new Map<string, Row[]>();
      for (const x of group) {
        const k = `${x.off}+${x.len}`;
        let list = members.get(k);
        if (!list) members.set(k, (list = []));
        list.push(x);
      }
      if (members.size <= rangeMax) {
        const got: { rs: Row[]; b: Buffer }[] = [];
        for await (const x of ahead([...members.values()], RANGE_PARALLEL, async (rs) => {
          const { off, len } = rs[0] as { off: number; len: number };
          const b = await r.readRange(path, off, len);
          if (!b) throw new Error(`text shard ${path} is missing`);
          if (b.length !== len) throw new Error(`text member ${path} @${off}+${len}: ${b.length} bytes came back`);
          return { rs, b };
        })) got.push(x);
        return { group, path, members: got };
      }
    }
    const b = await r.read(path);
    if (!b) throw new Error(`text shard ${path} is missing`);
    return { group, path, whole: b };
  };
  for await (const { group, path, members, whole } of ahead([...by.values()], SHARDS_AT_ONCE, read)) {
    if (members) {
      // Unzipped off the main thread and a few ahead, never all: one page may be millions of words.
      for await (const { rs, b, text } of ahead(members, UNZIP_AHEAD, async (x) => ({ ...x, text: await unzip(x.b) }))) {
        cost.text = addCost(cost.text, { bytes: b.length, requests: 1 });
        cost.textByDocument = addCost(cost.textByDocument, { bytes: b.length, requests: 1 });
        const d = JSON.parse(text.toString("utf8")) as { id?: string; text?: string };
        for (const x of rs) {
          if (d.id !== x.id) throw new Error(`${path} @${x.off}+${x.len} is not document ${x.id}`);
          yield { row: x, title: x.title, text: d.text ?? "" };
        }
      }
      continue;
    }
    const b = whole!;
    cost.text = addCost(cost.text, { bytes: b.length, requests: 1 });
    const lines = (await unzip(b)).toString("utf8").split("\n");
    for (const x of group) {
      const raw = lines[x.line];
      cost.textByDocument = addCost(cost.textByDocument, { bytes: gzipSync(raw ?? "").length, requests: 1 });
      const d = JSON.parse(raw ?? "null") as { text?: string } | null;
      // The address's own title: a stored line may be another address's (layout 3, borrowed).
      yield { row: x, title: x.title, text: d?.text ?? "" };
    }
  }
}

/** Search a selection of a version with googlong's grammar; `indexDir(part)` is where that part's segment is. */
export async function searchSelection(o: {
  c: DuckDBConnection;
  reader: Reader;
  /** Where a segment (a part's, or a merged one) is as a local directory, by its name. */
  indexDir: (segment: string) => string;
  domain: string;
  version: number;
  selection: Selection;
  query: string;
  /** Called with every text the gate read, and whether the page matched (the keyword search counts occurrences from them). */
  onText?: (t: { row: Row; title: string; text: string }, matched: boolean) => void;
}): Promise<SearchResult> {
  const sel = await selectionRows(o.reader, o.domain, o.version, o.selection);
  const p = parseQuery(o.query);
  const plan = planOf(p);
  const footers = new Set<string>();
  let index: Cost = { bytes: 0, requests: 0 };
  // The version's segments (tiers.ts): its v{n}.json, else each part's own. A row is found in the
  // segment holding its part, at its part's ordinal there.
  const segs = await segmentsFor(o.reader, o.domain, o.version, [...new Set(sel.rows.map((x) => x.part))]);
  const bySeg = new Map<string, { ord: number; row: Row }[]>();
  const candidates: Row[] = [];
  // Decided by the gate over their text, never by a segment: a layout-3 row whose stored line is
  // another address's (the segment's title and URL keys are the line's), and a row of a part no
  // segment holds (a layout-1 version's carried text).
  const borrowed: Row[] = [];
  for (const x of sel.rows) {
    const w = segs.where.get(x.part);
    if (x.borrowed || !w) {
      if (siteOk(x.url, plan.sites)) borrowed.push(x);
      continue;
    }
    // Pushed, never copied: a tier-2 segment holds a million rows.
    let list = bySeg.get(w.name);
    if (!list) bySeg.set(w.name, (list = []));
    list.push({ ord: w.ord, row: x });
  }
  for (const [name, rows] of bySeg) {
    const dir = o.indexDir(name);
    const got = await evalCond(o.c, dir, plan.cond, footers);
    index = addCost(index, got.cost);
    const minus = new Set<number>();
    for (const keys of plan.minus) {
      const m = await evalCond(o.c, dir, { exact: keys }, footers);
      index = addCost(index, m.cost);
      if (m.docs !== "all") for (const d of m.docs) minus.add(d);
    }
    for (const { ord, row: x } of rows) {
      const d = segmentDoc(ord, docOf(x.shard, x.line));
      if (got.docs !== "all" && !got.docs.has(d)) continue;
      if (minus.has(d)) continue;
      if (!siteOk(x.url, plan.sites)) continue;
      candidates.push(x);
    }
  }
  const cost = { manifest: sel.cost, index, text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
  let out = candidates;
  const check = plan.verify ? [...candidates, ...borrowed] : borrowed;
  if (check.length) {
    out = plan.verify ? [] : [...candidates];
    for await (const t of texts(o.reader, o.domain, o.version, check, cost)) {
      const ok = matchesQuery(p, { title: t.title, url: t.row.url, text: t.text });
      if (ok) out.push(t.row);
      o.onText?.(t, ok);
    }
  }
  out.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  return { rows: out, selected: sel.rows.length, candidates: candidates.length + borrowed.length, verified: plan.verify, cost, segments: bySeg.size, fromVersionIndex: segs.fromFile };
}

/** The control: every page of the selection read whole and the gate applied, no index. */
export async function scanSelection(o: { reader: Reader; domain: string; version: number; selection: Selection; query: string }): Promise<{ rows: Row[]; cost: Cost }> {
  const sel = await selectionRows(o.reader, o.domain, o.version, o.selection);
  const p = parseQuery(o.query);
  const cost = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
  const out: Row[] = [];
  for await (const t of texts(o.reader, o.domain, o.version, sel.rows, cost)) {
    if (siteOk(t.row.url, p.sites) && matchesQuery(p, { title: t.title, url: t.row.url, text: t.text })) out.push(t.row);
  }
  out.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
  return { rows: out, cost: addCost(sel.cost, cost.text) };
}
