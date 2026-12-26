/**
 * The domain page's default search (PLAN, "S12: keyword search by default"): an old-fashioned,
 * Google-like keyword search over what is cloned of one domain. No model, no cost beyond reads.
 *
 * **Which text:** one version of the domain's corpus, in any layout.
 * **How:** through the version's exact index when it has one (`v{n}.json`: exactIndex.ts), and
 * otherwise by an exact scan of the version's text. Both decide a match with the one gate
 * (query.ts `matchesQuery`: bare words by their light stems, "phrases" as written, -word, OR,
 * `site:`), so they give the same pages; the answer says which one it took and what it read.
 * **Every match is counted:** `total` is exact, never a capped lower bound. Zero means zero.
 * **Order, stated in one sentence** (`orderSentence`) that the page shows verbatim: by how many
 * times the search words occur in a page's title and text, most first, ties in URL order. When
 * counting would need text the answer otherwise does not read from more than `COUNT_SHARDS_MAX`
 * shards, the order is URL order and the sentence says so. (URL order here is identity order:
 * the URL without its scheme and a leading `www.`.)
 * **Each result:** url, title, captured date, words, minutes at the reader's speed, the occurrence
 * count and up to three matching lines with the character ranges of the matched words.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { matchesQuery, normalize, parseQuery, PUNCTUATED, stemVariants, type Clause, type ParsedQuery } from "../vendor/query.js";
import { SPACE_FREE } from "../vendor/query.js";
import { readManifest, type Chunk, type Reader } from "../vendor/corpusLayout.js";
import { pageIdentity } from "../vendor/pageIdentity.js";
import { DEFAULT_WPM, linesOf } from "../vendor/agent-corpus.js";
import { siteOk } from "./keys.js";
import { addCost, prepareSegment, type Cost } from "./segment.js";
import { selectionRows, texts, type Row } from "./search.js";
import { copiesName } from "./copies.js";
import { agentId, exactIndex, pathOf, type BaseCache, type ExactIndex, type Relaxed } from "./exactIndex.js";
import { heldId, heldTable, type HeldCache } from "./heldFile.js";
import { HeldWrong, rowIndex } from "./rowIndex.js";
import { flatOf, wordRanges } from "./words.js";
import { readVersionIndex, segmentBase } from "./tiers.js";

/** A page of results. */
export const PAGE_SIZE = 20;
/**
 * Counting reads the matches' text, a whole gzip shard (about 8 MB of text, `SHARD_MB_ESTIMATE` of it
 * compressed) for each distinct shard they sit in: no store reads a byte range yet (S13). Matches in
 * more shards than this are not counted: the order is URL order, and the sentence says why. Measured
 * on 1.37M pages: 522 matches in 414 shards: 22.6 s and 1.9 GB; 1,315 in 738: 37.6 s and 3.3 GB;
 * 25 shards is about 1.4 s (0.055 s a shard here) and 105 MB to download.
 */
export const COUNT_SHARDS_MAX = 25;
/** What a shard costs to read, in MB, for the sentence: measured 4.2 to 4.3 on the synthetic corpus. */
export const SHARD_MB_ESTIMATE = 4;
/**
 * A query whose exact answer needs its candidates' text (a phrase, a term with punctuation) is
 * answered with those conditions relaxed to their words (`relaxed`) when it has more candidates than
 * this or they sit in more shards than `VERIFY_SHARDS_MAX`. Measured on 1.37M pages, local files:
 * the gate costs about 2.8 ms a candidate (298,239 candidates: 843 s) and a shard about 0.07 s
 * (an exact phrase with 41 matches in 59 shards: 4.4 s, 339 MB), so 20,000 candidates is about 56 s
 * and 60 shards about 4 s plus their download (240 MB): both inside the callable's 120 s, with the
 * download unmeasured.
 */
export const RELAX_CANDIDATES = 20_000;
export const VERIFY_SHARDS_MAX = 60;
/** A version with no index is scanned (its whole text read) only up to this many pages. */
export const SCAN_MAX_DOCS = 20_000;
/** Matching lines shown a result, and the longest a shown line is. */
export const LINES_SHOWN = 3;
export const LINE_SHOWN_CHARS = 240;

export class KeywordRefused extends Error {}

