/**
 * `corpora/{domain}/AGENTS.md`: a short, stable description of a domain's published files for an
 * agent that is not googlong's (PLAN, "Step 6a"). Written beside the files, generated from their own
 * metadata (a version's meta.json, the listing's index.json), so it cannot describe files that are
 * not there. It says where each object class lives, its schema, and the four steps from a URL prefix
 * to text, with nothing of googlong's in between: no ranker, no server.
 *
 * Access is private today (the bucket is not public); the file says so, and what a public reader
 * would need is PLAN's.
 */

export interface DescribeInput {
  domain: string;
  bucket: string;
  /** The current version and its meta's counts. */
  version: number;
  docs: number;
  parts: string[];
  chunks: number;
  /** The listing artifact the map reads, if any. */
  listing: { runId: string; files: number; rows: number; schema: { name: string; type: string; about: string }[] } | null;
  /** Whether the full-text index segments exist for every part. */
  indexed: boolean;
}

export function describeCorpus(o: DescribeInput): string {
  const root = `gs://${o.bucket}/corpora/${o.domain}`;
  const L: string[] = [];
  L.push(`# ${o.domain}: the published files`);
  L.push("");
  L.push(`Everything below is a static file under \`${root}/\`. To enumerate, filter, search and read this domain's corpus you need no server and no ranking: read the files. Every object is immutable once written, except the two pointers named as such. Access is private today; see "Access".`);
  L.push("");
  L.push("## Identities");
  L.push("");
  L.push("A page's identity (`key`, `id` in the listing) is its canonical URL without scheme: host lower-cased with one leading `www.` dropped, ports 80 and 443 dropped, tracking and credential parameters dropped, the query's parameters sorted. `example.gov/a/b?x=1&y=2`. Every sorted file below is sorted by it in UTF-8 byte order, so a URL prefix is a range.");
  L.push("");
  L.push("## 1. The listing: every file the archives and the sitemap know");
  if (o.listing) {
    L.push("");
    L.push(`\`${root}/archive/${o.listing.runId}/\` (${o.listing.rows.toLocaleString("en-US")} files):`);
    L.push("- `index.json`: the files below, each with its first and last identity, and the schema.");
    L.push(`- \`files/NNNNN.parquet\` (${o.listing.files} files): one row a file, sorted by \`id\`. Columns:`);
    for (const c of o.listing.schema) L.push(`  - \`${c.name}\` ${c.type}: ${c.about}`);
    L.push("- `cube*.parquet`: counts and sums by host, first path level, time, source, type and length band, for the map; `index.json` says what each answers.");
  } else {
    L.push("");
    L.push("Not listed yet.");
  }
  L.push("");
  L.push("## 2. The corpus: the text the clone holds, by version");
  L.push("");
  L.push(`- \`${root}/v{n}/meta.json\`: version n. The current one is ${o.version} (${o.docs.toLocaleString("en-US")} documents, ${o.parts.length} parts, ${o.chunks} manifest chunks). Every version is kept and stays readable. \`layout\` 3 versions also count \`texts\` (distinct texts: a text is stored once, and every address that has it is a document) and name \`held\` (below).`);
  L.push("  - `parts`: the parts holding its text, oldest first.");
  L.push("  - `chunks`: its manifest, as `{path, first, last, rows}`, sorted by identity: a URL prefix is the chunks whose `[first, last]` meets it.");
  L.push("- `manifest/…jsonl.gz` (a chunk): one JSON line a document the version holds: `id` (the first 16 hex of the text's sha256), `url`, `title`, `capturedAt`, `source` (cc, wayback, origin: the publisher's own site; item: an Internet Archive item's text file, `capturedUrl` the item's file), `crawl`, `words`, `tokensEst`, `shard`, `line`, `capturedUrl`, `engine` (html, pdf, text, ocr: a scan read by OCR; when known), `ocr` (the OCR software's own name; only some rows have it), `key` (the identity), `seq` (publish order), `part`; in layout 3, `off` and `len` (the text's gzip member, by byte range in its shard) and `borrowed` (true when the stored line was written for another address: take this row's `url` and `title`, not the line's). `part`, `shard` and `line` say where the text is, which may be another document's part: two documents with one text point at one line.");
  L.push("- `parts/{part}/text/NNNNN.jsonl.gz`: the text. Line `line` of shard `shard` of part `part` is `{id, url, title, text}`. A shard is a gzip stream of up to 8 MiB of text; in layout 3 each line is its own gzip member, so bytes `off` to `off + len` (an HTTP range) gunzip to that line alone.");
  L.push("- `manifest/held-…jsonl.gz` (layout 3, named by `held` in meta.json, one a part): the addresses of that part the version holds, `[shard × 65536 + line, key]`, sorted. Which documents of a part a version holds, without reading its manifest.");
  L.push("- `parts/{part}/manifest.jsonl.gz`, `parts/{part}/part.json`: a part's own manifest and summary. A part may hold texts a version does not (a newer capture superseded it): the version's manifest decides.");
  L.push("");
  L.push("## 3. The full-text index: a segment a part, merged in tiers");
  L.push("");
  L.push(o.indexed ? `\`${root}/index/{part}/\`, one directory a part of the version:` : "Not built yet. When it is: `index/{part}/`, one directory a part:");
  L.push("- `postings.parquet` (`key` VARCHAR, `doc` UINTEGER), sorted by key: a document holds a key when the key is a light-stem variant of one of its words (googlong's query.ts `tokensOf` and `stemVariants`, over title, URL and text, lower-cased, diacritics removed), or a character or character pair of a script written without spaces, marked with U+0001. `doc` is `shard × 65536 + line`.");
  L.push("- `dict.parquet` (`key`, `n`), `rdict.parquet` (`rkey`, `key`): the distinct keys, and reversed, for prefix and suffix lookups.");
  L.push("- `segment.json`: the rule above, and counts.");
  L.push("Parts are merged in tiers, by the version's part order: each complete group of 100 parts is one segment, each complete group of 10 after those one segment, and each part after that its own. A merged segment is `index/m{tier}-{hash}/` with the same files; its `segment.json` lists its `parts`, and its `doc` is `ordinal × 2^32 + shard × 65536 + line`, the ordinal being the part's place in that list.");
  L.push("- `index/v{n}.json`: the segments version n reads (`segments`, each with its `parts`), written once after its publish. Without one, read each part's own segment. A part in `unindexed` (a layout-1 version's text) has none: read its rows' text.");
  L.push("A query of bare words (all required), `OR` and `-word` is answered exactly by the postings of the version's parts, keeping only the documents the version's manifest holds at that address. A \"phrase\" or a word with punctuation narrows the same way and is then checked in the text (a substring of the lower-cased, diacritic-free text).");
  L.push("");
  L.push("## From a URL prefix to text, in four reads");
  L.push("");
  L.push(`1. \`v{n}/meta.json\` (n = ${o.version}, or any older version).`);
  L.push("2. The manifest chunks whose range meets the prefix; keep the rows whose `key` starts with it.");
  L.push("3. Optionally, the index: `index/v{n}.json`'s segments holding those rows' parts, the postings of your words; keep the rows whose document number is there. A `borrowed` row is decided on its text and its own url and title, not the postings.");
  L.push("4. The text shards those rows name: `parts/{part}/text/{shard}.jsonl.gz`, line `line` (layout 3: bytes `off`..`off + len` of it alone).");
  L.push("");
  L.push("## Access");
  L.push("");
  L.push("These files are private today: reading them needs a Google account granted access to the bucket. The layout above does not depend on who reads it.");
  L.push("");
  return L.join("\n");
}
