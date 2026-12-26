/**
 * Text from a capture, the corpus cloner's and the Archive worker's one extraction (PLAN, "Step 5c").
 *
 * - **HTML** is the default cloner's own: `docFromRecord` (status, type, charset, `htmlToText`,
 *   `MIN_WORDS`), vendored from clone.ts byte for byte, so a page reads the same whichever cloner
 *   fetched it.
 * - **PDF** is pdf.js (pdfjs-dist, Apache-2.0), a page at a time, under limits: never a record Common
 *   Crawl truncated (`WARC-Truncated`: its cross-reference table is gone), at most `pdfMaxBytes`, at
 *   most `pdfMaxPages` pages and `pdfMaxMs` of extraction. Under `MIN_WORDS` with pages present is "no
 *   text layer" (a scanned PDF): a reason, not a failure of ours.
 * - **Plain text**: the charset from the HTTP header, else a byte-order mark, else UTF-8 decoded
 *   strictly, else windows-1252.
 * Every document says which engine read it (`engine`).
 *
 * pdf.js runs in this process (no worker thread, no child process): the legacy build's fake worker.
 */
import { charsetOf, decodeAs, docFromRecord, htmlToText, countWords, MIN_WORDS, tsToIso, type PlanEntry, type WarcRecord } from "../vendor/extract.js";
import type { BatchDoc } from "../vendor/clone-parts.js";
import { redactUrl } from "../vendor/pageIdentity.js";
import { canHoldText } from "../vendor/facets.js";

export interface ExtractLimits {
  pdfMaxBytes: number;
  pdfMaxPages: number;
  pdfMaxMs: number;
  /** A replayed body of any type over this is not read (Common Crawl caps its own at 5 MiB; the Wayback Machine does not). */
  replayMaxBytes: number;
}
const MiB = 1024 * 1024;
/** In a Cloud Run instance: Common Crawl's own cap on a payload (5 MiB). */
export const CLOUD_LIMITS: ExtractLimits = { pdfMaxBytes: 5 * MiB, pdfMaxPages: 2_000, pdfMaxMs: 30_000, replayMaxBytes: 5 * MiB };
/**
 * On the mini, whose memory is the hard constraint: pdf.js parses the whole file in memory, and the
 * S5a sample peaked at 276 MB over 69 PDFs up to 5 MiB, so the mini reads none over 2 MiB.
 */
export const MINI_LIMITS: ExtractLimits = { pdfMaxBytes: 2 * MiB, pdfMaxPages: 2_000, pdfMaxMs: 30_000, replayMaxBytes: 5 * MiB };


export type Engine = "html" | "pdf" | "text";
/** Why a capture gave no document. `kind` groups them for a run's counts and the estimate's skips. */
export interface Skip {
  reason: string;
  kind: "not-text" | "truncated" | "too-large" | "no-text-layer" | "too-few-words" | "status" | "broken";
  /** A PDF's page count, when the reader got as far as counting them: what its OCR is given time for. */
  pages?: number;
}

const typeOf = (http: Record<string, string>) => (http["content-type"] ?? "").split(";")[0].trim().toLowerCase();

/**
 * The engine that reads a type, or null for a type the corpus does not keep. Which types are text is
 * the map's own `canHoldText` (facets.ts, vendored whole), so the map's "not text" and the cloner's
 * are one decision; test/clone.test.mjs holds them together. No type at all is read as HTML, as the
 * default cloner reads it.
 */
export { decodeAs };

export function engineOf(type: string): Engine | null {
  if (type === "") return "html";
  if (!canHoldText(type, "")) return null;
  if (type === "application/pdf") return "pdf";
  if (type.startsWith("text/") && !type.includes("html")) return "text";
  return "html";
}

let pdfjs: Promise<typeof import("pdfjs-dist/legacy/build/pdf.mjs")> | null = null;

