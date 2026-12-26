/**
 * A version's index read through its held file (heldFile.ts; PLAN, "The held file"): a page is its row in the manifest,
 * a number, until it is shown. The answers are exactIndex.ts's, by the same rules (copies.ts for a copy, the gate for what the
 * postings leave open). The rows of a branch or a `site:` are known from where hosts and folders begin (branches.ts).
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import type { Chunk, Reader } from "../vendor/corpusLayout.js";
import { ahead, copiesName, docsOf, leavesOf, verdictOf, type Leaf, type Verdict } from "./copies.js";
import { rowsWithin, runsOfSites } from "./branches.js";
import { SEGMENTS_AT_ONCE, decide, type Relaxed } from "./exactIndex.js";
import type { HeldTable } from "./heldFile.js";
import type { Plan } from "./keys.js";
import { manifestRow, texts, type Row } from "./search.js";
import { addCost, evalCond, type Cost } from "./segment.js";
import type { SegmentRef } from "./tiers.js";

const ORD = 4_294_967_296;

const unzip = promisify(gunzip) as (b: Buffer) => Promise<Buffer>;

/** The held file does not say what the manifest says: it is not to be used. */
export class HeldWrong extends Error {}

/** The lines of a chunk by their numbers (in order), parsed. */
export function linesAt(b: Buffer, wanted: readonly number[]): unknown[] {
  const out: unknown[] = [];
  let line = 0;
  let from = 0;
  for (const w of wanted) {
    for (; line < w && from < b.length; line++) {
      const nl = b.indexOf(10, from);
      from = nl === -1 ? b.length : nl + 1;
    }
    const nl = b.indexOf(10, from);
    if (from >= b.length) throw new HeldWrong(`a manifest chunk has no line ${w}`);
    out.push(JSON.parse(b.toString("utf8", from, nl === -1 ? b.length : nl)));
  }
  return out;
}

/** Branches kept, for searches within them. */
const BRANCHES_KEPT = 8;

