import { db, sha1 } from "../common.js";
import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

const GDELT = "https://api.gdeltproject.org/api/v2/tv/tv";
/** Enough clips that grouping by program has something to group. */
const MAX_RECORDS = 25;
/** More jump links than this stop being navigation. */
const MAX_CLIPS = 12;
const RUNTIME_TTL_MS = 30 * 24 * 60 * 60 * 1000;

interface GdeltClip {
  preview_url?: string;
  ia_show_id?: string;
  date?: string;
  station?: string;
  show?: string;
  show_date?: string;
  preview_thumb?: string;
  snippet?: string;
}

/** "01:04:00" or "64:00" or "3840.5" → seconds. */
export function parseRuntime(raw: unknown): number | null {
  if (typeof raw === "number" && raw > 0) return Math.round(raw);
  const s = String(raw ?? "").trim();
  if (!s) return null;
  if (/^\d+(\.\d+)?$/.test(s)) {
    const n = Number(s);
    return n > 0 ? Math.round(n) : null;
  }
  const parts = s.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n)) || parts.length < 2 || parts.length > 3) return null;
  const secs = parts.reduce((acc, n) => acc * 60 + n, 0);
  return secs > 0 ? Math.round(secs) : null;
}

/**
 * How far into the program a clip sits. GDELT's `date` is the clip's moment and `show_date` the
 * program's start, so their difference is exact and present on every clip — better than the
 * `#start/` fragment, which the CSPAN `tvv` preview URLs do not carry at all.
 */
export function offsetSec(clip: GdeltClip): number | null {
  const frag = /#start\/(\d+(?:\.\d+)?)/.exec(clip.preview_url ?? "");
  if (frag) return Math.round(Number(frag[1]));
  const at = Date.parse(clip.date ?? "");
  const start = Date.parse(clip.show_date ?? "");
  if (!Number.isFinite(at) || !Number.isFinite(start)) return null;
  const secs = Math.round((at - start) / 1_000);
  return secs >= 0 && secs < 24 * 3_600 ? secs : null;
}

/** A program's runtime from archive.org, cached for 30 days: it never changes. */
export async function programRuntime(iaShowId: string): Promise<number | null> {
  const ref = db.collection("iatv").doc(sha1(iaShowId));
  try {
    const snap = await ref.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < RUNTIME_TTL_MS) return (d.runtimeSec as number) ?? null;
    }
  } catch {
    // A cache miss is not worth failing over.
  }
  let runtimeSec: number | null = null;
  try {
    const res = await fetch(`https://archive.org/metadata/${encodeURIComponent(iaShowId)}`, {
      signal: AbortSignal.timeout(6_000),
    });
    if (res.ok) {
      const data = (await res.json()) as {
        metadata?: { runtime?: string };
        files?: { length?: string }[];
      };
      runtimeSec = parseRuntime(data.metadata?.runtime);
      if (runtimeSec === null) {
        for (const f of data.files ?? []) {
          const n = parseRuntime(f.length);
          if (n !== null && (runtimeSec === null || n > runtimeSec)) runtimeSec = n;
        }
      }
    }
  } catch (e) {
    console.warn("archive.org metadata failed", iaShowId, e instanceof Error ? e.message : e);
  }
  await ref.set({ runtimeSec, iaShowId, fetchedAt: Date.now() }).catch(() => {});
  return runtimeSec;
}

/**
 * The Internet Archive's TV News Archive, through GDELT's index of its closed captions. One
 * card per program rather than per clip: a program is the thing with a runtime, and a dozen
 * moments inside one broadcast are one result with a dozen timestamps.
 *
 * A query must carry a station scope or GDELT refuses it outright.
 */
const RESULTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * GDELT refuses a quoted phrase of more than five words outright — "Phrases are limited to five
 * words or less" — and we quote every query, so any six-word search failed. It is a fixed
 * limit, not a rate or a transient, so the query is trimmed to fit rather than the failure
 * being reported.
 */
export const GDELT_MAX_PHRASE_WORDS = 5;

