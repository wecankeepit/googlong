/**
 * One domain's corpus as a searchable index: SQLite FTS5, built from the cloner's shards.
 *
 * The layout is fixed by the cloner and read here, never written except for one object kind
 * beside it — the index:
 *
 *   corpora/{domain}/v{n}/meta.json            {layout: 1, domain, version, builtAt, docs, …}
 *   corpora/{domain}/v{n}/manifest.jsonl.gz    {id, url, title, capturedAt, source, crawl, words, tokensEst, shard, line}
 *   corpora/{domain}/v{n}/text/NNNNN.jsonl.gz  {id, url, title, text}
 *   corpora/{domain}/v{n}/index.fts5.sqlite    ← this module, built lazily on first use
 *
 * A version of parts (layout 2, from Step 5b) keeps its manifest in chunks and its texts in its runs'
 * parts; corpusLayout.ts reads it, and the index is built from the documents the version holds.
 *
 * **Why FTS5 and not grep over the shards.** Object storage cannot be grepped, and grepping a whole
 * corpus degrades as it grows (docs/domain-search-research.md, Part D): BM25 chooses the
 * candidates, and the agent's `grep` and `read` work inside them. SQLite comes from Node itself
 * (`node:sqlite`, Node ≥ 22.13), so there is no new dependency and no native build — it is loaded
 * with a dynamic import so that a runtime without it fails this function, not every function in
 * the codebase.
 *
 * **Search is googlong's grammar, enforced by googlong's gate.** FTS5 is the recall step (Porter
 * stems, BM25 order); `matchesQuery` from query.ts then enforces what FTS cannot — "phrases"
 * exact, -exclusions, OR, site:, space-free and punctuated terms. Bare terms are required under
 * **Porter** stemming here, stronger than the web gate's light stemming ("descale" finds
 * "descaling"; it also equates "universe" and "university"). Zero means zero: a query nothing
 * satisfies returns an empty list and says so.
 *
 * **Scripts without spaces.** Porter/unicode61 sees a Chinese sentence as one token, so a second
 * FTS5 table with the trigram tokenizer holds only the documents that contain such scripts (zero
 * cost for a Latin corpus). Terms of one or two such characters are below the trigram's reach and
 * fall back to a substring scan, which is fine at tonight's sizes and named as a limit below.
 *
 * **A scope is a view, not another index** (PLAN, "Searching a selection, as built"). One index per
 * corpus version stays; `scoped(scope)` returns the same index limited to the documents whose url is
 * `inScope` — scope.ts decides, in JavaScript, once per scope — and every recall query carries that
 * list as a filter (`rowid IN (SELECT value FROM json_each(?))`), so the candidate cap and the BM25
 * order apply inside the scope rather than being cut from the whole corpus's top 5,000.
 */
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { matchesQuery, normalize, parseQuery, type ParsedQuery, type Clause } from "./query.js";
import { WHOLE, inScope, isWhole, scopeKey, type Scope } from "./scope.js";
import { readLines, readManifest, textPath } from "./corpusLayout.js";

/** Bumped when the schema below changes; an index of another layout is rebuilt, not read. */
export const INDEX_LAYOUT = 1;
export const INDEX_NAME = "index.fts5.sqlite";
/** googlong's default reading speed (web/src/types.ts DEFAULT_SETTINGS.wpm). The client recomputes with its own. */
export const DEFAULT_WPM = 238;

export interface CorpusMeta {
  layout: number;
  domain: string;
  version: number;
  builtAt?: string | number;
  docs?: number;
  words?: number;
  tokensEst?: number;
  [k: string]: unknown;
}

interface ManifestLine {
  id: string;
  url: string;
  title?: string;
  words?: number;
  tokensEst?: number;
  shard?: string | number;
  line?: number;
}

/** Where the corpus lives. GCS in production, a directory for tests and the pilot. */
export interface CorpusStore {
  /** null when the object does not exist. */
  read(path: string): Promise<Buffer | null>;
  write(path: string, data: Buffer): Promise<void>;
  /** Object names under a prefix, for the shard list. */
  list(prefix: string): Promise<string[]>;
  describe: string;
}

