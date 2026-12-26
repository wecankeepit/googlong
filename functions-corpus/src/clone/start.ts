/**
 * The checks a corpus clone's start passes (PLAN, "Step 5d"; S9), one function for both ways in: the
 * callable `corpusCloneStart` (a signed-in, allowlisted reader) and `scripts/clone-start.mjs` (the
 * operator's shell, with Application Default Credentials and no signed-in user). Same checks, same
 * refusal sentences. A refusal says what was wrong; nothing is started.
 *
 * - the domain is a domain;
 * - the selection is a scope, a zoom of the map, or the whole domain (`checkSelection`);
 * - an estimate is named, and is there: a corpus clone starts only from an estimate;
 * - the estimate is for this domain and this selection;
 * - its verdict is not `refuse`, and `ask` is confirmed;
 * - it plans something to read.
 * Whether a clone of the domain is already running is decided at the start itself
 * (`startCorpusClone`, in a transaction).
 */
import { checkSelection } from "./estimate.js";
import type { Estimate, Selection } from "./plan.js";

/** corpusMerge.ts's own, restated so this module loads no Cloud Functions code (a test holds them equal). */
export const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
export const ESTIMATE_ID = /^[\w-]{1,40}$/;

export type StartCheck =
  | { ok: { domain: string; selection: Selection; estimateId: string; confirm: boolean } }
  | { refused: string; code: "invalid-argument" | "failed-precondition" };

const sameSelection = (a: Selection, b: Selection) =>
  JSON.stringify({ scope: a.scope ?? null, within: a.within ?? null, sources: a.sources ?? null }) === JSON.stringify({ scope: b.scope ?? null, within: b.within ?? null, sources: b.sources ?? null });

export async function checkStart(
  raw: { domain?: unknown; selection?: unknown; estimate?: unknown; confirm?: unknown },
  readEstimate: (domain: string, id: string) => Promise<(Estimate & { id?: string }) | null>
): Promise<StartCheck> {
  const domain = typeof raw.domain === "string" ? raw.domain.trim().toLowerCase() : "";
  if (!DOMAIN_RE.test(domain)) return { refused: "domain required", code: "invalid-argument" };
  const selection = checkSelection(raw.selection);
  if ("refused" in selection) return { refused: selection.refused, code: "invalid-argument" };
  const id = typeof raw.estimate === "string" && ESTIMATE_ID.test(raw.estimate) ? raw.estimate : null;
  if (!id) return { refused: "a corpus clone starts from an estimate: ask for one first (corpusCloneEstimate, or scripts/clone-estimate.mjs), then start with its id", code: "invalid-argument" };
  const e = await readEstimate(domain, id);
  if (!e) return { refused: `the estimate ${id} is not there to run: ask for a new one`, code: "failed-precondition" };
  if (e.domain !== domain) return { refused: `the estimate ${id} is for ${e.domain}, not ${domain}`, code: "failed-precondition" };
  if (!sameSelection(e.selection, selection)) return { refused: `the estimate ${id} is for another selection: ask for an estimate of this one`, code: "failed-precondition" };
  if (e.mode === "index-walk") return { refused: `${e.sentence}: that walk is the default cloner's; start this selection with it`, code: "failed-precondition" };
  if (e.verdict === "refuse") return { refused: e.sentence, code: "failed-precondition" };
  const confirm = raw.confirm === true;
  if (e.verdict === "ask" && !confirm) return { refused: `${e.sentence} (estimate ${id})`, code: "failed-precondition" };
  if (e.fetch.cc.docs + e.fetch.wayback.docs === 0) return { refused: `the estimate ${id} plans nothing to read: ${e.sentence}`, code: "failed-precondition" };
  return { ok: { domain, selection, estimateId: id, confirm } };
}
