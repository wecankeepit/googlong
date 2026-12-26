/**
 * The agent's index on the exact, unranked index (PLAN, "Step 6d"): a `CorpusIndex` (the agent's own
 * shape, vendored as agent-corpus.ts) whose search is the version's segments and whose filter is the
 * version's held-set index, so a question over the whole version never reads the whole manifest.
 *
 * **What the version holds, within the question's scope** (URL path prefixes on any host, as the
 * page's scope is; none: the whole version):
 * - **The held-set files** (one a part, `[address, identity]`, about 76 KB a part
 *   of 10,000). A match is a held address the segment's postings name. An address may hold several
 *   identities (a text stored once, layout 3); the segment indexed the stored line, written for one of
 *   them. Each segment's `lines.parquet` says which (tiers.ts), so an identity that is not its line's
 *   is a copy, decided by copies.ts from its own title and URL and its line's; the few it cannot decide
 *   are decided as search.ts decides a borrowed row: by the gate over the text with the row's own url
 *   and title. The files are read whole whatever the scope, which is applied to the answer: one set of
 *   addresses serves every scope of a version.
 * - **Otherwise** (a segment without `lines.parquet`, built before S11; a version without a held-set
 *   index, layout 2; no `v{n}.json`): the version's manifest, read whole and filtered by path, and
 *   `searchSelection`. Correct, and the cost says what it read (`mode: "manifest"`).
 *
 * **Rows are fetched for what is shown.** A search's answer is identities; the manifest rows (url,
 * title, words, where the text is) are read by identity from the chunks that hold them, for the page
 * of results the model is shown, a listing's page, or a document it reads.
 *
 * **No ranking, no cap.** Every match is counted, in identity order. The tools (corpusAgent.ts) show
 * a page and say the exact total and how to narrow.
 *
 * The agent calls its index synchronously; `prepare` fetches before each tool call what the call
 * reads, and texts are held in a cache bounded by characters.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { parseQuery, normalize, type ParsedQuery } from "../vendor/query.js";
import { chunkFor, readHeld, readMeta, type Chunk, type HeldRef, type Reader } from "../vendor/corpusLayout.js";
import { planOf, relaxedOf, siteOk, type Plan } from "./keys.js";
import { ahead, buildCopies, copiesName, docsOf, leavesOf, verdictOf, type Leaf, type Verdict } from "./copies.js";
import { addCost, evalCond, type Cost } from "./segment.js";
import { manifestRow, searchSelection, selectionRows, texts, type Row } from "./search.js";
import { segmentDoc, segmentsFor, type SegmentRef } from "./tiers.js";
import { gate } from "./words.js";

export interface AgentDoc {
  rowid: number;
  id: string;
  url: string;
  title: string;
  words: number;
}

/** Text held at most, in characters (two bytes each in V8): 50M characters is about 100 MB. */
export const TEXT_CACHE_CHARS = 50_000_000;
const ORD = 4_294_967_296;

/** What was not checked, where the exact answer would have read too much text. */
export type Relaxed = { parsed: ParsedQuery; conditions: string[]; described: string[]; candidates: number; shards: number };

/**
 * A query's answer from its candidates: those the postings and titles decide, and the others by the gate over their text, or, where that is
 * too much text (`relaxAbove`), the answer to the query with its phrases relaxed to their words. Not in order, and one may be there twice.
 */
export async function decide<Id>(o: {
  query: string;
  candidates: (plan: Plan, verify: boolean) => Promise<{ sure: Id[]; check: Id[] }>;
  shardsOf: (ids: readonly Id[]) => Set<string>;
  textsOf: (ids: readonly Id[]) => AsyncIterable<{ row: Row; title: string; text: string }>;
  idOf: (row: Row) => Id;
  relaxAbove?: { candidates: number; shards: number };
  onText?: (t: { row: Row; title: string; text: string }, matched: boolean) => void;
}): Promise<{ ids: Id[]; relaxed?: Relaxed }> {
  let relaxed: Relaxed | undefined;
  let p = parseQuery(o.query);
  let plan = planOf(p);
  let { sure, check } = await o.candidates(plan, plan.verify);
  // Too much text to read to check an exact phrase: answer with the phrases relaxed to their words.
  const cap = o.relaxAbove;
  const shards = cap && plan.verify ? o.shardsOf(check).size : 0;
  const rel = cap && plan.verify && (check.length > cap.candidates || shards > cap.shards) ? relaxedOf(p) : null;
  if (rel) {
    relaxed = { parsed: rel.parsed, conditions: rel.conditions, described: rel.described, candidates: check.length, shards };
    p = rel.parsed;
    plan = { ...planOf(p), verify: false };
    ({ sure, check } = await o.candidates(plan, false));
  }
  // What the postings and the titles cannot decide: the gate over the text, with the row's own url and title.
  if (check.length)
    for await (const t of o.textsOf(check)) {
      const ok = gate(p, { title: t.title, url: t.row.url, text: t.text });
      if (ok) sure.push(o.idOf(t.row));
      o.onText?.(t, ok);
    }
  return { ids: sure, relaxed };
}