// ---------- occurrences ----------

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a clause occurs in a normalized string, as [start, end) in that string. */
function clauseRanges(c: Clause, s: string): [number, number][] {
  const out: [number, number][] = [];
  if (!c.value) return out;
  if (c.kind === "phrase" || SPACE_FREE.test(c.value) || c.value.includes(" ")) {
    // The words in that order, with any whitespace between (the gate's text has it collapsed).
    const re = new RegExp(c.value.split(/\s+/).map(esc).join("\\s+"), "gu");
    for (const m of s.matchAll(re)) out.push([m.index!, m.index! + m[0].length]);
    return out;
  }
  if (PUNCTUATED.test(c.value)) {
    // Bounded, as the gate's containsBounded: no letter or digit either side.
    const wordChar = /[\p{L}\p{N}]/u;
    let from = 0;
    for (;;) {
      const i = s.indexOf(c.value, from);
      if (i === -1) break;
      const end = i + c.value.length;
      if (!wordChar.test(i === 0 ? "" : s[i - 1]) && !wordChar.test(s[end] ?? "")) {
        out.push([i, end]);
        from = end;
      } else from = i + 1;
    }
    return out;
  }
  return wordRanges(c.value, s);
}

/** The clauses whose occurrences are counted and shown: the required words and phrases, and every member of an OR group. */
const shown = (p: ParsedQuery): Clause[] => [...p.required, ...p.orGroups.flat()];

/** How many times the query's words and phrases occur in a normalized string (each clause's occurrences, summed). */
export function countIn(p: ParsedQuery, s: string): number {
  let n = 0;
  for (const c of shown(p)) n += clauseRanges(c, s).length;
  return n;
}

/** The count a page is ordered by: occurrences in its title and text, in the form the gate reads them. */
export const countOf = (p: ParsedQuery, title: string, text: string) => countIn(p, flatOf(title, text));

/** A line normalized as the gate does, a character at a time. */
function normalizedLine(line: string): string {
  if (!/[^\x00-\x7f]/.test(line)) return line.toLowerCase();
  let norm = "";
  for (const ch of line) norm += normalize(ch);
  return norm;
}
/** The same, with where each normalized character came from. */
function normalized(line: string): { norm: string; from: number[]; to: number[] } {
  let norm = "";
  const from: number[] = [];
  const to: number[] = [];
  let at = 0;
  for (const ch of line) {
    const n = normalize(ch);
    for (let k = 0; k < n.length; k++) {
      from.push(at);
      to.push(at + ch.length);
    }
    norm += n;
    at += ch.length;
  }
  return { norm, from, to };
}

export interface ShownLine {
  /** The line's number in the page's text (linesOf: the unit evidence is addressed in), from 1. */
  line: number;
  text: string;
  /** Character ranges [start, end) of the matched words in `text`; no markup. */
  ranges: [number, number][];
}

/** Up to `max` of the page's lines that hold a matched word, each with where. */
export function matchingLines(p: ParsedQuery, text: string, max = LINES_SHOWN): ShownLine[] {
  const out: ShownLine[] = [];
  const clauses = shown(p);
  if (!clauses.length) return out;
  const lines = linesOf(text);
  for (let j = 0; j < lines.length && out.length < max; j++) {
    const line = lines[j];
    // Where its characters came from is asked only of a line that has a match: most of a long text's lines have none.
    const norm = normalizedLine(line);
    const raw = clauses.flatMap((c) => clauseRanges(c, norm)).filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (!raw.length) continue;
    const merged: [number, number][] = [];
    for (const r of raw) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else merged.push([r[0], r[1]]);
    }
    const { from, to } = normalized(line);
    let ranges = merged.map(([a, b]) => [from[a], to[b - 1]] as [number, number]);
    let at = 0;
    let shownText = line;
    if (line.length > LINE_SHOWN_CHARS) {
      at = Math.max(0, Math.min(ranges[0][0] - 60, line.length - LINE_SHOWN_CHARS));
      shownText = line.slice(at, at + LINE_SHOWN_CHARS);
      ranges = ranges.map(([a, b]) => [a - at, Math.min(b - at, LINE_SHOWN_CHARS)] as [number, number]).filter(([a, b]) => a < LINE_SHOWN_CHARS && b > 0).map(([a, b]) => [Math.max(0, a), b] as [number, number]);
    }
    if (ranges.length) out.push({ line: j + 1, text: shownText, ranges });
  }
  return out;
}

