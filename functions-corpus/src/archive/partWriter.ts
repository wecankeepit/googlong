/**
 * A corpus part written as it is made, for the mini (PLAN, "Step 5c" item 5): each page's text joins
 * the shard being filled, and a full shard is uploaded at once, so no more than one shard (1 MiB of
 * text on the mini) is ever held. What it writes is exactly what publish.ts `writePart` writes for the
 * same pages, shard for shard and byte for byte (test/archive.test.mjs holds the two together). The
 * shard boundaries, ids, canonical URLs and manifest rows are `writePart`'s own rules, restated for a
 * stream; `writePart` itself takes the whole array.
 *
 * **Resumable.** `state()` after each upload is the checkpoint: the next shard's number, the manifest
 * rows of the shards uploaded, the words. A writer made from a checkpoint carries on from it; the
 * shard that was being filled is filled again from the pages after the checkpoint's cursor.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import type { ObjectStore } from "../vendor/objectStore.js";
import { writeJsonl } from "../vendor/objectStore.js";
import { docId, tokensEst, type BatchDoc, type ManifestLine } from "../vendor/clone-parts.js";
import { canonicalUrl, redactUrl } from "../vendor/pageIdentity.js";
import { partBase, shardName } from "../vendor/corpusLayout.js";
import type { PartMeta } from "../vendor/publish.js";

export interface PartCheckpoint {
  shard: number;
  words: number;
  /** The manifest rows of the uploaded shards, gzipped JSON lines in base64 (a checkpoint stays small). */
  rows: string;
}

export class PartWriter {
  /** The open shard: one gzip member a line, and where the next begins. */
  private members: Buffer[] = [];
  private lines = 0;
  private off = 0;
  private size = 0;
  private shard: number;
  private words: number;
  private manifest: ManifestLine[];
  private pending: ManifestLine[] = [];
  /** Texts this part has written, by id: a text is stored once (layout 3). */
  private written = new Map<string, { shard: number; line: number; off: number; len: number; url: string; title: string }>();
  readonly base: string;
  constructor(
    private st: ObjectStore,
    readonly domain: string,
    readonly part: string,
    private limit: number,
    from?: PartCheckpoint | null
  ) {
    this.base = partBase(domain, part);
    this.shard = from?.shard ?? 0;
    this.words = from?.words ?? 0;
    this.manifest = from?.rows ? (gunzipSync(Buffer.from(from.rows, "base64")).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) as ManifestLine[]) : [];
    for (const m of this.manifest) if (!this.written.has(m.id)) this.written.set(m.id, { shard: m.shard, line: m.line, off: m.off!, len: m.len!, url: m.url, title: m.title });
  }

  /** Add a page; true when a shard was uploaded before it (a checkpoint is due). */
  async add(d: BatchDoc): Promise<boolean> {
    const id = docId(d.text);
    const url = canonicalUrl(d.url);
    const row = { id, url, title: d.title, capturedAt: d.capturedAt, source: d.source ?? ("cc" as const), crawl: d.crawl, words: d.words, tokensEst: tokensEst(d.text) };
    const tail = { capturedUrl: redactUrl(d.capturedUrl ?? d.url), ...(d.engine ? { engine: d.engine } : {}), ...(d.ocr ? { ocr: d.ocr } : {}) };
    this.words += d.words;
    const here = this.written.get(id);
    if (here) {
      const borrowed = here.url !== url || here.title !== d.title;
      this.pending.push({ ...row, shard: here.shard, line: here.line, ...tail, off: here.off, len: here.len, ...(borrowed ? { borrowed: true } : {}) } as ManifestLine);
      return false;
    }
    const line = JSON.stringify({ id, url, title: d.title, text: d.text });
    const bytes = Buffer.byteLength(line, "utf8");
    let flushed = false;
    if (this.size > 0 && this.size + bytes > this.limit) {
      await this.flush();
      flushed = true;
    }
    const member = gzipSync(Buffer.from(`${line}\n`, "utf8"));
    const at = { shard: this.shard, line: this.lines, off: this.off, len: member.length, url, title: d.title };
    this.members.push(member);
    this.written.set(id, at);
    this.lines++;
    this.off += member.length;
    this.size += bytes;
    this.pending.push({ ...row, shard: at.shard, line: at.line, ...tail, off: at.off, len: at.len } as ManifestLine);
    return flushed;
  }

  private async flush(): Promise<void> {
    await this.st.write(`${this.base}/${shardName(this.shard)}`, Buffer.concat(this.members), "application/gzip");
    this.manifest.push(...this.pending);
    this.pending = [];
    this.shard++;
    this.members = [];
    this.lines = 0;
    this.off = 0;
    this.size = 0;
  }

  /** The checkpoint: the shards uploaded so far. The pages being filled are not in it. */
  state(): PartCheckpoint {
    const words = this.words - this.pending.reduce((a, r) => a + r.words, 0);
    return { shard: this.shard, words, rows: gzipSync(this.manifest.map((m) => JSON.stringify(m)).join("\n")).toString("base64") };
  }

  get pages(): number {
    return this.manifest.length + this.pending.length;
  }

  /** The last shard, the manifest, then `part.json` last, as `writePart` ends. */
  async finish(builtAt = new Date().toISOString()): Promise<PartMeta> {
    await this.st.write(`${this.base}/${shardName(this.shard)}`, Buffer.concat(this.members), "application/gzip");
    this.manifest.push(...this.pending);
    this.pending = [];
    await writeJsonl(this.st, `${this.base}/manifest.jsonl.gz`, this.manifest.map((m) => JSON.stringify(m)));
    const meta: PartMeta = { layout: 3, domain: this.domain, part: this.part, builtAt, pages: this.manifest.length, words: this.words, shards: this.shard + 1, texts: this.written.size };
    await this.st.write(`${this.base}/part.json`, JSON.stringify(meta, null, 1), "application/json");
    return meta;
  }
}
