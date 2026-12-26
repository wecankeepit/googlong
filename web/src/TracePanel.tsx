import { useState } from "react";
import { narrate, type TraceEvent, type TraceVisit } from "./trace.ts";

/**
 * "How this search went": every call this search made, in order, from the events it stored.
 *
 * Closed by default and beneath the asked panel, so it never stands between a reader and the
 * results — but present on every search, because a panel that appears only when something went
 * wrong teaches the reader that its absence means all is well.
 *
 * The text shown and the text copied are one string from `narrate`, rendered in a `<pre>` so the
 * copy is byte for byte what is on screen.
 */
export function TracePanel({ traces, stages, cached }: { traces: TraceVisit[] | undefined; stages: TraceEvent[]; cached: boolean }) {
  const text = narrate(traces, { cached, stages });
  const [copied, setCopied] = useState<"idle" | "done" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("done");
    } catch {
      setCopied("failed");
    }
  };
  return (
    <details className="asked trace">
      <summary className="muted">How this search went</summary>
      <pre className="traceText">{text}</pre>
      <button type="button" className="traceCopy" onClick={copy}>
        {copied === "done" ? "copied" : copied === "failed" ? "copy failed — select the text above" : "copy as text"}
      </button>
    </details>
  );
}