export function dirStore(root: string): CorpusStore {
  return {
    describe: `dir:${root}`,
    async read(p) {
      const f = join(root, p);
      return existsSync(f) ? readFileSync(f) : null;
    },
    async write(p, data) {
      const f = join(root, p);
      mkdirSync(join(f, ".."), { recursive: true });
      writeFileSync(f, data);
    },
    async list(prefix) {
      const { readdirSync } = await import("node:fs");
      const out: string[] = [];
      const walk = (rel: string) => {
        const abs = join(root, rel);
        if (!existsSync(abs)) return;
        for (const e of readdirSync(abs, { withFileTypes: true })) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) walk(r);
          else out.push(r);
        }
      };
      walk(prefix.replace(/\/$/, ""));
      return out.sort();
    },
  };
}

/** A GCS bucket through firebase-admin's storage client (already a dependency of firebase-admin). */
export async function bucketStore(bucketName: string): Promise<CorpusStore> {
  const { getStorage } = await import("firebase-admin/storage");
  const { getApps, initializeApp } = await import("firebase-admin/app");
  // The default app exists in the function runtime (common.ts creates it); a script that has not
  // imported common.ts gets one here rather than an app/no-app error.
  const app = getApps().find((a) => a.name === "[DEFAULT]") ?? initializeApp();
  const bucket = getStorage(app).bucket(bucketName);
  return {
    describe: `gs://${bucketName}`,
    async read(p) {
      const f = bucket.file(p);
      const [exists] = await f.exists();
      if (!exists) return null;
      const [buf] = await f.download();
      return buf;
    },
    async write(p, data) {
      await bucket.file(p).save(data, { resumable: false, contentType: "application/vnd.sqlite3" });
    },
    async list(prefix) {
      const [files] = await bucket.getFiles({ prefix });
      return files.map((f) => f.name).sort();
    },
  };
}

// ---------- lines: the unit evidence is addressed in ----------

/** Longest line handed to the model; longer paragraphs are wrapped, deterministically. */
const LINE_CHARS = 400;

/**
 * A document's text as numbered lines. Paragraph breaks are kept; a paragraph longer than
 * `LINE_CHARS` is wrapped at the last space before the limit (or hard, for text without spaces).
 * Deterministic, so "line 42" means the same thing to the agent, the verifier and the reader.
 */
export function linesOf(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    let rest = raw.trimEnd();
    if (!rest.trim()) continue;
    while (rest.length > LINE_CHARS) {
      let cut = rest.lastIndexOf(" ", LINE_CHARS);
      if (cut < LINE_CHARS / 2) cut = LINE_CHARS;
      out.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest.trim()) out.push(rest.trim());
  }
  return out;
}

// ---------- the index ----------

type Db = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...a: unknown[]): unknown;
    get(...a: unknown[]): Record<string, unknown> | undefined;
    all(...a: unknown[]): Record<string, unknown>[];
  };
  close(): void;
};

async function openDb(file: string): Promise<Db> {
  let mod: { DatabaseSync: new (f: string) => Db };
  try {
    mod = (await import("node:sqlite")) as unknown as typeof mod;
  } catch (e) {
    throw new Error(
      `node:sqlite is not available in this runtime (${process.version}); the domain index needs Node ≥ 22.13`
    );
  }
  return new mod.DatabaseSync(file);
}

const SPACE_FREE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]/u;

export interface CorpusDoc {
  rowid: number;
  id: string;
  url: string;
  title: string;
  words: number;
}