/** The agent's id for a row: the text's id, or for another address of a shared text, the text's id and the address's. */
export const agentId = (r: { id: string; key: string; borrowed?: true }) => (r.borrowed ? `${r.id}@${createHash("sha1").update(r.key).digest("hex").slice(0, 10)}` : r.id);
/** The path of an identity (host and path, no scheme): what a prefix is matched against. */
export const pathOf = (key: string) => {
  const i = key.indexOf("/");
  return i < 0 ? "/" : key.slice(i);
};

export interface ExactAnswer {
  /** Every matching identity, in identity order. */
  keys: string[];
  total: number;
  /**
   * Set when the exact answer would have read too much text (`relaxAbove`): `keys` then answer the
   * relaxed query, not the one asked, and the caller must say so.
   */
  relaxed?: Relaxed;
}

/** An identity whose text is stored on another identity's line. */
interface Copy {
  key: string;
  part: string;
  addr: number;
  /** Its number in the copies' segments; absent: not there, so only its text decides it. */
  n?: number;
  /** The version still holds the line's owner, so its title and URL are known. */
  owner: boolean;
}
/** What a version holds: the same for every query and scope, so an instance may keep it. */
export interface Base {
  /** part → address → its identity, or its identities where it has several: an array for each of millions would cost more than the keys' own room. */
  held: Map<string, Map<number, string | string[]>>;
  /** part → its copies. */
  copies: Map<string, Copy[]>;
  /** The identities that are copies. */
  copied: Set<string>;
  own: string;
  line: string;
  docCount: number;
  /** How many of them each scope asked for holds. */
  counted: Map<string, number>;
  cost: { held: Cost; lines: Cost };
}
/** Kept bases, by domain and version; the caller's, for its process's life. */
export type BaseCache = Map<string, Promise<Base>>;
const BASES_KEPT = 2;
/** Segments whose postings are read at once: one's answer to a common word is a set of up to all its documents. */
export const SEGMENTS_AT_ONCE = 4;
export const listOf = (v: string | string[] | undefined): readonly string[] => (v === undefined ? [] : typeof v === "string" ? [v] : v);
/**
 * Each row of a query, a block at a time: the rows of a whole version's keys as JavaScript arrays at
 * once were the search's largest use of memory. The result is whole before the first block is read
 * (`run`, not `stream`): searches share a connection, and another's query would end a stream.
 */
async function eachRow(c: DuckDBConnection, sql: string, fn: (row: readonly unknown[]) => void) {
  const res = await c.run(sql);
  for (;;) {
    const chunk = await res.fetchChunk();
    if (!chunk || chunk.rowCount === 0) return;
    for (const row of chunk.getRows()) fn(row);
  }
}

type ManifestLine = Row & { key: string; capturedAt?: string };
/** More of a chunk's rows than this are found by reading all its lines. */
const FOUND_BY_KEY_MAX = 64;
/**
 * The lines of a manifest chunk that are these identities'. A chunk is some 100,000 lines and a page of results wants
 * a few of them, so a few are looked for by the key as it is written, and only their lines are parsed. A chunk where one
 * is not found that way is read line by line, so a line written otherwise is never a row missing in silence.
 */
