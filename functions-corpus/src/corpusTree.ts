import { onTaskDispatched } from "firebase-functions/v2/tasks";
import * as logger from "firebase-functions/logger";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { objectStoreOf } from "./clone/store.js";
import { publicOf } from "./corpusText.js";
import { ensureApp } from "./app.js";

export const TREE_FUNCTION = "corpusTree";
export const TREE_WINDOW_S = 15 * 60;

export function treeTaskId(domain: string, now = Date.now()): string {
  return `tree-${domain.replace(/[^a-z0-9-]/g, "-")}-${Math.floor(now / (TREE_WINDOW_S * 1000))}`;
}

/** What to build for a domain's record, and how; `none` says why not. */
export function treePlan(rec: Record<string, unknown> | undefined, hasFiles: boolean): { how: "feed" | "memory"; listing: string | null; version: number } | { how: "none"; why: string } {
  const pub = publicOf(rec);
  if (!pub) return { how: "none", why: "the domain is not public" };
  if (!pub.version) return { how: "none", why: "nothing is cloned" };
  const run = (rec?.archive as { runId?: unknown } | undefined)?.runId;
  const listing = typeof run === "string" && run ? run : null;
  return { how: listing && hasFiles ? "feed" : "memory", listing, version: pub.version };
}

/** Ask for a tree at the end of this window; a second ask in the window is the same task. Never throws. */
export async function enqueueTree(domain: string, now = Date.now()): Promise<"asked" | "already" | "failed"> {
  try {
    const { getFunctions } = await import("firebase-admin/functions");
    const wait = TREE_WINDOW_S - Math.floor((now / 1000) % TREE_WINDOW_S);
    await getFunctions()
      .taskQueue(`locations/us-central1/functions/${TREE_FUNCTION}`)
      .enqueue({ domain }, { id: treeTaskId(domain, now), scheduleDelaySeconds: wait, dispatchDeadlineSeconds: 1_800 });
    return "asked";
  } catch (e) {
    if ((e as { code?: string }).code === "functions/task-already-exists") return "already";
    logger.warn("corpusTree could not be asked for; the pages keep the tree they have", { domain, error: e instanceof Error ? e.message : String(e) });
    return "failed";
  }
}

export const corpusTree = onTaskDispatched(
  { region: "us-central1", memory: "4GiB", cpu: 2, timeoutSeconds: 1_800, retryConfig: { maxAttempts: 3, minBackoffSeconds: 300 }, rateLimits: { maxConcurrentDispatches: 1 } },
  async (req) => {
    const { domain } = req.data as { domain: string };
    if (!/^[a-z0-9.-]+$/.test(domain ?? "")) return;
    await ensureApp();
    const { getFirestore } = await import("firebase-admin/firestore");
    const ref = getFirestore().collection("domains").doc(domain);
    const rec = (await ref.get()).data();
    const st = await bucketStore(CORPUS_BUCKET);
    const os = objectStoreOf(st);
    const run = (rec?.archive as { runId?: unknown } | undefined)?.runId;
    const hasFiles = typeof run === "string" && (await st.size(`corpora/${domain}/archive/${run}/index.json`)) !== null;
    const plan = treePlan(rec, hasFiles);
    if (plan.how === "none") return logger.info("corpusTree: nothing to build", { domain, why: plan.why });
    const t0 = Date.now();
    try {
      const index =
        plan.how === "feed"
          ? (await (await import("./merge/treeFeed.js")).feedTree({ store: st, corpus: os, out: os, domain, listing: plan.listing!, version: plan.version, memoryGb: 2, threads: 2 })).index
          : await (await import("./text/treeBuild.js")).buildTree({ store: os, domain, version: plan.version, listingRun: plan.listing });
      await ref.set({ tree: { version: plan.version, listing: plan.listing, ok: true, how: plan.how, addresses: index.root.n, directories: index.nodes, at: Date.now(), seconds: Math.round((Date.now() - t0) / 1000) } }, { merge: true });
      logger.info("corpusTree: built", { domain, version: plan.version, how: plan.how, addresses: index.root.n, directories: index.nodes });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await ref.set({ tree: { version: plan.version, ok: false, error, at: Date.now() } }, { merge: true }).catch(() => {});
      throw e;
    }
  }
);
