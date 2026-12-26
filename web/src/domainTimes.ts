/**
 * The one line that puts the domain page's two methods side by side: each one's own measured
 * seconds and dollars for this query, and nothing that ranks them. Pure, so it has a test.
 */
import type { FullReadStatus } from "./DomainSearch";

export type AgentStatus = { state: "running" } | { state: "done"; ms: number; usd: number } | { state: "error"; message: string };

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`);

export function agentLine(s: AgentStatus | null): string {
  if (!s) return "agent: running…";
  switch (s.state) {
    case "running":
      return "agent: running…";
    case "error":
      return "agent: failed";
    case "done":
      return `agent: ${secs(s.ms)} · ${usd(s.usd)}`;
  }
}

export function fullReadLine(s: FullReadStatus | null): string {
  if (!s) return "full read: estimating…";
  switch (s.state) {
    case "estimating":
      return "full read: estimating…";
    case "running":
      return "full read: running…";
    case "waiting":
      return `full read: waiting for your yes (estimated ${usd(s.estimateUsd)}${s.onPlan ? " of the plan's allowance" : ""})`;
    case "refused":
      return "full read: not run";
    case "error":
      return "full read: failed";
    case "done":
      return `full read: ${secs(s.ms)} · ${usd(s.usd)}${s.cached ? " (an earlier answer)" : s.planUsd ? ` (${usd(s.planUsd)} of the plan's allowance)` : ""}`;
  }
}

/** A plan as the page names it. */
export const planName = (plan: string | null | undefined): string => (plan === "opencode" ? "OpenCode Go" : plan ? plan : "subscription");

/** When the allowance returns, in the reader's own clock; null when it was not said. */
function backAt(resetsAt: string | null | undefined, locale?: string): string | null {
  const at = resetsAt ? new Date(resetsAt) : null;
  return at && Number.isFinite(at.getTime()) ? at.toLocaleString(locale, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" }) : null;
}

export function allowanceBack(resetsAt: string | null | undefined, locale?: string): string {
  const when = backAt(resetsAt, locale);
  return `The plan's allowance ran out${when ? `; it returns ${when}` : ""}. `;
}

export function readerSentence(e: { reader?: "decision" | "grader"; plan?: string | null; instead?: { why: string; resetsAt: string | null; leftUsd?: number; wouldTakeUsd?: number } | null; cached: boolean }, locale?: string): string {
  if (e.cached) return "";
  if (e.reader === "decision") return `Decision models read it on your ${planName(e.plan)} plan, at no charge; the figure is what it takes from the plan's allowance.`;
  if (e.instead?.why === "out") {
    const when = backAt(e.instead.resetsAt, locale);
    return `Your plan's allowance for decision models is used up${when ? ` until ${when}` : ""}, so the older reader would do it, for money.`;
  }
  if (e.instead?.why === "short" && e.instead.leftUsd !== undefined && e.instead.wouldTakeUsd !== undefined) {
    return `Reading it with decision models would take up to ${usd(e.instead.wouldTakeUsd)} of your plan's allowance and only ${usd(e.instead.leftUsd)} is left, so the older reader would do it, for money.`;
  }
  if (e.instead?.why === "held") return "The decision models are waiting for their first test, so the older reader does it, for money.";
  return "The decision models are not available, so the older reader does it, for money.";
}
