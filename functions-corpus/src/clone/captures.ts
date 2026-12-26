/**
 * Reading the public collections (collections.ts): one record from a collection's bucket, and which of a
 * plan's files a domain's kept captures hold (collect.ts writes those). The cloud's cloner only.
 */
import { randomUUID } from "node:crypto";
import { createWriteStream, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DuckDBConnection } from "@duckdb/node-api";
import { classOfMime } from "../vendor/contentClass.js";
import { ARCHIVE_UA } from "../vendor/domains.js";
import { MAX_RECORD_BYTES } from "../vendor/extract.js";
import { pageIdentity } from "../vendor/pageIdentity.js";
import type { MergeStore } from "../merge/store.js";
import type { CcItem, WbItem } from "./plan.js";
import { collectionsFor, type Collection } from "./collections.js";

/**
 * The largest record read from a collection for a PDF, compressed. Common Crawl cuts a body at 5 MiB and
 * these do not; a larger PDF than the cloner's own reader takes goes on to the OCR function (ocr.ts), whose
 * limit this is (aws/cc-ocr/handler.py MAX_LENGTH).
 */
export const COLLECTION_PDF_MAX = 64_000_000;

type Get = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/** One record's bytes, or why not: `refused` is asked again in a later pass, `failed` is final. */
export async function readCollectionRecord(c: Collection, item: Pick<CcItem, "file" | "offset" | "length">, get: Get = fetch): Promise<{ body: Buffer } | { refused: string } | { failed: string }> {
  try {
    const res = await get(`${c.base}${item.file.split("/").map(encodeURIComponent).join("/")}`, {
      headers: { "User-Agent": ARCHIVE_UA, Range: `bytes=${item.offset}-${item.offset + item.length - 1}` },
      signal: AbortSignal.timeout(120_000),
    });
    // 200 is the whole file, gigabytes of it: the range was not honoured, so it is not read.
    if (res.status !== 206) {
      await res.body?.cancel().catch(() => {});
      if (res.status === 429 || res.status >= 500 || res.status === 200) return { refused: `the ${c.name} answered ${res.status}` };
      return { failed: `the ${c.name} has no such record (${res.status})` };
    }
    const body = Buffer.from(await res.arrayBuffer());
    return body.length === item.length ? { body } : { refused: `the ${c.name} answered ${body.length < item.length ? "short" : "long"}` };
  } catch (e) {
    const cause = (e as { cause?: { code?: string } }).cause?.code;
    return { refused: `the ${c.name}: ${e instanceof Error ? (e.name === "TimeoutError" ? "no answer in 120 s" : `${e.message}${cause ? ` (${cause})` : ""}`) : String(e)}`.slice(0, 120) };
  }
}

// ---------- a domain's captures, and a plan's use of them ----------

/** Where a domain's captures in a collection are kept: each collecting its own folder, and which is current. */
export const collectionDir = (domain: string, id: string) => `corpora/${domain}/collections/${id}/`;
export const CAPTURES = "captures.parquet";
export interface CollectionIndex {
  collection: string;
  domain: string;
  /** This collecting's folder under `collectionDir`. */
  run: string;
  at: string;
  crawls: { crawl: string; blocks: number; captures: number; kept: number }[];
  /** Rows of `captures.parquet`: an address once for each class of content it was captured as, the newest. */
  rows: number;
  addresses: number;
}

/** One capture a plan may use. */
export interface CollectionCapture {
  id: string;
  ts: string;
  crawl: string;
  file: string;
  offset: number;
  length: number;
  cls: string;
}

const lit = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** The domain's current captures in each collection, as local files; none collected is an empty list. */
export async function localCaptures(st: MergeStore, domain: string): Promise<{ files: string[]; close(): void }> {
  const files: string[] = [];
  for (const c of collectionsFor(domain)) {
    const dir = collectionDir(domain, c.id);
    if ((await st.size(`${dir}current.json`)) === null) continue;
    const chunks: Buffer[] = [];
    for await (const b of await st.open(`${dir}current.json`)) chunks.push(b as Buffer);
    const cur = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CollectionIndex;
    const local = join(tmpdir(), `captures-${c.id}-${randomUUID()}.parquet`);
    await st.download(`${dir}${cur.run}/${CAPTURES}`, local);
    files.push(local);
  }
  return { files, close: () => files.forEach((f) => rmSync(f, { force: true })) };
}