// ---------- the answer ----------

export interface KeywordRelaxed {
  /** One sentence for the page to show above the results: the total is for the relaxed query, and says so. */
  why: string;
  /** What was done to each relaxed clause. */
  conditions: string[];
  candidates: number;
  shards: number;
}

export interface KeywordHit {
  url: string;
  title: string;
  /** When the page was captured, as the manifest has it. */
  capturedAt: string | null;
  words: number;
  minutes: number;
  /** Occurrences of the search words in the page's title and text. */
  count: number;
  lines: ShownLine[];
  /** The page's id in a text-page address (text/pages.ts): its text's id, with the address's for a text another address stored. */
  doc: string;
  /** Set on every result of a relaxed answer: its phrase (or punctuated term) was not checked. */
  unchecked?: true;
}

export interface KeywordAnswer {
  domain: string;
  version: number;
  /** Set when a newer version is not searched yet, its index still being made: one sentence for the page to show as it is. */
  behind?: string;
  query: string;
  /** "index": the version's exact index decided it; "scan": the version's text was read whole. */
  path: "index" | "scan";
  /** Every matching page, exactly. */
  total: number;
  page: number;
  pageSize: number;
  pages: number;
  /** Set when the total is for the query with its phrases relaxed to their words, not the exact one. */
  relaxed?: KeywordRelaxed;
  /** "count": by occurrences; "url": by URL, and `orderSentence` says why. */
  order: "count" | "url";
  /** The order, in one sentence for the page to show as it is. */
  orderSentence: string;
  results: KeywordHit[];
  /** What the answer read from the bucket's files (a remote reader's cost), and how long it took here. */
  read: { bytes: number; requests: number; ms: number; manifest: Cost; held: Cost; lines: Cost; index: Cost; text: Cost };
  /** Pages in the version, and in the scope. */
  docs: number;
  docsInScope: number;
}

const many = (n: number) => n.toLocaleString("en-US");
export const behindOf = (searched: { version: number; docs: number }, newest: { version: number; docs: number }) =>
  `Searched version ${searched.version} (${many(searched.docs)} pages). Version ${newest.version} (${many(newest.docs)} pages) was published since; it can be searched once its index is built.`;
export const orderByCount = "Most occurrences of your words in a page's title and text first, pages with the same count in URL order.";
export const orderByUrl = (total: number, shards: number) =>
  `In URL order, not by relevance: counting your words in these ${total.toLocaleString("en-US")} pages would read ${shards.toLocaleString("en-US")} shards (about ${(shards * SHARD_MB_ESTIMATE).toLocaleString("en-US")} MB), so add a word, a "phrase", an exclusion or narrow the branch to see them ranked by count.`;
export const orderRelaxed = "In URL order, not by relevance, because the exact wording was not checked.";

const byKey = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** Every row of a version, in any layout; a layout-1 row's identity is made from its URL. */
async function allRows(r: Reader, domain: string, version: number): Promise<{ rows: Row[]; cost: Cost }> {
  const meta = await r.read(`corpora/${domain}/v${version}/meta.json`);
  const layout = meta ? (JSON.parse(meta.toString("utf8")) as { layout?: number }).layout : 1;
  if (layout === 2 || layout === 3) return selectionRows(r, domain, version, {});
  const { rows } = await readManifest(r, domain, version);
  return {
    rows: rows.map((x) => ({ id: x.id, key: pageIdentity(x.url), words: x.words, url: x.url, title: x.title, part: "", shard: x.shard, line: x.line, tokensEst: x.tokensEst, capturedAt: x.capturedAt })),
    cost: { bytes: meta?.length ?? 0, requests: meta ? 1 : 0 },
  };
}