export interface CorpusIndex {
  meta: CorpusMeta;
  prefix: string;
  /** Documents this view searches: the whole corpus, or those inside `scope`. */
  docCount: number;
  /** Documents in the corpus version, whatever the scope. */
  corpusDocs: number;
  /** The scope this view is limited to; `WHOLE` for the index itself. */
  scope: Scope;
  /** Whether a document id is inside this view's scope (false for an id the corpus does not hold). */
  contains(id: string): boolean;
  /** The same index limited to a scope. Views are cached per scope; no index is built for one. */
  scoped(scope: Scope): CorpusIndex;
  /** doc, text and lines answer for any id in the corpus; the tools check `contains` first. */
  doc(id: string): CorpusDoc | null;
  text(id: string): string | null;
  lines(id: string): string[] | null;
  search(q: string, opts?: { limit?: number; offset?: number }): SearchResult;
  list(pattern?: string, limit?: number): { total: number; docs: CorpusDoc[] };
  allIds(): string[];
  close(): void;
  /**
   * For an index read from published files by range (functions-corpus read/agentIndex.ts, PLAN
   * "Step 6a"): fetch what the tool call is about to read, so the synchronous methods above can
   * answer it. The agent awaits it before each tool; an index held in memory has none.
   */
  prepare?(tool: string, args: Record<string, unknown>, candidates: readonly string[]): Promise<void>;
  /** How the index was obtained, for the trace. */
  origin: "cached" | "downloaded" | "built" | "ranged";
  buildMs: number;
}

export interface SearchHit extends CorpusDoc {
  /** The first line that satisfies a required clause, with its number: where to start reading. */
  line: number;
  snippet: string;
  /** Lines in the document that contain any query term. */
  matchedLines: number;
}

export interface SearchResult {
  query: string;
  /** Documents that satisfy the query under googlong's gate. Exact unless `capped`. */
  total: number;
  capped: boolean;
  hits: SearchHit[];
  /** How candidates were found, for the trace: fts, trigram, scan. */
  route: string;
  /** Set when the query has nothing searchable in it. */
  error?: string;
}

const CANDIDATE_CAP = 5_000;

function ftsQuote(s: string): string {
  return `"${s.replace(/"/g, '""')}"`;
}

/** A clause FTS5 with unicode61 can look up: not in a space-free script. */
function ftsable(c: Clause): boolean {
  return !!c.value && !SPACE_FREE.test(c.value);
}

/** The FTS5 recall expression for a parsed query; "" when nothing in it is FTS-searchable. */
export function ftsExpression(p: ParsedQuery): string {
  const parts: string[] = [];
  for (const c of p.required) if (ftsable(c)) parts.push(ftsQuote(c.raw));
  for (const g of p.orGroups) {
    if (g.every(ftsable)) parts.push(`(${g.map((c) => ftsQuote(c.raw)).join(" OR ")})`);
  }
  return parts.join(" AND ");
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

/** Terms whose presence marks a line as matched, normalised. */
export function lineTerms(p: ParsedQuery): string[] {
  const all = [...p.required, ...p.orGroups.flat()].map((c) => c.value).filter(Boolean);
  // Light stemming is the gate's job; for locating lines a prefix of a long word is enough.
  return all.map((v) => (v.length > 5 && !v.includes(" ") && !SPACE_FREE.test(v) ? v.slice(0, -2) : v));
}

/**
 * The documents to index, a text shard at a time: layout 1's every shard line, or layout 2's held
 * documents (corpusLayout.ts), each shard read once and only the lines the version holds taken.
 */
async function* indexDocs(store: CorpusStore, prefix: string, meta: CorpusMeta): AsyncGenerator<{ id: string; url: string; title: string; words: number; text: string }> {
  if (meta.layout === 2 || meta.layout === 3) {
    const { rows } = await readManifest(store, meta.domain, meta.version);
    // Layout 3: a text stored once is one document an address. The first address (in publish order)
    // keeps the text's id; each further address is its own document, its id the text's and its key's.
    const seen = new Set<string>();
    const docIdOf = (r: (typeof rows)[number]) => {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        return r.id;
      }
      return `${r.id}@${createHash("sha1").update(r.key ?? r.url).digest("hex").slice(0, 10)}`;
    };
    const ids = new Map(rows.map((r) => [r, docIdOf(r)] as const));
    const byPath = new Map<string, typeof rows>();
    for (const r of rows) {
      const p = textPath(meta.domain, meta.version, r);
      const list = byPath.get(p);
      if (list) list.push(r);
      else byPath.set(p, [r]);
    }
    if (byPath.size === 0) throw new Error(`no text shards for ${store.describe}/${prefix}`);
    for (const [p, list] of byPath) {
      const lines = await readLines(store, p);
      if (!lines) throw new Error(`shard vanished: ${p}`);
      for (const r of list) {
        const d = JSON.parse(lines[r.line] ?? "null") as { id: string; url: string; title?: string; text?: string } | null;
        if (!d || d.id !== r.id) throw new Error(`${p} line ${r.line} is not document ${r.id}`);
        // The row's own address: in layout 3 a stored line's url and title are the address it was written for.
        yield { id: ids.get(r)!, url: meta.layout === 3 ? r.url : (d.url ?? r.url), title: (meta.layout === 3 ? r.title : d.title) ?? r.title ?? "", words: r.words ?? 0, text: d.text ?? "" };
      }
    }
    return;
  }
  yield* layout1Docs(store, prefix);
}