export function rowsOf(b: Buffer, ks: ReadonlySet<string>): ManifestLine[] {
  if (ks.size <= FOUND_BY_KEY_MAX) {
    const out: ManifestLine[] = [];
    let all = true;
    for (const k of ks) {
      const as = Buffer.from(`"key":${JSON.stringify(k)}`);
      let found = false;
      for (let i = b.indexOf(as); i !== -1; ) {
        const from = b.lastIndexOf(10, i) + 1;
        const nl = b.indexOf(10, i);
        const to = nl === -1 ? b.length : nl;
        const x = JSON.parse(b.toString("utf8", from, to)) as ManifestLine;
        if (x.key === k) {
          out.push(x);
          found = true;
        }
        i = b.indexOf(as, to);
      }
      if (!found) all = false;
    }
    if (all) return out;
  }
  const out: ManifestLine[] = [];
  for (const l of b.toString("utf8").split("\n")) {
    if (!l) continue;
    const x = JSON.parse(l) as ManifestLine;
    if (ks.has(x.key)) out.push(x);
  }
  return out;
}

/** What a version holds, read from its parts' held files and its segments' lines. */
export async function readBase(o: { c: DuckDBConnection; reader: Reader; indexDir: (segment: string) => string; version: number }, meta: { held: readonly HeldRef[]; chunks: readonly Chunk[] }, segments: readonly SegmentRef[]): Promise<Base> {
  const held: Base["held"] = new Map();
  const spent = { held: { bytes: 0, requests: 0 } as Cost, lines: { bytes: 0, requests: 0 } as Cost };
  let docs = 0;
  const once: Reader = {
    ...o.reader,
    read: async (p) => {
      const b = await o.reader.read(p);
      spent.held = addCost(spent.held, { bytes: b?.length ?? 0, requests: 1 });
      return b;
    },
  };
  for await (const { ref, rows } of ahead(meta.held, 16, async (ref) => ({ ref, rows: await readHeld(once, ref) }))) {
    const m = new Map<number, string | string[]>();
    for (const [a, k] of rows) {
      const l = m.get(a);
      if (l === undefined) m.set(a, k);
      else if (typeof l === "string") m.set(a, [l, k]);
      else l.push(k);
      docs++;
    }
    held.set(ref.part, m);
  }
  // Whose line each held address is: every other identity there is a copy.
  const copies: Base["copies"] = new Map();
  const all: Copy[] = [];
  for (const s of segments) {
    const file = `${o.indexDir(s.name)}/lines.parquet`;
    spent.lines = addCost(spent.lines, { bytes: statSync(file).size, requests: 1 });
    await eachRow(o.c, `SELECT doc, key FROM read_parquet('${file.replace(/'/g, "''")}')`, ([d, k]) => {
      const g = Number(d);
      const part = s.parts[Math.floor(g / ORD)];
      const addr = g % ORD;
      const keys = held.get(part)?.get(addr);
      if (keys === undefined || keys === k) return;
      for (const key of listOf(keys)) {
        if (key === String(k)) continue;
        const x: Copy = { key, part, addr, owner: false };
        all.push(x);
        const l = copies.get(part);
        if (l) l.push(x);
        else copies.set(part, [x]);
      }
    });
  }
  const names = copiesName(o.version);
  let own = o.indexDir(names.own);
  let line = o.indexDir(names.line);
  if (all.length) {
    if (!existsSync(`${own}/segment.json`) || !existsSync(`${line}/segment.json`)) {
      // A version indexed before these existed, or not yet: made here, from its manifest.
      const dir = mkdtempSync(join(tmpdir(), "copies-"));
      own = join(dir, "own");
      line = join(dir, "line");
      await buildCopies(o.c, once, meta.chunks, { own, line }, `q_${createHash("sha1").update(dir).digest("hex").slice(0, 8)}`);
    }
    const numbers = (dir: string, fn: (row: readonly unknown[]) => void) => eachRow(o.c, `SELECT doc, key FROM read_parquet('${dir.replace(/'/g, "''")}/lines.parquet')`, fn);
    const nOf = new Map<string, number>();
    await numbers(own, ([d, k]) => nOf.set(String(k), Number(d)));
    const owned = new Set<number>();
    await numbers(line, ([d]) => owned.add(Number(d)));
    for (const x of all) {
      x.n = nOf.get(x.key);
      x.owner = x.n !== undefined && owned.has(x.n);
    }
  }
  return { held, copies, copied: new Set(all.map((x) => x.key)), own, line, docCount: docs, counted: new Map(), cost: spent };
}

