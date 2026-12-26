// Step 1 of "Domain corpora at scale" (PLAN.md): can DuckDB merge an fda.gov-sized listing inside a
// stated memory, and answer the map's questions from Parquet? Offline, synthetic, nothing fetched.
//
//   node scripts/duck-spike.mjs gen    --dir DIR            # synthetic parts + truth.json
//   node scripts/duck-spike.mjs merge  --dir DIR --mem 2    # one merge at a memory limit (GB); prints JSON
//   node scripts/duck-spike.mjs bench  --dir DIR            # merge at 1, 2, 4 GB, each in its own process
//   node scripts/duck-spike.mjs query  --dir DIR            # the map's questions, Parquet and cube, cold and warm
//   node scripts/duck-spike.mjs check  --dir DIR            # the controls
//
// DIR is scratch space (the parts are ~0.5 GB gzipped); nothing here belongs in the repository.
//
// **The parts are the listing's own shapes** (functions/src/listing.ts), gzipped JSON lines of arrays,
// at `cc/NNNNN.jsonl.gz`, `wb/…`, `sm/…` as `part()` names them:
//   CcRow  [identity, url, month, crawl]                 — plus [mime, length], which today's CcRow does
//                                                          not carry and step 2 adds (the brief asks for
//                                                          mime and length in the output)
//   WbRow  [identity, url, month, ts14, original, mime, length|null]   — the 7-field shape
//   SmRow  [identity, url, lastmod-month or ""]
//
// **The merge ports wwwtopdf's compactor.py** (~/develop/wwwtopdf/src/wwwtopdf/inventory/compactor.py):
//   - PRAGMA memory_limit, preserve_insertion_order=false, threads, temp_directory: lines 100–109;
//   - one view per source over all its part files, union-tolerant: `_create_sources`, lines 222–273;
//   - per-source "latest" tables by GROUP BY identity with ARG_MAX on the newest: `_create_merged`,
//     lines 297–360 (cc_latest, wb_latest, sitemap_latest);
//   - keys as the UNION of the three, LEFT JOINed back: lines 362–400;
//   - COPY … (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000): lines 116–119;
//   - the cube: `_build_cube_artifacts`, lines 440–476 (mime1, mime2, year, month, day, source flags,
//     n, total_size, unknown_size_n; source_fc is "sitemap only", as there).
// What is googlong's rather than wwwtopdf's: the identity (`pageIdentity`, so the key is host+path+
// sorted query, not a URL), each source's newest *month*, the https preference, the Wayback capture
// replay needs (wbAt/wbUrl/wbMime/wbLen), and the folding of query variants into a listed bare page —
// `mergeSources` in listing.ts, written as SQL. Output columns: ArchiveLine (url, cc, crawl, wb, wbAt,
// wbUrl, wbMime, wbLen, sm, v) plus mime and length, plus the identity they are sorted by.
import { mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync, createWriteStream } from "node:fs";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const args = Object.fromEntries(
  process.argv.slice(3).map((a, i, all) => (a.startsWith("--") ? [a.slice(2), all[i + 1] && !all[i + 1].startsWith("--") ? all[i + 1] : true] : null)).filter(Boolean)
);
const cmd = process.argv[2];
const DIR = args.dir;
/** Run as a script, not imported (the test imports the SQL builders). */
const MAIN = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];

// ---------------------------------------------------------------- the synthetic domain

const SCALE = Number(args.scale ?? 1);
/**
 * Sized to wwwtopdf's real fda.gov inventory (the mini, April 2026, relayed by googlong_sub manager
 * 2026-11-25): 4,566,277 distinct files; 13,452,045 Common Crawl rows over 122 crawls to 1,367,578
 * files; 4,251,763 Wayback rows to 4,204,002 files; 85,507 sitemap URLs. The seven overlap groups
 * below sum to it exactly; the two small ones (28, 509) are what the relayed four imply.
 * Index ranges, in this order, so the truth is known by construction; host and path come from a
 * hash of the index, so a range says nothing about where a page sits.
 */
const GROUPS = [
  ["ccOnly", 361_041, { c: 1, w: 0, s: 0 }],
  ["ccWb", 922_745, { c: 1, w: 1, s: 0 }],
  ["all3", 83_764, { c: 1, w: 1, s: 1 }],
  ["ccSm", 28, { c: 1, w: 0, s: 1 }],
  ["wbSm", 509, { c: 0, w: 1, s: 1 }],
  ["wbOnly", 3_196_984, { c: 0, w: 1, s: 0 }],
  ["smOnly", 1_206, { c: 0, w: 0, s: 1 }],
].map(([name, n, f]) => [name, Math.round(n * SCALE), f]);
const BOUNDS = [];
{
  let at = 0;
  for (const [name, n, f] of GROUPS) BOUNDS.push({ name, lo: at, hi: (at += n), ...f });
}
const N_BASE = BOUNDS[BOUNDS.length - 1].hi;
const groupOf = (i) => BOUNDS.find((b) => i < b.hi);
const PART_ROWS = 100_000;

