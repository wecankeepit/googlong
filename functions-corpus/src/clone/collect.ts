/**
 * A domain's captures in a collection, read from the collection's own index (collections.ts; PLAN, "A
 * third source: the End of Term Web Archive"). Run by the task `corpusCollections`.
 *
 * Each crawl's index is a ZipNum CDXJ, as Common Crawl's: `cluster.summary` names every block by its first
 * key (tab-separated: key and time, file, offset, length), and a block is one gzip member of about 6,000
 * lines. The summary is at most 105 MB, so it is streamed and only the domain's lines are kept; then the
 * domain's blocks are read by range, `BLOCKS_AT_ONCE` at a time.
 *
 * **Kept:** captures answered 200 whose type can hold text, with their own body (not `warc/revisit`, a
 * pointer to an earlier one), under the page identity the listing uses. The newest for each address and class.
 *
 * **Resumable by the crawl:** a crawl's rows are written before the next is read, and a retry of the same run
 * skips those written. `current.json` moves only when the whole is there; earlier collectings stay.
 */
import { createWriteStream, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip, gunzipSync } from "node:zlib";
import type { MergeStore } from "../merge/store.js";
import { canHoldText } from "../vendor/contentClass.js";
import { ARCHIVE_UA, keyOf, surtRange } from "../vendor/domains.js";
import { canonicalUrl, pageIdentity } from "../vendor/pageIdentity.js";
import { CAPTURES, classOfCapture, collectionDir, type CollectionIndex } from "./captures.js";
import type { Collection } from "./collections.js";

const BLOCKS_AT_ONCE = 4;
const TRIES = 5;

export type CollectGet = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

/** One read of the collection's index; a refusal or a broken connection is asked again, more slowly each time. */
async function ask<T>(url: string, use: (r: Response) => Promise<T>, o: { get: CollectGet; range?: [number, number]; pauseMs: number }): Promise<T> {
  for (let n = 1; ; n++) {
    let why: string;
    try {
      const res = await o.get(url, { headers: { "User-Agent": ARCHIVE_UA, ...(o.range ? { Range: `bytes=${o.range[0]}-${o.range[1]}` } : {}) }, signal: AbortSignal.timeout(300_000) });
      if (res.status === (o.range ? 206 : 200)) return await use(res);
      await res.body?.cancel().catch(() => {});
      why = `answered ${res.status}`;
      if (res.status !== 429 && res.status < 500) throw Object.assign(new Error(`${url} ${why}`), { final: true });
    } catch (e) {
      if ((e as { final?: boolean }).final) throw e;
      why = e instanceof Error ? e.message : String(e);
    }
    if (n >= TRIES) throw new Error(`${url}: ${why}, after ${TRIES} tries`);
    await sleep(o.pauseMs * 2 ** (n - 1));
  }
}

export interface Block {
  file: string;
  offset: number;
  length: number;
}

/** The blocks that can hold the domain: every one that starts inside its range, and the one before the first. */
export async function blocksOf(lines: AsyncIterable<string> | Iterable<string>, range: { low: string; high: string }): Promise<Block[]> {
  const out: Block[] = [];
  let before: Block | null = null;
  let past = false;
  for await (const l of lines) {
    const f = l.split("\t");
    if (past || f.length < 4) continue;
    const key = keyOf(f[0]);
    const b = { file: f[1], offset: Number(f[2]), length: Number(f[3]) };
    if (!Number.isSafeInteger(b.offset) || !Number.isSafeInteger(b.length) || b.length < 1 || !/^[\w.-]+$/.test(b.file)) throw new Error(`an index line that is not one: ${l.slice(0, 160)}`);
    if (key < range.low) before = b;
    else if (key < range.high) out.push(b);
    else past = true;
  }
  return before ? [before, ...out] : out;
}

const clean = (s: string) => s.replace(/[\t\r\n]/g, " ");

/** A block's captures of the domain worth keeping, as the lines of `parts/`; `seen` counts every capture of the domain in it. */
export function capturesOf(text: string, range: { low: string; high: string }, crawl: string): { rows: string[]; seen: number } {
  const rows: string[] = [];
  let seen = 0;
  for (const line of text.split("\n")) {
    const key = line ? keyOf(line) : "";
    if (!key || key < range.low || key >= range.high) continue;
    seen++;
    const at = line.indexOf(" ", key.length + 1);
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(line.slice(at + 1)) as Record<string, unknown>;
    } catch {
      continue;
    }
    const ts = line.slice(key.length + 1, at);
    const [offset, length] = [Number(m.offset), Number(m.length)];
    if (String(m.status) !== "200" || m.mime === "warc/revisit" || typeof m.url !== "string" || typeof m.filename !== "string") continue;
    if (!/^\d{14}$/.test(ts) || !Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || length < 1) continue;
    if (!canHoldText(m.mime ?? m["mime-detected"], m.url)) continue;
    const cls = classOfCapture(m.mime, m["mime-detected"]);
    rows.push([pageIdentity(m.url), canonicalUrl(m.url), ts, crawl, m.filename, offset, length, cls].map((x) => clean(String(x))).join("\t"));
  }
  return { rows, seen };
}

