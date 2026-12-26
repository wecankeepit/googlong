import { looksLikeJunkText } from "../common.js";
import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

interface SerperVideo {
  title?: string;
  link?: string;
  snippet?: string;
  imageUrl?: string;
  duration?: string;
  source?: string;
  channel?: string;
  date?: string;
  position?: number;
}

/**
 * "1:02:03", "12:34" and "45" all appear. Anything else — "LIVE", an empty string — is a
 * video with no known length, which the client treats like an unmeasured page.
 */
export function parseDuration(raw: string | undefined): number | null {
  const parts = (raw ?? "").trim().split(":");
  if (parts.length === 0 || parts.length > 3) return null;
  let total = 0;
  for (const p of parts) {
    if (!/^\d{1,2}$/.test(p.trim())) return null;
    total = total * 60 + Number(p);
  }
  return total > 0 ? total : null;
}

const YT_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be"]);
const TRACKING = /^(utm_|fbclid$|gclid$|si$|pp$|feature$)/i;

/**
 * One video reaches us under several URLs — youtu.be, a share link with `si=`, a watch URL
 * carrying a playlist. Reducing YouTube to `watch?v=<id>` is what makes the dedupe work.
 */
export function canonicalVideoUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  const host = u.hostname.toLowerCase();
  if (YT_HOSTS.has(host)) {
    const id = host === "youtu.be" ? u.pathname.slice(1) : u.searchParams.get("v");
    if (id) return `https://www.youtube.com/watch?v=${id}`;
  }
  for (const k of [...u.searchParams.keys()]) if (TRACKING.test(k)) u.searchParams.delete(k);
  u.hash = "";
  return u.toString();
}

// ---------- transcript vs. page chrome ----------

/** Footer and menu copy Exa picks up when a video's captions are not available to it. */
const YT_CHROME = [
  /how youtube works/i,
  /nfl sunday ticket/i,
  /press\s+copyright\s+contact us/i,
  /test new features/i,
  /©\s*\d{4}\s*google llc/i,
];
/** Below this share of characters left after link text is unwrapped, the "text" is a menu. */
const PROSE_SHARE_MIN = 0.6;

/**
 * Only YouTube yields captions through Exa. Every other host tested returned the page instead:
 * an Instagram reel came back as 193 words of CSS custom properties, a Facebook post as its
 * 27-word caption, Khan Academy as 10,668 words of stylesheet and tag-manager script or a
 * "Client Challenge" bot wall. So no other host is worth buying contents for.
 */
export function isYouTubeHost(url: string): boolean {
  try {
    return YT_HOSTS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** Speech rate; the same constant the client uses to turn a transcript into watch time. */
export const TRANSCRIPT_WORDS_PER_MINUTE = 150;
/** How far the text may fall short of, or overshoot, the runtime before it stops being speech. */
const TRANSCRIPT_MISMATCH = 3;

/**
 * Whether the text we hold for a video is what was said in it. Length alone decides nothing:
 * a five-second reel's 193 words of CSS overshoots its runtime as badly as a 995-second
 * audiobook page undershoots, and a bot wall reads as ordinary prose at any length.
 */
export function isTranscriptText(
  text: string,
  words: number,
  durationSec: number | null | undefined,
  url: string
): boolean {
  if (!text || words <= 0) return false;
  // Challenge pages and non-prose are junk for any page; chrome and pacing are video-specific.
  if (looksLikeJunkText(text)) return false;
  if (isYouTubeHost(url) && looksLikeYouTubeChrome(text)) return false;
  if (!durationSec) return true;
  const spokenSec = (words / TRANSCRIPT_WORDS_PER_MINUTE) * 60;
  return spokenSec >= durationSec / TRANSCRIPT_MISMATCH && spokenSec <= durationSec * TRANSCRIPT_MISMATCH;
}

export function stripMarkdownLinks(s: string): string {
  return s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
}

/**
 * Chrome, not captions. A one-minute Short stored 113 words of YouTube's own footer — "About
 * Press Copyright … NFL Sunday Ticket … © 2026 Google LLC" — and sailed through the length
 * test, because 113 words is exactly what a minute of speech looks like. Length cannot tell
 * these apart; the content can.
 */
export function looksLikeYouTubeChrome(text: string): boolean {
  if (!text) return true;
  const prose = stripMarkdownLinks(text);
  if (prose.length / text.length < PROSE_SHARE_MIN) return true;
  return YT_CHROME.filter((re) => re.test(prose)).length >= 2;
}

/** Google video results via Serper. One credit per call, like /search. */
export async function videoSearch(
  query: string,
  apiKey: string,
  page = 1
): Promise<SourceResult[]> {
  const body: Record<string, unknown> = { q: query, gl: "us", hl: "en" };
  if (page > 1) body.page = page;
  const res = await fetch("https://google.serper.dev/videos", {
    method: "POST",
    headers: { "content-type": "application/json", "X-API-KEY": apiKey },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Serper videos ${res.status}: ${detail.slice(0, 200)}`);
  }
  const data: unknown = await res.json();
  logShapeOnce("video", seen, data);
  const raw = (data as { videos?: unknown })?.videos;
  const items: SerperVideo[] = Array.isArray(raw) ? (raw as SerperVideo[]) : [];

  const byUrl = new Map<string, SourceResult>();
  for (const v of [...items].sort((a, b) => (a.position ?? 0) - (b.position ?? 0))) {
    if (typeof v.link !== "string" || !v.link) continue;
    const url = canonicalVideoUrl(v.link);
    if (byUrl.has(url)) continue;
    byUrl.set(url, {
      url,
      title: (v.title ?? "").trim() || url,
      snippet: (v.snippet ?? "").trim(),
      publishedDate: v.date ?? null,
      author: v.channel?.trim() || null,
      text: null,
      source: "video",
      kind: "video",
      durationSec: parseDuration(v.duration),
      channel: v.channel?.trim() || undefined,
      platform: v.source?.trim() || undefined,
      thumbnail: v.imageUrl,
    });
  }
  return [...byUrl.values()];
}
