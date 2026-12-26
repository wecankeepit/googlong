/**
 * The existing agent (functions/src/domainAgent.ts) over a corpus read by range (PLAN, "Step 6a"):
 * a `CorpusIndex` whose answers come from the published files, not from an index built in memory.
 *
 * The agent calls its index synchronously; before each tool call it awaits `prepare` (the one hook
 * added to the agent), which fetches what that call will read:
 * - `search`: the whole exact answer (search.ts: every page that matches, no cap, identity order,
 *   no ranking), and the texts of the page of hits shown, for their first matching line;
 * - `read`: the document's text;
 * - `grep`: the texts of the documents it will search (the candidates, or the ids given);
 * - `list`: nothing; the selection's pages are already held (its manifest rows).
 * Texts are kept in a cache bounded by characters, the oldest dropped first, so memory stays flat
 * however long the run. The selection is the scope the agent is asked within.
 *
 * The shape is the agent's own (`CorpusIndex`), restated here, since the two codebases share no types.
 */
import type { DuckDBConnection } from "@duckdb/node-api";
import { normalize, parseQuery } from "../vendor/query.js";
import type { Reader } from "../vendor/corpusLayout.js";
import { searchSelection, selectionRows, texts, type Row, type Selection } from "./search.js";
import { addCost, type Cost } from "./segment.js";

export interface AgentDoc {
  rowid: number;
  id: string;
  url: string;
  title: string;
  words: number;
}

/** Text held at most, in characters (two bytes each in V8): 50M characters is about 100 MB. */
export const TEXT_CACHE_CHARS = 50_000_000;
export async function rangedIndex(o: {
  c: DuckDBConnection;
  reader: Reader;
  indexDir: (part: string) => string;
  domain: string;
  version: number;
  selection: Selection;
  /** The agent's own line-locating terms and line splitting (domainCorpus.ts `lineTerms`, `linesOf`), passed in: no copy of either here. */
  lineTerms: (p: ReturnType<typeof parseQuery>) => string[];
  linesOf: (text: string) => string[];
}) {
  const linesOf = o.linesOf;
  const t0 = Date.now();
  const sel = await selectionRows(o.reader, o.domain, o.version, o.selection);
  const rows = sel.rows;
  const byId = new Map<string, Row>();
  rows.forEach((r) => byId.set(r.id, r));
  const docOf = (r: Row, i = 0): AgentDoc => ({ rowid: i, id: r.id, url: r.url, title: r.title, words: r.words });
  const cache = new Map<string, string>();
  let held = 0;
  const cost = { manifest: sel.cost as Cost, index: { bytes: 0, requests: 0 } as Cost, text: { bytes: 0, requests: 0 } as Cost, peakTextChars: 0 };
  const load = async (ids: readonly string[]) => {
    const want = [...new Set(ids)].filter((id) => !cache.has(id) && byId.has(id)).map((id) => byId.get(id)!);
    if (!want.length) return;
    const c2 = { text: { bytes: 0, requests: 0 }, textByDocument: { bytes: 0, requests: 0 } };
    for await (const t of texts(o.reader, o.domain, o.version, want, c2)) {
      cache.set(t.row.id, t.text);
      held += t.text.length;
    }
    cost.text = addCost(cost.text, c2.text);
    cost.peakTextChars = Math.max(cost.peakTextChars, held);
    for (const [k, v] of cache) {
      if (held <= TEXT_CACHE_CHARS) break;
      cache.delete(k);
      held -= v.length;
    }
  };
  const answers = new Map<string, Row[]>();
  const keyOf = (q: string) => q.trim();
  const index = {
    meta: { layout: 2, domain: o.domain, version: o.version, docs: rows.length },
    prefix: `corpora/${o.domain}/v${o.version}`,
    docCount: rows.length,
    corpusDocs: rows.length,
    scope: { prefixes: [] as string[] },
    origin: "ranged" as const,
    buildMs: Date.now() - t0,
    cost,
    contains: (id: string) => byId.has(id),
    scoped() {
      return index;
    },
    doc: (id: string) => (byId.has(id) ? docOf(byId.get(id)!) : null),
    text: (id: string) => cache.get(id) ?? null,
    lines: (id: string) => (cache.has(id) ? linesOf(cache.get(id)!) : null),
    allIds: () => rows.map((r) => r.id),
    close() {},
    async prepare(tool: string, args: Record<string, unknown>, candidates: readonly string[]) {
      if (tool === "search") {
        const q = String(args.query ?? "");
        if (!answers.has(keyOf(q))) {
          const r = await searchSelection({ c: o.c, reader: o.reader, indexDir: o.indexDir, domain: o.domain, version: o.version, selection: o.selection, query: q });
          cost.index = addCost(addCost(cost.index, r.cost.index), r.cost.text);
          answers.set(keyOf(q), r.rows);
        }
        const offset = Number(args.offset ?? 0) || 0;
        await load(answers.get(keyOf(q))!.slice(offset, offset + 10).map((r) => r.id));
      } else if (tool === "read") await load([String(args.id ?? "")]);
      else if (tool === "grep") {
        const ids = Array.isArray(args.ids) && args.ids.length ? (args.ids as unknown[]).map(String) : args.scope === "corpus" ? rows.slice(0, 3_000).map((r) => r.id) : [...candidates];
        await load(ids);
      }
    },
    search(q: string, opts: { limit?: number; offset?: number } = {}) {
      const p = parseQuery(q);
      if (!p.required.length && !p.orGroups.length && !p.excluded.length) return { query: q, total: 0, capped: false, hits: [], route: "segments", error: "nothing to search for" };
      const all = answers.get(keyOf(q)) ?? [];
      const terms = o.lineTerms(p);
      const offset = opts.offset ?? 0;
      const hits = all.slice(offset, offset + (opts.limit ?? 10)).map((r, i) => {
        const ls = cache.has(r.id) ? linesOf(cache.get(r.id)!) : [];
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
        return { ...docOf(r, offset + i), line: at + 1, snippet: (ls[at] ?? "").slice(0, 240), matchedLines: count };
      });
      return { query: q, total: all.length, capped: false, hits, route: "segments" };
    },
    list(pattern = "", limit = 50) {
      const pat = pattern.trim().toLowerCase();
      const re = pat.includes("*") ? new RegExp(`^${pat.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`) : null;
      const keep = rows.filter((r) => (!pat ? true : re ? re.test(r.url.toLowerCase()) : r.url.toLowerCase().includes(pat)));
      return { total: keep.length, docs: keep.slice(0, limit).map((r) => docOf(r)) };
    },
  };
  return index;
}