const COLUMNS = "{id: 'VARCHAR', url: 'VARCHAR', ts: 'VARCHAR', crawl: 'VARCHAR', file: 'VARCHAR', \"offset\": 'BIGINT', \"length\": 'BIGINT', cls: 'VARCHAR'}";
const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

export async function collect(o: { store: MergeStore; collection: Collection; domain: string; run: string; get?: CollectGet; pauseMs?: number; now?: () => number; memoryGb?: number; log?: (m: string, f: Record<string, unknown>) => void }): Promise<CollectionIndex> {
  const { store, collection, domain } = o;
  if (!collection.covers(domain)) throw new Error(`the ${collection.name} does not cover ${domain}`);
  const net = { get: o.get ?? fetch, pauseMs: o.pauseMs ?? 2_000 };
  const range = surtRange(domain);
  const dir = `${collectionDir(domain, collection.id)}${o.run}/`;
  const work = join(tmpdir(), `collect-${o.run}-${process.pid}-${Date.now()}`);
  mkdirSync(work, { recursive: true });
  try {
    const crawls: CollectionIndex["crawls"] = [];
    const parts: string[] = [];
    for (const crawl of collection.crawls) {
      const part = `${dir}parts/${crawl}.tsv.gz`;
      const local = join(work, `${crawl}.tsv.gz`);
      const tally = `${dir}parts/${crawl}.json`;
      if ((await store.size(tally)) !== null) {
        const chunks: Buffer[] = [];
        for await (const b of await store.open(tally)) chunks.push(b as Buffer);
        crawls.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        await store.download(part, local);
        parts.push(local);
        continue;
      }
      const base = collection.index(crawl);
      const blocks = await ask(`${base}cluster.summary`, async (r) => blocksOf(createInterface({ input: Readable.fromWeb(r.body as Parameters<typeof Readable.fromWeb>[0]), crlfDelay: Infinity }), range), net);
      const t = { crawl, blocks: blocks.length, captures: 0, kept: 0 };
      await pipeline(
        Readable.from((async function* () {
          for (let i = 0; i < blocks.length; i += BLOCKS_AT_ONCE) {
            const got = await Promise.all(blocks.slice(i, i + BLOCKS_AT_ONCE).map((b) =>
              ask(`${base}${b.file}`, async (r) => gunzipSync(Buffer.from(await r.arrayBuffer())).toString("utf8"), { ...net, range: [b.offset, b.offset + b.length - 1] })
            ));
            for (const text of got) {
              const c = capturesOf(text, range, crawl);
              t.captures += c.seen;
              t.kept += c.rows.length;
              if (c.rows.length) yield `${c.rows.join("\n")}\n`;
            }
          }
        })()),
        createGzip(),
        createWriteStream(local)
      );
      await store.upload(local, part, "application/gzip");
      // Written last: a crawl counts as read only once its rows are there.
      await store.write(tally, Buffer.from(JSON.stringify(t)), "application/json");
      o.log?.("crawl read", { domain, ...t });
      crawls.push(t);
      parts.push(local);
    }
    const { DuckDBInstance } = await import("@duckdb/node-api");
    const db = await DuckDBInstance.create(":memory:");
    const c = await db.connect();
    const out = join(work, CAPTURES);
    let rows = 0;
    let addresses = 0;
    try {
      await c.run(`PRAGMA memory_limit='${o.memoryGb ?? 2}GB'`);
      await c.run(`PRAGMA temp_directory=${lit(join(work, "spill"))}`);
      await c.run(
        `COPY (SELECT id, url, ts, crawl, file, "offset", "length", cls FROM read_csv([${parts.map(lit).join(", ")}], delim = '\t', header = false, quote = '', escape = '', auto_detect = false, max_line_size = 1048576, columns = ${COLUMNS})
           QUALIFY row_number() OVER (PARTITION BY id, cls ORDER BY ts DESC, crawl DESC, file, "offset") = 1 ORDER BY id, cls)
         TO ${lit(out)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`
      );
      [rows, addresses] = (await c.runAndReadAll(`SELECT count(*), count(DISTINCT id) FROM read_parquet(${lit(out)})`)).getRows()[0].map(Number);
    } finally {
      c.closeSync();
      db.closeSync();
    }
    const index: CollectionIndex = { collection: collection.id, domain, run: o.run, at: new Date((o.now ?? Date.now)()).toISOString(), crawls, rows, addresses };
    await store.upload(out, `${dir}${CAPTURES}`, "application/vnd.apache.parquet");
    const json = Buffer.from(JSON.stringify(index, null, 1));
    await store.write(`${dir}index.json`, json, "application/json");
    await store.write(`${collectionDir(domain, collection.id)}current.json`, json, "application/json");
    return index;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
