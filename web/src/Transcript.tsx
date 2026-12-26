import { useEffect, useMemo, useRef, useState } from "react";
import { pageTextFn } from "./firebase";

/** Jump links beyond this stop being navigation and start being noise. */
const MAX_JUMPS = 12;

/**
 * Function words are in every sentence of every transcript, so highlighting them highlights
 * nothing: "history of the semicolon" has to search for history and semicolon, or all twelve
 * jump links land on "the".
 */
const STOPWORDS = new Set([
  "the", "and", "for", "are", "was", "were", "its", "this", "that", "with", "from",
  "not", "but", "how", "what", "why", "when", "where", "which", "who", "you", "your",
  "all", "any", "can", "has", "had", "have", "into", "over", "than", "then", "there",
  "they", "their", "them", "been", "does", "did", "about", "would", "could", "should",
]);

/** Query words worth finding in a transcript; one- and two-letter words match everything. */
function queryTerms(query: string): string[] {
  const seen = new Set<string>();
  for (const w of query.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length > 2 && !STOPWORDS.has(w)) seen.add(w);
  }
  return [...seen];
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function countWords(s: string): number {
  return (s.match(/\S+/g) ?? []).length;
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return `${m}:${String(rest).padStart(2, "0")}`;
}

/** `&t=` on a URL that may already carry a query string. */
function atSecond(url: string, sec: number): string {
  return `${url}${url.includes("?") ? "&" : "?"}t=${Math.max(0, Math.floor(sec))}s`;
}

interface Jump {
  id: string;
  /** Seconds in, or null when nothing gives a position. */
  at: number | null;
  /** True when `at` came from real timings rather than from position in the text. */
  exact?: boolean;
}

/**
 * The real moment a word occurs, when the source gave timings. Segments are in order, so the
 * one containing the running word offset is the one to jump to.
 */
function timeFromSegments(
  segments: { startSec: number; text: string }[],
  wordOffset: number
): number | null {
  let seen = 0;
  for (const seg of segments) {
    const n = (seg.text.match(/\S+/g) ?? []).length;
    if (wordOffset < seen + n) return seg.startSec;
    seen += n;
  }
  return segments.length ? segments[segments.length - 1].startSec : null;
}

type Body =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "done"; text: string; words: number; truncated: boolean }
  | { status: "error" };

