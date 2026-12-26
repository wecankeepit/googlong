/**
 * Which thumbnail, if any, a video card should show.
 *
 * Serper answers with a brand mark when it has no real still — for one YouTube result it sent
 * https://www.gstatic.com/images/branding/product/1x/youtube_32dp.png, a 32-pixel logo that the
 * card then rendered at 96 pixels wide: a blurry play button that tells the reader nothing about
 * the video and takes the place where a frame from it should be.
 *
 * A logo is not a thumbnail of anything, so it is treated as no thumbnail at all — and for
 * YouTube there is a real one at a predictable address, which is better than both.
 */
import type { SearchResultItem } from "./types";

/** Brand marks and product icons, as opposed to a still from the thing itself. */
function isBrandMark(url: string): boolean {
  return /^https?:\/\/(?:www\.)?gstatic\.com\/images\/branding\//i.test(url);
}

/** The video id in a YouTube watch, share or embed URL. */
export function youtubeId(url: string): string | null {
  const m =
    /[?&]v=([A-Za-z0-9_-]{11})(?:[&#]|$)/.exec(url) ??
    /youtu\.be\/([A-Za-z0-9_-]{11})(?:[?#/]|$)/.exec(url) ??
    /youtube\.com\/(?:embed|shorts|live)\/([A-Za-z0-9_-]{11})(?:[?#/]|$)/.exec(url);
  return m ? m[1] : null;
}

/**
 * The thumbnail to show, or null for none. A brand mark is discarded; YouTube then falls back
 * to the video's own still, which is what the card wanted in the first place.
 */
export function usableThumbnail(r: Pick<SearchResultItem, "url" | "thumbnail">): string | null {
  const given = (r.thumbnail ?? "").trim();
  if (given && !isBrandMark(given)) return given;
  const id = youtubeId(r.url ?? "");
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : null;
}