/** What reading a version's index needs. */
export interface IndexSource {
  c: DuckDBConnection;
  reader: Reader;
  /** Where a segment is as a local directory. */
  indexDir: (segment: string) => string;
  /** Called with the names of the segments the index reads, before it reads them (the callable fetches them). */
  /** `lines` is false where their `lines.parquet` is not read (heldFile.ts). */
  localize?: (segments: string[], lines: boolean) => Promise<void>;
  domain: string;
  version: number;
  /** What a version holds, kept between queries by the caller (exactIndex.ts). */
  bases?: BaseCache;
  /** The versions' held files, kept so too (heldFile.ts). */
  helds?: HeldCache;
  /** Told why a held file there is was not used. */
  onNote?: (why: string) => void;
}
type Step = "mount" | "held" | "match" | "count" | "show";
/** Tells `onStep` the time since the last step ended, or since here. */
function stepper(onStep?: (step: Step, ms: number) => void) {
  let at = Date.now();
  return (name: Step) => {
    const now = Date.now();
    onStep?.(name, now - at);
    at = now;
  };
}

/**
 * A version's index, ready to answer. A page is an `Id` until its row is read: its row in the manifest, where the version has a
 * held file (rowIndex.ts), else its identity (exactIndex.ts).
 */
interface Engine<Id> {
  corpusDocs: number;
  docCount: number;
  cost: Pick<ExactIndex["cost"], "manifest" | "held" | "lines" | "index" | "text">;
  /** Every match, in identity order. */
  answerOf(query: string): Promise<{ ids: Id[]; relaxed?: Relaxed }>;
  shardsOf(ids: readonly Id[]): Set<string>;
  eachText(ids: readonly Id[], fn: (t: { row: Row; title: string; text: string }) => void): Promise<void>;
  /** Known once the page's row has been read. */
  keyOf(id: Id): string | undefined;
  compare(a: Id, b: Id): number;
}

/** Its segments mounted and what the version holds read. Null when the version has no index. `file`: from its held file, where it has one. */
async function openIndex(o: IndexSource, prefixes: string[], file: boolean, step: (name: Step) => void, onText?: Parameters<typeof exactIndex>[0]["onText"]): Promise<Engine<string> | Engine<number> | null> {
  const vi = await readVersionIndex(o.reader, o.domain, o.version);
  if (!vi) return null;
  const copies = copiesName(o.version);
  const kept = o.localize && (await o.reader.read(`${segmentBase(o.domain, copies.own)}/segment.json`));
  const names = [...vi.segments.map((s) => s.name), ...(kept ? [copies.line, copies.own] : [])];
  const relaxAbove = { candidates: RELAX_CANDIDATES, shards: VERIFY_SHARDS_MAX };
  if (file && !vi.unindexed.length) {
    const meta = JSON.parse((await o.reader.read(`corpora/${o.domain}/v${o.version}/meta.json`))?.toString("utf8") ?? "{}") as { docs: number; chunks: Chunk[] };
    const first = !o.helds?.has(heldId(o.domain, o.version));
    const reading = heldTable(o.reader, o.domain, o.version, meta.docs, o.helds, o.onNote);
    // Together: neither needs the other.
    const [table] = await Promise.all([reading, o.localize?.(names, false)]);
    if (table) {
      // Every search reads these lists; the page's warming so has them read before the first.
      if (o.localize) for (const n of names) await prepareSegment(o.c, o.indexDir(n));
      step("mount");
      const ex = await rowIndex({ c: o.c, reader: o.reader, indexDir: o.indexDir, domain: o.domain, version: o.version, table, chunks: meta.chunks, segments: vi.segments, prefixes, onText, relaxAbove });
      if (first) ex.cost.held = { bytes: table.bytes, requests: 1 };
      step("held");
      return ex;
    }
  }
  await o.localize?.(names, true);
  step("mount");
  const ex = await exactIndex({ c: o.c, reader: o.reader, indexDir: o.indexDir, domain: o.domain, version: o.version, scope: { prefixes }, lineTerms: () => [], linesOf, onText, relaxAbove, bases: o.bases });
  step("held");
  return {
    corpusDocs: ex.corpusDocs, docCount: ex.docCount, cost: ex.cost, shardsOf: ex.shardsOf, eachText: ex.eachText, keyOf: (k: string) => k, compare: byKey,
    answerOf: async (q) => {
      const a = await ex.answerOf(q);
      return { ids: a.keys, relaxed: a.relaxed };
    },
  };
}

/**
 * What the first search of an instance does before it looks for any word, done ahead of it (PLAN, "The index is loaded
 * when the page opens"): the same load, so a search that comes meanwhile waits for it and does not begin another. False
 * when the version has no index.
 */
