/**
 * The corpus engine's scenarios for the map harness (`/harness/map.html?clone=…`) and the tests
 * (test/cloneEstimate.test.mjs): an estimate to confirm, one refused, one where everything is held,
 * a run with refusals, and a run waiting for the mini. Shaped as the servers answer
 * (functions-corpus clone/plan.ts `Estimate`, clone/cloud.ts `cloneFieldOf`); the figures are the
 * generated fda.gov listing's estimate at 1% (PLAN, "Step 5c").
 */
import type { CloneEstimate } from "../src/cloneEstimate.ts";
import type { CloneField } from "../src/domains.ts";

const fda: CloneEstimate = {
  id: "harness-ask",
  domain: "fda.gov",
  files: 47_039,
  fetch: {
    cc: { docs: 9_405, byClass: { page: 6_766, document: 1_317, text: 1_322 }, bytes: 937_315_142, hours: 1.91, refused: { share: 0.24, retried: 2.51, slowest: 13.75 } },
    wayback: { docs: 19_013, byClass: { page: 13_646, document: 2_616, text: 2_751 }, hours: 5.28, where: "home" },
  },
  skipped: { notText: 15_192, tooLarge: 0, held: 0, noLocator: 751, noCapture: 2_678 },
  truncatedPdfShare: 0.065,
  mode: "files",
  verdict: "ask",
  sentence:
    "28,418 documents to read: 9,405 from Common Crawl (about 1.9 hours, 2.5 if it refuses a quarter of them as it did on 2026-11-25), 19,013 from the Wayback Machine on the mini (about 5.3 hours); 18,621 of the 47,039 files skipped; more than 20,000: confirm to start",
};

export const ESTIMATES: Record<"ask" | "refuse" | "held", CloneEstimate> = {
  ask: fda,
  refuse: {
    ...fda,
    id: "harness-refuse",
    files: 4_703_900,
    fetch: {
      cc: { docs: 940_500, byClass: { page: 676_600, document: 131_700, text: 132_200 }, bytes: 93_731_514_200, hours: 190.7, refused: { share: 0.24, retried: 250.9, slowest: 1_375 } },
      wayback: { docs: 1_901_300, byClass: { page: 1_364_600, document: 261_600, text: 275_100 }, hours: 528, where: "home" },
    },
    skipped: { notText: 1_519_200, tooLarge: 0, held: 0, noLocator: 75_100, noCapture: 267_800 },
    verdict: "refuse",
    sentence: "this selection has 2,841,800 documents to read, more than one request may ask for (200,000, about 41 hours); choose a part of it",
  },
  held: {
    ...fda,
    id: "harness-held",
    files: 812,
    fetch: { cc: { docs: 0, byClass: {}, bytes: 0, hours: 0, refused: { share: 0.24, retried: 0, slowest: 0 } }, wayback: { docs: 0, byClass: {}, hours: 0, where: "home" } },
    skipped: { notText: 301, tooLarge: 0, held: 511, noLocator: 0, noCapture: 0 },
    verdict: "ok",
    sentence: "0 documents to read: 0 from Common Crawl (about 0.0 hours, 0.0 if it refuses a quarter of them as it did on 2026-11-25), 0 from the Wayback Machine on the mini (about 0.0 hours); 812 of the 812 files skipped",
  },
};

const started = Date.UTC(2026, 10, 25, 9, 0);
export const RUNS: Record<"refusals" | "mini", CloneField> = {
  refusals: {
    runId: "20261125-harness1", state: "fetching", requested: 9_405 + 19_013, fetched: 3_120, kept: 2_911, failed: 209, startedAt: started, updatedAt: started + 40 * 60_000, cap: 28_418,
    engine: "corpus", pass: 2, refused: 147, unserved: 0,
    wayback: { planned: 19_013, fetched: 0, kept: 0, failed: 0 },
    jobs: { queued: 9, claimed: 1, waiting: 0, unreachable: 0, waitingUntil: null, done: 0, failed: 0 },
  },
  mini: {
    runId: "20261125-harness2", state: "publishing", requested: 9_405 + 19_013, fetched: 9_405 + 4_000, kept: 8_870 + 3_780, failed: 535 + 220, startedAt: started, updatedAt: started + 3 * 3_600_000, cap: 28_418,
    engine: "corpus", pass: 3, refused: 0, unserved: 12,
    wayback: { planned: 19_013, fetched: 4_000, kept: 3_780, failed: 220 },
    jobs: { queued: 6, claimed: 0, waiting: 1, unreachable: 1, waitingUntil: started + 4 * 3_600_000, done: 2, failed: 0 },
  },
};