/**
 * Words that carry no meaning inside a five-word phrase. Dropping them first is what lets
 * "history of the semicolon in print" search `history semicolon print` rather than
 * `history of the semicolon in`, which would spend three of its five slots on nothing.
 */

/**
 * English function words, dropped so a five-word GDELT phrase spends its slots on content.
 *
 * **English only, knowingly.** A Spanish or German query spends its five slots on "de la" and
 * "und der" — exactly the waste this list exists to prevent, for every language but one. The
 * honest options are a stopword list per language, which is a hardcoded natural-language table
 * of the kind that hides this bias in the first place, or nothing. Nothing is chosen because
 * there is no evidence the user searches GDELT in another language, and a guessed list would
 * drop real content words in languages nobody here can check. If a non-English query ever
 * matters here, the fix is a real stopword source, not a longer guess.
 *
 * The whitespace split above has the same limit: a Chinese query is one "word" to it, so the
 * phrase-length rules do not apply as intended. GDELT's own index is English-language news, so
 * this is a limit of the source as much as of the code.
 */
const TV_STOPWORDS = new Set([
  "a", "an", "the", "and", "or", "of", "in", "on", "for", "to", "from", "with", "by", "at",
  "as", "is", "are", "was", "were", "be", "been", "that", "this", "it", "its", "into", "about",
  // Question and auxiliary words. These open a great many searches and are the least
  // distinctive words in any of them: keeping "why" cost "polders" in "why the dutch built
  // windmills to drain polders", which is the one word that says what the search is about.
  "why", "how", "what", "when", "where", "who", "whom", "whose", "which",
  "do", "does", "did", "can", "could", "should", "would", "will", "shall", "may", "might",
]);

/** A token this long is a URL, a hash or an identifier, not something said on television. */
const MAX_TOKEN_CHARS = 60;

/**
 * The phrase to send GDELT, or null when the query cannot become a legal one. Null means the
 * source is *unavailable* for this query, not that it failed: there is nothing wrong, the
 * question simply cannot be asked in GDELT's terms.
 */
export function gdeltPhrase(query: string): string | null {
  const words = query.replace(/"/g, " ").split(/\s+/).filter(Boolean);
  if (words.length === 0) return null;
  if (words.length === 1 && words[0].length > MAX_TOKEN_CHARS) return null;
  if (words.length <= GDELT_MAX_PHRASE_WORDS) return words.join(" ");
  // Content words first, but only if any survive: "of the" is a legal phrase and a useless one,
  // yet a query that is nothing but stopwords still deserves its best five.
  const content = words.filter((w) => !TV_STOPWORDS.has(w.toLowerCase()));
  const pick = content.length > 0 ? content : words;
  return pick.slice(0, GDELT_MAX_PHRASE_WORDS).join(" ");
}

export interface TvSearch {
  results: SourceResult[];
  /** What was actually sent to GDELT; null when no legal phrase could be built. */
  phrase: string | null;
}

export async function tvNewsSearch(
  query: string,
  market = "National",
  timespan = "10y"
): Promise<TvSearch> {
  /**
   * Seven days, because GDELT is slow even when it works — 12 to 25 seconds for a phrase query
   * — free, and indexing a decade of broadcasts that do not change. Caching is also the best
   * defence against the intermittent connect failures below.
   */
  const phrase = gdeltPhrase(query);
  if (phrase === null) return { results: [], phrase: null };
  // Keyed on the phrase, not the query: two queries that trim to the same five words are the
  // same GDELT search and should not be asked twice.
  const cacheRef = db.collection("iatv").doc(`q_${sha1(`${phrase}|${market}|${timespan}`)}`);
  try {
    const snap = await cacheRef.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < RESULTS_TTL_MS) {
        return { results: d.results as SourceResult[], phrase };
      }
    }
  } catch {
    // A cache miss is never worth failing over.
  }
  const results = await fetchTvNews(phrase, market, timespan);
  await cacheRef.set({ results, query, phrase, fetchedAt: Date.now() }).catch(() => {});
  return { results, phrase };
}

