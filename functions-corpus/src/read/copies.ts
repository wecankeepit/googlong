import type { DuckDBConnection } from "@duckdb/node-api";
import { mkdirSync, writeFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { Chunk, Reader } from "../vendor/corpusLayout.js";
import type { Cond } from "./keys.js";
import { buildSegment } from "./segment.js";

export const copiesName = (version: number) => ({ own: `v${version}-copies-own`, line: `v${version}-copies-line` });

/** Chunks fetched at once. */
const FETCH = 8;
/** Results in order, `n` asked for at a time. */
export async function* ahead<A, B>(xs: readonly A[], n: number, f: (x: A) => Promise<B>): AsyncGenerator<B> {
  const going: Promise<B>[] = [];
  let i = 0;
  const next = () => {
    if (i >= xs.length) return;
    const p = f(xs[i++]);
    // Awaited in order below; one that fails early must not count as unhandled meanwhile.
    p.catch(() => undefined);
    going.push(p);
  };
  while (i < n && i < xs.length) next();
  for (let p = going.shift(); p; p = going.shift()) {
    const v = await p;
    next();
    yield v;
  }
}

/** Build both segments into `own` and `line` from the version's manifest. Returns how many copies there are. */
export async function buildCopies(c: DuckDBConnection, r: Reader, chunks: readonly Chunk[], dirs: { own: string; line: string }, tag: string): Promise<number> {
  const table = `copies_${tag.replace(/\W/g, "_")}`;
  await c.run(`CREATE OR REPLACE TABLE ${table} (addr VARCHAR, copy BOOLEAN, url VARCHAR, title VARCHAR)`);
  const app = await c.createAppender(table);
  for await (const b of ahead(chunks, FETCH, async (ch) => (await r.read(ch.path)) ?? Promise.reject(new Error(`manifest chunk ${ch.path} is missing`)))) {
    for (const l of gunzipSync(b).toString("utf8").split("\n")) {
      if (!l) continue;
      const x = JSON.parse(l) as { url: string; title?: string; part: string; shard: number; line: number; borrowed?: true };
      app.appendVarchar(`${x.part}/${x.shard}/${x.line}`);
      app.appendBoolean(!!x.borrowed);
      app.appendVarchar(x.url);
      app.appendVarchar(x.title ?? "");
      app.endRow();
    }
  }
  app.closeSync();
  const rows = (await c.runAndReadAll(
    `SELECT b.url, b.title, o.url, o.title FROM (SELECT * FROM ${table} WHERE copy) b LEFT JOIN (SELECT addr, any_value(url) url, any_value(title) title FROM ${table} WHERE NOT copy GROUP BY addr) o USING (addr) ORDER BY b.url`
  )).getRows();
  await c.run(`DROP TABLE ${table}`);
  const docs = async function* (u: number) {
    for (let i = 0; i < rows.length; i++) if (rows[i][u] !== null) yield { shard: Math.floor(i / 65_536), line: i % 65_536, url: String(rows[i][u]), title: String(rows[i][u + 1]), text: "" };
  };
  for (const [dir, u] of [[dirs.line, 2], [dirs.own, 0]] as const) {
    mkdirSync(dir, { recursive: true });
    const info = await buildSegment(c, `${tag}_${u}`, docs(u), dir);
    writeFileSync(`${dir}/segment.json`, JSON.stringify({ ...info, copies: rows.length }, null, 1));
  }
  return rows.length;
}

// ---------- a condition over a copy ----------

/** Not met, only the text can say, met. */
export type Verdict = 0 | 1 | 2;
export type Leaf = Exclude<Cond, { all: Cond[] } | { any: Cond[] }>;
export const leavesOf = (x: Cond): Leaf[] => ("all" in x ? x.all.flatMap(leavesOf) : "any" in x ? x.any.flatMap(leavesOf) : [x]);

/** A whole condition's verdict from its leaves'. An empty `all` is met, an empty `any` is not. */
export function verdictOf(x: Cond, leaf: (l: Leaf) => Verdict): Verdict {
  if ("all" in x) return x.all.reduce<Verdict>((a, y) => (a === 0 ? 0 : (Math.min(a, verdictOf(y, leaf)) as Verdict)), 2);
  if ("any" in x) return x.any.reduce<Verdict>((a, y) => (a === 2 ? 2 : (Math.max(a, verdictOf(y, leaf)) as Verdict)), 0);
  return leaf(x);
}

/** The documents that meet a condition, from the documents of its leaves (as segment.ts `evalCond` combines them). */
export function docsOf(x: Cond, leaf: (l: Leaf) => Set<number> | "all"): Set<number> | "all" {
  if ("all" in x) {
    const sets = x.all.map((y) => docsOf(y, leaf)).filter((d): d is Set<number> => d !== "all").sort((a, b) => a.size - b.size);
    if (!sets.length) return "all";
    const [first, ...rest] = sets;
    return rest.length ? new Set([...first].filter((d) => rest.every((s) => s.has(d)))) : first;
  }
  if ("any" in x) {
    const parts = x.any.map((y) => docsOf(y, leaf));
    if (parts.some((p) => p === "all")) return "all";
    const out = new Set<number>();
    for (const p of parts) for (const d of p as Set<number>) out.add(d);
    return out;
  }
  return leaf(x);
}
