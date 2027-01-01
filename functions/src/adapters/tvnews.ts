import { db, sha1 } from "../common.js";
import { logShapeOnce, type SourceResult } from "./types.js";

const seen = { done: false };

/**
 * The search of GDELT's own TV News Explorer, as JSON. Its old service for programs ended in October 2026; this one is not
 * documented, so an answer in another shape is an error in words and never "nothing found". It takes no more than six stations at once,
 * and an unknown one gives nothing without saying so. Names: /assets/channels.speech.json there.
 */
const GDELT = "https://tvnewsexplorer.gdeltproject.org/search";
const NATIONAL = ["CNN", "FOXNEWS", "MSNBC", "BBCNEWS", "CSPAN", "CNBC"];
const FURTHER = ["BLOOMBERG", "FBC", "CSPAN2", "CSPAN3", "KQED", "LINKTV"];
/** Enough mentions that grouping by program has something to group: what the Explorer's own page asks for. */
const MAX_RECORDS = 75;
/** Each program's runtime is a question to archive.org. */
const MAX_PROGRAMS = 25;
/** More jump links than this stop being navigation. */
const MAX_CLIPS = 12;
const RUNTIME_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** One mention, as the Explorer gives it. `offsetPlay` is where to start listening, in seconds from the program's start. */
interface Mention {
  showId?: string;
  showName?: string;
  channel?: string;
  snippet?: string;
  timeStampUTC?: string;
  offset?: number;
  offsetPlay?: number;
  thumbURL?: string;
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

/** Captions come in capitals: as sentences, so that a card doesn't shout. */
export function calmly(caption: string): string {
  const t = caption.replace(/\s+/g, " ").trim();
  if (/\p{Ll}/u.test(t)) return t;
  return t.toLowerCase().replace(/(^|[.?!]\s+)(\p{L})/gu, (_, before: string, first: string) => before + first.toUpperCase());
}

/** "10y", "6m", "2w" or "30d" back from `now`, as the Explorer writes a moment; null for anything else, which asks for all of it. */
export function startOf(timespan: string, now: number): string | null {
  const m = /^(\d{1,4})\s*(y|m|w|d)/i.exec(timespan.trim());
  if (!m) return null;
  const days = Number(m[1]) * { y: 365.25, m: 30.44, w: 7, d: 1 }[m[2].toLowerCase() as "y" | "m" | "w" | "d"];
  const at = new Date(now - days * 86_400_000);
  return Number.isFinite(at.getTime()) ? at.toISOString().slice(0, 19).replace(/\D/g, "") : null;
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
 * A query must name its stations.
 */
const RESULTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * GDELT refuses a quoted phrase of more than five words outright — "Phrases are limited to five
 * words or less" — and we quote every query, so any six-word search failed. It is a fixed
 * limit, not a rate or a transient, so the query is trimmed to fit rather than the failure
 * being reported.
 */
export const GDELT_MAX_PHRASE_WORDS = 5;

/** What GDELT said instead of results. A fault of its own comes as a whole web page: then its title, never its code. */
export function said(text: string, most: number): string {
  const t = text.trim();
  if (!t.startsWith("<")) return t.slice(0, most);
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(t)?.[1]?.replace(/\s+/g, " ").trim();
  return `it answered with a web page instead of results${title ? ` ("${title.slice(0, 80)}")` : ""}`;
}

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
   * Seven days, because it is free, somebody else's, and indexes a decade of broadcasts that do not change.
   */
  const phrase = gdeltPhrase(query);
  if (phrase === null) return { results: [], phrase: null };
  // Keyed on the phrase, not the query: two queries that trim to the same five words are the
  // same GDELT search and should not be asked twice.
  const cacheRef = db.collection("iatv").doc(`x_${sha1(`${phrase}|${market}|${timespan}`)}`);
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

async function ask(phrase: string, stations: string[], start: string | null): Promise<Mention[]> {
  const url = new URL(GDELT);
  // Always quoted: without quotes the same words found fewer (measured 2026-12-31).
  const params = { mode: "results", format: "json", type: "speech", query: `"${phrase.replace(/"/g, "").trim()}"`, channels: stations.join(","), limit: String(MAX_RECORDS), ...(start ? { start } : {}) };
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response | null = null;
  let cause: unknown;
  // GDELT's hosts do not always take a connection from Cloud Functions, so one that fails is tried once more.
  for (let attempt = 0; attempt < 2 && !res; attempt++) {
    try {
      res = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(12_000) });
    } catch (e) {
      cause = e;
      console.warn(`gdelt connect failed (attempt ${attempt + 1})`, e instanceof Error ? e.message : e);
      if (attempt === 0) await new Promise((r) => setTimeout(r, 700));
    }
  }
  if (!res) throw new Error("GDELT didn't answer", { cause });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new Error(`GDELT ${res.status}: ${said(text, 160)}`);
  if (!text.trim().startsWith("{")) throw new Error(`GDELT: ${said(text, 160)}`);
  const data = JSON.parse(text) as { status?: string; results?: Mention[] };
  if (data.status !== "ok" || !Array.isArray(data.results)) throw new Error("GDELT: its answer has a new form");
  logShapeOnce("tv", seen, data);
  return data.results;
}

async function fetchTvNews(phrase: string, market: string, timespan: string): Promise<SourceResult[]> {
  const start = startOf(timespan, Date.now());
  const mentions = await ask(phrase, NATIONAL, start);
  if (market === "all") mentions.push(...(await ask(phrase, FURTHER, start)));

  const byProgram = new Map<string, Mention[]>();
  for (const m of mentions) {
    if (!m.showId || !/^[\w.-]+$/.test(m.showId)) continue;
    const list = byProgram.get(m.showId);
    if (list) list.push(m);
    else byProgram.set(m.showId, [m]);
  }

  return [...byProgram.entries()].slice(0, MAX_PROGRAMS).map(([iaShowId, clips]): SourceResult => {
    const first = clips[0];
    const hits = clips
      .map((m) => ({ startSec: m.offsetPlay ?? m.offset, text: calmly(m.snippet ?? "") }))
      .filter((h): h is { startSec: number; text: string } => typeof h.startSec === "number" && h.startSec >= 0 && !!h.text)
      .sort((a, b) => a.startSec - b.startSec)
      .slice(0, MAX_CLIPS);
    return {
      url: `https://archive.org/details/${encodeURIComponent(iaShowId)}`,
      title: (first.showName ?? iaShowId).trim(),
      snippet: calmly(first.snippet ?? ""),
      publishedDate: /^\d{4}-\d\d-\d\d/.exec(first.timeStampUTC ?? "")?.[0] ?? null,
      author: first.channel?.trim() || null,
      text: null,
      source: "tv",
      kind: "broadcast",
      channel: first.channel?.trim() || undefined,
      platform: "TV News Archive",
      thumbnail: first.thumbURL?.startsWith("https://archive.org/") ? first.thumbURL : undefined,
      captionHits: hits.length ? hits : undefined,
      iaShowId,
      // Clip windows are the fallback length when archive.org has no runtime.
      clipSpanSec: hits.length ? Math.max(60, hits[hits.length - 1].startSec - hits[0].startSec) : null,
    };
  });
}