export default function Transcript({
  preview,
  words,
  query,
  url,
  durationSec,
  segments,
  firstJumpSec,
  captionHits,
  domId,
}: {
  /** The opening words, already in hand from enrich; enough for the hover tooltip. */
  preview: string;
  /** Word count as stored, taken before any cap — the denominator for timestamps. */
  words: number;
  query: string;
  url: string;
  durationSec: number | null | undefined;
  /**
   * Real caption timings when the source had them (§4.5). With these a jump link is the actual
   * moment, not a proportional guess — the "≈" and the estimate note drop away.
   */
  segments?: { startSec: number; text: string }[] | null;
  /** The passage the source itself matched, offered as the first jump. */
  firstJumpSec?: number | null;
  /**
   * Filmot's caption hits: the exact seconds the query was said, with the words around them.
   * These lead the list and are exact; proportional estimates follow only for terms a caption
   * hit does not already cover.
   */
  captionHits?: { startSec: number; text: string }[];
  /** Unique per card, so two open panels cannot collide on element ids. */
  domId: string;
}) {
  const [open, setOpen] = useState(false);
  // Fetched the first time a panel is opened and kept for the life of the card: a transcript
  // nobody reads is never sent, and one that is read is never sent twice.
  const [body, setBody] = useState<Body>({ status: "idle" });
  // What has been asked for, tracked outside state. Deriving it from `body` instead made the
  // effect depend on what the effect itself sets: opening moved the status to "loading", which
  // re-ran the effect, whose cleanup discarded the in-flight response, and the re-run then
  // bailed out because the status was no longer "idle" — a panel stuck on "loading" forever.
  const fetchedFor = useRef<string | null>(null);
  // Closing a panel must not abandon a request in flight, or open-close-reopen strands it the
  // same way; only unmounting does.
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    []
  );

  useEffect(() => {
    if (!open || fetchedFor.current === url) return;
    fetchedFor.current = url;
    setBody({ status: "loading" });
    pageTextFn({ url })
      .then((r) => {
        if (!mounted.current) return;
        setBody(
          r.data.text
            ? { status: "done", text: r.data.text, words: r.data.words, truncated: r.data.truncated }
            : { status: "error" }
        );
      })
      .catch(() => {
        if (mounted.current) setBody({ status: "error" });
      });
  }, [open, url]);

  const transcript = body.status === "done" ? body.text : "";
  const truncated = body.status === "done" && body.truncated;

  // Highlighting and jump offsets come out of one pass: the word offset of a match is what
  // gives it a timestamp, and counting words separately would mean walking the text twice.
  const { nodes, jumps } = useMemo(() => {
    const terms = queryTerms(query);
    // The stored word count is the true length; the fetched text may have been capped, and
    // dividing by the shorter body would pull every timestamp earlier than it belongs.
    const totalWords = words > 0 ? words : countWords(transcript);
    if (terms.length === 0 || totalWords === 0 || !transcript) {
      return { nodes: [transcript] as React.ReactNode[], jumps: [] as Jump[] };
    }
    const re = new RegExp(`\\b(${terms.map(escapeRe).join("|")})\\b`, "gi");
    const nodes: React.ReactNode[] = [];
    const jumps: Jump[] = [];
    let last = 0;
    let seen = 0;
    let n = 0;
    for (const m of transcript.matchAll(re)) {
      const before = transcript.slice(last, m.index);
      seen += countWords(before);
      const id = `${domId}-m${n}`;
      nodes.push(before);
      nodes.push(
        <mark id={id} key={id}>
          {m[0]}
        </mark>
      );
      if (jumps.length < MAX_JUMPS) {
        // Real timings when the source had them; otherwise position in the text is the only
        // clock there is.
        const exact = segments != null && segments.length > 0;
        const at = exact
          ? timeFromSegments(segments, seen)
          : durationSec
            ? (seen / totalWords) * durationSec
            : null;
        // Two terms a few words apart round to one timestamp; a repeated label is not a link.
        const prev = jumps[jumps.length - 1];
        if (!(prev && at !== null && prev.at !== null && fmtClock(prev.at) === fmtClock(at))) {
          jumps.push({ id, at, exact });
        }
      }
      seen += 1;
      last = (m.index ?? 0) + m[0].length;
      n++;
    }
    nodes.push(transcript.slice(last));
    return { nodes, jumps };
  }, [transcript, words, query, durationSec, segments, domId]);

  // The source's own matched passage leads the list when it gave one.
  const allJumps = useMemo(() => {
    // Exact first: a caption hit is the second the words were actually said. A proportional
    // estimate is only worth showing where no caption hit already covers that moment.
    const exact = (captionHits ?? []).map((h, i) => ({
      id: `${domId}-c${i}`,
      at: h.startSec,
      exact: true,
    }));
    if (typeof firstJumpSec === "number") {
      exact.unshift({ id: `${domId}-match`, at: firstJumpSec, exact: true });
    }
    const covered = new Set(exact.map((j) => fmtClock(j.at)));
    const rest = jumps.filter((j) => j.at === null || !covered.has(fmtClock(j.at)));
    return [...exact, ...rest].slice(0, MAX_JUMPS);
  }, [captionHits, firstJumpSec, jumps, domId]);

  return (
    <>
      <button
        type="button"
        className="chip tbtn"
        aria-expanded={open}
        title={preview}
        onClick={() => setOpen((v) => !v)}
      >
        transcript
      </button>
      {/* Rendered only when open, so a collapsed panel is absent from the printed page. */}
      {/*
        Jump links do not depend on a transcript body. A Filmot hit already carries the second
        the words were said, so a card with caption hits and no bought transcript still opens to
        a usable list of moments; the body area below fills in only if there is one.
      */}
      {open && (
        <div className="transcript">
          {allJumps.length > 0 && (
            <div className="tjumps">
              {allJumps.map((j, i) =>
                j.at === null ? (
                  <a
                    key={j.id}
                    href={`#${j.id}`}
                    onClick={(e) => {
                      e.preventDefault();
                      document.getElementById(j.id)?.scrollIntoView({ block: "center" });
                    }}
                  >
                    match {i + 1}
                  </a>
                ) : (
                  <a key={j.id} href={atSecond(url, j.at)} target="_blank" rel="noopener noreferrer">
                    {j.exact ? "" : "≈ "}
                    {fmtClock(j.at)}
                  </a>
                )
              )}
            </div>
          )}
          {allJumps.some((j) => j.at !== null && !j.exact) && (
            <p className="tnote">timestamps estimated from position; captions carry no timing</p>
          )}
          {body.status === "loading" && <p className="tnote">loading transcript…</p>}
          {body.status === "error" && allJumps.length === 0 && (
            <p className="tnote">transcript unavailable</p>
          )}
          {body.status === "done" && (
            <div className="tbody">
              {nodes}
              {truncated && <span className="tnote"> … transcript truncated</span>}
            </div>
          )}
        </div>
      )}
    </>
  );
}
