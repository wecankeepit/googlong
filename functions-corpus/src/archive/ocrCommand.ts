/**
 * The node's OCR command (contract `proposals/home-fetch.md` §9.4): `"$ONEBROWSER_OCR" <pdf> --max-pages N`
 * prints `{engine, pageCount, pagesRead, truncated, pages: [{page, text}]}` and exits 0; exit 1 with
 * `{error, message}`; exit 3 when the platform cannot run it. On the mini it is Apple Vision (the
 * owner's "OCR at home"); a node without it has no `ONEBROWSER_OCR`, and the gate gives it no job that
 * needs OCR (jobs.ts `needs`).
 *
 * The PDF goes to a file in the worker's own scratch (TMPDIR, under its home) and is deleted after. The
 * command runs outside this process, so a scan's pages never touch the worker's 128 MB heap.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const OCR_MAX_PAGES = 200;
/** The time a call is given besides its pages: the first one on a machine builds the tool (about 10 s, §9.4). */
export const OCR_START_MS = 30_000;
/** A page's time where the node says nothing (§9.4a). */
export const OCR_PAGE_MS = 1_500;

/** The node's own time a page (contract §9.4a): `ONEBROWSER_OCR_PAGE_SECONDS`, positive and at most 30; anything else is the default. */
export function ocrPageMs(env: Record<string, string | undefined>): number {
  const s = Number((env.ONEBROWSER_OCR_PAGE_SECONDS ?? "").trim() || NaN);
  return s > 0 && s <= 30 ? s * 1000 : OCR_PAGE_MS;
}

/** How long one call may run: its pages at the node's time a page. Pages nobody could count are taken as the most the command reads. */
export const ocrCallMs = (pages: number | undefined, pageMs: number): number =>
  OCR_START_MS + Math.min(pages && pages > 0 ? pages : OCR_MAX_PAGES, OCR_MAX_PAGES) * pageMs;

export type OcrRead = { engine: string; pages: string[]; pageCount: number; truncated: boolean } | { error: string; unsupported?: true };

/** An OCR program's name for itself as a document records it: short and plain, or null when it gave none. */
export function ocrName(v: unknown): string | null {
  const s = typeof v === "string" ? v.replace(/[^A-Za-z0-9._+-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) : "";
  return s && s !== "ocr" ? s : null;
}

/** The command's printed answer, by its exit code. */
export function ocrReadOf(code: number | null, stdout: string): OcrRead {
  let j: { engine?: unknown; pages?: unknown; pageCount?: unknown; truncated?: unknown; error?: unknown; message?: unknown } = {};
  try {
    j = JSON.parse(stdout.trim() || "{}");
  } catch {
    return { error: `the OCR command's answer was not JSON (exit ${code})` };
  }
  if (code === 3) return { error: "the OCR command cannot run on this machine", unsupported: true };
  if (code !== 0) return { error: `OCR ${typeof j.error === "string" ? j.error : `exit ${code}`}${typeof j.message === "string" ? `: ${j.message.slice(0, 80)}` : ""}` };
  if (!Array.isArray(j.pages)) return { error: "the OCR command gave no pages" };
  const pages = (j.pages as { page?: unknown; text?: unknown }[])
    .slice()
    .sort((a, b) => Number(a.page) - Number(b.page))
    .map((p) => (typeof p.text === "string" ? p.text : ""));
  return { engine: ocrName(j.engine) ?? "ocr", pages, pageCount: typeof j.pageCount === "number" ? j.pageCount : pages.length, truncated: j.truncated === true };
}

/** Run the command on a PDF's bytes; still running after `timeoutMs`, it is ended and the read is an error. */
export async function runOcrCommand(cmd: string, pdf: Buffer, timeoutMs: number, maxPages = OCR_MAX_PAGES): Promise<OcrRead> {
  const path = join(tmpdir(), `ocr-${randomUUID()}.pdf`);
  await writeFile(path, pdf);
  try {
    return await new Promise<OcrRead>((resolve) => {
      execFile(cmd, [path, "--max-pages", String(maxPages)], { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (err, stdout) => {
        const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : null) : 0;
        if (err && (err as { killed?: boolean }).killed) return resolve({ error: `the OCR command was still running after ${Math.round(timeoutMs / 1000)} s` });
        if (err && code === null) return resolve({ error: `the OCR command failed: ${err.message.slice(0, 100)}` });
        resolve(ocrReadOf(code, stdout));
      });
    });
  } finally {
    await rm(path, { force: true });
  }
}
