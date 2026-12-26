import { canonicalVideoUrl } from "./video.js";
import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

const HOST = "filmot-tube-metadata-archive.p.rapidapi.com";
/** hitFormat 1 returns each hit with its surrounding lines, which carry their own timings. */
const HIT_FORMAT_LINES = 1;
/** More jump links than this stop being navigation. */
const MAX_HITS = 12;

export interface FilmotQuota {
  requestsRemaining: number | null;
  requestsResetSeconds: number | null;
  subtitleSearchesRemaining: number | null;
  subtitleSearchesResetSeconds: number | null;
  /** Reported in hundreds of rows; multiplied out here. */
  resultRowsRemaining: number | null;
  observedAt: number;
}

/**
 * Never spend the last of a shared quota. Below this the source steps aside and says so rather
 * than taking the reserve the other project may need.
 */
export const QUOTA_RESERVE = 150;

export function hasQuota(q: FilmotQuota | null): boolean {
  if (!q) return true; // Nothing observed yet: one call is how the ledger gets read.
  const requests = q.requestsRemaining;
  const searches = q.subtitleSearchesRemaining;
  return (requests === null || requests >= QUOTA_RESERVE) && (searches === null || searches >= QUOTA_RESERVE);
}

export function readQuota(headers: Headers): FilmotQuota {
  const n = (name: string): number | null => {
    const raw = headers.get(name);
    if (raw === null) return null;
    const v = Number(raw);
    return Number.isFinite(v) ? v : null;
  };
  const hundreds = n("x-ratelimit-exported_row_hundreds-remaining");
  return {
    requestsRemaining: n("x-ratelimit-requests-remaining"),
    requestsResetSeconds: n("x-ratelimit-requests-reset"),
    subtitleSearchesRemaining: n("x-ratelimit-subtitle-searches-remaining"),
    subtitleSearchesResetSeconds: n("x-ratelimit-subtitle-searches-reset"),
    resultRowsRemaining: hundreds === null ? null : hundreds * 100,
    observedAt: Date.now(),
  };
}

interface FilmotLine {
  start?: number;
  dur?: number;
  text?: string;
}

interface FilmotHit {
  start?: number;
  token?: string;
  lines?: FilmotLine[];
}

interface FilmotVideo {
  id?: string;
  title?: string;
  duration?: number;
  uploaddate?: string;
  viewcount?: number;
  channelname?: string;
  channelid?: string;
  lang?: string;
  hits?: FilmotHit[];
}

/** "2019-07-29 00:00:00" and "20190729" both appear; the client wants an ISO date or nothing. */
function isoDate(raw: string | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const ymd = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(s);
  return ymd ? `${ymd[1]}-${ymd[2]}-${ymd[3]}` : null;
}

function hitText(hit: FilmotHit): string {
  const lines = (hit.lines ?? []).map((l) => (l.text ?? "").trim()).filter(Boolean);
  return lines.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Filmot searches the caption text of YouTube videos — what was *said*, which nothing else
 * here reaches. Each hit carries the second it was said at, so the transcript panel's jump
 * links for these are exact rather than proportional.
 */
export async function filmotSearch(
  query: string,
  apiKey: string,
  page = 1,
  lang?: string
): Promise<{ results: SourceResult[]; quota: FilmotQuota }> {
  const url = new URL(`https://${HOST}/getsearchsubtitles`);
  url.searchParams.set("query", query);
  url.searchParams.set("page", String(Math.max(1, page)));
  url.searchParams.set("hitFormat", String(HIT_FORMAT_LINES));
  if (lang) url.searchParams.set("lang", lang);

  const res = await fetch(url, {
    headers: { "x-rapidapi-host": HOST, "x-rapidapi-key": apiKey, accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  const quota = readQuota(res.headers);

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Filmot ${res.status}: ${body.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("captions", seen, data);
  // Filmot answers some failures with HTTP 200 and an error envelope.
  const envelope = data as { error?: string; result?: unknown };
  if (envelope && typeof envelope === "object" && envelope.error) {
    throw new Error(`Filmot: ${String(envelope.error).slice(0, 200)}`);
  }

  const videos: FilmotVideo[] = Array.isArray(envelope?.result) ? (envelope.result as FilmotVideo[]) : [];
  const results = videos
    .filter((v) => typeof v.id === "string" && v.id)
    .map((v): SourceResult => {
      const hits = (v.hits ?? [])
        .filter((h) => typeof h.start === "number")
        .slice(0, MAX_HITS)
        .map((h) => ({ startSec: h.start as number, text: hitText(h) }))
        .filter((h) => h.text);
      return {
        url: canonicalVideoUrl(`https://www.youtube.com/watch?v=${v.id}`),
        title: (v.title ?? "").trim() || `youtube.com/watch?v=${v.id}`,
        // The first hit is what the query actually matched, in the speaker's own words.
        snippet: hits[0]?.text ?? "",
        publishedDate: isoDate(v.uploaddate),
        author: v.channelname?.trim() || null,
        text: null,
        source: "captions",
        kind: "video",
        durationSec: typeof v.duration === "number" && v.duration > 0 ? v.duration : null,
        channel: v.channelname?.trim() || undefined,
        captionLang: v.lang?.trim().toLowerCase() || undefined,
        channelId: v.channelid || undefined,
        platform: "YouTube",
        captionHits: hits.length ? hits : undefined,
      };
    });
  return { results, quota };
}