export async function warmIndex(o: IndexSource & { bases: BaseCache; onStep?: (step: Step, ms: number) => void }): Promise<boolean> {
  return !!(await openIndex(o, [], true, stepper(o.onStep)));
}

export async function keywordSearch(o: IndexSource & {
  query: string;
  scope?: { prefixes: string[] };
  page?: number;
  wpm?: number;
  /** Told how long each step of an answer from the index took, in ms, for the callable's log. */
  onStep?: (step: Step, ms: number) => void;
  /** For tests: "scan" forces the scan even where the version has an index. */
  path?: "auto" | "scan";
  /** For tests: the most pages a scan reads (`SCAN_MAX_DOCS`). */
  scanMax?: number;
}): Promise<KeywordAnswer> {
  const t0 = Date.now();
  const step = stepper(o.onStep);
  const query = o.query.trim();
  const p = parseQuery(query);
  if (!p.required.length && !p.excluded.length && !p.orGroups.length && !p.sites.length) throw new KeywordRefused("nothing to search for: type a word, a \"phrase\", -word, a OR b or site:");
  const prefixes = o.scope?.prefixes ?? [];
  const inScopeKey = (k: string) => !prefixes.length || prefixes.some((x) => pathOf(k).startsWith(x));
  const page = Math.max(1, Math.floor(o.page ?? 1) || 1);
  const wpm = o.wpm && o.wpm > 0 ? o.wpm : DEFAULT_WPM;
  const counts = new Map<string, number>();
  let pc = p; // the parsed query counted and shown: the relaxed one, where the answer is relaxed
  const note = (t: { row: Row; title: string; text: string }) => counts.set(t.row.key, countOf(pc, t.title, t.text));
  const fromIndex = async <Id>(ex: Engine<Id>): Promise<KeywordAnswer> => {
    const ans = await ex.answerOf(query);
    step("match");
    const ids = ans.ids;
    const countOfPage = (id: Id) => counts.get(ex.keyOf(id) ?? "");
    let relaxed: KeywordRelaxed | undefined;
    if (ans.relaxed) {
      // Counts made for the exact query's gate are not this query's.
      counts.clear();
      pc = ans.relaxed.parsed;
      const what = ans.relaxed.described.join(" and ");
      relaxed = {
        why: `${ids.length.toLocaleString("en-US")} ${ids.length === 1 ? "page contains" : "pages contain"} ${what}; with ${ans.relaxed.candidates.toLocaleString("en-US")} candidates the exact wording is not checked. Add a word, an exclusion, or narrow the branch for an exact answer.`,
        conditions: ans.relaxed.conditions,
        candidates: ans.relaxed.candidates,
        shards: ans.relaxed.shards,
      };
    }
    // Order: by count where every match's text has been read (a phrase's candidates were) or can be read within the shard budget; else by URL.
    const need = counts.size ? ids.filter((id) => countOfPage(id) === undefined) : ids;
    const needShards = need.length && !relaxed ? ex.shardsOf(need).size : 0;
    let order: "count" | "url" = "count";
    let sentence = orderByCount;
    if (relaxed) {
      order = "url";
      sentence = orderRelaxed;
    } else if (need.length && needShards <= COUNT_SHARDS_MAX) await ex.eachText(need, note);
    else if (need.length) {
      order = "url";
      sentence = orderByUrl(ids.length, needShards);
    }
    step("count");
    const sorted = order === "count" ? [...ids].sort((a, b) => (countOfPage(b) ?? 0) - (countOfPage(a) ?? 0) || ex.compare(a, b)) : ids;
    const shownIds = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const results = await shownResults(shownIds, ex.eachText, ex.keyOf, pc, wpm, counts, !!relaxed);
    step("show");
    return assemble(o, query, "index", ids.length, page, order, sentence, results, ex.cost, ex.corpusDocs, ex.docCount, t0, relaxed);
  };
  const open = (file: boolean) => openIndex(o, prefixes, file, step, (t, ok) => ok && note(t));
  if (o.path !== "scan") {
    try {
      const ex = await open(true);
      if (ex) return await fromIndex(ex as Engine<unknown>);
    } catch (e) {
      if (!(e instanceof HeldWrong)) throw e;
      // Not used again by this instance; the version is read as before.
      o.onNote?.(`the held file of ${o.domain} version ${o.version} cannot be used: ${e.message}`);
      o.helds?.set(heldId(o.domain, o.version), Promise.resolve(null));
      counts.clear();
      pc = p;
      const ex = await open(false);
      if (ex) return await fromIndex(ex as Engine<unknown>);
    }
  }

  // The scan: every page's text read, the gate applied, the words counted as it goes.
  const sel = await allRows(o.reader, o.domain, o.version);
  const rows = sel.rows.filter((r) => inScopeKey(r.key));
  const docs = sel.rows.length;
  const scanMax = o.scanMax ?? SCAN_MAX_DOCS;
  if (rows.length > scanMax) throw new KeywordRefused(`this version of ${o.domain} holds ${rows.length.toLocaleString("en-US")} pages in this search and has no index yet; reading every page's text for each search is done only up to ${scanMax.toLocaleString("en-US")} pages. The index is built shortly after a publish; try again, or narrow the branch.`);
  const rowByKey = new Map(rows.map((r) => [r.key, r]));
  const c2 = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
  const matched: string[] = [];
  for await (const t of texts(o.reader, o.domain, o.version, rows, c2)) {
    if (siteOk(t.row.url, p.sites) && matchesQuery(p, { title: t.title, url: t.row.url, text: t.text })) {
      matched.push(t.row.key);
      note(t);
    }
  }
  matched.sort(byKey);
  const sorted = [...matched].sort((a, b) => (counts.get(b) ?? 0) - (counts.get(a) ?? 0) || byKey(a, b));
  const pageKeys = sorted.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const eachText = async (ks: readonly string[], fn: (t: { row: Row; title: string; text: string }) => void) => {
    for await (const t of texts(o.reader, o.domain, o.version, ks.map((k) => rowByKey.get(k)!).filter(Boolean), c2)) fn(t);
  };
  const results = await shownResults(pageKeys, eachText, (k) => k, p, wpm, counts, false);
  const none: Cost = { bytes: 0, requests: 0 };
  return assemble(o, query, "scan", matched.length, page, "count", orderByCount, results, { manifest: sel.cost, held: none, lines: none, index: none, text: c2.text }, docs, rows.length, t0);
}

