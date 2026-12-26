/**
 * A part's documents, for its segment (segment.ts): its manifest in order, each page's text from its
 * shard, each shard read once. Run once a part, after the part is published; never again.
 */
import { gunzipSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import type { DuckDBConnection } from "@duckdb/node-api";
import { partBase, shardName, type Reader } from "../vendor/corpusLayout.js";
import { buildSegment, type SegmentInfo } from "./segment.js";

export async function* partDocs(r: Reader, domain: string, part: string): AsyncGenerator<{ shard: number; line: number; title: string; url: string; text: string }> {
  const base = partBase(domain, part);
  const m = await r.read(`${base}/manifest.jsonl.gz`);
  if (!m) throw new Error(`part ${part} of ${domain} has no manifest`);
  // Layout 3: a row may point at a text another part stores, or share one this part stored once; each
  // text this part stores is indexed once, at its own address.
  const seen = new Set<number>();
  const rows = gunzipSync(m)
    .toString("utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as { url: string; title: string; shard: number; line: number; part?: string })
    .filter((x) => {
      const a = x.shard * 65_536 + x.line;
      if (x.part || seen.has(a)) return false;
      seen.add(a);
      return true;
    });
  let shard = -1;
  let lines: string[] = [];
  for (const x of rows) {
    if (x.shard !== shard) {
      const b = await r.read(`${base}/${shardName(x.shard)}`);
      if (!b) throw new Error(`part ${part} of ${domain}: shard ${x.shard} is missing`);
      lines = gunzipSync(b).toString("utf8").split("\n");
      shard = x.shard;
    }
    const d = JSON.parse(lines[x.line] ?? "null") as { title?: string; text?: string; url?: string } | null;
    yield { shard: x.shard, line: x.line, title: d?.title ?? x.title, url: x.url, text: d?.text ?? "" };
  }
}

/** The segment of one part, into `dir` (created). */
export async function indexPart(c: DuckDBConnection, r: Reader, domain: string, part: string, dir: string): Promise<SegmentInfo> {
  mkdirSync(dir, { recursive: true });
  const info = await buildSegment(c, part, partDocs(r, domain, part), dir);
  // Last: a segment is whole when its segment.json exists.
  writeFileSync(`${dir}/segment.json`, JSON.stringify({ ...info, builtAt: new Date().toISOString() }, null, 1));
  return info;
}
