import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

interface SerperScholar {
  title?: string;
  link?: string;
  snippet?: string;
  publicationInfo?: string;
  year?: number;
  citedBy?: number;
  pdfUrl?: string;
  id?: string;
  position?: number;
}

const HOSTLIKE = /^[a-z0-9][a-z0-9.-]*\.[a-z]{2,}$/i;

/**
 * Scholar packs authorship, venue, year and host into one string:
 * "C Watson - Critical inquiry, 2012 - journals.uchicago.edu". The trailing segment is a host
 * only when it looks like one — plenty of entries carry no host, and treating a journal name
 * as a domain would put "Critical inquiry" in the meta line where the publisher belongs.
 */
export function parsePublicationInfo(info: string | undefined): {
  authors: string | null;
  venue: string | null;
  year: number | null;
  host: string | null;
} {
  const parts = (info ?? "")
    .split(" - ")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return { authors: null, venue: null, year: null, host: null };

  const authors = parts[0] || null;
  const rest = parts.slice(1);
  const host = rest.length > 0 && HOSTLIKE.test(rest[rest.length - 1]) ? rest.pop()! : null;
  // Only the first remaining segment names the venue; anything after it is a publisher or
  // repository ("Language sciences, 2001 - Elsevier").
  const segment = (rest[0] ?? "").trim();

  let venue: string | null = segment || null;
  let year: number | null = null;
  // The year trails the venue, with or without a comma, and is sometimes the whole segment —
  // "Critical inquiry, 2012", "Style 2019", or a bare "1985" where Scholar knows no venue.
  const m = /(?:,\s*)?\b(\d{4})\s*$/.exec(segment);
  if (m) {
    year = Number(m[1]);
    venue = segment.slice(0, m.index).replace(/[,\s]+$/, "").trim() || null;
  }
  return { authors, venue, year, host };
}

/** Google Scholar via Serper. One credit per call, like /search and /videos. */
export async function scholarSearch(
  query: string,
  apiKey: string,
  page = 1
): Promise<SourceResult[]> {
  const body: Record<string, unknown> = { q: query };
  if (page > 1) body.page = page;
  const res = await fetch("https://google.serper.dev/scholar", {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify(body),
    // Scholar is the slowest Serper endpoint and one slow call must not cost the whole source;
    // the function has 60 s and every adapter runs in parallel, so a wider ceiling is free.
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Serper scholar ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("scholar", seen, data);
  const raw = (data as { organic?: unknown })?.organic;
  const items: SerperScholar[] = Array.isArray(raw) ? (raw as SerperScholar[]) : [];

  return items
    .filter((r) => typeof r?.link === "string" && r.link)
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map((r): SourceResult => {
      const info = parsePublicationInfo(r.publicationInfo);
      // The year printed in the citation line is what a reader sees on Scholar; `year` is a
      // fallback for the entries that carry no publication line at all.
      const year = info.year ?? (typeof r.year === "number" ? r.year : null);
      return {
        url: r.link as string,
        title: (r.title ?? "").trim() || (r.link as string),
        snippet: (r.snippet ?? "").trim(),
        // Scholar gives a year, not a date; the client renders `year` for papers.
        publishedDate: year ? String(year) : null,
        author: info.authors,
        text: null,
        source: "scholar",
        kind: "paper",
        pdfUrl: r.pdfUrl || undefined,
        venue: info.venue ?? undefined,
        year: year ?? undefined,
        citedBy: typeof r.citedBy === "number" ? r.citedBy : undefined,
        scholarId: r.id || undefined,
      };
    });
}