async function* layout1Docs(store: CorpusStore, prefix: string): AsyncGenerator<{ id: string; url: string; title: string; words: number; text: string }> {
  const manifestBuf = await store.read(`${prefix}manifest.jsonl.gz`);
  if (!manifestBuf) throw new Error(`no manifest at ${store.describe}/${prefix}manifest.jsonl.gz`);
  const manifest = new Map<string, ManifestLine>();
  for (const l of gunzipSync(manifestBuf).toString("utf8").split("\n")) {
    if (!l.trim()) continue;
    const m = JSON.parse(l) as ManifestLine;
    manifest.set(m.id, m);
  }
  const shards = (await store.list(`${prefix}text/`)).filter((n) => /\.jsonl\.gz$/.test(n));
  if (shards.length === 0) throw new Error(`no text shards under ${store.describe}/${prefix}text/`);

  for (const s of shards) {
    const buf = (await store.read(s.startsWith(prefix) ? s : `${prefix}${s}`)) ?? (await store.read(s));
    if (!buf) throw new Error(`shard vanished: ${s}`);
    for (const l of gunzipSync(buf).toString("utf8").split("\n")) {
      if (!l.trim()) continue;
      const d = JSON.parse(l) as { id: string; url: string; title?: string; text?: string };
      const m = manifest.get(d.id);
      yield { id: d.id, url: d.url ?? m?.url ?? "", title: d.title ?? m?.title ?? "", words: m?.words ?? 0, text: d.text ?? "" };
    }
  }
}

async function buildIndex(store: CorpusStore, prefix: string, meta: CorpusMeta, file: string): Promise<void> {
  const docs = indexDocs(store, prefix, meta);
  // The first document is read before the database is made, so a corpus with no manifest or no
  // shards fails here, as it always has, and leaves no half-built file behind.
  let first = await docs.next();
  const db = await openDb(file);
  db.exec(`
    PRAGMA journal_mode = OFF;
    PRAGMA synchronous = OFF;
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE docs (rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, url TEXT, title TEXT, words INTEGER, text TEXT);
    CREATE VIRTUAL TABLE fts USING fts5(title, text, content='docs', content_rowid='rowid',
      tokenize='porter unicode61 remove_diacritics 2');
    CREATE VIRTUAL TABLE tri USING fts5(title, text, content='docs', content_rowid='rowid', tokenize='trigram');
  `);
  const ins = db.prepare("INSERT INTO docs (id, url, title, words, text) VALUES (?, ?, ?, ?, ?)");
  const insFts = db.prepare("INSERT INTO fts (rowid, title, text) VALUES (?, ?, ?)");
  const insTri = db.prepare("INSERT INTO tri (rowid, title, text) VALUES (?, ?, ?)");
  db.exec("BEGIN");
  let n = 0;
  for (; !first.done; first = await docs.next()) {
    const d = first.value;
    const r = ins.run(d.id, d.url, d.title, d.words, d.text) as { lastInsertRowid: number | bigint };
    const rowid = Number(r.lastInsertRowid);
    insFts.run(rowid, d.title, d.text);
    if (SPACE_FREE.test(d.title) || SPACE_FREE.test(d.text)) insTri.run(rowid, d.title, d.text);
    n++;
  }
  const put = db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
  put.run("layout", String(INDEX_LAYOUT));
  put.run("corpusVersion", String(meta.version));
  put.run("docs", String(n));
  put.run("builtAt", new Date().toISOString());
  db.exec("COMMIT");
  db.exec("INSERT INTO fts(fts) VALUES('optimize'); INSERT INTO tri(tri) VALUES('optimize');");
  db.close();
}

