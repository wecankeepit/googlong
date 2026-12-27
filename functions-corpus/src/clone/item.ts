import { countWords, MIN_WORDS } from "../vendor/extract.js";
import type { BatchDoc } from "../vendor/clone-parts.js";
import type { ItemText } from "./plan.js";

export const ITEM_UA = "googlong-corpus/1 (+https://your-project-id.web.app)";
/** At least this long between two requests to archive.org from one run's step. */
export const ITEM_GAP_MS = 1_000;
/** One file's answer, at most. */
export const ITEM_TIMEOUT_MS = 60_000;
/** A text file larger than this is not read (an item's text of a whole book is about 1 MB). */
export const ITEM_MAX_BYTES = 20 * 1024 * 1024;

export type ItemAnswer = { text: string } | { refused: string } | { failed: string };

/** The file's address in its item: each path segment encoded, the item's identifier as it is. */
export const itemFileUrl = (item: string, file: string) => `https://archive.org/download/${encodeURIComponent(item)}/${file.split("/").map(encodeURIComponent).join("/")}`;

type Get = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "follow" }) => Promise<{ status: number; headers: { get(k: string): string | null }; arrayBuffer(): Promise<ArrayBuffer> }>;

/** Read one item's text file. `get` is `fetch` in the cloud and a fake in tests. */
export async function fetchItemText(x: Pick<ItemText, "item" | "text">, get: Get = fetch as unknown as Get): Promise<ItemAnswer> {
  const url = itemFileUrl(x.item, x.text);
  let res;
  try {
    res = await get(url, { headers: { "User-Agent": ITEM_UA }, signal: AbortSignal.timeout(ITEM_TIMEOUT_MS), redirect: "follow" });
  } catch (e) {
    const m = e instanceof Error ? (e.name === "TimeoutError" ? `no answer in ${ITEM_TIMEOUT_MS / 1000} s` : e.message) : String(e);
    return { refused: `archive.org: ${m.slice(0, 100)}` };
  }
  if (res.status === 429 || res.status >= 500) return { refused: `archive.org: status ${res.status}` };
  if (res.status === 401 || res.status === 403) return { failed: `archive.org: status ${res.status} (the item's file is not openly downloadable)` };
  if (res.status !== 200) return { failed: `archive.org: status ${res.status}` };
  const n = Number(res.headers.get("content-length") ?? "0");
  if (n > ITEM_MAX_BYTES) return { failed: `the item's text file is over ${ITEM_MAX_BYTES / 1024 / 1024} MiB` };
  let b: Buffer;
  try {
    b = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    // Broke off part-way, or past the time limit: asked again in a later pass.
    return { refused: `archive.org: the answer broke off (${(e instanceof Error ? e.message : String(e)).slice(0, 60)})` };
  }
  if (b.length > ITEM_MAX_BYTES) return { failed: `the item's text file is over ${ITEM_MAX_BYTES / 1024 / 1024} MiB` };
  return { text: b.toString("utf8") };
}

/**
 * The document of an item's text file, or why it is not one. As an OCR'd PDF's (ocr.ts `docFromOcr`):
 * pages (form feeds) become blank lines, titled by its first line; under `MIN_WORDS` it is not kept.
 * `capturedUrl` is the item's file the text is of; `capturedAt` when the item was published.
 */
export function docFromItem(x: ItemText, raw: string): { doc: BatchDoc } | { failed: string } {
  const text = raw.replace(/\r\n?/g, "\n").replace(/\f/g, "\n\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  const words = countWords(text);
  if (words < MIN_WORDS) return { failed: `${words} words of text` };
  const title = text.split("\n").find((l) => l.trim().length > 3)?.trim().slice(0, 160) ?? "";
  return {
    doc: {
      source: "item", url: x.url, capturedUrl: itemFileUrl(x.item, x.file), title, text, capturedAt: x.at, crawl: "", words,
      engine: /_djvu\.txt$/i.test(x.text) ? "ocr" : "text",
    },
  };
}
