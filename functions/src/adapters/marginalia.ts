import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

interface MarginaliaResult {
  url?: string;
  title?: string;
  description?: string;
  quality?: number;
  format?: string;
}

/** Marginalia indexes the small, non-commercial web; no page text, no cost. */
export async function marginaliaSearch(
  query: string,
  n: number,
  apiKey: string,
  page = 1
): Promise<SourceResult[]> {
  const url =
    `https://api2.marginalia-search.com/search?query=${encodeURIComponent(query)}` +
    `&count=${n}&dc=2${page > 1 ? `&page=${page}` : ""}`;
  const res = await fetch(url, {
    headers: { "API-Key": apiKey },
    signal: AbortSignal.timeout(8_000),
  });
  if (res.status === 429 && apiKey === "public") throw new Error("Marginalia's free key is shared by everybody and used up at the moment; a key of your own has room");
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Marginalia ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("marginalia", seen, data);
  const raw = (data as { results?: unknown })?.results;
  const items: MarginaliaResult[] = Array.isArray(raw) ? (raw as MarginaliaResult[]) : [];
  return items
    .filter((r) => typeof r?.url === "string" && r.url)
    .map((r): SourceResult => ({
      url: r.url as string,
      title: (r.title ?? "").trim() || (r.url as string),
      snippet: (r.description ?? "").trim(),
      publishedDate: null,
      author: null,
      text: null,
      source: "marginalia",
      quality: typeof r.quality === "number" ? r.quality : undefined,
      format: typeof r.format === "string" ? r.format : undefined,
    }));
}

/** cse mode with a small window: one `site:` query per corpus domain, in parallel. */
export async function marginaliaSiteSearch(
  query: string,
  domains: string[],
  n: number,
  apiKey: string,
  page = 1
): Promise<{ results: SourceResult[]; calls: number }> {
  const per = await Promise.all(
    domains.map(async (d) => {
      try {
        return await marginaliaSearch(`site:${d} ${query}`, n, apiKey, page);
      } catch (e) {
        console.warn("marginalia site query failed", d, e instanceof Error ? e.message : e);
        return [] as SourceResult[];
      }
    })
  );
  return { results: per.flat(), calls: domains.length };
}