function h32(i, salt = 0) {
  let x = (i ^ Math.imul(salt + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
const unit = (i, salt) => h32(i, salt) / 4294967296;

/** 14 hosts: two holding 59% and 33%, twelve sharing the rest. Identities drop `www.`. */
const HOSTS = ["fda.gov", "accessdata.fda.gov", ...Array.from({ length: 12 }, (_, k) => `sub${k + 1}.fda.gov`)];
function hostOf(i) {
  const u = unit(i, 1);
  if (u < 0.59) return 0;
  if (u < 0.92) return 1;
  return 2 + Math.floor(((u - 0.92) / 0.08) * 12);
}
/** Zipf-ish first and second segments, so a few sections dominate as on a real site. */
const SEG1 = Array.from({ length: 80 }, (_, k) => `s${k}`);
const SEG2 = Array.from({ length: 60 }, (_, k) => `t${k}`);
const zipf = (u, n) => Math.min(n - 1, Math.floor(n * u ** 2.5));
const isPdf = (i) => h32(i, 4) % 10 === 0;
function identityOf(i) {
  const host = HOSTS[hostOf(i)];
  const s1 = SEG1[zipf(unit(i, 2), SEG1.length)];
  const deep = h32(i, 3) % 4 !== 0;
  const s2 = SEG2[zipf(unit(i, 5), SEG2.length)];
  return `${host}/${s1}/${deep ? `${s2}/` : ""}p${i}.${isPdf(i) ? "pdf" : "html"}`;
}
const mimeOf = (i) => (isPdf(i) ? "application/pdf" : "text/html");
const lengthOf = (i, k) => (isPdf(i) ? 80_000 + (h32(i, 40 + k) % 4_000_000) : 4_000 + (h32(i, 40 + k) % 120_000));
/** A tenth of the Wayback lengths are absent, as the index sometimes gives none. */
const wbLength = (i, k) => (h32(i, 60 + k) % 10 === 0 ? null : lengthOf(i, k));
/** 2% of archived pages have a query variant listed by the same archive(s); it must fold into the bare page. */
const hasVariant = (g, i) => (g.c || g.w) && h32(i, 8) % 50 === 0;

/** 122 Common Crawl crawls, 2008–2026, each with its month. */
const N_CRAWLS = 122;
const CRAWLS = Array.from({ length: N_CRAWLS }, (_, k) => {
  const y = 2008 + Math.floor((k * 19) / N_CRAWLS);
  const m = 1 + ((k * 7) % 12);
  return { name: `CC-MAIN-${y}-${String(k).padStart(3, "0")}`, month: `${y}-${String(m).padStart(2, "0")}` };
});
const url = (id, i, k) => {
  const [host, ...rest] = id.split("/");
  const https = h32(i, 20 + k) % 3 !== 0;
  const www = host === "fda.gov" && h32(i, 30 + k) % 2 === 0;
  return `${https ? "https" : "http"}://${www ? "www." : ""}${host}/${rest.join("/")}`;
};

class PartWriter {
  constructor(dir, kind) {
    this.dir = join(dir, kind);
    mkdirSync(this.dir, { recursive: true });
    this.n = 0;
    this.rows = 0;
    this.inPart = 0;
    this.gz = null;
  }
  async write(row) {
    if (!this.gz || this.inPart >= PART_ROWS) await this.next();
    const ok = this.gz.write(`${JSON.stringify(row)}\n`);
    this.inPart++;
    this.rows++;
    if (!ok) await once(this.gz, "drain");
  }
  async next() {
    await this.close();
    this.gz = createGzip({ level: 6 });
    this.out = createWriteStream(join(this.dir, `${String(this.n++).padStart(5, "0")}.jsonl.gz`));
    this.gz.pipe(this.out);
    this.inPart = 0;
  }
  async close() {
    if (!this.gz) return;
    this.gz.end();
    await once(this.out, "close");
    this.gz = null;
  }
}

async function gen() {
  if (existsSync(join(DIR, "parts"))) rmSync(join(DIR, "parts"), { recursive: true });
  const parts = join(DIR, "parts");
  const cc = new PartWriter(parts, "cc");
  const wb = new PartWriter(parts, "wb");
  const sm = new PartWriter(parts, "sm");
  const truth = { groups: {}, pdfUntyped: 0, distinct: 0, inCc: 0, inWayback: 0, inSitemap: 0, ccOnly: 0, wbOnly: 0, both: 0, sitemapOnly: 0, variants: 0, pdf: 0, byHost: {}, ccRows: 0, wbRows: 0, smRows: 0, smOnlySample: [] };
  const t0 = Date.now();
  // Rows are written in a hashed order of identities, not by index, so parts mix the ranges as a
  // crawl-ordered walk would.
  const order = new Uint32Array(N_BASE);
  for (let i = 0; i < N_BASE; i++) order[i] = i;
  for (let i = N_BASE - 1; i > 0; i--) {
    const j = h32(i, 99) % (i + 1);
    const t = order[i];
    order[i] = order[j];
    order[j] = t;
  }
  for (let n = 0; n < N_BASE; n++) {
    const i = order[n];
    const id = identityOf(i);
    const g = groupOf(i);
    const c = !!g.c;
    const w = !!g.w;
    const s = !!g.s;
    truth.groups[g.name] = (truth.groups[g.name] ?? 0) + 1;
    truth.distinct++;
    truth.inCc += c ? 1 : 0;
    truth.inWayback += w ? 1 : 0;
    truth.inSitemap += s ? 1 : 0;
    if (c && w) truth.both++;
    else if (c) truth.ccOnly++;
    else if (w) truth.wbOnly++;
    else truth.sitemapOnly++;
    // A page only a sitemap lists has no type: a sitemap row carries none. Counted apart.
    if (isPdf(i)) {
      if (c || w) truth.pdf++;
      else truth.pdfUntyped++;
    }
    const host = id.split("/")[0];
    truth.byHost[host] = (truth.byHost[host] ?? 0) + 1;
    if (!c && !w && truth.smOnlySample.length < 20) truth.smOnlySample.push(id);
    const ids = [id];
    if (hasVariant(g, i)) {
      ids.push(`${id}?page=2`);
      truth.variants++;
    }
    for (const [vi, ident] of ids.entries()) {
      if (c) {
        // ~9.8 captures a page (1–18, mean 9.5, plus variants) across 122 crawls, each a distinct crawl:
        // fda.gov's 13,452,045 rows over 1,367,578 files.
        const k = 1 + (h32(i, 10 + vi) % 18);
        const start = h32(i, 11 + vi) % N_CRAWLS;
        for (let r = 0; r < k; r++) {
          const cr = CRAWLS[(start + r * 7) % N_CRAWLS];
          await cc.write([ident, url(ident, i, r), cr.month, cr.name, mimeOf(i), lengthOf(i, r)]);
        }
      }
      if (w) {
        // Almost always one collapsed Wayback row a page; 1.1% have two (a year and a month shard can
        // both list it): fda.gov's 4,251,763 rows over 4,204,002 files.
        const k = h32(i, 12 + vi) % 1000 < 11 ? 2 : 1;
        for (let r = 0; r < k; r++) {
          const y = 1998 + (h32(i, 13 + r + vi) % 28);
          const mo = 1 + (h32(i, 14 + r + vi) % 12);
          const ts = `${y}${String(mo).padStart(2, "0")}15120000`;
          const u = url(ident, i, 50 + r);
          await wb.write([ident, u, `${y}-${String(mo).padStart(2, "0")}`, ts, u, mimeOf(i), wbLength(i, r)]);
        }
      }
      if (s && vi === 0) {
        const lm = h32(i, 15) % 3 === 0 ? "" : `20${10 + (h32(i, 16) % 16)}-${String(1 + (h32(i, 17) % 12)).padStart(2, "0")}`;
        await sm.write([ident, url(ident, i, 70), lm]);
      }
    }
  }
  await cc.close();
  await wb.close();
  await sm.close();
  truth.ccRows = cc.rows;
  truth.wbRows = wb.rows;
  truth.smRows = sm.rows;
  truth.parts = { cc: cc.n, wb: wb.n, sm: sm.n };
  truth.genSeconds = (Date.now() - t0) / 1000;
  truth.partBytes = dirBytes(parts);
  writeFileSync(join(DIR, "truth.json"), JSON.stringify(truth, null, 2));
  console.log(JSON.stringify({ ...truth, byHost: undefined, smOnlySample: undefined }, null, 1));
}

function dirBytes(d) {
  if (!existsSync(d)) return 0;
  let n = 0;
  for (const e of readdirSync(d, { withFileTypes: true })) {
    const p = join(d, e.name);
    try {
      n += e.isDirectory() ? dirBytes(p) : statSync(p).size;
    } catch {
      // a spill file removed while it was being counted
    }
  }
  return n;
}

// ---------------------------------------------------------------- the merge

const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;
const glob = (dir, kind) => lit(join(dir, kind, "*.jsonl.gz"));

/** The SQL, separate from the run so the test and the probe can read it. */
export function mergeSql(partsDir, out, { twice = false } = {}) {
  const src = (kind) => {
    const g = glob(partsDir, kind);
    const one = `read_json(${g}, format='newline_delimited', records=false, columns={json: 'JSON'})`;
    return twice ? `(SELECT * FROM ${one} UNION ALL SELECT * FROM ${one})` : one;
  };
  return [
    // compactor.py lines 222–273: a view per source over every part file.
    `CREATE OR REPLACE VIEW cc_raw AS SELECT json->>0 AS id, json->>1 AS url, json->>2 AS month, json->>3 AS crawl, json->>4 AS mime, TRY_CAST(json->>5 AS BIGINT) AS len FROM ${src("cc")}`,
    `CREATE OR REPLACE VIEW wb_raw AS SELECT json->>0 AS id, json->>1 AS url, json->>2 AS month, json->>3 AS ts, json->>4 AS orig, json->>5 AS mime, TRY_CAST(json->>6 AS BIGINT) AS len FROM ${src("wb")}`,
    `CREATE OR REPLACE VIEW sm_raw AS SELECT json->>0 AS id, json->>1 AS url, json->>2 AS lastmod FROM ${src("sm")}`,
    // compactor.py lines 297–360: each source's newest, by identity.
    `CREATE OR REPLACE TEMP TABLE cc_latest AS SELECT id,
       MAX(month) AS cc, ARG_MAX(crawl, month || crawl) AS crawl, ARG_MAX(url, month || crawl || url) AS cc_url, BOOL_OR(url LIKE 'https:%') AS cc_https,
       ARG_MAX(mime, month || crawl || url) AS cc_mime, ARG_MAX(len, month || crawl || url) AS cc_len
     FROM cc_raw WHERE id IS NOT NULL GROUP BY id`,
    `CREATE OR REPLACE TEMP TABLE wb_latest AS SELECT id,
       MAX(month) AS wb, ARG_MAX(url, month || COALESCE(ts, '') || url) AS wb_url, BOOL_OR(url LIKE 'https:%') AS wb_https,
       MAX(ts) FILTER (WHERE ts <> '') AS wbAt, ARG_MAX(orig, ts || orig) FILTER (WHERE ts <> '') AS wbUrl,
       ARG_MAX(mime, ts || orig) FILTER (WHERE ts <> '') AS wbMime, ARG_MAX(len, ts || orig) FILTER (WHERE ts <> '') AS wbLen
     FROM wb_raw WHERE id IS NOT NULL GROUP BY id`,
    `CREATE OR REPLACE TEMP TABLE sm_latest AS SELECT id,
       MAX(NULLIF(lastmod, '')) AS sm_month, ARG_MAX(url, lastmod || url) AS sm_url, BOOL_OR(url LIKE 'https:%') AS sm_https
     FROM sm_raw WHERE id IS NOT NULL GROUP BY id`,
    // compactor.py lines 362–400: the union of keys, each source joined back.
    `CREATE OR REPLACE TEMP TABLE per_id AS
     WITH keys AS (SELECT id FROM cc_latest UNION SELECT id FROM wb_latest UNION SELECT id FROM sm_latest)
     SELECT keys.id,
       c.cc, c.crawl, c.cc_mime, c.cc_len, w.wb, w.wbAt, w.wbUrl, w.wbMime, w.wbLen,
       (s.id IS NOT NULL) AS in_sm, s.sm_month,
       -- listing.ts mergeSources: the URL of the newest listing, on https when any source had https
       CASE WHEN COALESCE(c.cc, '') >= COALESCE(w.wb, '') AND COALESCE(c.cc, '') >= COALESCE(s.sm_month, '') AND c.cc_url IS NOT NULL THEN c.cc_url
            WHEN COALESCE(w.wb, '') >= COALESCE(s.sm_month, '') AND w.wb_url IS NOT NULL THEN w.wb_url
            ELSE COALESCE(s.sm_url, c.cc_url, w.wb_url) END AS url0,
       COALESCE(c.cc_https, FALSE) OR COALESCE(w.wb_https, FALSE) OR COALESCE(s.sm_https, FALSE) AS https
     FROM keys LEFT JOIN cc_latest c USING (id) LEFT JOIN wb_latest w USING (id) LEFT JOIN sm_latest s USING (id)`,
    // listing.ts mergeSources: a query variant folds into its bare page when that page is listed.
    `CREATE OR REPLACE TEMP TABLE fam AS
     SELECT p.*, CASE WHEN strpos(p.id, '?') > 0 AND b.id IS NOT NULL THEN b.id ELSE p.id END AS fid
     FROM per_id p LEFT JOIN per_id b ON strpos(p.id, '?') > 0 AND b.id = split_part(p.id, '?', 1)`,
    `CREATE OR REPLACE TEMP TABLE merged AS
     SELECT fid AS id,
       ARG_MAX(url0, (id = fid)::INT) AS url0, BOOL_OR(https) AS https,
       MAX(cc) AS cc, ARG_MAX(crawl, cc || crawl) AS crawl, MAX(wb) AS wb,
       -- replay reads the bare page's own capture, a variant's only when the bare page has none
       ARG_MAX(wbAt, ((id = fid)::INT)::VARCHAR || wbAt) FILTER (WHERE wbAt IS NOT NULL) AS wbAt,
       ARG_MAX(wbUrl, ((id = fid)::INT)::VARCHAR || wbAt) FILTER (WHERE wbAt IS NOT NULL) AS wbUrl,
       ARG_MAX(wbMime, ((id = fid)::INT)::VARCHAR || wbAt) FILTER (WHERE wbAt IS NOT NULL) AS wbMime,
       ARG_MAX(wbLen, ((id = fid)::INT)::VARCHAR || wbAt) FILTER (WHERE wbAt IS NOT NULL) AS wbLen,
       BOOL_OR(in_sm) AS in_sm, MAX(sm_month) AS sm_month,
       COUNT(*) - 1 AS v,
       ARG_MAX(cc_mime, cc || crawl) AS cc_mime, ARG_MAX(cc_len, cc || crawl) AS cc_len
     FROM fam GROUP BY fid`,
    `COPY (
       SELECT id,
         -- Departure from compactor.py: the map's dimensions are columns of their own, so a group-by
         -- reads a few dictionary-encoded columns instead of parsing every URL, in a function or in a
         -- browser fetching column chunks over HTTP. Directory levels only: a file is not a level.
         split_part(id, '/', 1) AS host,
         CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 2 THEN string_split(split_part(id, '?', 1), '/')[2] ELSE '' END AS seg1,
         CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 3 THEN string_split(split_part(id, '?', 1), '/')[3] ELSE '' END AS seg2,
         substr(COALESCE(GREATEST(cc, wb), cc, wb, sm_month, ''), 1, 4) AS year,
         CASE WHEN https AND url0 LIKE 'http:%' THEN 'https:' || substr(url0, 6) ELSE url0 END AS url,
         cc, crawl, wb, wbAt, wbUrl, wbMime, wbLen,
         CASE WHEN NOT in_sm THEN NULL WHEN sm_month IS NULL THEN 'true' ELSE sm_month END AS sm,
         NULLIF(v, 0) AS v,
         -- compactor.py lines 461–467: the newest capture's type and size, across the two archives
         CASE WHEN COALESCE(cc, '') >= COALESCE(wb, '') THEN COALESCE(cc_mime, wbMime) ELSE COALESCE(wbMime, cc_mime) END AS mime,
         CASE WHEN COALESCE(cc, '') >= COALESCE(wb, '') THEN COALESCE(cc_len, wbLen) ELSE COALESCE(wbLen, cc_len) END AS length
       FROM merged ORDER BY id
     ) TO ${lit(out)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`,
  ];
}

/**
 * The merge in a shape for a function, where the temp directory is memory: **no stored intermediate
 * tables.** The compactor-shaped `mergeSql` keeps five temp tables alive at once (each source's
 * latest, the joined keys, the fold, the merge); measured at fda.gov's size that is 2–4 GB of spill on
 * top of the process. Here:
 * - **one aggregation by identity** over the three sources as tagged rows (UNION ALL), with each
 *   source's newest picked by FILTERed aggregates, instead of three aggregations and three joins on
 *   the union of keys;
 * - **the query-variant fold against the small side only:** variants (identities with a query) are
 *   grouped by their bare page, and that small table is joined to the plain pages — a FULL join whose
 *   unmatched variant groups are the variants with no listed bare page, which stay pages of their own;
 * - everything streams into the one sorted COPY.
 */
export function mergeSqlV2(partsDir, out, { twice = false } = {}) {
  const src = (kind) => {
    const g = glob(partsDir, kind);
    const one = `read_json(${g}, format='newline_delimited', records=false, columns={json: 'JSON'})`;
    return twice ? `(SELECT * FROM ${one} UNION ALL SELECT * FROM ${one})` : one;
  };
  const AGG = `
       MAX(month) FILTER (WHERE s = 'c') AS cc, ARG_MAX(crawl, month || crawl) FILTER (WHERE s = 'c') AS crawl,
       ARG_MAX(mime, month || crawl || url) FILTER (WHERE s = 'c') AS cc_mime, ARG_MAX(len, month || crawl || url) FILTER (WHERE s = 'c') AS cc_len,
       MAX(month) FILTER (WHERE s = 'w') AS wb,
       MAX(ts) FILTER (WHERE s = 'w' AND ts <> '') AS wbAt, ARG_MAX(orig, ts || orig) FILTER (WHERE s = 'w' AND ts <> '') AS wbUrl,
       ARG_MAX(mime, ts || orig) FILTER (WHERE s = 'w' AND ts <> '') AS wbMime, ARG_MAX(len, ts || orig) FILTER (WHERE s = 'w' AND ts <> '') AS wbLen,
       BOOL_OR(s = 's') AS in_sm, MAX(month) FILTER (WHERE s = 's') AS sm_month,
       -- Every ARG_MAX carries a total tie-break (month, then source, then crawl or capture, then URL):
       -- with more than one thread a tied key otherwise picks whichever row a thread met first, and the
       -- same parts merged at 4 GB and 2 threads gave a different listing from 1 thread (measured).
       ARG_MAX(url, COALESCE(month, '') || CASE s WHEN 'c' THEN '3' WHEN 'w' THEN '2' ELSE '1' END || COALESCE(crawl, ts, '') || url) AS url0,
       BOOL_OR(url LIKE 'https:%') AS https`;
  const OUT = (t) => `SELECT id,
         split_part(id, '/', 1) AS host,
         CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 2 THEN string_split(split_part(id, '?', 1), '/')[2] ELSE '' END AS seg1,
         CASE WHEN len(string_split(split_part(id, '?', 1), '/')) > 3 THEN string_split(split_part(id, '?', 1), '/')[3] ELSE '' END AS seg2,
         substr(COALESCE(GREATEST(cc, wb), cc, wb, sm_month, ''), 1, 4) AS year,
         CASE WHEN https AND url0 LIKE 'http:%' THEN 'https:' || substr(url0, 6) ELSE url0 END AS url,
         cc, crawl, wb, wbAt, wbUrl, wbMime, wbLen,
         CASE WHEN NOT in_sm THEN NULL WHEN sm_month IS NULL THEN 'true' ELSE sm_month END AS sm,
         NULLIF(v, 0) AS v,
         CASE WHEN COALESCE(cc, '') >= COALESCE(wb, '') THEN COALESCE(cc_mime, wbMime) ELSE COALESCE(wbMime, cc_mime) END AS mime,
         CASE WHEN COALESCE(cc, '') >= COALESCE(wb, '') THEN COALESCE(cc_len, wbLen) ELSE COALESCE(wbLen, cc_len) END AS length
       FROM ${t}`;
  return [
    `COPY (
     WITH src AS (
       SELECT json->>0 AS id, json->>1 AS url, json->>2 AS month, 'c' AS s, json->>3 AS crawl, json->>4 AS mime, TRY_CAST(json->>5 AS BIGINT) AS len, NULL AS ts, NULL AS orig FROM ${src("cc")}
       UNION ALL
       SELECT json->>0, json->>1, json->>2, 'w', NULL, json->>5, TRY_CAST(json->>6 AS BIGINT), json->>3, json->>4 FROM ${src("wb")}
       UNION ALL
       SELECT json->>0, json->>1, NULLIF(json->>2, ''), 's', NULL, NULL, NULL, NULL, NULL FROM ${src("sm")}
     ),
     per_id AS (SELECT id, strpos(id, '?') > 0 AS isq, ${AGG} FROM src WHERE id IS NOT NULL GROUP BY id),
     qv AS (SELECT split_part(id, '?', 1) AS bare, * FROM per_id WHERE isq),
     qv_bare AS (SELECT bare, MAX(cc) cc, ARG_MAX(crawl, cc || crawl) crawl, MAX(wb) wb,
         MAX(wbAt) wbAt, ARG_MAX(wbUrl, wbAt || wbUrl) wbUrl, ARG_MAX(wbMime, wbAt || wbUrl) wbMime, ARG_MAX(wbLen, wbAt || wbUrl) wbLen,
         BOOL_OR(in_sm) in_sm, MAX(sm_month) sm_month, COUNT(*) n
       FROM qv GROUP BY bare),
     joined AS (SELECT p.*, q.bare AS qbare, q.cc AS qcc, q.crawl AS qcrawl, q.wb AS qwb, q.wbAt AS qwbAt, q.wbUrl AS qwbUrl,
         q.wbMime AS qwbMime, q.wbLen AS qwbLen, q.in_sm AS qin_sm, q.sm_month AS qsm_month, q.n AS qn
       FROM (SELECT * FROM per_id WHERE NOT isq) p FULL JOIN qv_bare q ON q.bare = p.id),
     folded AS (
       -- a plain page, with its variants folded in (listing.ts mergeSources)
       SELECT id, url0, https OR FALSE AS https,
         GREATEST(cc, qcc) AS cc, CASE WHEN qcc IS NOT NULL AND (cc IS NULL OR qcc > cc) THEN qcrawl ELSE crawl END AS crawl,
         cc_mime, cc_len, GREATEST(wb, qwb) AS wb,
         -- replay reads the bare page's own capture, a variant's only when the bare page has none
         COALESCE(wbAt, qwbAt) AS wbAt, CASE WHEN wbAt IS NOT NULL THEN wbUrl ELSE qwbUrl END AS wbUrl,
         CASE WHEN wbAt IS NOT NULL THEN wbMime ELSE qwbMime END AS wbMime, CASE WHEN wbAt IS NOT NULL THEN wbLen ELSE qwbLen END AS wbLen,
         in_sm OR COALESCE(qin_sm, FALSE) AS in_sm, GREATEST(sm_month, qsm_month) AS sm_month, COALESCE(qn, 0) AS v
       FROM joined WHERE id IS NOT NULL
     ),
     orphans AS (
       -- variants whose bare page is not listed stay pages of their own
       SELECT q.id, q.url0, q.https, q.cc, q.crawl, q.cc_mime, q.cc_len, q.wb, q.wbAt, q.wbUrl, q.wbMime, q.wbLen, q.in_sm, q.sm_month, 0 AS v
       FROM qv q JOIN (SELECT qbare FROM joined WHERE id IS NULL) o ON o.qbare = q.bare
     )
     ${OUT("(SELECT * FROM folded UNION ALL SELECT * FROM orphans)")}
     ORDER BY id
   ) TO ${lit(out)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`,
  ];
}

async function merge() {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const gb = Number(args.mem ?? 2);
  const threads = Number(args.threads ?? (gb >= 4 ? 2 : 1));
  const tmp = join(DIR, `spill-${gb}`);
  if (existsSync(tmp)) rmSync(tmp, { recursive: true });
  mkdirSync(tmp, { recursive: true });
  const out = args.out ?? join(DIR, `live-${gb}gb.parquet`);
  if (existsSync(out)) rmSync(out);
  let peakTemp = 0;
  const poll = setInterval(() => {
    peakTemp = Math.max(peakTemp, dirBytes(tmp));
  }, 100);
  const t0 = Date.now();
  let error = null;
  try {
    const db = await DuckDBInstance.create(":memory:");
    const c = await db.connect();
    // compactor.py lines 100–109
    await c.run(`PRAGMA memory_limit='${gb}GB'`);
    await c.run("PRAGMA preserve_insertion_order=false");
    await c.run(`PRAGMA threads=${threads}`);
    await c.run(`PRAGMA temp_directory=${lit(tmp)}`);
    const shape = args.shape === "v1" ? mergeSql : mergeSqlV2;
    for (const sql of shape(join(DIR, "parts"), out, { twice: !!args.twice })) await c.run(sql);
    c.closeSync?.();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  clearInterval(poll);
  peakTemp = Math.max(peakTemp, dirBytes(tmp));
  const ru = process.resourceUsage();
  const res = {
    shape: args.shape === "v1" ? "v1 (compactor-shaped)" : "v2 (one aggregation)", memGb: gb, threads, seconds: (Date.now() - t0) / 1000,
    // maxRSS is in kilobytes on both Linux and macOS in Node's resourceUsage()
    peakRssMb: Math.round(ru.maxRSS / 1024), peakTempMb: Math.round(peakTemp / 2 ** 20),
    outMb: existsSync(out) ? +(statSync(out).size / 2 ** 20).toFixed(1) : null, error,
  };
  res.rssPlusTempMb = res.peakRssMb + res.peakTempMb;
  rmSync(tmp, { recursive: true, force: true });
  console.log(JSON.stringify(res));
}

function bench() {
  const self = fileURLToPath(import.meta.url);
  const rows = [];
  for (const gb of String(args.mems ?? "1,2,4").split(",").map(Number)) {
    const r = spawnSync(process.execPath, [self, "merge", "--dir", DIR, "--mem", String(gb), ...(args.threads ? ["--threads", args.threads] : []), ...(args.shape ? ["--shape", args.shape] : []), ...(args.out ? [] : [])], { encoding: "utf8", maxBuffer: 1 << 24 });
    const line = r.stdout.trim().split("\n").pop();
    rows.push(line ? JSON.parse(line) : { memGb: gb, error: r.stderr.slice(-400) });
    console.log(line ?? r.stderr.slice(-400));
  }
  writeFileSync(join(DIR, `bench-${args.shape ?? "v2"}.json`), JSON.stringify(rows, null, 2));
}

// ---------------------------------------------------------------- the map's questions

const LIVE = () => join(DIR, args.live ?? "live-2gb.parquet");
/**
 * The map's questions, and the columns each one touches (what a reader over HTTP range requests
 * would fetch, besides the footer). `prune` names the row-group filter a reader can apply from the
 * footer's min/max statistics: the file is sorted by identity, so host and first segment are sorted
 * too, and a `within` question reads only the row groups that can hold its prefix.
 */
export const MAP_QUERIES = {
  "by first level": { cols: ["host", "seg1", "length"], sql: `SELECT host, seg1, COUNT(*) n, SUM(length) bytes FROM L GROUP BY ALL ORDER BY n DESC` },
  "by first two levels": { cols: ["host", "seg1", "seg2", "length"], sql: `SELECT host, seg1, seg2, COUNT(*) n, SUM(length) bytes FROM L GROUP BY ALL ORDER BY n DESC` },
  "by year, then first level": { cols: ["year", "host", "seg1", "length"], sql: `SELECT year, host, seg1, COUNT(*) n, SUM(length) bytes FROM L GROUP BY ALL ORDER BY ALL` },
  "by exact source combination": { cols: ["cc", "wb", "sm", "length"], sql: `SELECT cc IS NOT NULL c, wb IS NOT NULL w, sm IS NOT NULL s, COUNT(*) n, SUM(length) bytes FROM L GROUP BY ALL ORDER BY n DESC` },
  "by mime": { cols: ["mime", "length"], sql: `SELECT mime, COUNT(*) n, SUM(length) bytes FROM L GROUP BY ALL ORDER BY n DESC` },
  "within fda.gov/s0, by next level": { cols: ["host", "seg1", "seg2", "length"], prune: { host: "fda.gov", seg1: "s0" }, sql: `SELECT seg2, COUNT(*) n, SUM(length) bytes FROM L WHERE host = 'fda.gov' AND seg1 = 's0' GROUP BY ALL ORDER BY n DESC` },
};
/**
 * Departure from compactor.py's cube (lines 440–476): compactor.py's has no URL dimension — the
 * treemap's levels come from a separate depth-6 trie, built in Python over every row and written as
 * JSON — and its sitemap flag is "sitemap only", so a page in the sitemap and an archive cannot be
 * told from one in the archive alone. This cube is keyed by the map's own dimensions (host, first
 * two levels, year, mime, and the three sources as independent flags), so every question above is a
 * group-by over it, and it is one Parquet file of the same kind as the listing.
 */
const CUBE_SQL = (live, cube) => `COPY (
  SELECT host, seg1, seg2, year, mime, cc IS NOT NULL c, wb IS NOT NULL w, sm IS NOT NULL s,
    COUNT(*)::INTEGER n, COALESCE(SUM(length), 0) bytes, COUNT(*) FILTER (WHERE length IS NULL)::INTEGER unknown_n
  FROM read_parquet(${lit(live)}) GROUP BY ALL ORDER BY host, seg1, seg2
) TO ${lit(cube)} (FORMAT PARQUET, COMPRESSION 'zstd', ROW_GROUP_SIZE 100000)`;
/** compactor.py's own cube, for comparison of size and of what it can answer. */
const COMPACTOR_CUBE_SQL = (live, cube) => `COPY (
  SELECT mime1, mime2, ts_year, ts_month, source_cc, source_wb, source_fc,
    COUNT(*)::INTEGER AS n, COALESCE(SUM(CASE WHEN size > 0 THEN size ELSE 0 END), 0) AS total_size,
    COUNT(*) FILTER (WHERE size IS NULL)::INTEGER AS unknown_size_n
  FROM (SELECT split_part(COALESCE(mime, ''), '/', 1) mime1, split_part(COALESCE(mime, ''), ';', 1) mime2,
          year ts_year, substr(COALESCE(GREATEST(cc, wb), cc, wb, ''), 1, 7) ts_month,
          cc IS NOT NULL source_cc, wb IS NOT NULL source_wb, (sm IS NOT NULL AND cc IS NULL AND wb IS NULL) source_fc,
          length size FROM read_parquet(${lit(live)})) t
  GROUP BY ALL) TO ${lit(cube)} (FORMAT PARQUET, COMPRESSION 'zstd')`;
const CUBE_QUERIES = {
  "by first level": `SELECT host, seg1, SUM(n) n, SUM(bytes) bytes FROM C GROUP BY ALL ORDER BY n DESC`,
  "by first two levels": `SELECT host, seg1, seg2, SUM(n) n, SUM(bytes) bytes FROM C GROUP BY ALL ORDER BY n DESC`,
  "by year, then first level": `SELECT year, host, seg1, SUM(n) n, SUM(bytes) bytes FROM C GROUP BY ALL ORDER BY ALL`,
  "by exact source combination": `SELECT c, w, s, SUM(n) n, SUM(bytes) bytes FROM C GROUP BY ALL ORDER BY n DESC`,
  "by mime": `SELECT mime, SUM(n) n, SUM(bytes) bytes FROM C GROUP BY ALL ORDER BY n DESC`,
  "within fda.gov/s0, by next level": `SELECT seg2, SUM(n) n, SUM(bytes) bytes FROM C WHERE host = 'fda.gov' AND seg1 = 's0' GROUP BY ALL ORDER BY n DESC`,
};

/**
 * Bytes a reader fetching only what it needs would read for a question: the footer, plus the column
 * chunks of the touched columns in every row group the footer's statistics cannot rule out. Computed
 * from the file's own metadata (`parquet_metadata`), not measured over HTTP.
 */
async function bytesFor(c, file, cols, prune) {
  const meta = (await c.runAndReadAll(`SELECT row_group_id rg, path_in_schema col, total_compressed_size sz, stats_min_value mn, stats_max_value mx,
      COALESCE(dictionary_page_offset, data_page_offset) off FROM parquet_metadata(${lit(file)})`)).getRowObjectsJson();
  const size = statSync(file).size;
  const end = Math.max(...meta.map((m) => Number(m.off) + Number(m.sz)));
  const footer = size - end;
  const groups = new Set(meta.map((m) => m.rg));
  let keep = [...groups];
  if (prune) {
    keep = keep.filter((rg) =>
      Object.entries(prune).every(([col, v]) => {
        const m = meta.find((x) => x.rg === rg && x.col === col);
        return !m || m.mn === null || (m.mn <= v && v <= m.mx);
      })
    );
  }
  const chunk = meta.filter((m) => keep.includes(m.rg) && cols.includes(m.col)).reduce((a, m) => a + Number(m.sz), 0);
  return { rowGroups: `${keep.length}/${groups.size}`, footerKb: Math.round(footer / 1024), fetchKb: Math.round((chunk + footer) / 1024) };
}

async function timeIt(c, sql) {
  const t = performance.now();
  const r = await c.runAndReadAll(sql);
  return { ms: +(performance.now() - t).toFixed(1), rows: r.currentRowCount };
}

async function query() {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const live = LIVE();
  const cube = join(DIR, "cube.parquet");
  const ccube = join(DIR, "compactor-cube.parquet");
  const out = { parquetMb: +(statSync(live).size / 2 ** 20).toFixed(1), parquet: {}, cube: {} };
  const meta = await (await DuckDBInstance.create(":memory:")).connect();
  out.columns = (await meta.runAndReadAll(`SELECT path_in_schema col, SUM(total_compressed_size) sz FROM parquet_metadata(${lit(live)}) GROUP BY ALL ORDER BY sz DESC`))
    .getRowObjectsJson().map((r) => `${r.col} ${(Number(r.sz) / 2 ** 20).toFixed(1)} MB`);
  // Cold: a new instance per question, so nothing of the file is in DuckDB's own cache. The OS page
  // cache is not cleared (it cannot be without root), so "cold" is cold for DuckDB, not for the disk.
  for (const [name, q] of Object.entries(MAP_QUERIES)) {
    const sql = q.sql.replace(/\bL\b/g, `read_parquet(${lit(live)})`);
    const cold = await (await DuckDBInstance.create(":memory:")).connect();
    await cold.run("PRAGMA threads=1");
    const a = await timeIt(cold, sql);
    const b = await timeIt(cold, sql);
    const c3 = await timeIt(cold, sql);
    out.parquet[name] = { groups: a.rows, coldMs: a.ms, warmMs: Math.min(b.ms, c3.ms), ...(await bytesFor(meta, live, q.cols, q.prune)) };
  }
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  await c.run("PRAGMA threads=1");
  for (const [f, sql] of [[cube, CUBE_SQL], [ccube, COMPACTOR_CUBE_SQL]]) {
    const t = performance.now();
    await c.run(sql(live, f));
    const rows = Number((await c.runAndReadAll(`SELECT COUNT(*) FROM read_parquet(${lit(f)})`)).getRows()[0][0]);
    out[f === cube ? "cubeBuild" : "compactorCubeBuild"] = { ms: Math.round(performance.now() - t), rows, kb: Math.round(statSync(f).size / 1024) };
  }
  for (const [name, q] of Object.entries(CUBE_QUERIES)) {
    const sql = q.replace(/\bC\b/g, `read_parquet(${lit(cube)})`);
    const cold = await (await DuckDBInstance.create(":memory:")).connect();
    const a = await timeIt(cold, sql);
    const b = await timeIt(cold, sql);
    out.cube[name] = { groups: a.rows, coldMs: a.ms, warmMs: b.ms };
  }
  // The cube must give the same answer as the listing it was built from.
  const same = await c.runAndReadAll(`SELECT
      (SELECT SUM(n) FROM read_parquet(${lit(cube)})) = (SELECT COUNT(*) FROM read_parquet(${lit(live)})) AND
      (SELECT SUM(bytes) FROM read_parquet(${lit(cube)})) = (SELECT COALESCE(SUM(length), 0) FROM read_parquet(${lit(live)}))`);
  out.cubeMatchesListing = same.getRows()[0][0] === true;
  writeFileSync(join(DIR, "query.json"), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 1));
}

// ---------------------------------------------------------------- the controls

async function check() {
  const { DuckDBInstance } = await import("@duckdb/node-api");
  const truth = JSON.parse(readFileSync(join(DIR, "truth.json"), "utf8"));
  const c = await (await DuckDBInstance.create(":memory:")).connect();
  const one = async (sql) => (await c.runAndReadAll(sql)).getRowObjectsJson()[0];
  const L = (f) => `read_parquet(${lit(join(DIR, f))})`;
  const counts = (f) =>
    one(`SELECT COUNT(*) distinct_, COUNT(DISTINCT id) ids, COUNT(cc) inCc, COUNT(wb) inWayback, COUNT(sm) inSitemap,
      COUNT(*) FILTER (WHERE cc IS NOT NULL AND wb IS NOT NULL) both_, COUNT(*) FILTER (WHERE cc IS NOT NULL AND wb IS NULL) ccOnly,
      COUNT(*) FILTER (WHERE cc IS NULL AND wb IS NOT NULL) wbOnly, COUNT(*) FILTER (WHERE cc IS NULL AND wb IS NULL) sitemapOnly,
      SUM(v) variants, COUNT(*) FILTER (WHERE mime = 'application/pdf') pdf,
      COUNT(*) FILTER (WHERE mime IS NULL AND cc IS NULL AND wb IS NULL AND id LIKE '%.pdf') pdfUntyped,
      COUNT(*) FILTER (WHERE mime IS NULL AND (cc IS NOT NULL OR wb IS NOT NULL)) archivedWithoutMime,
      COUNT(*) FILTER (WHERE strpos(id, '?') > 0) unfolded,
      SUM(hash(id, url, cc, crawl, wb, wbAt, wbUrl, wbMime, wbLen, sm, v, mime, length)) fingerprint FROM ${L(f)}`);
  const base = args.live ?? "live-2gb.parquet";
  const got = await counts(base);
  const want = { distinct_: truth.distinct, ids: truth.distinct, inCc: truth.inCc, inWayback: truth.inWayback, inSitemap: truth.inSitemap, both_: truth.both, ccOnly: truth.ccOnly, wbOnly: truth.wbOnly, sitemapOnly: truth.sitemapOnly, variants: truth.variants, pdf: truth.pdf, pdfUntyped: truth.pdfUntyped, archivedWithoutMime: 0, unfolded: 0 };
  const mismatches = Object.entries(want).filter(([k, v]) => Number(got[k]) !== v).map(([k, v]) => `${k}: got ${got[k]}, truth ${v}`);
  // Sorted by identity, as the brief asks: each row group's ids ascend and follow the last.
  const sorted = await one(`SELECT COUNT(*) FILTER (WHERE id < prev) AS out_of_order FROM (SELECT id, LAG(id) OVER () AS prev FROM ${L(base)})`);
  const sample = truth.smOnlySample.map(lit).join(",");
  const smOnly = await one(`SELECT COUNT(*) n, COUNT(*) FILTER (WHERE cc IS NULL AND wb IS NULL AND sm IS NOT NULL) still_sitemap_only FROM ${L(base)} WHERE id IN (${sample})`);
  // Merging the same parts twice (every part listed twice) must change nothing.
  const self = fileURLToPath(import.meta.url);
  const r = spawnSync(process.execPath, [self, "merge", "--dir", DIR, "--mem", String(args.mem ?? 2), "--twice", "--out", join(DIR, "twice.parquet"), ...(args.shape ? ["--shape", args.shape] : [])], { encoding: "utf8" });
  const twice = r.status === 0 && existsSync(join(DIR, "twice.parquet")) ? await counts("twice.parquet") : null;
  const res = {
    countsMatchTruth: mismatches.length === 0, mismatches, got,
    sortedByIdentity: Number(sorted.out_of_order) === 0,
    sitemapOnlySample: { asked: truth.smOnlySample.length, found: Number(smOnly.n), stillSitemapOnly: Number(smOnly.still_sitemap_only) },
    mergeTwiceIdentical: twice ? twice.fingerprint === got.fingerprint && twice.distinct_ === got.distinct_ : `merge failed: ${r.stderr.slice(-300)}`,
    twiceMerge: r.stdout.trim().split("\n").pop(),
  };
  // Every limit's output must be the same listing, whatever memory it was merged in.
  res.sameAcrossLimits = {};
  for (const f of readdirSync(DIR).filter((x) => /^live-\d+gb\.parquet$/.test(x))) res.sameAcrossLimits[f] = (await counts(f)).fingerprint === got.fingerprint;
  writeFileSync(join(DIR, "check.json"), JSON.stringify(res, null, 2));
  console.log(JSON.stringify(res, null, 1));
  process.exitCode = res.countsMatchTruth && res.sortedByIdentity && res.mergeTwiceIdentical === true && res.sitemapOnlySample.stillSitemapOnly === res.sitemapOnlySample.asked ? 0 : 1;
}

if (MAIN) {
  if (!DIR) throw new Error("--dir required");
  const run = { gen, merge, bench, query, check }[cmd];
  if (!run) throw new Error(`unknown command ${cmd}`);
  await run();
}