/** A PDF's text, a page at a time, under the limits; or why not. */
export async function pdfText(body: Buffer, limits: ExtractLimits): Promise<{ title: string; text: string; pages: number } | Skip> {
  if (body.length > limits.pdfMaxBytes) return { kind: "too-large", reason: `a PDF of ${(body.length / MiB).toFixed(1)} MiB, over the ${(limits.pdfMaxBytes / MiB).toFixed(0)} MiB this worker reads` };
  pdfjs ??= import("pdfjs-dist/legacy/build/pdf.mjs");
  const lib = await pdfjs;
  const task = lib.getDocument({ data: new Uint8Array(body), disableFontFace: true, useSystemFonts: false, verbosity: 0 } as Parameters<typeof lib.getDocument>[0]);
  const t0 = Date.now();
  let timer: NodeJS.Timeout | null = null;
  try {
    const run = (async () => {
      const doc = await task.promise;
      if (doc.numPages > limits.pdfMaxPages) return { kind: "too-large" as const, reason: `a PDF of ${doc.numPages} pages, over ${limits.pdfMaxPages}`, pages: doc.numPages };
      const pages: string[] = [];
      for (let p = 1; p <= doc.numPages; p++) {
        if (Date.now() - t0 >= limits.pdfMaxMs) return { kind: "too-large" as const, reason: `a PDF that took over ${limits.pdfMaxMs / 1000} s to read`, pages: doc.numPages };
        const page = await doc.getPage(p);
        const tc = await page.getTextContent();
        pages.push(tc.items.map((it) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join(""));
        page.cleanup();
      }
      const info = ((await doc.getMetadata().catch(() => null))?.info ?? {}) as { Title?: unknown };
      const text = pages.join("\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
      const firstLine = text.split("\n").find((l) => l.trim().length > 3)?.trim().slice(0, 160) ?? "";
      const title = typeof info.Title === "string" && info.Title.trim() ? info.Title.trim() : firstLine;
      return { title, text, pages: doc.numPages };
    })();
    const out = await Promise.race([
      run,
      new Promise<Skip>((resolve) => {
        timer = setTimeout(() => resolve({ kind: "too-large", reason: `a PDF that took over ${limits.pdfMaxMs / 1000} s to read` }), limits.pdfMaxMs);
      }),
    ]);
    return out;
  } catch (e) {
    return { kind: "broken", reason: `the PDF could not be read: ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}` };
  } finally {
    if (timer) clearTimeout(timer);
    await task.destroy().catch(() => {});
  }
}

/** Plain text decoded: the header's charset, else a byte-order mark, else strict UTF-8, else windows-1252. */
export function plainText(http: Record<string, string>, body: Buffer): string {
  const label = /charset=["']?([\w-]+)/i.exec(http["content-type"] ?? "")?.[1];
  if (label) {
    try {
      return decodeAs(label, body);
    } catch {
      // an unknown label: on to the byte-order mark
    }
  }
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return decodeAs("utf-8", body.subarray(3));
  if (body[0] === 0xff && body[1] === 0xfe) return decodeAs("utf-16le", body.subarray(2));
  if (body[0] === 0xfe && body[1] === 0xff) return decodeAs("utf-16be", body.subarray(2));
  try {
    return decodeAs("utf-8", body, true);
  } catch {
    return decodeAs("windows-1252", body);
  }
}

/** Text and title of a body of any type the corpus keeps; or why not. HTML here only for the Wayback tier (Common Crawl's goes through `docFromRecord`). */
async function textOf(http: Record<string, string>, body: Buffer, limits: ExtractLimits): Promise<{ title: string; text: string; engine: Engine } | Skip> {
  const t = typeOf(http);
  const engine = engineOf(t);
  if (engine === "html") {
    const { title, text } = htmlToText(decodeAs(charsetOf(http, body), body));
    return { title, text, engine: "html" };
  }
  if (engine === "pdf") {
    const p = await pdfText(body, limits);
    if ("kind" in p) return p;
    if (countWords(p.text) < MIN_WORDS && p.pages > 0) return { kind: "no-text-layer", reason: `no text layer: a PDF of ${p.pages} pages with ${countWords(p.text)} words (a scanned PDF?)`, pages: p.pages };
    return { title: p.title, text: p.text, engine: "pdf" };
  }
  if (engine === "text") {
    const text = plainText(http, body).trim();
    return { title: text.split("\n").find((l) => l.trim())?.trim().slice(0, 160) ?? "", text, engine: "text" };
  }
  return { kind: "not-text", reason: `not text: ${t.slice(0, 60)}` };
}

/**
 * A document from a Common Crawl record. HTML is exactly the default cloner's (`docFromRecord`); a
 * PDF or a plain text has the same fields, read by its own engine.
 */
export async function docFromCcRecord(e: PlanEntry, rec: WarcRecord, limits: ExtractLimits = CLOUD_LIMITS): Promise<{ doc: BatchDoc } | Skip> {
  if (rec.warc["warc-truncated"]) return { kind: "truncated", reason: `truncated by Common Crawl (${rec.warc["warc-truncated"]}) at its 5 MiB cap` };
  if (rec.status !== 200) return { kind: "status", reason: `HTTP ${rec.status} in the record` };
  if (engineOf(typeOf(rec.http)) === "html") {
    const d = docFromRecord(e, rec);
    if ("reason" in d) return { kind: /words of text$/.test(d.reason) ? "too-few-words" : "not-text", reason: d.reason };
    return { doc: { ...d.doc, engine: "html" } };
  }
  const got = await textOf(rec.http, rec.body, limits);
  if ("kind" in got) return got;
  const words = countWords(got.text);
  if (words < MIN_WORDS) return { kind: "too-few-words", reason: `${words} words of text` };
  return { doc: { url: e.url, ...(e.capturedUrl ? { capturedUrl: e.capturedUrl } : {}), title: got.title, text: got.text, capturedAt: tsToIso(e.ts), crawl: e.crawl, words, engine: got.engine } };
}

/**
 * A document from a Wayback replay's answer (the Archive worker): as the default cloner's
 * `fetchWaybackPage` builds one (source "wayback", the captured URL redacted, the memento's time), its
 * text by type.
 */
export async function docFromReplay(
  e: { url: string; ts: string; original: string },
  answer: { status: number; headers: Record<string, string>; body: Buffer; mementoAt?: string | null },
  limits: ExtractLimits
): Promise<{ doc: BatchDoc } | Skip> {
  if (answer.status !== 200) return { kind: "status", reason: `wayback HTTP ${answer.status}` };
  if (answer.body.length > limits.replayMaxBytes) return { kind: "too-large", reason: `wayback a body of ${(answer.body.length / MiB).toFixed(1)} MiB, over the ${(limits.replayMaxBytes / MiB).toFixed(0)} MiB this worker reads` };
  const got = await textOf(answer.headers, answer.body, limits);
  if ("kind" in got) return { ...got, reason: `wayback ${got.reason}` };
  const words = countWords(got.text);
  if (words < MIN_WORDS) return { kind: "too-few-words", reason: `wayback ${words} words of text` };
  return {
    doc: {
      source: "wayback", url: e.url, capturedUrl: redactUrl(e.original), title: got.title, text: got.text,
      capturedAt: answer.mementoAt ?? tsToIso(e.ts), crawl: "", words, engine: got.engine,
    },
  };
}
