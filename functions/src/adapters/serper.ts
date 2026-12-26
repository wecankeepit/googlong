import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

interface SerperOrganic {
  title?: string;
  link?: string;
  snippet?: string;
  date?: string;
  position?: number;
}

/** Google results via Serper. No page text, so these need a separate measure pass. */
export async function serperSearch(
  query: string,
  n: number,
  apiKey: string,
  page = 1
): Promise<SourceResult[]> {
  const body: Record<string, unknown> = { q: query, num: n, gl: "us", hl: "en" };
  if (page > 1) body.page = page;
  const res = await fetch("https://google.serper.dev/search", {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Serper ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("google", seen, data);
  const organic = (data as { organic?: unknown })?.organic;
  const items: SerperOrganic[] = Array.isArray(organic) ? (organic as SerperOrganic[]) : [];
  return items
    .filter((r) => typeof r?.link === "string" && r.link)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((r): SourceResult => ({
      url: r.link as string,
      title: (r.title ?? "").trim() || (r.link as string),
      snippet: (r.snippet ?? "").trim(),
      publishedDate: r.date ?? null,
      author: null,
      text: null,
      source: "google",
    }));
}

/**
 * cse mode with a small window: ask Google directly for the corpus domains, in batches,
 * since a `site:` disjunction is far more likely to surface a match than filtering a
 * generic result page afterwards.
 */
export async function serperSiteSearch(
  query: string,
  domains: string[],
  batchSize: number,
  n: number,
  apiKey: string,
  page = 1,
  /**
   * Prefix the terms with `allintext:`, which asks Google for pages whose *body* carries every
   * term rather than pages it merely considers relevant. Combining it with `site:` is not
   * documented as reliable, so it is a measured option rather than an assumption.
   */
  allintext = false
): Promise<{ results: SourceResult[]; calls: number }> {
  const batches: string[][] = [];
  for (let i = 0; i < domains.length; i += batchSize) batches.push(domains.slice(i, i + batchSize));
  const per = await Promise.all(
    batches.map(async (batch) => {
      const terms = allintext ? `allintext:${query}` : query;
      const q = `${terms} (${batch.map((d) => `site:${d}`).join(" OR ")})`;
      try {
        return await serperSearch(q, n, apiKey, page);
      } catch (e) {
        console.warn("serper site batch failed", e instanceof Error ? e.message : e);
        return [] as SourceResult[];
      }
    })
  );
  return { results: per.flat(), calls: batches.length };
}

/**
 * Google Images and Google News via Serper, for node2bio's biography cast. Parsers written against
 * bodies captured 2026-09-28 for a public figure (`test/fixtures/serper-images.json`,
 * `serper-news.json`); nothing here is wired into a search yet.
 *
 * One credit per call, the same key and the same call shape as `/search`. The request asks
 * `gl=us, hl=en`, like the web search above, and that choice is what makes the news date
 * readable at all: see `newsDay`.
 */

export interface SerperImage {
  title: string;
  /** The image file itself. */
  imageUrl: string;
  /** The page the image sits on: the thing a biography follows, not the picture. */
  link: string;
  /** Serper's name for the site ("Britannica") and its host ("www.britannica.com"). */
  source: string;
  domain: string;
  width: number | null;
  height: number | null;
  position: number | null;
  /** Licence metadata, present on a minority of rows (one of ten in the capture). */
  creator?: string;
  credit?: string;
}

export interface SerperNews {
  title: string;
  link: string;
  snippet: string;
  source: string;
  /** An ISO day, only when the payload wrote an absolute date. */
  publishedDate: string | null;
  /** The date as Serper wrote it, always kept: "20 hours ago" is all most rows carry. */
  dateText: string;
  position: number | null;
}

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const text = (x: unknown): string => (typeof x === "string" ? x.trim() : "");

export function parseImages(body: unknown): SerperImage[] {
  const raw = (body as { images?: unknown })?.images;
  const items = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
  return items
    .filter((r) => text(r?.link) && text(r?.imageUrl))
    .map((r) => ({
      title: text(r.title),
      imageUrl: text(r.imageUrl),
      link: text(r.link),
      source: text(r.source),
      domain: text(r.domain),
      width: num(r.imageWidth),
      height: num(r.imageHeight),
      position: num(r.position),
      ...(text(r.creator) ? { creator: text(r.creator) } : {}),
      ...(text(r.credit) ? { credit: text(r.credit) } : {}),
    }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

/**
 * English month names, because the request asks `hl=en` and Serper writes absolute news dates in
 * the interface language ("Sep 7, 2026"). **This is a list, and a list is where bias hides**: a
 * request in another language would write its months in that language and every date would fall
 * through to `dateText`. That failure is visible — `publishedDate` null, the text kept — rather
 * than a wrong date, which is the side to err on.
 */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * The ISO day a news `date` names, or null when it names none.
 *
 * Every row of the 2026-09-28 capture was **relative** — "20 hours ago", "2 weeks ago", "3 months
 * ago" — and a relative date is not converted: "1 month ago" read on the 28th could be any day of
 * a thirty-day window, and turning it into one day would state a precision the payload never had.
 * Only an ISO day or an English "Mon D, YYYY" is read.
 */
export function newsDay(raw: string): string | null {
  const s = raw.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const md = /^([A-Za-z]{3,9})\.? (\d{1,2}), (\d{4})$/.exec(s);
  if (!md) return null;
  const m = MONTHS.indexOf(md[1].slice(0, 3).toLowerCase());
  const d = Number(md[2]);
  if (m < 0 || d < 1 || d > 31) return null;
  return `${md[3]}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

export function parseNews(body: unknown): SerperNews[] {
  const raw = (body as { news?: unknown })?.news;
  const items = Array.isArray(raw) ? (raw as Record<string, unknown>[]) : [];
  return items
    .filter((r) => text(r?.link))
    .map((r) => {
      const dateText = text(r.date);
      return {
        title: text(r.title) || text(r.link),
        link: text(r.link),
        snippet: text(r.snippet),
        source: text(r.source),
        publishedDate: dateText ? newsDay(dateText) : null,
        dateText,
        position: num(r.position),
      };
    })
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
}

async function serperPost(path: "images" | "news", query: string, n: number, apiKey: string): Promise<unknown> {
  const res = await fetch(`https://google.serper.dev/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify({ q: query, num: n, gl: "us", hl: "en" }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Serper ${path} ${res.status}: ${detail.slice(0, 200)}`);
  }
  return await res.json();
}

/** Google Images via Serper. One credit. */
export async function serperImages(query: string, n: number, apiKey: string): Promise<SerperImage[]> {
  return parseImages(await serperPost("images", query, n, apiKey));
}

/** Google News via Serper. One credit. */
export async function serperNews(query: string, n: number, apiKey: string): Promise<SerperNews[]> {
  return parseNews(await serperPost("news", query, n, apiKey));
}
