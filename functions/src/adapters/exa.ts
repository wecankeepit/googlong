import { HttpsError } from "firebase-functions/v2/https";
import { logShapeOnce, type ExaMode, type SearchOpts, type SourceResult } from "./types.js";

const seen = { done: false };

/**
 * Exa cuts the text it returns at a fixed ceiling. Gutenberg's Ulysses came back as 175,817
 * words against the novel's ~265,000, and the character counts logged below cluster at this
 * value. A page at or just under the ceiling was cut, so its count is a floor, not a total.
 */
export const EXA_TEXT_CAP_CHARS = 1_000_000;
/** Extraction trims whitespace differently per page, so the ceiling is a band, not a number. */
const EXA_CAP_TOLERANCE = 0.01;

export function isExaTruncated(text: string): boolean {
  return text.length >= EXA_TEXT_CAP_CHARS * (1 - EXA_CAP_TOLERANCE);
}

export interface ExaResult {
  title?: string | null;
  url: string;
  publishedDate?: string | null;
  author?: string | null;
  text?: string | null;
}

export interface ExaResponse {
  results?: ExaResult[];
  /**
   * The whole envelope, not just the total. `costDollars.search` carries ONE key naming the
   * retrieval Exa actually billed — `{"keyword": 0.007}` or `{"neural": 0.007}` — and it is the
   * only place the mode is observable. `resolvedSearchType` still ships but is an empty string
   * on every call, so it cannot be used for this however much it sounds like it should be.
   */
  costDollars?: { total?: number; search?: Record<string, number> };
  resolvedSearchType?: string;
  requestId?: string;
  searchTime?: number;
}

/**
 * The retrieval Exa says it performed, or null when it did not say.
 *
 * Measured 2026-09-11 against the live API: sending `keyword` bills `search.keyword`, `neural`
 * bills `search.neural`, and **both `auto` and an omitted type bill `search.neural`**. So the
 * mode we ask for is honoured, and the router we were using resolved to neural — which is what
 * every one of the 356 cached searches was actually doing.
 *
 * Read from the cost breakdown rather than from `resolvedSearchType` because that field, despite
 * its name, comes back empty. This is a vendor detail that could change, so it returns null
 * rather than guessing, and the caller says "unverified" instead of asserting something false.
 */
export function resolvedMode(data: ExaResponse): string | null {
  const named = (data.resolvedSearchType ?? "").trim();
  if (named) return named;
  const keys = Object.keys(data.costDollars?.search ?? {});
  return keys.length === 1 ? keys[0] : null;
}

export async function exaPost(
  path: string,
  body: unknown,
  apiKey: string,
  timeoutMs = 20_000
): Promise<ExaResponse> {
  const res = await fetch(`https://api.exa.ai/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new HttpsError("unavailable", `Exa ${res.status}: ${detail.slice(0, 300)}`);
  }
  return (await res.json()) as ExaResponse;
}

/** Exa is the only source that returns page text with the result list. */
/**
 * The mode to ask Exa for, from whatever arrived. Anything that is not an explicitly named
 * retrieval mode — absent, "auto", "fast", a value from a client two deploys old — becomes
 * keyword, because the one thing that must not happen is falling back to the vendor's router.
 */
export function exaMode(raw: unknown): ExaMode {
  return raw === "neural" ? "neural" : "keyword";
}

export async function exaSearch(
  query: string,
  n: number,
  opts: SearchOpts,
  apiKey: string
): Promise<{ results: SourceResult[]; costDollars: number; resolved: string | null }> {
  const body: Record<string, unknown> = {
    query,
    numResults: n,
    // Always explicit, and never a routing mode. Omitting `type` means Exa's own default, which
    // is its router; `auto` and `fast` are the same thing by another name. This coercion is the
    // second line rather than the first — the request is already normalised — because the thing
    // being prevented is silent reintroduction, and a second check costs nothing.
    type: exaMode(opts.type),
    contents: { text: true },
  };
  if (opts.category) body.category = opts.category;
  if (opts.startPublishedDate) body.startPublishedDate = opts.startPublishedDate;
  if (opts.includeDomains?.length) body.includeDomains = opts.includeDomains;

  const data = await exaPost("search", body, apiKey);
  logShapeOnce("exa", seen, data);
  const results = (data.results ?? []).map((r): SourceResult => {
    const text = (r.text ?? "").trim();
    return {
      url: r.url,
      title: r.title?.trim() || r.url,
      snippet: "",
      publishedDate: r.publishedDate ?? null,
      author: r.author ?? null,
      text: text || null,
      source: "exa",
      ...(isExaTruncated(text) ? { truncated: true } : {}),
    };
  });
  // Keeps EXA_TEXT_CAP_CHARS honest: if Exa moves the ceiling, these logs say so.
  const maxChars = results.reduce((m, r) => Math.max(m, r.text?.length ?? 0), 0);
  console.log(`[exa] max text chars ${maxChars} across ${results.length} results`);
  return { results, costDollars: data.costDollars?.total ?? 0, resolved: resolvedMode(data) };
}