const monthOf = (ts: string) => `${ts.slice(0, 4)}-${ts.slice(4, 6)}`;

/**
 * Of files only the Wayback Machine holds, those a collection holds too, as records to read in the cloud:
 * by the file's own address, else by one of the publisher's other addresses for it (`twins`, an overlay's
 * `primary`: the document moved, and the collection crawled it where it stands now).
 *
 * - **The same kind of content only.** An address that held a PDF may have been crawled as a page saying
 *   it is gone, with a 200: that is not the document.
 * - **An address that differs only in its letters' case is the same one** when the exact one is not there, unless
 *   it has a query (whose identifiers may be told apart by case). Old sites link one file both ways (`K961725.pdf`,
 *   `k961725.pdf`), and the archives' own indexes fold the case.
 * - **Never what the corpus already holds**, at any of these addresses, as new or newer (`held` must know the
 *   twins' addresses too, which stand outside the selection: estimate.ts). So a copy older than the
 *   Wayback Machine's is taken first, and the next plan still offers the newer one from there.
 */
export async function fromCollections(c: DuckDBConnection, files: string[], wanted: readonly WbItem[], o: { held: ReadonlyMap<string, string>; twins?: (key: string) => readonly string[] | undefined }): Promise<Map<string, CcItem>> {
  const out = new Map<string, CcItem>();
  if (!files.length || !wanted.length) return out;
  const idsOf = (x: WbItem) => [x.key, ...(o.twins?.(x.key) ?? []).map(pageIdentity)];
  const list = join(tmpdir(), `wanted-${randomUUID()}.jsonl`);
  try {
    await pipeline(
      Readable.from((function* () {
        for (const x of wanted) for (const id of idsOf(x)) yield `${JSON.stringify({ id })}\n`;
      })()),
      createWriteStream(list)
    );
    const rows = (await c.runAndReadAll(
      `SELECT id, ts, crawl, file, "offset", "length", cls FROM read_parquet([${files.map(lit).join(", ")}])
       WHERE lower(id) IN (SELECT lower(id) FROM read_json(${lit(list)}, format = 'newline_delimited', columns = {id: 'VARCHAR'}))`
    )).getRows();
    // By the address itself, and by its folded form (kept apart: no address starts with a line's end).
    const by = new Map<string, CollectionCapture>();
    const keep = (k: string, x: CollectionCapture) => {
      if (!by.has(k) || by.get(k)!.ts < x.ts) by.set(k, x);
    };
    const folded = (id: string, cls: string) => `\n${id.toLowerCase()}\n${cls}`;
    for (const r of rows) {
      const x: CollectionCapture = { id: String(r[0]), ts: String(r[1]), crawl: String(r[2]), file: String(r[3]), offset: Number(r[4]), length: Number(r[5]), cls: String(r[6]) };
      keep(`${x.id}\n${x.cls}`, x);
      if (!x.id.includes("?")) keep(folded(x.id, x.cls), x);
    }
    for (const x of wanted) {
      const ids = idsOf(x);
      for (const id of ids) {
        const h = by.get(`${id}\n${x.cls}`) ?? by.get(folded(id, x.cls));
        if (!h || h.length > (h.cls === "document" ? COLLECTION_PDF_MAX : MAX_RECORD_BYTES)) continue;
        const month = monthOf(h.ts);
        if ([...ids, h.id].some((i) => (o.held.get(i) ?? "").slice(0, 7) >= month)) continue;
        out.set(x.key, { key: x.key, file: h.file, offset: h.offset, length: h.length, crawl: h.crawl, month, cls: x.cls });
        break;
      }
    }
    return out;
  } finally {
    rmSync(list, { force: true });
  }
}

/** The class a plan counts a capture under, from what the crawl recorded: the type served, else the type found in the body. */
export const classOfCapture = (mime: unknown, detected: unknown) => classOfMime(mime) ?? classOfMime(detected) ?? "unknown";
