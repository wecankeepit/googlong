// A synthetic listing in the parts the listing writes today (functions/src/listing.ts at 1a5be44):
// `{dir}/{cc|wb|sm}/NNNNN.jsonl.gz`, each line one row as JSON.
//
//   node scripts/listing-gen.mjs --dir DIR [--scale 1]     # fda.gov's size at scale 1 (4,566,277 files)
//
// Every row vintage the merge must read, in the proportions below, so a test at a small scale meets
// all of them:
//   CcRow  [id, url, month, crawl]                                  4 fields, before 2026-11-25 (5%)
//          [id, url, month, crawl, mime, status, length, digest]    8 fields, before S6
//          [id, url, month, crawl, mime, status, length, digest, file, offset]  10 fields (95% with
//          `locator`, the default; 8 without), several a file: S3b makes the walker stop
//          de-duplicating, one row per crawl that holds the file. The WARC file is named as Common
//          Crawl names them (100 segments of 900 files a crawl), so its bytes compress as real ones do.
//   WbRow  [id, url, month]                                         3 fields, before 2026-11-24 (3%)
//          [id, url, month, ts, original, mime, length]             7 fields, before 2026-11-25 (5%)
//          [id, url, month, ts, original, mime, length, digest]     8 fields (92%); a tenth `unk`
//   SmRow  [id, url, lastmod or ""]
// And the cases mergeSources decides: http and https, www and bare host, captured in the same month;
// ?query variants that share the bare file's digest (fold), have their own (stay), have none (fold),
// or whose bare file is not listed (stay); a bare file with no capture of its own and several variants.
// Row identity is pageIdentity's, written as the walker writes it: host without www., path, query.
import { createWriteStream, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const PART_ROWS = 100_000;
/** fda.gov's groups (wwwtopdf's inventory, relayed 2026-11-25), as in step 1. */
export const FDA_GROUPS = [
  ["ccOnly", 361_041, { c: 1, w: 0, s: 0 }],
  ["ccWb", 922_745, { c: 1, w: 1, s: 0 }],
  ["all3", 83_764, { c: 1, w: 1, s: 1 }],
  ["ccSm", 28, { c: 1, w: 0, s: 1 }],
  ["wbSm", 509, { c: 0, w: 1, s: 1 }],
  ["wbOnly", 3_196_984, { c: 0, w: 1, s: 0 }],
  ["smOnly", 1_206, { c: 0, w: 0, s: 1 }],
];

function h32(i, salt = 0) {
  let x = (i ^ Math.imul(salt + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d) >>> 0;
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}
const unit = (i, s) => h32(i, s) / 4294967296;
const HOSTS = ["fda.gov", "accessdata.fda.gov", ...Array.from({ length: 12 }, (_, k) => `sub${k + 1}.fda.gov`)];
const hostOf = (i) => {
  const u = unit(i, 1);
  return u < 0.59 ? 0 : u < 0.92 ? 1 : 2 + Math.floor(((u - 0.92) / 0.08) * 12);
};
const zipf = (u, n) => Math.min(n - 1, Math.floor(n * u ** 2.5));
const N_CRAWLS = 122;
const CRAWLS = Array.from({ length: N_CRAWLS }, (_, k) => {
  const y = 2008 + Math.floor((k * 19) / N_CRAWLS);
  return { name: `CC-MAIN-${y}-${String(k).padStart(3, "0")}`, month: `${y}-${String(1 + ((k * 7) % 12)).padStart(2, "0")}` };
});
const TYPES = [
  ["html", "text/html"], ["html", "text/html"], ["html", "text/html"], ["html", "text/html"], ["html", "text/html"],
  ["pdf", "application/pdf"], ["txt", "text/plain"], ["gif", "image/gif"], ["json", "application/json"], ["css", "text/css"],
];
const kindOf = (i) => TYPES[h32(i, 4) % TYPES.length];
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const digest = (n) => Array.from({ length: 32 }, (_, k) => B32[h32(n, 900 + k) % 32]).join("");

function pathOf(i) {
  const [ext] = kindOf(i);
  const s1 = `s${zipf(unit(i, 2), 80)}`;
  const deep = h32(i, 3) % 4 !== 0;
  return `/${s1}/${deep ? `t${zipf(unit(i, 5), 60)}/` : ""}p${i}.${ext}`;
}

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
    this.gz = createGzip();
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

/**
 * Writes the parts; returns counts. `scale` multiplies fda.gov's groups. Rows go out in a hashed
 * order of files (as a crawl-ordered walk would), Common Crawl's rows of one file spread across parts.
 */
/** A WARC file as Common Crawl names one: a crawl's segment (of 100) and file (of 900), hashed from the capture. */
const warcFile = (crawl, i, r) => {
  const seg = h32(i, 80 + r) % 100;
  const file = h32(i, 81 + r) % 900;
  const y = crawl.name.slice(8, 12);
  return `crawl-data/${crawl.name}/segments/17939585${String(60000 + seg * 17).padStart(5, "0")}.${String(seg).padStart(2, "0")}/warc/CC-MAIN-${y}1111${String(100000 + seg * 37).slice(1)}-${y}1111${String(200000 + seg * 37).slice(1)}-${String(file).padStart(5, "0")}.warc.gz`;
};

export async function genListing(dir, { scale = 1, seed = 0, locator = true } = {}) {
  if (existsSync(dir)) rmSync(dir, { recursive: true });
  const groups = FDA_GROUPS.map(([name, n, f]) => [name, Math.max(n ? 1 : 0, Math.round(n * scale)), f]);
  const bounds = [];
  let at = 0;
  for (const [name, n, f] of groups) bounds.push({ name, lo: at, hi: (at += n), ...f });
  const N = at;
  const groupOf = (i) => bounds.find((b) => i < b.hi);
  const cc = new PartWriter(dir, "cc");
  const wb = new PartWriter(dir, "wb");
  const sm = new PartWriter(dir, "sm");
  const order = new Uint32Array(N);
  for (let i = 0; i < N; i++) order[i] = i;
  for (let i = N - 1; i > 0; i--) {
    const j = h32(i, 99 + seed) % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  const stats = { files: N, variants: 0 };
  // A file's rows: its own, then its variants'. Variant kinds by hash:
  //   0 same digest as the bare file (folds) · 1 a digest of its own (stays) · 2 no digest, old rows (folds)
  // A tenth of variants have no bare file listed (they stay whatever their digest).
  for (let n = 0; n < N; n++) {
    const i = order[n];
    const g = groupOf(i);
    const host = HOSTS[hostOf(i)];
    const path = pathOf(i);
    const [, mime] = kindOf(i);
    const old = h32(i, 6) % 20 === 0;
    const bareListed = h32(i, 7) % 10 !== 0;
    const nVar = h32(i, 8) % 25 === 0 ? 1 + (h32(i, 9) % 3) : 0;
    // A bare file with no Wayback capture of its own and several variants: mergeSources takes the
    // first variant's capture, which decides whether a later variant shares its digest.
    const bareNoCapture = nVar >= 2 && h32(i, 10) % 3 === 0;
    const members = [];
    if (bareListed || nVar === 0) members.push({ q: "", vk: -1 });
    for (let k = 0; k < nVar; k++) members.push({ q: `?id=${k + 1}`, vk: h32(i, 11 + k) % 3 });
    stats.variants += nVar;
    for (const m of members) {
      const id = `${host}${path}${m.q}`;
      const dgOf = (cap) => (m.vk === 1 ? digest(i * 31 + cap * 7 + 1000 + members.indexOf(m)) : digest(i * 31 + cap * 7));
      const noDigest = m.vk === 2;
      const urls = [`https://${host}${path}${m.q}`, `http://${host}${path}${m.q}`, `https://www.${host}${path}${m.q}`];
      if (g.c) {
        const k = 1 + (h32(i, 20 + m.vk) % 18);
        const start = h32(i, 21) % N_CRAWLS;
        for (let r = 0; r < k; r++) {
          const cr = CRAWLS[(start + r * 7) % N_CRAWLS];
          const u = urls[h32(i, 30 + r) % urls.length];
          const len = 1_000 + (h32(i, 40 + r) % 200_000);
          if (old || noDigest) await cc.write([id, u, cr.month, cr.name]);
          else {
            const row = [id, u, cr.month, cr.name, h32(i, 50 + r) % 50 === 0 ? "unk" : mime, "200", len, dgOf(r % 2)];
            await cc.write(locator ? [...row, warcFile(cr, i, r), h32(i, 82 + r) % 1_200_000_000] : row);
          }
        }
      }
      if (g.w && !(bareNoCapture && m.vk === -1)) {
        const k = h32(i, 60 + m.vk) % 1000 < 11 ? 2 : 1;
        for (let r = 0; r < k; r++) {
          const y = 1998 + (h32(i, 61 + r) % 28);
          const mo = String(1 + (h32(i, 62 + r) % 12)).padStart(2, "0");
          const ts = `${y}${mo}${String(1 + (h32(i, 63 + r) % 28)).padStart(2, "0")}120000`;
          const u = urls[h32(i, 64 + r) % urls.length];
          const vint = h32(i, 65) % 100;
          const wmime = h32(i, 66 + r) % 10 === 0 ? "unk" : mime;
          const len = h32(i, 67 + r) % 10 === 0 ? null : 2_000 + (h32(i, 68 + r) % 300_000);
          if (old || vint < 3) await wb.write([id, u, `${y}-${mo}`]);
          else if (noDigest || vint < 8) await wb.write([id, u, `${y}-${mo}`, ts, u, wmime, len]);
          else await wb.write([id, u, `${y}-${mo}`, ts, u, wmime, len, dgOf(r % 2)]);
        }
      }
      if (g.s && m.vk === -1) {
        const lm = h32(i, 70) % 3 === 0 ? "" : `20${10 + (h32(i, 71) % 16)}-${String(1 + (h32(i, 72) % 12)).padStart(2, "0")}`;
        await sm.write([id, urls[0], lm]);
      }
    }
  }
  await cc.close();
  await wb.close();
  await sm.close();
  return { ...stats, ccRows: cc.rows, wbRows: wb.rows, smRows: sm.rows, parts: { cc: cc.n, wb: wb.n, sm: sm.n } };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = Object.fromEntries(process.argv.slice(2).map((a, i, all) => (a.startsWith("--") ? [a.slice(2), all[i + 1]] : null)).filter(Boolean));
  if (!args.dir) throw new Error("--dir required");
  const t0 = Date.now();
  const r = await genListing(args.dir, { scale: Number(args.scale ?? 1), locator: args.locator !== "false" });
  console.log(JSON.stringify({ ...r, seconds: (Date.now() - t0) / 1000 }));
}