/** The page's results: each page's row, its count and its matching lines (the page's text read once more). */
async function shownResults<Id>(page: Id[], eachText: (ids: readonly Id[], fn: (t: { row: Row; title: string; text: string }) => void) => Promise<void>, keyOf: (id: Id) => string | undefined, p: ParsedQuery, wpm: number, counts: Map<string, number>, unchecked: boolean): Promise<KeywordHit[]> {
  const byKeyHit = new Map<string, KeywordHit>();
  await eachText(page, (t) => {
    const r = t.row;
    byKeyHit.set(r.key, { url: r.url, title: r.title, capturedAt: r.capturedAt ?? null, words: r.words, minutes: Math.max(1, Math.round(r.words / wpm)), count: counts.get(r.key) ?? countOf(p, t.title, t.text), lines: matchingLines(p, t.text), doc: agentId(r), ...(unchecked ? { unchecked: true as const } : {}) });
  });
  return page.map((id) => byKeyHit.get(keyOf(id) ?? "")).filter((h): h is KeywordHit => !!h);
}

function assemble(o: { domain: string; version: number }, query: string, path: "index" | "scan", total: number, page: number, order: "count" | "url", orderSentence: string, results: KeywordHit[], cost: { manifest: Cost; held: Cost; lines: Cost; index: Cost; text: Cost }, docs: number, docsInScope: number, t0: number, relaxed?: KeywordRelaxed): KeywordAnswer {
  const all = [cost.manifest, cost.held, cost.lines, cost.index, cost.text].reduce(addCost, { bytes: 0, requests: 0 });
  return {
    domain: o.domain,
    version: o.version,
    query,
    path,
    total,
    page,
    pageSize: PAGE_SIZE,
    pages: Math.ceil(total / PAGE_SIZE),
    order,
    orderSentence,
    ...(relaxed ? { relaxed } : {}),
    results,
    read: { bytes: all.bytes, requests: all.requests, ms: Date.now() - t0, ...cost },
    docs,
    docsInScope,
  };
}
