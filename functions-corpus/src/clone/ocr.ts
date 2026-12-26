/**
 * Common Crawl's scanned PDFs read in AWS (PLAN, "OCR of Common Crawl's scans in AWS"). The Lambda
 * `googlong-cc-ocr` (aws/cc-ocr/) reads one record in-region, tries poppler's pdftotext, then Tesseract,
 * and answers text only. The cloner sends it the PDFs its own reader gave up on: no text layer, or a
 * PDF pdf.js could not open. It is called with the reader's credentials (the invoker role may call
 * both functions) and only when `CC_READER_ROLE` is set; `CC_OCR=off` turns it off.
 *
 * Not in the mini's build (`scripts/build-version.mjs` hashes src/archive, src/vendor and
 * clone/extract.ts only).
 */
import { ocrName } from "../archive/ocrCommand.js";
import type { BatchDoc } from "../vendor/clone-parts.js";
import { countWords, MIN_WORDS, tsToIso, type PlanEntry } from "../vendor/extract.js";
import { invokeLambda, postLong, type AwsCreds } from "./ccAws.js";
import type { Skip } from "./extract.js";
import type { CcItem } from "./plan.js";

export const CC_OCR = { fn: "googlong-cc-ocr" } as const;
/**
 * OCR calls in flight at once, a run. The account runs at most ten Lambda executions at a time,
 * shared with the reader; the OCR stage holds the Common Crawl lease, so no run reads while another
 * OCRs, and a run reads one record at a time. Six leaves four for anything else (three until 2026-12-24).
 */
export const OCR_CONCURRENCY = 6;
/** Passes over the PDFs Lambda would not take (throttled, or the record not read); then they stay failed. */
export const OCR_MAX_PASSES = 3;
/** The function's own limit is 900 s; the wait allows for a cold start. */
export const OCR_TIMEOUT_MS = 960_000;

/** A PDF waiting for OCR: the plan's item, the entry its record gave, and the reason it failed (counted under it until read). */
export interface OcrItem {
  item: CcItem;
  entry: PlanEntry;
  reason: string;
}

export type OcrAnswer =
  | { text: string; engine: "ocr" | "pdf"; pages: number; ocrPages: number; partial: boolean; /** The OCR software's name, when it read the pages. */ ocr?: string }
  | { failed: string }
  | { refused: string };

export function ocrOn(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CC_OCR ?? "").trim().toLowerCase() !== "off";
}

/**
 * Whether the cloner's reader gave up on a PDF that the OCR function may still read: a scan, one pdf.js could
 * not open, or one over the reader's own limits of size, pages or time (a collection does not cut a body at
 * 5 MiB as Common Crawl does; the function reads a record of 64 MB, and its text layer before any OCR).
 */
export function wantsOcr(s: Skip): boolean {
  return (s.kind === "too-large" && s.reason.startsWith("a PDF ")) || s.kind === "no-text-layer" || (s.kind === "broken" && s.reason.startsWith("the PDF could not be read"));
}

/** The function's answer, as the run counts it. */
export function ocrAnswerOf(r: { answer: unknown } | { error: string; throttled: boolean }): OcrAnswer {
  if ("error" in r) return { refused: r.throttled ? "the OCR function: throttled (the account's executions are in use)" : `the OCR function: ${r.error.slice(0, 100)}` };
  const a = r.answer as { status?: number; error?: string; text?: string; engine?: string; pages?: number; ocrPages?: number; partial?: boolean };
  // The record could not be read from Common Crawl's bucket: asked again in the next pass.
  if (a.status === 502) return { refused: `the OCR function: ${(a.error ?? "the record could not be read").slice(0, 100)}` };
  if (a.status !== 200 || typeof a.text !== "string") return { failed: `OCR: ${(a.error ?? `status ${a.status}`).slice(0, 100)}` };
  const words = countWords(a.text);
  if (words < MIN_WORDS) return { failed: `OCR: ${words} words of text` };
  const name = a.engine === "pdftotext" ? null : ocrName(a.engine);
  return { text: a.text, engine: a.engine === "pdftotext" ? "pdf" : "ocr", pages: a.pages ?? 0, ocrPages: a.ocrPages ?? 0, partial: !!a.partial, ...(name ? { ocr: name } : {}) };
}

/** One PDF through the function. */
export async function ocrViaAws(q: OcrItem, creds: AwsCreds): Promise<OcrAnswer> {
  try {
    return ocrAnswerOf(await invokeLambda(CC_OCR.fn, { file: q.item.file, offset: q.item.offset, length: q.item.length }, creds, OCR_TIMEOUT_MS, postLong));
  } catch (e) {
    const m = e instanceof Error ? (e.name === "TimeoutError" ? "no answer in 16 minutes" : e.message) : String(e);
    return { refused: `the OCR function: ${m.slice(0, 100)}` };
  }
}

/**
 * The document of an OCR'd PDF: as `docFromCcRecord` makes a PDF's (its URL and time from the record),
 * titled by its first line, `engine` "ocr" (or "pdf" when poppler found a text layer pdf.js could not read).
 * Pages are separated by form feeds in the function's text; here by blank lines.
 */
export function docFromOcr(q: OcrItem, a: Extract<OcrAnswer, { text: string }>): BatchDoc {
  const text = a.text.replace(/\f/g, "\n\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const title = text.split("\n").find((l) => l.trim().length > 3)?.trim().slice(0, 160) ?? "";
  const e = q.entry;
  return { url: e.url, ...(e.capturedUrl ? { capturedUrl: e.capturedUrl } : {}), title, text, capturedAt: tsToIso(e.ts), crawl: e.crawl, words: countWords(text), engine: a.engine, ...(a.ocr ? { ocr: a.ocr } : {}) };
}
