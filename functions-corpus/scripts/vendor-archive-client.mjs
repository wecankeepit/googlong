// Bring the listing's own Archive client into this codebase at build time: the same code, not a copy
// that can drift. The probe's paired control (`domainProbe` against `probe-pair.mjs`) is only a
// control if the cloud half sends exactly the request the listing sends, through exactly its client.
//
// Firebase uploads a codebase's directory and nothing above it (see functions/scripts/vendor-node2bio.mjs
// for the failure that teaches this), so the modules are written inside it, under src/vendor/
// (gitignored, regenerated on every build, which the predeploy runs):
//
// - **functions/src/domains.ts, whole.** It imports only `undici`, pinned here to the version
//   functions/ locks, so the client is the same code on the same library.
// - **From functions/src/listing.ts, only the declarations the query needs**: WAYBACK_LIMIT,
//   WAYBACK_CDX, WaybackShard, apexShard, waybackQuery, verbatim, in their source order. The whole
//   module cannot come: it imports common.ts (which initialises firebase-admin at load), clone.ts and
//   the storage layer, which is the whole app. These five are pure; the vendored file compiles on its
//   own, so a sixth dependency added upstream fails this codebase's build rather than drifting.
//
// test/vendor.test.mjs regenerates both from functions/src and fails if src/vendor differs.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const here = dirname(fileURLToPath(import.meta.url));
export const APP_SRC = resolve(here, "../../functions/src");
export const VENDOR_DIR = resolve(here, "../src/vendor");
export const LISTING_NAMES = ["WAYBACK_LIMIT", "WAYBACK_CDX", "WaybackShard", "apexShard", "waybackQuery"];
/**
 * The merge's reference (S3a, 2026-11-25): `mergeSources` and what it needs from listing.ts, verbatim.
 * corpusMerge runs this very function on each family's representative rows, and its tests run it on
 * every row; so the merge's semantics are listing.ts's, not a second implementation of them.
 */
export const MERGE_NAMES = ["CcRow", "WbRow", "SmRow", "ArchiveLine", "BySource", "countSources", "maxStr", "maxSm", "mergeSources"];
/** The imports the extracted declarations use, from modules vendored whole beside them. */
export const MERGE_IMPORTS =
  'import { bareIdentity, pageIdentity, redactUrl } from "./pageIdentity.js";\n' +
  'import { contentClass, mimeBase } from "./contentClass.js";\n\n';
/**
 * The listing's Wayback stage (S7 amendment, PLAN "Step 5c" item 5): `waybackStep` and what it needs,
 * verbatim, so the mini's `wayback-list` job walks the Wayback index exactly as the listing does and
 * writes the rows the listing writes. Its shard and query come from wayback-query.ts, its row type
 * from merge-sources.ts, both vendored beside it.
 */
export const STAGE_NAMES = [
  "WB_ROW_BOUND", "WAYBACK_MAX_ERRORS", "WAYBACK_TIMEOUT_MS", "WAYBACK_MAX_429", "WAYBACK_429_WAIT_S", "WAYBACK_FIRST_YEAR", "WAYBACK_MAX_QUEUE",
  "waybackWaitSeconds", "monthOf", "StageState", "ShardTally", "WaybackCheckpoint", "TERMINAL", "parseWaybackJson", "waybackRows", "waybackRow", "WaybackOpen", "foldRuns", "CdxRead", "CDX_FOLD_BATCH", "CDX_OTHER_CHARS", "WAYBACK_SMALL_MIN", "smallerLimit", "largerLimit", "readCdxAnswer", "Get",
  "WaybackState", "emptyTally", "childrenOf", "shardName", "waybackStep", "giveUp", "advance", "part",
];
export const STAGE_IMPORTS =
  'import { ArchiveError, archiveGet } from "./domains.js";\n' +
  'import { canonicalUrl, pageIdentity, redactUrl } from "./pageIdentity.js";\n' +
  'import { WAYBACK_LIMIT, apexShard, waybackQuery, type WaybackShard } from "./wayback-query.js";\n' +
  'import type { WbRow } from "./merge-sources.js";\n\n';
