/**
 * The corpus codebase (firebase.json: codebase "corpus", source "functions-corpus").
 *
 * googlong's domain corpora at scale live here, apart from the app's own functions: DuckDB's native
 * library (93 MB) belongs to this codebase only, so it is never in the image of a search function,
 * and this codebase deploys on its own (`--only functions:corpus:<name>`).
 */
export { domainProbe } from "./probe.js";
export { corpusMerge } from "./corpusMerge.js";
export { corpusFacets } from "./corpusFacets.js";
export { corpusCloneEstimate } from "./corpusClone.js";
export { corpusCloneStart, corpusCloneWorker } from "./clone/cloud.js";
export { corpusArchiveJob, corpusArchiveWorker, corpusArchiveGate } from "./archiveTasks.js";
export { corpusCubeJoin } from "./corpusCubeJoin.js";
export { corpusIndex } from "./corpusIndex.js";
export { corpusCollections } from "./corpusCollections.js";
// corpusAgent (S11, ./corpusAgent.ts) is not exported: untested, and its deploy would bind the Gemini
// key to this codebase for a function that is off. Export it with its tests (PLAN, "S12 merged").
export { corpusKeywordSearch } from "./corpusKeywordSearch.js";
