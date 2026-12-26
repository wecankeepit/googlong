import { canonicalVideoUrl } from "./video.js";
import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

/** search.list costs 100 units, videos.list 1, against a free 10,000 a day. */
export const YT_SEARCH_UNITS = 100;
export const YT_DETAILS_UNITS = 1;
export const YT_DAILY_UNITS = 10_000;
/** Stop before the ceiling: a search that half-runs is worse than one that says "quota". */
export const YT_UNIT_RESERVE = 500;

interface YtSearchItem {
  id?: { videoId?: string };
  snippet?: {
    title?: string;
    description?: string;
    channelTitle?: string;
    channelId?: string;
    publishedAt?: string;
  };
}
interface YtDetail {
  id?: string;
  contentDetails?: { duration?: string };
  snippet?: {
    title?: string;
    description?: string;
    channelTitle?: string;
    channelId?: string;
    publishedAt?: string;
  };
}

/** "PT1H2M3S" → 3723. Anything unparseable is null, never a zero-length video. */
export function parseIso8601Duration(raw: string | undefined): number | null {
  const m = /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec((raw ?? "").trim());
  if (!m) return null;
  const [, d, h, min, sec] = m;
  const total = Number(d ?? 0) * 86_400 + Number(h ?? 0) * 3_600 + Number(min ?? 0) * 60 + Number(sec ?? 0);
  return total > 0 ? Math.round(total) : null;
}

async function ytGet(path: string, params: Record<string, string>, apiKey: string): Promise<unknown> {
  const url = new URL(`https://www.googleapis.com/youtube/v3/${path}`);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  url.searchParams.set("key", apiKey);
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    // The quota message is worth keeping intact: the caller turns it into a chip status.
    throw new Error(`YouTube ${res.status}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

export function isQuotaError(e: unknown): boolean {
  return /quotaExceeded|dailyLimitExceeded/i.test(e instanceof Error ? e.message : String(e));
}

/**
 * YouTube's own search, which reaches videos Google's video tab does not rank. `search.list`
 * carries no duration, so one `videos.list` follows for every id at once — 101 units a search
 * rather than 100 per result.
 */
export async function youtubeSearch(
  query: string,
  apiKey: string,
  pageToken?: string,
  /** cse mode asks for more, because most of a page will be filtered out by the roster. */
  maxResults = 10
): Promise<{ results: SourceResult[]; units: number; nextPageToken?: string }> {
  const data = (await ytGet(
    "search",
    {
      part: "snippet",
      type: "video",
      maxResults: String(Math.min(50, Math.max(1, maxResults))),
      q: query,
      relevanceLanguage: "en",
      safeSearch: "none",
      ...(pageToken ? { pageToken } : {}),
    },
    apiKey
  )) as { items?: YtSearchItem[]; nextPageToken?: string };
  logShapeOnce("video", seen, data);

  const items = (data.items ?? []).filter((i) => i.id?.videoId);
  const ids = items.map((i) => i.id!.videoId!).join(",");
  let units = YT_SEARCH_UNITS;

  const byId = new Map<string, YtDetail>();
  if (ids) {
    try {
      const details = (await ytGet(
        "videos",
        { part: "contentDetails,snippet", id: ids },
        apiKey
      )) as { items?: YtDetail[] };
      units += YT_DETAILS_UNITS;
      for (const d of details.items ?? []) if (d.id) byId.set(d.id, d);
    } catch (e) {
      // A missing duration is survivable; losing the whole search over it is not.
      console.warn("youtube videos.list failed", e instanceof Error ? e.message : e);
    }
  }

  const results = items.map((i): SourceResult => {
    const id = i.id!.videoId!;
    const detail = byId.get(id);
    const sn = detail?.snippet ?? i.snippet ?? {};
    return {
      url: canonicalVideoUrl(`https://www.youtube.com/watch?v=${id}`),
      title: (sn.title ?? "").trim() || `youtube.com/watch?v=${id}`,
      snippet: (sn.description ?? "").trim().slice(0, 300),
      publishedDate: sn.publishedAt ? sn.publishedAt.slice(0, 10) : null,
      author: sn.channelTitle?.trim() || null,
      text: null,
      source: "video",
      kind: "video",
      durationSec: parseIso8601Duration(detail?.contentDetails?.duration),
      channel: sn.channelTitle?.trim() || undefined,
      channelId: sn.channelId || undefined,
      platform: "YouTube",
      engines: ["youtube"],
    };
  });
  return { results, units, nextPageToken: data.nextPageToken };
}
