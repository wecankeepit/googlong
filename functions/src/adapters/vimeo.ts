import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

interface VimeoVideo {
  name?: string;
  link?: string;
  duration?: number;
  release_time?: string;
  user?: { name?: string };
  pictures?: { base_link?: string };
}

/** Vimeo's own search. No onebrowser: it has a real API and a token of its own. */
export async function vimeoSearch(
  query: string,
  token: string,
  page = 1
): Promise<SourceResult[]> {
  const url = new URL("https://api.vimeo.com/videos");
  url.searchParams.set("query", query);
  url.searchParams.set("per_page", "10");
  url.searchParams.set("page", String(Math.max(1, page)));
  const res = await fetch(url, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.vimeo.*+json;version=3.4" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Vimeo ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = (await res.json()) as { data?: VimeoVideo[] };
  logShapeOnce("video", seen, data);
  return (data.data ?? [])
    .filter((v) => typeof v.link === "string" && v.link)
    .map((v): SourceResult => ({
      url: v.link as string,
      title: (v.name ?? "").trim() || (v.link as string),
      snippet: "",
      publishedDate: v.release_time ? v.release_time.slice(0, 10) : null,
      author: v.user?.name?.trim() || null,
      text: null,
      source: "video",
      kind: "video",
      durationSec: typeof v.duration === "number" && v.duration > 0 ? v.duration : null,
      channel: v.user?.name?.trim() || undefined,
      platform: "Vimeo",
      thumbnail: v.pictures?.base_link,
      engines: ["vimeo"],
    }));
}