const open = new Map<string, Promise<CorpusIndex>>();

/**
 * The index for a corpus version, opened once per instance. Read from `{prefix}index.fts5.sqlite`
 * when it exists; otherwise built from the shards and written back beside them (best effort — a
 * failed upload costs the next cold instance a rebuild, nothing else).
 *
 * `prefix` is the version directory, e.g. `corpora/example.test/v1/`.
 */
export function openCorpus(store: CorpusStore, prefix: string, cacheDir: string): Promise<CorpusIndex> {
  const pfx = prefix.endsWith("/") ? prefix : `${prefix}/`;
  const key = `${store.describe}|${pfx}`;
  let p = open.get(key);
  if (!p) {
    p = loadCorpus(store, pfx, cacheDir);
    open.set(key, p);
    p.catch(() => open.delete(key));
  }
  return p;
}

async function loadCorpus(store: CorpusStore, prefix: string, cacheDir: string): Promise<CorpusIndex> {
  const t0 = Date.now();
  const metaBuf = await store.read(`${prefix}meta.json`);
  if (!metaBuf) throw new Error(`no corpus at ${store.describe}/${prefix} (meta.json missing)`);
  const meta = JSON.parse(metaBuf.toString("utf8")) as CorpusMeta;
  if (meta.layout !== 1 && meta.layout !== 2 && meta.layout !== 3) throw new Error(`corpus layout ${meta.layout} is not one this index reads (1, 2 or 3)`);

  mkdirSync(cacheDir, { recursive: true });
  const file = join(cacheDir, `${createHash("sha1").update(`${store.describe}|${prefix}`).digest("hex")}.sqlite`);
  let origin: CorpusIndex["origin"] = "cached";
  const valid = async (f: string) => {
    try {
      const d = await openDb(f);
      const v = d.prepare("SELECT value FROM meta WHERE key = 'layout'").get();
      const cv = d.prepare("SELECT value FROM meta WHERE key = 'corpusVersion'").get();
      d.close();
      return v?.value === String(INDEX_LAYOUT) && cv?.value === String(meta.version);
    } catch {
      return false;
    }
  };
  if (!(existsSync(file) && statSync(file).size > 0 && (await valid(file)))) {
    const remote = await store.read(`${prefix}${INDEX_NAME}`);
    if (remote) {
      writeFileSync(file, remote);
      origin = "downloaded";
    }
    if (!remote || !(await valid(file))) {
      const tmp = `${file}.building`;
      if (existsSync(tmp)) (await import("node:fs")).rmSync(tmp);
      await buildIndex(store, prefix, meta, tmp);
      (await import("node:fs")).renameSync(tmp, file);
      origin = "built";
      await store.write(`${prefix}${INDEX_NAME}`, readFileSync(file)).catch((e) =>
        console.warn(`domain index upload failed for ${prefix}:`, e instanceof Error ? e.message : e)
      );
    }
  }

  const db = await openDb(file);
  const docCount = Number(db.prepare("SELECT count(*) AS n FROM docs").get()?.n ?? 0);
  const byId = db.prepare("SELECT rowid, id, url, title, words FROM docs WHERE id = ?");
  const textById = db.prepare("SELECT text FROM docs WHERE id = ?");
  const byRow = db.prepare("SELECT rowid, id, url, title, words, text FROM docs WHERE rowid = ?");
  const lineCache = new Map<string, string[]>();
  const asDoc = (r: Record<string, unknown>): CorpusDoc => ({
    rowid: Number(r.rowid),
    id: String(r.id),
    url: String(r.url),
    title: String(r.title ?? ""),
    words: Number(r.words ?? 0),
  });

  const linesFor = (id: string): string[] | null => {
    const hit = lineCache.get(id);
    if (hit) return hit;
    const r = textById.get(id);
    if (!r) return null;
    const ls = linesOf(String(r.text ?? ""));
    if (lineCache.size > 500) lineCache.clear();
    lineCache.set(id, ls);
    return ls;
  };

  /**
   * `inRows`: a JSON array of the rowids in scope, or null for the whole corpus. The filter sits in
   * the recall query itself, before ORDER BY and LIMIT, so a scope's candidates are its own top
   * 5,000 by BM25 — not whatever of the corpus's top 5,000 happened to fall inside it.
   */
  function search(q: string, opts: { limit?: number; offset?: number } = {}, inRows: string | null = null): SearchResult {
    const limit = Math.min(Math.max(opts.limit ?? 10, 1), 25);
    const offset = Math.max(opts.offset ?? 0, 0);
    const p = parseQuery(q);
    if (p.required.length === 0 && p.orGroups.length === 0) {
      return { query: q, total: 0, capped: false, hits: [], route: "none", error: "nothing to search for in this query" };
    }
    const where = inRows === null ? "" : " AND rowid IN (SELECT value FROM json_each(?))";
    const args = (...a: unknown[]) => (inRows === null ? a : [...a, inRows]);
    // ---- recall ----
    let rows: number[] = [];
    let route = "";
    const expr = ftsExpression(p);
    if (expr) {
      route = "fts";
      rows = db
        .prepare(`SELECT rowid FROM fts WHERE fts MATCH ?${where} ORDER BY bm25(fts, 5.0, 1.0) LIMIT ${CANDIDATE_CAP}`)
        .all(...args(expr))
        .map((r) => Number(r.rowid));
    } else {
      const sf = [...p.required, ...p.orGroups.flat()].map((c) => c.value).filter((v) => SPACE_FREE.test(v));
      const tri = sf.filter((v) => [...v].length >= 3);
      if (tri.length && tri.length === sf.length) {
        route = "trigram";
        rows = db
          .prepare(`SELECT rowid FROM tri WHERE tri MATCH ?${where} ORDER BY bm25(tri, 5.0, 1.0) LIMIT ${CANDIDATE_CAP}`)
          .all(...args(tri.map(ftsQuote).join(" AND ")))
          .map((r) => Number(r.rowid));
      } else {
        // One- and two-character terms in space-free scripts: below the trigram's reach. A scan of
        // the documents that hold such scripts at all; the gate below does the deciding.
        route = "scan";
        rows = db
          .prepare(`SELECT rowid FROM tri WHERE 1${where} LIMIT ${CANDIDATE_CAP}`)
          .all(...args())
          .map((r) => Number(r.rowid));
      }
    }
    const capped = rows.length >= CANDIDATE_CAP;
    // ---- the gate: googlong's grammar ----
    // On the FTS route every FTS-searchable bare term was already required by the MATCH under
    // Porter stemming, which equates "descale" with "descaling"; googlong's light stemmer does not
    // (stemVariants leaves "descale" whole), and re-checking would drop a page FTS rightly found.
    // So the gate re-checks only what FTS cannot vouch for: phrases (exact), exclusions, site:,
    // OR groups, and terms in space-free scripts or carrying punctuation.
    const gateQuery: ParsedQuery =
      route === "fts"
        ? { ...p, required: p.required.filter((c) => c.kind === "phrase" || !ftsable(c) || /[^\p{L}\p{N}]/u.test(c.value)) }
        : p;
    const terms = lineTerms(p);
    const passed: { row: Record<string, unknown>; score: number }[] = [];
    rows.forEach((rowid, rank) => {
      const r = byRow.get(rowid);
      if (!r) return;
      const url = String(r.url);
      if (p.sites.length && !p.sites.some((s) => hostOf(url) === s || hostOf(url).endsWith(`.${s}`))) return;
      if (!matchesQuery(gateQuery, { title: String(r.title ?? ""), url, text: String(r.text ?? "") })) return;
      // FTS order is BM25; the scan has none, so it ranks by how many lines carry a term.
      passed.push({ row: r, score: route === "scan" ? -countLines(String(r.text ?? ""), terms) : rank });
    });
    passed.sort((a, b) => a.score - b.score);
    const hits = passed.slice(offset, offset + limit).map(({ row }) => {
      const d = asDoc(row);
      const ls = linesFor(d.id) ?? [];
      let first = -1;
      let count = 0;
      ls.forEach((line, i) => {
        const n = normalize(line);
        if (terms.some((t) => n.includes(t))) {
          count++;
          if (first < 0) first = i;
        }
      });
      const at = first < 0 ? 0 : first;
      return { ...d, line: at + 1, snippet: (ls[at] ?? "").slice(0, 240), matchedLines: count };
    });
    return { query: q, total: passed.length, capped, hits, route };
  }

  function countLines(text: string, terms: string[]): number {
    let n = 0;
    for (const l of text.split("\n")) {
      const f = normalize(l);
      if (terms.some((t) => f.includes(t))) n++;
    }
    return n;
  }

  function list(pattern = "", limit = 50, keepId: (id: string) => boolean = () => true): { total: number; docs: CorpusDoc[] } {
    const all = db.prepare("SELECT rowid, id, url, title, words FROM docs ORDER BY url").all().map(asDoc);
    const pat = pattern.trim().toLowerCase();
    const re = pat.includes("*")
      ? new RegExp(`^${pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`)
      : null;
    const keep = all.filter((d) => {
      if (!keepId(d.id)) return false;
      if (!pat) return true;
      const u = d.url.toLowerCase();
      return re ? re.test(u) || re.test(u.replace(/^https?:\/\/[^/]+/, "")) : u.includes(pat);
    });
    return { total: keep.length, docs: keep.slice(0, Math.min(limit, 100)) };
  }

  const buildMs = Date.now() - t0;
  const allIds = () => db.prepare("SELECT id FROM docs ORDER BY rowid").all().map((r) => String(r.id));
  const exists = (id: string) => !!byId.get(id);
  const common = {
    meta,
    prefix,
    corpusDocs: docCount,
    doc: (id: string) => {
      const r = byId.get(id);
      return r ? asDoc(r) : null;
    },
    text: (id: string) => {
      const r = textById.get(id);
      return r ? String(r.text ?? "") : null;
    },
    lines: linesFor,
    close: () => db.close(),
    origin,
    buildMs,
  };

  // Views by scope key. A view holds an id set and a JSON list of rowids — a few bytes a document —
  // and touches nothing in the database, so dropping one from this map is always safe.
  const views = new Map<string, CorpusIndex>();
  function scoped(scope: Scope): CorpusIndex {
    if (isWhole(scope)) return whole;
    const key = scopeKey(scope);
    const hit = views.get(key);
    if (hit) return hit;
    const ids = new Set<string>();
    const rowids: number[] = [];
    for (const r of db.prepare("SELECT rowid, id, url FROM docs ORDER BY rowid").all()) {
      if (inScope(String(r.url), scope)) {
        ids.add(String(r.id));
        rowids.push(Number(r.rowid));
      }
    }
    const inRows = JSON.stringify(rowids);
    const view: CorpusIndex = {
      ...common,
      docCount: ids.size,
      scope: { prefixes: [...scope.prefixes] },
      contains: (id) => ids.has(id),
      scoped,
      search: (q, opts) => search(q, opts, inRows),
      list: (pattern, limit) => list(pattern, limit, (id) => ids.has(id)),
      allIds: () => allIds().filter((id) => ids.has(id)),
    };
    if (views.size >= 64) views.delete(views.keys().next().value!);
    views.set(key, view);
    return view;
  }

  const whole: CorpusIndex = {
    ...common,
    docCount,
    scope: WHOLE,
    contains: exists,
    scoped,
    search: (q, opts) => search(q, opts, null),
    list: (pattern, limit) => list(pattern, limit),
    allIds,
  };
  return whole;
}