async function fetchTvNews(
  query: string,
  market: string,
  timespan: string
): Promise<SourceResult[]> {
  // Always quoted, not only when there is a space: measured 2026-09-06, a bare `semicolon`
  // returns nothing where `"semicolon"` returns 25 clips.
  const scoped = `"${query.replace(/"/g, "").trim()}" market:"${market}"`;
  const url = new URL(GDELT);
  url.searchParams.set("query", scoped);
  url.searchParams.set("mode", "clipgallery");
  url.searchParams.set("format", "json");
  url.searchParams.set("maxrecords", String(MAX_RECORDS));
  url.searchParams.set("timespan", timespan);

  /**
   * Measured 2026-09-06: a phrase query over ten years takes ~12 s even when it matches
   * nothing, so the budget is well clear of that rather than a second over it. Separately,
   * about one connect in five from Cloud Functions fails outright — five probes a minute apart
   * gave four successes and one `ConnectTimeoutError` — so one retry turns a one-in-five
   * failure into roughly one in twenty-five. The budget is not cut to make a dead connect
   * cheap: that would abandon the legitimate twelve-second case, which is the common one.
   */
  let res: Response | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      res = await fetch(url, { signal: AbortSignal.timeout(25_000) });
      break;
    } catch (e) {
      const last = attempt === 1;
      console.warn(`gdelt connect failed (attempt ${attempt + 1})`, e instanceof Error ? e.message : e);
      if (last) throw e;
      await new Promise((r) => setTimeout(r, 700));
    }
  }
  if (!res) throw new Error("GDELT: no response");
  if (!res.ok) throw new Error(`GDELT ${res.status}: ${(await res.text().catch(() => "")).slice(0, 200)}`);
  const text = await res.text();
  // GDELT answers some refusals with a bare sentence rather than JSON.
  if (!text.trim().startsWith("{")) throw new Error(`GDELT: ${text.trim().slice(0, 160)}`);
  // A query that matches nothing answers with a bare `{}` — no clips key at all, not an error.
  const data = JSON.parse(text) as { clips?: GdeltClip[] };
  logShapeOnce("tv", seen, data);

  const byProgram = new Map<string, GdeltClip[]>();
  for (const c of data.clips ?? []) {
    if (!c.ia_show_id) continue;
    const list = byProgram.get(c.ia_show_id);
    if (list) list.push(c);
    else byProgram.set(c.ia_show_id, [c]);
  }

  return [...byProgram.entries()].map(([iaShowId, clips]): SourceResult => {
    const first = clips[0];
    const hits = clips
      .map((c) => ({ startSec: offsetSec(c), text: (c.snippet ?? "").trim() }))
      .filter((h): h is { startSec: number; text: string } => h.startSec !== null && !!h.text)
      .sort((a, b) => a.startSec - b.startSec)
      .slice(0, MAX_CLIPS);
    // A truncated CSPAN id cannot address archive.org, so the clip's own URL stands in.
    const detailsOk = !iaShowId.includes("...");
    return {
      url: detailsOk
        ? `https://archive.org/details/${encodeURIComponent(iaShowId)}`
        : (first.preview_url ?? `https://archive.org/details/${encodeURIComponent(iaShowId)}`),
      title: (first.show ?? iaShowId).trim(),
      snippet: (first.snippet ?? "").trim(),
      publishedDate: first.show_date ? first.show_date.slice(0, 10) : null,
      author: first.station?.trim() || null,
      text: null,
      source: "tv",
      kind: "broadcast",
      channel: first.station?.trim() || undefined,
      platform: "TV News Archive",
      thumbnail: first.preview_thumb,
      captionHits: hits.length ? hits : undefined,
      iaShowId,
      // Clip windows are the fallback length when archive.org has no runtime.
      clipSpanSec: hits.length ? Math.max(60, hits[hits.length - 1].startSec - hits[0].startSec) : null,
    };
  });
}