/** Modules vendored whole: each imports nothing outside this list. */
export const WHOLE = ["domains.ts", "pageIdentity.ts", "facets.ts", "contentClass.ts", "scope.ts", "objectStore.ts", "corpusLayout.ts", "wayback.ts", "query.ts", "gemini.ts", "domainAgent.ts"];
/**
 * Lines a whole module needs changed to stand in src/vendor, each exact and tested: corpusLayout.ts
 * takes its types from clone.ts, whose declarations it needs are vendored as clone-parts.ts.
 */
export const REWRITES = {
  "corpusLayout.ts": [['import type { ManifestLine, VersionMeta } from "./clone.js";', 'import type { ManifestLine, VersionMeta } from "./clone-parts.js";']],
  // The agent (S11, PLAN "Step 6d"): its loop, tools and evidence check, whole; from domainCorpus.ts
  // only the index's shape and the line rules, which the exact index answers to (agent-corpus.ts).
  "domainAgent.ts": [['import { DEFAULT_WPM, type CorpusIndex } from "./domainCorpus.js";', 'import { DEFAULT_WPM, type CorpusIndex } from "./agent-corpus.js";']],
};
/** From domainCorpus.ts: the agent's index shape, the reading speed, and how text becomes numbered lines. */
export const AGENT_CORPUS_NAMES = ["DEFAULT_WPM", "CorpusMeta", "LINE_CHARS", "linesOf", "SPACE_FREE", "CorpusDoc", "CorpusIndex", "SearchHit", "SearchResult", "lineTerms"];
/** From domainAgentFn.ts: the callable's request, chunk and response, and its models: corpusAgent answers to the same contract. */
export const AGENT_FN_NAMES = ["DEFAULT_AGENT_MODEL", "AGENT_MODELS", "DomainAgentRequest", "DomainAgentChunk", "DomainAgentResponse"];
export const AGENT_FN_IMPORTS = 'import type { AgentResult, AgentStep } from "./domainAgent.js";\nimport type { Scope } from "./scope.js";\n\n';
export const AGENT_CORPUS_IMPORTS = 'import type { ParsedQuery } from "./query.js";\nimport type { Scope } from "./scope.js";\n\n';
/**
 * The cloner's extraction (S7, PLAN "Step 5c"): from clone.ts, how a Common Crawl record becomes a
 * page, and from common.ts the word count every page is measured by. The corpus cloner reads HTML
 * with exactly the default cloner's code.
 */
export const EXTRACT_NAMES = [
  "CLONE_MAX_CRAWLS", "MAX_RECORD_BYTES", "MIN_WORDS", "CC_DATA", "PlanEntry", "isHtml", "PlanSink", "PlanOptions", "planFromCdx", "readCdxBlock", "ListSource", "ccSource", "ListCursor", "walkListing",
  "SkippedCrawl", "refusal", "readOrRetry", "WarcRecord", "headerBlock", "parseWarc", "charsetOf", "W1252", "decodeAs", "BLOCKS", "blockText", "HTML_DOM_MAX_CHARS", "HTML_DOM_MAX_TAGS", "htmlToText", "ENTITIES", "decodeEntities", "streamHtmlText", "indexOfCi", "docFromRecord", "tsToIso",
];
export const COUNT_NAMES = ["segmenter", "countWords"];
export const EXTRACT_IMPORTS =
  'import { gunzipSync } from "node:zlib";\n' +
  'import { ArchiveError, archiveGet, clusterSlice, keyOf, surtRange, type ClusterBlock } from "./domains.js";\n' +
  'import { canonicalUrl, pageIdentity, redactUrl } from "./pageIdentity.js";\n' +
  'import { inScope, type Scope } from "./scope.js";\n' +
  'import { Readability } from "@mozilla/readability";\n' +
  'import { parseHTML } from "linkedom";\n' +
  'import type { BatchDoc } from "./clone-parts.js";\n\n';
