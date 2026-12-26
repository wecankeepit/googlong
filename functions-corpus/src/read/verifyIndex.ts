/**
 * A live index, checked against the text it indexes (PLAN, "Step 6d"): every query of a fixed set and
 * of a set generated from the version's own text is answered through the version's index
 * (search.ts `searchSelection`, through its `v{n}.json` or its parts' segments) and through a
 * brute-force scan of the same version's text with the gate (`matchesQuery`, as `scanSelection`
 * applies it). The two must be equal, document for document.
 *
 * The scan reads the version's text once for all the queries. The generated queries come from a
 * seeded sample of the version's own documents, so a rerun asks the same questions: terms, pairs,
 * phrases of adjacent words, exclusions, OR groups, `site:`, a punctuated term and a term in a script
 * written without spaces or in a non-Latin alphabet when the text has one, and a word that is in no
 * document (zero means zero).
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { matchesQuery, parseQuery, SPACE_FREE } from "../vendor/query.js";
import type { Reader } from "../vendor/corpusLayout.js";
import { siteOk } from "./keys.js";
import { searchSelection, selectionRows, texts, type Row } from "./search.js";

export interface VerifyQuery {
  kind: string;
  q: string;
}

export interface Difference {
  kind: string;
  q: string;
  index: number;
  scan: number;
  onlyIndex: string[];
  onlyScan: string[];
}

export interface IndexVerdict {
  domain: string;
  version: number;
  docs: number;
  segments: number;
  fromVersionIndex: boolean;
  queries: VerifyQuery[];
  matched: number[];
  differences: Difference[];
  seconds: number;
}

/** A word that is in no language: its answer must be empty both ways. */
export const ABSENT = "qzxvbnwplk";

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4_294_967_296;
  };
}

const WORD = /[\p{L}\p{N}]+/gu;
const PUNCT = /[\p{L}\p{N}]+(?:[-.'’][\p{L}\p{N}]+)+/gu;
const NON_LATIN_WORD = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Devanagari}\p{Script=Hangul}]{2,}/gu;

/** The fixed queries, and those generated from a sample of the version's own text. */
export function queriesFor(domain: string, sample: { text: string }[], seed = 1, generated = 40): VerifyQuery[] {
  const out: VerifyQuery[] = [
    { kind: "fixed", q: "the" },
    { kind: "fixed", q: "\"of the\"" },
    { kind: "fixed", q: "news -the" },
    { kind: "fixed", q: `site:${domain} the` },
    { kind: "fixed", q: ABSENT },
  ];
  const r = rng(seed);
  const docs = sample.map((d) => ({ words: (d.text.toLowerCase().match(WORD) ?? []).filter((w) => w.length >= 3), raw: d.text }));
  const usable = docs.filter((d) => d.words.length >= 3);
  if (!usable.length) return out;
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const kinds = ["term", "and", "phrase", "exclude", "or", "site"] as const;
  for (let i = 0; i < generated; i++) {
    const d = pick(usable);
    const k = kinds[i % kinds.length];
    const j = Math.floor(r() * (d.words.length - 1));
    const a = d.words[j];
    const b = pick(pick(usable).words);
    if (k === "term") out.push({ kind: k, q: a });
    else if (k === "and") out.push({ kind: k, q: `${a} ${pick(d.words)}` });
    else if (k === "phrase") out.push({ kind: k, q: `"${a} ${d.words[j + 1]}"` });
    else if (k === "exclude") out.push({ kind: k, q: `${a} -${pick(pick(usable).words)}` });
    else if (k === "or") out.push({ kind: k, q: `${a} OR ${b}` });
    else out.push({ kind: k, q: `site:${domain} ${a}` });
  }
  // A punctuated term, and a term in a script without spaces or a non-Latin alphabet, when the text has one.
  const punct = docs.flatMap((d) => d.raw.match(PUNCT) ?? []).filter((w) => /[\p{L}]/u.test(w));
  if (punct.length) out.push({ kind: "punctuated", q: pick(punct).toLowerCase() });
  const sf = docs.flatMap((d) => d.raw.match(new RegExp(`(?:${SPACE_FREE.source}){2,}`, "gu")) ?? []);
  if (sf.length) out.push({ kind: "space-free", q: [...pick(sf)].slice(0, 2).join("") });
  const nl = docs.flatMap((d) => d.raw.match(NON_LATIN_WORD) ?? []);
  if (nl.length) out.push({ kind: "non-latin", q: pick(nl).toLowerCase() });
  return out;
}