export async function rowIndex(o: {
  c: DuckDBConnection;
  reader: Reader;
  indexDir: (segment: string) => string;
  domain: string;
  version: number;
  table: HeldTable;
  chunks: readonly Chunk[];
  segments: readonly SegmentRef[];
  /** URL path prefixes; empty: the whole version. */
  prefixes: readonly string[];
  onText?: (t: { row: Row; title: string; text: string }, matched: boolean) => void;
  relaxAbove?: { candidates: number; shards: number };
}) {
  const h = o.table;
  const none = (): Cost => ({ bytes: 0, requests: 0 });
  const cost = { manifest: none(), held: none(), lines: none(), index: none(), text: none() };
  const starts: number[] = [];
  let rows = 0;
  for (const ch of o.chunks) {
    starts.push(rows);
    rows += ch.rows;
  }
  if (rows !== h.docs) throw new HeldWrong(`the manifest's chunks have ${rows} rows, the held file ${h.docs}`);

  let branch: { mask: Uint8Array; docs: number } | undefined;
  if (o.prefixes.length) {
    const id = [...o.prefixes].sort().join("\n");
    branch = h.branches.get(id);
    if (!branch) {
      const mask = new Uint8Array(h.docs);
      const read = (bytes: number) => (cost.manifest = addCost(cost.manifest, { bytes, requests: 1 }));
      for (const [from, to] of await rowsWithin({ runs: h.runs, docs: h.docs, chunks: o.chunks, starts, reader: o.reader, onRead: read }, o.prefixes)) mask.fill(1, from, to);
      branch = { mask, docs: mask.reduce((n, x) => n + x, 0) };
      h.branches.set(id, branch);
      for (const k of h.branches.keys()) if (h.branches.size > BRANCHES_KEPT) h.branches.delete(k);
    }
  }
  /** The run a row is in. */
  const runOf = (r: number) => {
    let lo = 0;
    let hi = h.runs.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (h.runs[m][1] <= r) lo = m;
      else hi = m - 1;
    }
    return lo;
  };

  /** The rows read so far, by number, and the numbers by identity. */
  const rowOf = new Map<number, Row>();
  const numberOf = new Map<string, number>();
  const fetchRows = async (ids: readonly number[]) => {
    const want = Uint32Array.from(new Set(ids.filter((r) => !rowOf.has(r)))).sort();
    const byChunk: { chunk: number; at: number[] }[] = [];
    let i = 0;
    for (const r of want) {
      while (i + 1 < starts.length && starts[i + 1] <= r) i++;
      const last = byChunk.at(-1);
      if (last?.chunk === i) last.at.push(r - starts[i]);
      else byChunk.push({ chunk: i, at: [r - starts[i]] });
    }
    for await (const { chunk, at, b, text } of ahead(byChunk, 8, async (x) => {
      const b = await o.reader.read(o.chunks[x.chunk].path);
      return { ...x, b, text: b && (await unzip(b)) };
    })) {
      if (!b || !text) throw new Error(`manifest chunk ${o.chunks[chunk].path} is missing`);
      cost.manifest = addCost(cost.manifest, { bytes: b.length, requests: 1 });
      linesAt(text, at).forEach((x, k) => {
        const r = starts[chunk] + at[k];
        const row = manifestRow(x as Row);
        // The file and the manifest say where the text is, each on its own.
        if (row.part !== h.parts[h.part[r]] || row.shard * 65_536 + row.line !== h.addr[r] || !row.key.startsWith(h.runs[runOf(r)][0])) throw new HeldWrong(`row ${r} is not the manifest's`);
        rowOf.set(r, row);
        numberOf.set(row.key, r);
      });
    }
  };
  const shardsOf = (ids: readonly number[]): Set<string> => {
    const seen = new Set<number>();
    for (const r of ids) seen.add(h.part[r] * 65_536 + Math.floor(h.addr[r] / 65_536));
    return new Set([...seen].map((x) => `${h.parts[Math.floor(x / 65_536)]}\0${x % 65_536}`));
  };
  const textsOf = async function* (ids: readonly number[]) {
    await fetchRows(ids);
    const c2 = { text: none(), textByDocument: none() };
    yield* texts(o.reader, o.domain, o.version, [...new Set(ids)].map((r) => rowOf.get(r)!), c2);
    cost.text = addCost(cost.text, c2.text);
  };

  const footers = new Set<string>();
  const candidates = async (plan: Plan, verify: boolean) => {
    const sure: number[] = [];
    const check: number[] = [];
    const out = verify ? check : sure;
    const sites = plan.sites.length ? runsOfSites(h.runs, plan.sites) : null;
    const wanted = (r: number) => (!branch || branch.mask[r] === 1) && (!sites || sites[runOf(r)]);
    const conds = [plan.cond, ...plan.minus.map((exact) => ({ exact }))];
    const leaves = conds.flatMap(leavesOf);
    const docsIn = async (dir: string) => {
      const m = new Map<Leaf, Set<number> | "all">();
      for (const l of leaves) {
        const r = await evalCond(o.c, dir, l, footers);
        cost.index = addCost(cost.index, r.cost);
        m.set(l, r.docs);
      }
      return m;
    };
    const names = copiesName(o.version);
    const nothing = new Map<Leaf, Set<number> | "all">();
    const [ownDocs, lineDocs] = h.copyRow.length ? await Promise.all([docsIn(o.indexDir(names.own)), docsIn(o.indexDir(names.line))]) : [nothing, nothing];
    const has = (s: Set<number> | "all" | undefined, d: number) => s === "all" || !!s?.has(d);
    for await (const { s, docs } of ahead(o.segments, SEGMENTS_AT_ONCE, async (s) => ({ s, docs: await docsIn(o.indexDir(s.name)) }))) {
      const got = docsOf(plan.cond, (l) => docs.get(l)!);
      const minus = conds.slice(1).map((x) => docsOf(x, (l) => docs.get(l)!) as Set<number>);
      const parts = s.parts.map((p) => h.partNo.get(p));
      /** The lines: each is the page's it was written for, where the version still holds that page. */
      const take = (row1: number, g: number) => {
        if (row1 && wanted(row1 - 1) && !minus.some((m) => m.has(g))) out.push(row1 - 1);
      };
      if (got === "all")
        parts.forEach((p, ord) => {
          if (p !== undefined) h.shards[p].lines.forEach((n, shard) => {
            for (let line = 0; line < n; line++) take(h.rowAt[h.shards[p].from[shard] + line], ord * ORD + shard * 65_536 + line);
          });
        });
      else
        for (const g of got) {
          const p = parts[Math.floor(g / ORD)];
          if (p === undefined) continue;
          const addr = g % ORD;
          const shard = Math.floor(addr / 65_536);
          const line = addr % 65_536;
          if (line < (h.shards[p].lines[shard] ?? 0)) take(h.rowAt[h.shards[p].from[shard] + line], g);
        }
      // The copies there, by copies.ts's rules.
      const seen = leaves.map((l) => ({ l, own: ownDocs.get(l), line: lineDocs.get(l), docs: docs.get(l) }));
      const at = new Map(seen.map((x) => [x.l, x]));
      parts.forEach((p, ord) => {
        if (p === undefined) return;
        for (const i of h.copiesOf[p]) {
          const r = h.copyRow[i];
          if (!wanted(r)) continue;
          const g = ord * ORD + h.addr[r];
          const n = h.copyN[i];
          const leaf = (l: Leaf): Verdict => {
            if (!n) return 1;
            const x = at.get(l)!;
            if (has(x.own, n - 1)) return 2;
            if (!has(x.docs, g)) return 0;
            return h.copyOwner[i] && !has(x.line, n - 1) ? 2 : 1;
          };
          let v = verdictOf(plan.cond, leaf);
          for (const m of conds.slice(1)) if (v) v = Math.min(v, 2 - verdictOf(m, leaf)) as Verdict;
          if (v) (verify || v === 1 ? check : sure).push(r);
        }
      });
    }
    return { sure, check };
  };

  const place = (r: number) => (h.rank ? h.rank[r] : r);
  return {
    corpusDocs: h.docs,
    docCount: branch?.docs ?? h.docs,
    cost,
    /** Every matching page, by its row, in identity order. */
    async answerOf(query: string): Promise<{ ids: number[]; relaxed?: Relaxed }> {
      const d = await decide({ query: query.trim(), candidates, shardsOf, textsOf, idOf: (r) => numberOf.get(r.key)!, relaxAbove: o.relaxAbove, onText: o.onText });
      const ids = Uint32Array.from(d.ids).sort();
      if (h.rank) ids.sort((a, b) => place(a) - place(b));
      return { ids: [...ids], relaxed: d.relaxed };
    },
    shardsOf,
    async eachText(ids: readonly number[], fn: (t: { row: Row; title: string; text: string }) => void) {
      for await (const t of textsOf(ids)) fn(t);
    },
    /** A page's identity, once its row has been read. */
    keyOf: (r: number) => rowOf.get(r)?.key,
    compare: (a: number, b: number) => place(a) - place(b),
  };
}