/** The publish (S5b, S5c): a run's part, the version of parts, the collector, from clone.ts. */
export const PUBLISH_NAMES = ["shardName", "versionBase", "PartMeta", "writePart", "month", "bump", "carryLayout1", "rechunk", "IDS_DELTA_MAX", "writeBlob", "readChunksFor", "heldTexts", "idEntries", "toLayout3", "heldAddress", "rehold", "publishParts", "CollectOptions", "CollectReport", "PART_GRACE_MS", "collectCorpus"];
export const PUBLISH_IMPORTS =
  'import { createHash } from "node:crypto";\n' +
  'import { gzipSync } from "node:zlib";\n' +
  'import { canonicalUrl, pageIdentity, redactUrl } from "./pageIdentity.js";\n' +
  'import { scopeKey } from "./scope.js";\n' +
  'import { readJson, readJsonl, writeJsonl, type ObjectStore } from "./objectStore.js";\n' +
  'import { CHUNK_ROWS, bloomAdd, bloomMay, bloomSize, chunkFor, partBase, readChunk, readLines, readMeta, writeChunks, type AnyMeta, type BloomRef, type Chunk, type DeltaRef, type HeldRef, type HeldRow, type TextAddress, type VersionMeta2, type VersionMeta3 } from "./corpusLayout.js";\n' +
  'import { SHARD_BYTES, docId, selectVersion, selectVersion3, sourcesAfter, tokensEst, type BatchDoc, type ManifestLine, type VersionMeta } from "./clone-parts.js";\n\n';
/**
 * The map's rows (S4b, 2026-11-25): `joinPages` from domainMap.ts, verbatim, and the manifest type it
 * reads from clone.ts. A large listing's map is the small map's rows, made by the same function from
 * the same lines; domainMap.ts itself cannot come (it imports clone.ts and the storage layer).
 */
export const MAP_NAMES = ["MapPage", "ManifestRow", "joinPages"];
export const MANIFEST_NAMES = ["ManifestLine"];
export const MAP_IMPORTS =
  'import { mimeBase } from "./contentClass.js";\n' +
  'import type { ArchiveLine } from "./merge-sources.js";\n' +
  'import { bareIdentity, canonicalUrl, pageIdentity, splitIdentity } from "./pageIdentity.js";\n' +
  'import { pathOfUrl } from "./scope.js";\n' +
  'import type { FacetRow } from "./facets.js";\n\n';
/**
 * The allowlist (S4b): `ALLOWED_EMAILS` and `requireAllowed` from common.ts, verbatim. Not the whole
 * module: common.ts initialises firebase-admin and Firestore when it loads, and carries the app's
 * text, usage and secret helpers, none of which a reader of the corpus needs.
 */
export const ALLOW_NAMES = ["ALLOWED_EMAILS", "requireAllowed"];
/** The usage ledger's month (common.ts `monthKey`): corpusAgent adds its model calls to the same document. */
export const USAGE_NAMES = ["monthKey"];
export const ALLOW_IMPORTS = 'import { HttpsError } from "firebase-functions/v2/https";\n\n';
/**
 * A corpus that grows by parts (S5a, 2026-11-25): from clone.ts, the document and manifest shapes, the
 * shard size, the ids, and `selectVersion` — publishVersion's choice of documents, which the reading
 * layer folds over the parts, so a version of parts holds exactly what publishVersion would.
 */
export const PARTS_NAMES = ["BatchDoc", "SHARD_BYTES", "docId", "tokensEst", "sourceCounts", "sourcesAfter", "ManifestLine", "VersionMeta", "Selectable", "Selection", "selectVersion", "selectVersion3"];
export const PARTS_IMPORTS = 'import { createHash } from "node:crypto";\nimport { pageIdentity } from "./pageIdentity.js";\n\n';

const header = (from, what) =>
  `// GENERATED by functions-corpus/scripts/vendor-archive-client.mjs from functions/src/${from}${what}.\n` +
  `// Never edit here: edit functions/src/${from}, then build. test/vendor.test.mjs fails on any difference.\n`;

function declaredName(stmt) {
  if (ts.isVariableStatement(stmt)) return stmt.declarationList.declarations.map((d) => d.name.getText());
  if (ts.isFunctionDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isClassDeclaration(stmt)) return [stmt.name?.getText() ?? ""];
  return [];
}

/** The named top-level declarations of a source file, verbatim with their leading comments, in source order. */
export function extract(file, names) {
  const text = readFileSync(file, "utf8");
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found = new Set();
  const parts = [];
  for (const stmt of sf.statements) {
    const n = declaredName(stmt).filter((x) => names.includes(x));
    if (n.length === 0) continue;
    n.forEach((x) => found.add(x));
    parts.push(stmt.getFullText(sf).replace(/^\n+/, ""));
  }
  const missing = names.filter((x) => !found.has(x));
  if (missing.length) throw new Error(`vendor: ${missing.join(", ")} not found at the top level of ${file}`);
  return parts.join("\n\n") + "\n";
}