/**
 * Every query through the index and through the scan. `indexDir(name)` is where a segment is as a
 * local directory (a mirror of `corpora/{domain}/index/`).
 */
export async function verifyIndex(o: { c: DuckDBConnection; reader: Reader; indexDir: (name: string) => string; domain: string; version: number; seed?: number; sampleDocs?: number; generated?: number; extra?: VerifyQuery[] }): Promise<IndexVerdict> {
  const t0 = Date.now();
  const sel = await selectionRows(o.reader, o.domain, o.version, {});
  const rows = sel.rows;
  // A seeded sample of the version's documents, spread over it, for the generated queries.
  const n = Math.min(o.sampleDocs ?? 60, rows.length);
  const step = Math.max(1, Math.floor(rows.length / Math.max(1, n)));
  const sampleRows: Row[] = [];
  for (let i = (o.seed ?? 1) % step; i < rows.length && sampleRows.length < n; i += step) sampleRows.push(rows[i]);
  const none = () => ({ text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } });
  const sample: { text: string }[] = [];
  for await (const t of texts(o.reader, o.domain, o.version, sampleRows, none())) sample.push({ text: `${t.title} ${t.text}` });
  const queries = [...queriesFor(o.domain, sample, o.seed ?? 1, o.generated ?? 40), ...(o.extra ?? [])];
  // The scan: the version's text read once, every query's gate applied to each document.
  const parsed = queries.map((x) => parseQuery(x.q));
  const scan = queries.map(() => new Set<string>());
  for await (const t of texts(o.reader, o.domain, o.version, rows, none())) {
    parsed.forEach((p, i) => {
      if (siteOk(t.row.url, p.sites) && matchesQuery(p, { title: t.title, url: t.row.url, text: t.text })) scan[i].add(t.row.key);
    });
  }
  // The index, query by query.
  const differences: Difference[] = [];
  const matched: number[] = [];
  let segments = 0;
  let fromVersionIndex = false;
  for (const [i, x] of queries.entries()) {
    const got = await searchSelection({ c: o.c, reader: o.reader, indexDir: o.indexDir, domain: o.domain, version: o.version, selection: {}, query: x.q });
    segments = Math.max(segments, got.segments);
    fromVersionIndex = got.fromVersionIndex;
    const idx = new Set(got.rows.map((r) => r.key));
    matched.push(scan[i].size);
    const onlyIndex = [...idx].filter((k) => !scan[i].has(k)).sort();
    const onlyScan = [...scan[i]].filter((k) => !idx.has(k)).sort();
    if (onlyIndex.length || onlyScan.length) differences.push({ kind: x.kind, q: x.q, index: idx.size, scan: scan[i].size, onlyIndex, onlyScan });
  }
  return { domain: o.domain, version: o.version, docs: rows.length, segments, fromVersionIndex, queries, matched, differences, seconds: +((Date.now() - t0) / 1000).toFixed(1) };
}

/** The verdict in at most ten lines. */
export function verdictLines(v: IndexVerdict): string[] {
  const kinds = new Map<string, number>();
  for (const q of v.queries) kinds.set(q.kind, (kinds.get(q.kind) ?? 0) + 1);
  const zero = v.matched.filter((m) => m === 0).length;
  const L = [
    `index-verify ${v.domain} v${v.version}: ${v.docs.toLocaleString("en-US")} documents, ${v.segments} segments read at most, ${v.fromVersionIndex ? `through index/v${v.version}.json` : "through the parts' own segments (no v{n}.json)"}`,
    `${v.queries.length} queries: ${[...kinds].map(([k, n]) => `${k} ${n}`).join(", ")}`,
    `scan answers: ${zero} empty, ${v.queries.length - zero} with matches, ${Math.max(0, ...v.matched).toLocaleString("en-US")} at most; ${v.seconds} s`,
  ];
  for (const d of v.differences.slice(0, 6)) {
    const ex = [...d.onlyIndex.slice(0, 2).map((k) => `+${k}`), ...d.onlyScan.slice(0, 2).map((k) => `-${k}`)].join(" ");
    L.push(`DIFFERENT [${d.q}] (${d.kind}): index ${d.index}, scan ${d.scan}; ${ex}`);
  }
  L.push(v.differences.length ? `FAIL: ${v.differences.length} of ${v.queries.length} queries differ` : `OK: all ${v.queries.length} answers equal, document for document`);
  return L.slice(0, 10);
}
