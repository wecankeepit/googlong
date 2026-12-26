/**
 * Where a version's hosts and first folders begin in its manifest (PLAN, "The held file"), so that a search within a branch or a
 * `site:` knows its rows without reading every identity.
 *
 * The manifest is in key order, a key being host, path and query. So the pages of a host whose path begins with a prefix are one
 * unbroken run of rows, and so are a first folder's. `runs` cuts all the rows into such runs: each is what its keys begin with (`host/`
 * for pages in no folder, `host/folder/`) and its first row. A site and a first folder are whole runs. A deeper prefix, or one that
 * does not end at a folder, begins and ends inside a run, and its two ends are looked for in the manifest's chunks.
 */
import { gunzipSync } from "node:zlib";
import type { Chunk, Reader } from "../vendor/corpusLayout.js";
import { siteOk } from "./keys.js";

/** What the keys of a run begin with, and its first row. */
export type Run = [string, number];
/** With more first folders than this only the hosts are kept: a site of a folder a page would make the table as long as the list. */
export const RUNS_MAX = 100_000;

export function runsOfKeys(keys: readonly string[], max = RUNS_MAX): Run[] {
  const cut = (re: RegExp) => {
    const out: Run[] = [];
    keys.forEach((k, i) => {
      const p = re.exec(k)![0];
      if (out.at(-1)?.[0] !== p) out.push([p, i]);
    });
    return out;
  };
  const folders = cut(/^[^/]*(?:\/(?:[^/?]*\/)?)?/);
  return folders.length <= max ? folders : cut(/^[^/]*\/?/);
}

/** Begins with a host and a whole first folder. */
const FOLDER = /^[^/]*\/[^/?]*\//;
const hostOf = (p: string) => (p.includes("/") ? p.slice(0, p.indexOf("/")) : p);

/** The runs of the hosts these sites name, by the rule of `siteOk`, which looks at the host alone. */
export const runsOfSites = (runs: readonly Run[], sites: string[]): boolean[] => {
  const said = new Map<string, boolean>();
  return runs.map(([p]) => {
    const h = hostOf(p);
    let ok = said.get(h);
    if (ok === undefined) said.set(h, (ok = siteOk(`https://${h}/`, sites)));
    return ok;
  });
};

/** The rows whose path begins with one of these prefixes on any host: [from, to) each, in order, some maybe overlapping. */
export async function rowsWithin(o: { runs: readonly Run[]; docs: number; chunks: readonly Chunk[]; starts: readonly number[]; reader: Reader; onRead?: (bytes: number) => void }, prefixes: readonly string[]): Promise<[number, number][]> {
  const out: [number, number][] = [];
  const recent = new Map<number, (line: number) => string>();
  /** A chunk's keys by line; the runs are gone through in order, so the last few chunks are the ones asked for again. */
  const chunk = async (c: number) => {
    const kept = recent.get(c);
    if (kept) return kept;
    const b = await o.reader.read(o.chunks[c].path);
    if (!b) throw new Error(`manifest chunk ${o.chunks[c].path} is missing`);
    o.onRead?.(b.length);
    const u = gunzipSync(b);
    const at = [0];
    for (let i = u.indexOf(10); i !== -1; i = u.indexOf(10, i + 1)) at.push(i + 1);
    const key = (line: number) => (JSON.parse(u.toString("utf8", at[line], at[line + 1] ?? u.length)) as { key: string }).key;
    recent.set(c, key);
    for (const k of recent.keys()) if (recent.size > 3) recent.delete(k);
    return key;
  };
  /** The first row of [a, b) that `past` holds for; it holds for none before and all after. */
  const first = async (a: number, b: number, past: (key: string) => boolean) => {
    let c = 0;
    while (c + 1 < o.starts.length && o.starts[c + 1] <= a) c++;
    while (c + 1 < o.starts.length && o.starts[c + 1] < b && !past(o.chunks[c + 1].first)) c++;
    const key = await chunk(c);
    let lo = Math.max(a, o.starts[c]);
    let hi = Math.min(b, o.starts[c + 1] ?? o.docs);
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (past(key(m - o.starts[c]))) hi = m;
      else lo = m + 1;
    }
    return lo;
  };
  /** False too where no page is in a folder: then the runs are looked into, for nothing but no harm. */
  const folders = o.runs.some(([p]) => FOLDER.test(p));
  for (let i = 0; i < o.runs.length; i++) {
    const [p, a] = o.runs[i];
    const b = o.runs[i + 1]?.[1] ?? o.docs;
    for (const x of prefixes) {
      if (!p.includes("/")) {
        // A key that is a host alone has the path "/".
        if ("/".startsWith(x)) out.push([a, b]);
        continue;
      }
      const q = hostOf(p) + x;
      if (p.startsWith(q)) out.push([a, b]);
      else if (q.startsWith(p)) {
        // A page in the folder `q` names is in a folder's run, not in one of pages in no folder.
        if (folders && !FOLDER.test(p) && FOLDER.test(q)) continue;
        // The keys here stand after the run before and before the one after: often that alone says there are none.
        const next = o.runs[i + 1]?.[0];
        const prev = o.runs[i - 1]?.[0];
        // (A run of pages in no folder is `host/`, which a folder's name also begins with: that one says nothing.)
        if (next !== undefined && q >= next && !p.startsWith(next)) continue;
        if (prev !== undefined && q < prev && !prev.startsWith(q)) continue;
        const from = await first(a, b, (k) => k >= q);
        const to = from < b ? await first(from, b, (k) => k >= q && !k.startsWith(q)) : from;
        if (to > from) out.push([from, to]);
      }
    }
  }
  return out;
}