/** What src/vendor must contain, computed from functions/src now. */
export function vendoredFiles() {
  const out = {};
  for (const f of WHOLE) {
    let text = readFileSync(resolve(APP_SRC, f), "utf8");
    for (const [from, to] of REWRITES[f] ?? []) {
      if (!text.includes(from)) throw new Error(`vendor: ${f} no longer has the line it rewrites: ${from}`);
      text = text.replace(from, to);
    }
    out[f] = header(f, REWRITES[f] ? `, whole, with ${REWRITES[f].length} import line${REWRITES[f].length > 1 ? "s" : ""} rewritten to the vendored modules` : ", whole") + text;
  }
  out["wayback-query.ts"] = header("listing.ts", `: ${LISTING_NAMES.join(", ")} only`) + extract(resolve(APP_SRC, "listing.ts"), LISTING_NAMES);
  out["merge-sources.ts"] = header("listing.ts", `: ${MERGE_NAMES.join(", ")} only, under a generated import line`) + MERGE_IMPORTS + extract(resolve(APP_SRC, "listing.ts"), MERGE_NAMES);
  out["map-rows.ts"] =
    header("domainMap.ts", `: ${MAP_NAMES.join(", ")} only, and from clone.ts ${MANIFEST_NAMES.join(", ")}, under a generated import line`) +
    MAP_IMPORTS + extract(resolve(APP_SRC, "clone.ts"), MANIFEST_NAMES) + "\n" + extract(resolve(APP_SRC, "domainMap.ts"), MAP_NAMES);
  out["clone-parts.ts"] = header("clone.ts", `: ${PARTS_NAMES.join(", ")} only, under a generated import line`) + PARTS_IMPORTS + extract(resolve(APP_SRC, "clone.ts"), PARTS_NAMES);
  out["extract.ts"] =
    header("clone.ts", `: ${EXTRACT_NAMES.join(", ")} only, and from common.ts ${COUNT_NAMES.join(", ")}, under a generated import line`) +
    EXTRACT_IMPORTS + extract(resolve(APP_SRC, "common.ts"), COUNT_NAMES) + "\n" + extract(resolve(APP_SRC, "clone.ts"), EXTRACT_NAMES);
  out["publish.ts"] = header("clone.ts", `: ${PUBLISH_NAMES.join(", ")} only, under a generated import line`) + PUBLISH_IMPORTS + extract(resolve(APP_SRC, "clone.ts"), PUBLISH_NAMES);
  out["wayback-stage.ts"] = header("listing.ts", `: ${STAGE_NAMES.join(", ")} only, under a generated import line`) + STAGE_IMPORTS + extract(resolve(APP_SRC, "listing.ts"), STAGE_NAMES);
  out["agent-corpus.ts"] = header("domainCorpus.ts", `: ${AGENT_CORPUS_NAMES.join(", ")} only, under a generated import line`) + AGENT_CORPUS_IMPORTS + extract(resolve(APP_SRC, "domainCorpus.ts"), AGENT_CORPUS_NAMES);
  out["agent-contract.ts"] = header("domainAgentFn.ts", `: ${AGENT_FN_NAMES.join(", ")} only, under a generated import line`) + AGENT_FN_IMPORTS + extract(resolve(APP_SRC, "domainAgentFn.ts"), AGENT_FN_NAMES);
  out["usage-key.ts"] = header("common.ts", `: ${USAGE_NAMES.join(", ")} only`) + extract(resolve(APP_SRC, "common.ts"), USAGE_NAMES);
  out["allow.ts"] = header("common.ts", `: ${ALLOW_NAMES.join(", ")} only, under a generated import line`) + ALLOW_IMPORTS + extract(resolve(APP_SRC, "common.ts"), ALLOW_NAMES);
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  mkdirSync(VENDOR_DIR, { recursive: true });
  for (const [name, content] of Object.entries(vendoredFiles())) writeFileSync(resolve(VENDOR_DIR, name), content);
  console.log(`vendored ${Object.keys(vendoredFiles()).join(", ")} from ${APP_SRC}`);
}
