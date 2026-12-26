import { onCall, HttpsError } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { join } from "node:path";
import { requireAllowed } from "./vendor/allow.js";
import { parseScope } from "./vendor/scope.js";
import { CORPUS_BUCKET, DOMAIN_RE } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { rangeObjectStoreOf } from "./clone/store.js";
import type { BaseCache } from "./read/exactIndex.js";
import type { HeldCache } from "./read/heldFile.js";
import { behindOf, keywordSearch, KeywordRefused, SCAN_MAX_DOCS, warmIndex, type KeywordAnswer } from "./read/keywordSearch.js";
import { SEGMENT_CACHE, connection } from "./read/localSegments.js";
import { searchableVersion } from "./read/tiers.js";
import { fetchedByRange, mountSegment } from "./read/ranged.js";
import { machine } from "./read/machine.js";
import { postingsRead } from "./read/segment.js";
import { ensureApp } from "./app.js";

export interface KeywordRequest {
  domain: string;
  query: string;
  /** Only load what a search would read first, and answer nothing: `query` is then not looked at. */
  warm?: boolean;
  /** Only these branches of the corpus (the map's selection); absent is the whole corpus. */
  scope?: { prefixes: string[] };
  /** From 1; a page is 20 results. */
  page?: number;
  /** The reader's words a minute, for each result's minutes. */
  wpm?: number;
}

/** 4 GiB and 2 vCPU: what an instance has fetched of the segments (ranged.ts) stays on its disk, which is memory. */
export const KEYWORD_OPTS = { region: "us-central1", memory: "4GiB", cpu: 2, timeoutSeconds: 120, concurrency: 4, maxInstances: 4 } as const;

/** What the versions this instance has searched hold, for its life. */
const bases: BaseCache = new Map();
const helds: HeldCache = new Map();
/** Told once an instance: DuckDB was asked for documents that postings.ts should have read. The answers are the same, only slower. */
let toldAsked = false;
const tellAsked = () => {
  if (toldAsked || !postingsRead.asked) return;
  toldAsked = true;
  logger.warn("corpusKeywordSearch: documents read by DuckDB instead", { ...postingsRead });
};
/** Once an instance, after its first answer is made: what it runs on (about 0.1 s of computing). */
let told = false;
const tellMachine = () => {
  if (told) return;
  told = true;
  logger.info("corpusKeywordSearch machine", { corpusKeywordMachine: true, ...machine() });
};

export const corpusKeywordSearch = onCall<KeywordRequest, Promise<(KeywordAnswer & { downloaded: { bytes: number; requests: number } }) | { warmed: boolean }>>(KEYWORD_OPTS, async (request) => {
  requireAllowed(request.auth?.token.email, request.auth?.token.email_verified);
  const d = (request.data ?? {}) as Partial<KeywordRequest>;
  const domain = typeof d.domain === "string" ? d.domain.trim().toLowerCase() : "";
  if (!DOMAIN_RE.test(domain)) throw new HttpsError("invalid-argument", "domain required");
  const query = typeof d.query === "string" ? d.query.trim().slice(0, 1_000) : "";
  const warm = d.warm === true;
  if (!query && !warm) throw new HttpsError("invalid-argument", "query required");
  const scope = parseScope(d.scope);
  if (typeof scope === "string") throw new HttpsError("invalid-argument", scope);
  const page = Number.isFinite(d.page) && Number(d.page) >= 1 ? Math.min(100_000, Math.floor(Number(d.page))) : 1;
  const wpm = Number.isFinite(d.wpm) && Number(d.wpm) >= 30 && Number(d.wpm) <= 3_000 ? Number(d.wpm) : undefined;
  await ensureApp();
  const { getFirestore } = await import("firebase-admin/firestore");
  const rec = ((await getFirestore().collection("domains").doc(domain).get()).data() ?? {}) as { corpus?: { version?: number } | null };
  const latest = rec.corpus?.version;
  if (!latest) throw new HttpsError("failed-precondition", `${domain} has no cloned corpus yet`);
  const st = rangeObjectStoreOf(await bucketStore(CORPUS_BUCKET));
  const picked = await searchableVersion(st, domain, latest, SCAN_MAX_DOCS);
  const version = picked.version;
  const downloaded = { bytes: 0, requests: 0 };
  const before = { ...fetchedByRange };
  const steps: Record<string, number> = {};
  const source = {
    reader: st, indexDir: (n: string) => join(SEGMENT_CACHE, domain, n), domain, version, bases,
    helds,
    onNote: (why: string) => logger.warn("corpusKeywordSearch: read as before", { domain, version, why }),
    localize: async (names: string[], lines: boolean) => {
      await Promise.all(names.map((n) => mountSegment(st, domain, n, SEGMENT_CACHE, downloaded, lines)));
    },
    onStep: (name: string, ms: number) => void (steps[name] = ms),
  };
  if (warm) {
    try {
      const warmed = await warmIndex({ ...source, c: await connection() });
      logger.info("corpusKeywordSearch warm", { corpusKeywordWarm: true, domain, version, latest, warmed, steps, downloaded: downloaded.bytes + fetchedByRange.bytes - before.bytes });
      tellMachine();
      return { warmed };
    } catch (e) {
      logger.error("corpusKeywordSearch warm failed", { corpusKeywordWarm: true, domain, version, steps, error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
      throw new HttpsError("internal", "the index was not loaded");
    }
  }
  try {
    const r = await keywordSearch({ ...source, c: await connection(), query, scope, page, wpm });
    downloaded.bytes += fetchedByRange.bytes - before.bytes;
    downloaded.requests += fetchedByRange.requests - before.requests;
    logger.info("corpusKeywordSearch", { corpusKeywordSearch: true, domain, version, latest, path: r.path, total: r.total, order: r.order, ms: r.read.ms, steps, bytes: r.read.bytes, downloaded: downloaded.bytes, text: r.read.text.bytes, manifest: r.read.manifest.bytes });
    tellMachine();
    tellAsked();
    return { ...r, ...(picked.newest ? { behind: behindOf({ version, docs: picked.docs ?? r.docs }, picked.newest) } : {}), downloaded };
  } catch (e) {
    if (e instanceof KeywordRefused) throw new HttpsError("failed-precondition", e.message);
    throw e;
  }
});