export async function exactIndex(o: {
  c: DuckDBConnection;
  reader: Reader;
  indexDir: (segment: string) => string;
  domain: string;
  version: number;
  /** URL path prefixes; empty: the whole version. */
  scope: { prefixes: string[] };
  lineTerms: (p: ParsedQuery) => string[];
  linesOf: (text: string) => string[];
  /** Called with every text the gate reads to decide a query, and whether the page matched (the keyword search counts from them). */
  onText?: (t: { row: Row; title: string; text: string }, matched: boolean) => void;
  /** Held mode: a query whose candidates the gate would have to read, more than this many or in more than this many shards, is answered relaxed (keys.ts `relaxedOf`). Absent: always exact. */
  relaxAbove?: { candidates: number; shards: number };
  /** Where what the version holds is kept between queries (a version never changes). Absent: read each time. */
  bases?: BaseCache;
}) {
  const t0 = Date.now();
  const cost = { manifest: { bytes: 0, requests: 0 } as Cost, held: { bytes: 0, requests: 0 } as Cost, lines: { bytes: 0, requests: 0 } as Cost, index: { bytes: 0, requests: 0 } as Cost, text: { bytes: 0, requests: 0 } as Cost, peakTextChars: 0 };
  const metaBuf = await o.reader.read(`corpora/${o.domain}/v${o.version}/meta.json`);
  if (!metaBuf) throw new Error(`version ${o.version} of ${o.domain} has no meta.json`);
  cost.manifest = addCost(cost.manifest, { bytes: metaBuf.length, requests: 1 });
  const meta = JSON.parse(metaBuf.toString("utf8")) as { layout: number; docs: number; chunks: Chunk[]; parts: string[]; held?: HeldRef[] };
  void readMeta;
  const segs = await segmentsFor(o.reader, o.domain, o.version, meta.parts);
  const inScope = (k: string) => !o.scope.prefixes.length || o.scope.prefixes.some((p) => pathOf(k).startsWith(p));
  const linesHeld = segs.segments.every((s) => existsSync(`${o.indexDir(s.name)}/lines.parquet`));
  const mode: "held" | "manifest" = meta.layout === 3 && !!meta.held && linesHeld && segs.fromFile ? "held" : "manifest";

  // ---- what the version holds ----
  let base: Base | null = null;
  let selRows: Row[] = [];
  let docCount = 0;
  if (mode === "held") {
        const id = JSON.stringify([o.domain, o.version]);
    // One may be on its way for another caller (a page's warming): this one waits for it, and reads its own only if that one failed.
    for (let kept = o.bases?.get(id); kept && !base; kept = o.bases!.get(id)) {
      base = await kept.catch(() => null);
      if (o.bases!.get(id) !== kept) continue;
      o.bases!.delete(id); // set again: the least lately used goes first
      if (base) o.bases!.set(id, kept);
    }
    if (!base) {
      // An older version's goes before this one is read, not after: a version is searched until its index is replaced, and two whole ones do not fit.
      for (const k of o.bases?.keys() ?? []) {
        const [d, v] = JSON.parse(k) as [string, number];
        if (d === o.domain && v !== o.version) o.bases!.delete(k);
      }
      const p = readBase(o, { held: meta.held!, chunks: meta.chunks }, segs.segments);
      if (o.bases) {
        o.bases.set(id, p);
        for (const k of o.bases.keys()) if (o.bases.size > BASES_KEPT) o.bases.delete(k);
      }
      try {
        base = await p;
      } catch (e) {
        if (o.bases?.get(id) === p) o.bases.delete(id);
        throw e;
      }
      cost.held = addCost(cost.held, base.cost.held);
      cost.lines = addCost(cost.lines, base.cost.lines);
    }
    docCount = base.docCount;
    if (o.scope.prefixes.length) {
      const scope = JSON.stringify([...o.scope.prefixes].sort());
      let n = base.counted.get(scope);
      if (n === undefined) {
        n = 0;
        for (const m of base.held.values()) for (const ks of m.values()) for (const k of listOf(ks)) if (inScope(k)) n++;
        base.counted.set(scope, n);
      }
      docCount = n;
    }
  } else {
    const sel = await selectionRows(o.reader, o.domain, o.version, {});
    cost.manifest = addCost(cost.manifest, sel.cost);
    selRows = sel.rows.filter((r) => inScope(r.key));
    docCount = selRows.length;
  }

  // ---- rows, by identity, read from the chunks that hold them ----
  const rowOf = new Map<string, Row>();
  for (const r of selRows) rowOf.set(r.key, r);
  const fetchRows = async (keys: readonly string[]) => {
    const want = [...new Set(keys)].filter((k) => !rowOf.has(k));
    if (!want.length) return;
    const byChunk = new Map<number, Set<string>>();
    for (const k of want) {
      const i = chunkFor(meta.chunks, k);
      let s = byChunk.get(i);
      if (!s) byChunk.set(i, (s = new Set()));
      s.add(k);
    }
    for await (const got of ahead([...byChunk], 8, async ([i, ks]) => ({ ks, path: meta.chunks[i].path, b: await o.reader.read(meta.chunks[i].path) }))) {
      const { ks, path, b } = got;
      if (!b) throw new Error(`manifest chunk ${path} is missing`);
      cost.manifest = addCost(cost.manifest, { bytes: b.length, requests: 1 });
      for (const x of rowsOf(gunzipSync(b), ks)) rowOf.set(x.key, manifestRow(x));
    }
  };
  const byAgentId = new Map<string, string>();
  const remember = (r: Row) => byAgentId.set(agentId(r), r.key);
  for (const r of selRows) remember(r);

  // ---- texts, cached ----
  const cache = new Map<string, string>();
  let heldChars = 0;
  const load = async (keys: readonly string[]) => {
    await fetchRows(keys);
    const want = [...new Set(keys)].filter((k) => !cache.has(k) && rowOf.has(k)).map((k) => rowOf.get(k)!);
    if (!want.length) return;
    const c2 = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
    for await (const t of texts(o.reader, o.domain, o.version, want, c2)) {
      cache.set(t.row.key, t.text);
      heldChars += t.text.length;
    }
    cost.text = addCost(cost.text, c2.text);
    cost.peakTextChars = Math.max(cost.peakTextChars, heldChars);
    for (const [k, v] of cache) {
      if (heldChars <= TEXT_CACHE_CHARS) break;
      cache.delete(k);
      heldChars -= v.length;
    }
  };

  // ---- the exact answer ----
  /** The distinct text shards these identities' texts are in, as `part\0shard`. */
  const shardsOf = (keys: readonly string[]): Set<string> => {
    const out = new Set<string>();
    const want = new Set(keys);
    if (base) {
      for (const [part, m] of base.held) for (const [addr, ks] of m) if (listOf(ks).some((k) => want.has(k))) out.add(`${part}\0${Math.floor(addr / 65_536)}`);
    } else for (const k of want) {
      const r = rowOf.get(k);
      if (r) out.add(`${r.part}\0${r.shard}`);
    }
    return out;
  };

  /**
   * Held mode, one segment at a time: the identities decided without their text (`sure`) and those the
   * gate must read (`check`): every candidate of a plan that verifies, the copies copies.ts cannot
   * decide, and every identity of a part no segment covers.
   */
  const heldCandidates = async (plan: Plan, verify: boolean) => {
    const { held, copies, copied, own, line } = base!;
    const sure: string[] = [];
    const check: string[] = [];
    const conds = [plan.cond, ...plan.minus.map((ks) => ({ exact: ks }))];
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
    const none = new Map<Leaf, Set<number> | "all">();
    const [ownDocs, lineDocs] = copied.size ? await Promise.all([docsIn(own), docsIn(line)]) : [none, none];
    const has = (m: Map<Leaf, Set<number> | "all">, l: Leaf, d: number) => {
      const s = m.get(l);
      return s === "all" || !!s?.has(d);
    };
    // Several segments asked for at once: most of the time is their postings on the way from the bucket.
    for await (const { s, docs } of ahead(segs.segments, SEGMENTS_AT_ONCE, async (s) => ({ s, docs: await docsIn(o.indexDir(s.name)) }))) {
      const got = docsOf(plan.cond, (l) => docs.get(l)!);
      const minus = conds.slice(1).map((x) => docsOf(x, (l) => docs.get(l)!) as Set<number>);
      s.parts.forEach((part, ord) => {
        const hp = held.get(part);
        if (!hp) return;
        // The identity each stored line was written for: the postings are its own.
        const take = (addr: number) => {
          const g = segmentDoc(ord, addr);
          if (minus.some((m) => m.has(g))) return;
          for (const k of listOf(hp.get(addr))) {
            // A plan that verifies (a phrase, a punctuated or space-free term) only narrows: the gate decides.
            if (!copied.has(k) && inScope(k) && siteOk(`https://${k}`, plan.sites)) (verify ? check : sure).push(k);
          }
        };
        if (got === "all") for (const addr of hp.keys()) take(addr);
        else for (const g of got) if (Math.floor(g / ORD) === ord && hp.has(g % ORD)) take(g % ORD);
        for (const x of copies.get(part) ?? []) {
          if (!inScope(x.key)) continue;
          const g = segmentDoc(ord, x.addr);
          const leaf = (l: Leaf): Verdict => {
            if (x.n === undefined) return 1;
            if (has(ownDocs, l, x.n)) return 2;
            if (!has(docs, l, g)) return 0;
            return x.owner && !has(lineDocs, l, x.n) ? 2 : 1;
          };
          let v = verdictOf(plan.cond, leaf);
          for (const m of conds.slice(1)) if (v) v = Math.min(v, 2 - verdictOf(m, leaf)) as Verdict;
          if (v && siteOk(`https://${x.key}`, plan.sites)) (verify || v === 1 ? check : sure).push(x.key);
        }
      });
    }
    const covered = new Set(segs.segments.flatMap((s) => s.parts));
    for (const [part, hp] of held) if (!covered.has(part)) for (const ks of hp.values()) for (const k of listOf(ks)) if (inScope(k) && siteOk(`https://${k}`, plan.sites)) check.push(k);
    return { sure, check };
  };

  const footers = new Set<string>();
  const answers = new Map<string, ExactAnswer>();
  const answer = async (q: string): Promise<ExactAnswer> => {
    const hit = answers.get(q);
    if (hit) return hit;
    let keys: string[];
    let relaxed: ExactAnswer["relaxed"];
    if (mode === "manifest") {
      const r = await searchSelection({ c: o.c, reader: o.reader, indexDir: o.indexDir, domain: o.domain, version: o.version, selection: {}, query: q, onText: o.onText });
      cost.index = addCost(addCost(cost.index, r.cost.index), r.cost.text);
      keys = r.rows.map((x) => x.key).filter(inScope);
    } else {
      const d = await decide({
        query: q, candidates: heldCandidates, shardsOf, relaxAbove: o.relaxAbove, onText: o.onText, idOf: (r) => r.key,
        textsOf: async function* (check) {
          await fetchRows(check);
          const c2 = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
          yield* texts(o.reader, o.domain, o.version, [...new Set(check)].map((k) => rowOf.get(k)).filter((r): r is Row => !!r), c2);
          cost.text = addCost(cost.text, c2.text);
        },
      });
      relaxed = d.relaxed;
      keys = [...new Set(d.ids)].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    }
    const out: ExactAnswer = { keys, total: keys.length, ...(relaxed ? { relaxed } : {}) };
    answers.set(q, out);
    return out;
  };

  const docOfRow = (r: Row, i = 0): AgentDoc => ({ rowid: i, id: agentId(r), url: r.url, title: r.title, words: r.words });
  const keyOfId = (id: string) => byAgentId.get(id);
  const allKeys = () => (base ? [...base.held.values()].flatMap((m) => [...m.values()].flat().filter(inScope)) : selRows.map((r) => r.key)).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const listMatch = (pattern: string) => {
    const pat = pattern.trim().toLowerCase();
    if (!pat) return () => true;
    const re = pat.includes("*") ? new RegExp(`^${pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`) : null;
    return (k: string) => [`https://${k}`, `http://${k}`, k].some((u) => (re ? re.test(u) : u.includes(pat)));
  };
  /** The latest search's answer narrowed to a path prefix, as the tools ask for it. */
  const within = (a: ExactAnswer, prefix?: string) => (prefix ? a.keys.filter((k) => pathOf(k).startsWith(prefix)) : a.keys);

  const index = {
    meta: { layout: meta.layout, domain: o.domain, version: o.version, docs: meta.docs },
    prefix: `corpora/${o.domain}/v${o.version}`,
    docCount,
    corpusDocs: meta.docs,
    scope: { prefixes: [...o.scope.prefixes] },
    origin: "ranged" as const,
    mode,
    segments: segs.segments as SegmentRef[],
    buildMs: Date.now() - t0,
    cost,
    contains: (id: string) => {
      const k = keyOfId(id);
      return !!k && (mode === "held" || rowOf.has(k));
    },
    scoped() {
      return index;
    },
    doc: (id: string) => {
      const k = keyOfId(id);
      return k && rowOf.has(k) ? docOfRow(rowOf.get(k)!) : null;
    },
    text: (id: string) => {
      const k = keyOfId(id);
      return (k && cache.get(k)) ?? null;
    },
    lines: (id: string) => {
      const k = keyOfId(id);
      return k && cache.has(k) ? o.linesOf(cache.get(k)!) : null;
    },
    allIds: () => allKeys().map((k) => (rowOf.has(k) ? agentId(rowOf.get(k)!) : "")).filter(Boolean),
    close() {},
    /** The manifest rows of these identities (read by identity from the chunks that hold them). */
    async rowsFor(keys: readonly string[]): Promise<Row[]> {
      await fetchRows(keys);
      return keys.map((k) => rowOf.get(k)).filter((r): r is Row => !!r);
    },
    /** Each of these pages' text, once, shard by shard, not kept: `fn` sees `{row, title, text}`. */
    async eachText(keys: readonly string[], fn: (t: { row: Row; title: string; text: string }) => void) {
      const rows = await index.rowsFor(keys);
      const c2 = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
      for await (const t of texts(o.reader, o.domain, o.version, rows, c2)) fn(t);
      cost.text = addCost(cost.text, c2.text);
    },
    /** The answer to a query (exact, or relaxed where `relaxAbove` says), whole. */
    answerOf: (q: string) => answer(q.trim()),
    /** The distinct text shards these identities' texts are in. */
    shardsOf,
    /** The exact answer to a query, within a path prefix: every identity, in order. */
    async exact(q: string, prefix?: string) {
      const a = await answer(q.trim());
      return within(a, prefix);
    },
    async prepare(tool: string, args: Record<string, unknown>, candidates: readonly string[]) {
      if (tool === "search") {
        const keys = await index.exact(String(args.query ?? ""), args.prefix ? String(args.prefix) : undefined);
        const offset = Number(args.offset ?? 0) || 0;
        const page = keys.slice(offset, offset + 10);
        await load(page);
        for (const k of page) if (rowOf.has(k)) remember(rowOf.get(k)!);
      } else if (tool === "read") {
        const k = keyOfId(String(args.id ?? ""));
        if (k) await load([k]);
      } else if (tool === "grep") {
        const ids = Array.isArray(args.ids) && args.ids.length ? (args.ids as unknown[]).map(String) : args.scope === "corpus" ? null : [...candidates];
        if (ids) await load(ids.map(keyOfId).filter((k): k is string => !!k));
        else if (docCount <= 3_000) {
          const all = allKeys();
          await load(all);
          for (const k of all) if (rowOf.has(k)) remember(rowOf.get(k)!);
        }
      } else if (tool === "list") {
        const m = listMatch(String(args.pattern ?? ""));
        const page = allKeys().filter(m).slice(0, 50);
        await fetchRows(page);
        for (const k of page) if (rowOf.has(k)) remember(rowOf.get(k)!);
      }
    },
    /** Synchronous, after `prepare`: the page of the exact answer, each with its first matching line. */
    search(q: string, opts: { limit?: number; offset?: number; prefix?: string } = {}) {
      const p = parseQuery(q);
      if (!p.required.length && !p.orGroups.length && !p.excluded.length) return { query: q, total: 0, capped: false, hits: [], route: "exact", error: "nothing to search for" };
      const a = answers.get(q.trim());
      const keys = a ? within(a, opts.prefix) : [];
      const terms = o.lineTerms(p);
      const offset = opts.offset ?? 0;
      const hits = keys.slice(offset, offset + (opts.limit ?? 10)).filter((k) => rowOf.has(k)).map((k, i) => {
        const r = rowOf.get(k)!;
        const ls = cache.has(k) ? o.linesOf(cache.get(k)!) : [];
        let first = -1;
        let count = 0;
        ls.forEach((line, j) => {
          const n = normalize(line);
          if (terms.some((t) => n.includes(t))) {
            count++;
            if (first < 0) first = j;
          }
        });
        const at = first < 0 ? 0 : first;
        return { ...docOfRow(r, offset + i), line: at + 1, snippet: (ls[at] ?? "").slice(0, 240), matchedLines: count };
      });
      return { query: q, total: keys.length, capped: false, hits, route: "exact", keys };
    },
    list(pattern = "", limit = 50) {
      const keys = allKeys().filter(listMatch(pattern));
      return { total: keys.length, docs: keys.slice(0, limit).filter((k) => rowOf.has(k)).map((k) => docOfRow(rowOf.get(k)!)) };
    },
  };
  return index;
}

export type ExactIndex = Awaited<ReturnType<typeof exactIndex>>;
