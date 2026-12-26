import { serperSiteSearch } from "./serper.js";
import { exaSearch } from "./exa.js";
import type { SearchOpts, SourceResult } from "./types.js";

/**
 * Where a film's words live on the open web: two transcript archives and one clip site. Yarn
 * indexes single quoted lines with their film and year, which is a different unit of
 * consumption from a whole transcript and stays its own card.
 */
export const FILM_HOSTS = ["subslikescript.com", "scrapsfromtheloft.com", "getyarn.io"];

export interface FilmId {
  title: string;
  year: number | null;
  /** "tt0120338" when the host's own URL carried it — the strongest key Wikidata takes. */
  imdbId?: string;
  season?: number;
  episode?: number;
  /** The identification came from a structure this host guarantees, not from a guess. */
  confident: boolean;
}

function underscoredToTitle(seg: string): string {
  return decodeURIComponent(seg).replace(/_+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * subslikescript puts the IMDb numeric id at the end of the work's path segment, and the title
 * in the same segment with underscores for spaces:
 *
 *     /movie/Titanic-120338
 *     /series/The_Office-386676/season-2/episode-1-The_Dundies
 *
 * That is an exact identifier, which is worth far more than anything parsed out of prose — the
 * page's own <title> is the string that gave us cards titled "Subs like Script".
 */
export function parseSubslikescript(url: string): FilmId | null {
  let path: string;
  try {
    path = new URL(url).pathname;
  } catch {
    return null;
  }
  const m = /^\/(movie|series)\/([^/]+?)-(\d{3,10})(?:\/|$)/.exec(path);
  if (!m) return null;
  const title = underscoredToTitle(m[2]);
  if (!title) return null;
  // IMDb ids are "tt" plus at least seven digits; shorter numbers are left-padded, longer ones
  // (IMDb has passed 8 digits) are kept whole.
  const imdbId = `tt${m[3].padStart(7, "0")}`;
  const ep = /\/season-(\d+)\/episode-(\d+)/.exec(path);
  return {
    title,
    year: null,
    imdbId,
    ...(ep ? { season: Number(ep[1]), episode: Number(ep[2]) } : {}),
    confident: true,
  };
}

/**
 * "<Film> (<YYYY>) clip with quote …" and "<Series> (<YYYY>) - S1E2 …" — Yarn's own description
 * of the clip, which arrives as the Serper snippet.
 *
 * Its page title is the same fact the other way round: "YARN | <the quoted line> | <Film>
 * (<YYYY>)". So the work is the segment carrying the year, never the first one — reading from
 * the front turns the quoted line into the film's name and sends that to Wikidata, which is
 * what left four of fifteen Grinch clips unresolved on the first run.
 *
 * A page with no year in any segment ("… - Yarn", or a bare quote) names no work at all, and
 * says so by returning null rather than guessing.
 */
export function parseYarn(text: string): FilmId | null {
  const t = text.replace(/\s+/g, " ").replace(/^\s*YARN\s*\|\s*/i, "").trim();
  const segments = t
    .split(/\s*\|\s*/)
    .map((x) => x.replace(/\s*[-\u2013\u2014]\s*Yarn\s*$/i, "").trim())
    .filter(Boolean);
  if (!segments.length) return null;
  // A year-carrying segment is the unambiguous case and wins outright.
  const withYear = [...segments].reverse().find((x) => /\(\d{4}\)/.test(x));
  if (withYear) {
    const m = /^(.{1,120}?)\s*\((\d{4})\)/.exec(withYear);
    if (m) {
      const year = Number(m[2]);
      const ep = /\bS(\d{1,2})\s*E(\d{1,3})\b/i.exec(withYear);
      return {
        title: m[1].trim(),
        year: year > 1880 && year < 2100 ? year : null,
        ...(ep ? { season: Number(ep[1]), episode: Number(ep[2]) } : {}),
        confident: true,
      };
    }
  }
  // Otherwise the work is the last segment that reads as one. Scanning rather than simply
  // taking the last is what this needs: Yarn's real titles run
  // "YARN | <line> | The Grinch | Video clips by quotes | 75e88fd1 | 紗", so the final two
  // segments are a clip hash and Yarn's logo glyph, and stopping at either loses the film.
  for (const seg of [...segments].reverse()) {
    const id = bareYarnTitle(seg);
    if (id) return id;
  }
  return null;
}

/** One Yarn title segment, read as the name of a work — or rejected as something else. */
function bareYarnTitle(segment: string): FilmId | null {
  const seg = segment.replace(/\s*(?:\.\.\.|\u2026)\s*$/, "").trim();
  if (!seg) return null;
  // Yarn's own furniture, and its logo glyph.
  if (/^(video (clips?|gifs?)( by quotes)?|movie clips? by quotes|tv episode|yarn)$/i.test(seg)) {
    return null;
  }
  if ([...seg].length < 2) return null;
  // "<Series>, <Episode> top video clips" — the series is the work; the episode name is not a
  // separate one.
  const coll = /^(.{1,60}?),\s*.{1,80}?\s+top\s+(?:video\s+)?clips$/i.exec(seg);
  if (coll) return { title: coll[1].trim(), year: null, confident: true };
  if (seg.length > 60) return null;
  // A sentence is a line of dialogue, not a title.
  if (/[.!?]\s|[.!?]$/.test(seg)) return null;
  // Several words with letters in them, or a single all-letter word. A clip hash ("75e88fd1")
  // is neither.
  const titleish = /\s/.test(seg) ? /\p{L}/u.test(seg) : /^\p{L}+$/u.test(seg);
  return titleish ? { title: seg, year: null, confident: true } : null;
}

/**
 * "<Film> (<YYYY>) | Transcript" and "<Series> – S22E13 – <Episode> Transcript". The episode
 * form carries no year, so the series title alone is what goes to Wikidata.
 */
export function parseScraps(pageTitle: string): FilmId | null {
  const t = pageTitle.replace(/\s+/g, " ").trim();
  const ep = /^(.{1,120}?)\s*[\u2013\u2014-]\s*S(\d{1,2})E(\d{1,3})\b/i.exec(t);
  if (ep) {
    return {
      title: ep[1].trim(),
      year: null,
      season: Number(ep[2]),
      episode: Number(ep[3]),
      confident: true,
    };
  }
  const m = /^(.{1,120}?)\s*\((\d{4})\)/.exec(t);
  if (m) {
    const year = Number(m[2]);
    return {
      title: m[1].trim(),
      year: year > 1880 && year < 2100 ? year : null,
      confident: true,
    };
  }
  return null;
}

/**
 * The work a page is about, using whatever that host actually guarantees: the URL on
 * subslikescript, the clip description on Yarn, the page title on Scraps. The old
 * title-shaped guess stays as the fallback, but it is marked unconfident so the residue can be
 * logged rather than silently searched for.
 */
export function identifyFilm(
  host: string,
  url: string,
  pageTitle: string,
  snippet: string
): FilmId {
  const byHost =
    host.includes("subslikescript.com")
      ? parseSubslikescript(url)
      : host.includes("getyarn.io")
        ? parseYarn(snippet) ?? parseYarn(pageTitle)
        : host.includes("scrapsfromtheloft.com")
          ? parseScraps(pageTitle)
          : null;
  if (byHost) return byHost;
  const guess = parseFilmTitle(pageTitle);
  return { ...guess, confident: false };
}

/**
 * "How the Grinch Stole Christmas (2000) | Transcript" and
 * "Toy Story (1995) clip with quote …" both put the year in brackets after the title, which is
 * the only structure these three hosts share.
 */
export function parseFilmTitle(pageTitle: string): { title: string; year: number | null } {
  // Each host brands its own titles: "YARN | Toy Story (1995) | Video clips …" and
  // "… | Transcript". The film is what is left once the branding is off both ends, and a bad
  // title here means a bad Wikidata lookup, so this is worth doing before the year is read.
  const t = pageTitle
    .replace(/\s+/g, " ")
    .replace(/^\s*YARN\s*\|\s*/i, "")
    // Hosts brand with a pipe or a dash; both are stripped, and only from the tail.
    .replace(/\s*[|\u2013\u2014-]\s*(video clips?|transcripts?|subtitles?|movie scripts?)\s*$/i, "")
    .trim();
  // Yarn puts the quoted line first: "<line> | The Wizard of Oz (1939)". The film is the
  // segment carrying the year, not everything in front of it.
  const segments = t.split(/\s*\|\s*/).filter(Boolean);
  const withYear = segments.find((x) => /\(\d{4}\)/.test(x));
  const candidate = withYear ?? segments[segments.length - 1] ?? t;
  const m = /^(.*?)\s*\((\d{4})\)/.exec(candidate);
  if (m) {
    const year = Number(m[2]);
    return { title: m[1].trim(), year: year > 1880 && year < 2100 ? year : null };
  }
  // No year anywhere: the last segment is the page's own subject on all three hosts.
  return { title: candidate.trim() || t, year: null };
}

/** Yarn pages quote the line itself in the snippet; there is no timestamp to go with it. */
function yarnQuote(snippet: string): string | null {
  const m = /quote\s*[:"\u201c]?\s*(.+)$/i.exec(snippet) ?? null;
  const line = (m ? m[1] : snippet).replace(/\s+/g, " ").trim();
  return line.length > 8 ? line.slice(0, 300) : null;
}

function shape(r: SourceResult): SourceResult {
  const host = (() => {
    try {
      return new URL(r.url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  })();
  const id = identifyFilm(host, r.url, r.title, r.snippet);
  const isYarn = host.includes("getyarn.io");
  const quote = isYarn ? yarnQuote(r.snippet) : null;
  return {
    ...r,
    // The host named the work; the page's own <title> is branding ("Subs like Script") and is
    // not what should show on the card.
    title: id.confident && id.title ? filmLabel(id) : r.title,
    source: "film",
    kind: "film",
    film: {
      title: id.title,
      year: id.year,
      host,
      ...(id.imdbId ? { imdbId: id.imdbId } : {}),
      ...(id.season != null ? { season: id.season } : {}),
      ...(id.episode != null ? { episode: id.episode } : {}),
      confident: id.confident,
      resolved: false,
    },
    ...(quote ? { captionHits: [{ startSec: 0, text: quote }] } : {}),
  };
}

/** "The Office — S2E1" / "Titanic (1997)": what the card should say it is about. */
export function filmLabel(id: { title: string; year: number | null; season?: number; episode?: number }): string {
  if (id.season != null && id.episode != null) {
    return `${id.title} \u2014 S${id.season}E${id.episode}`;
  }
  return id.year ? `${id.title} (${id.year})` : id.title;
}

/** Serper across the three hosts in one `site:` disjunction, plus one Exa call over the same. */
export async function filmSearch(
  query: string,
  serperKey: string,
  exaKey: string,
  opts: SearchOpts,
  page = 1,
  allintext = false
): Promise<{ results: SourceResult[]; serperCalls: number; exaCost: number }> {
  const [serper, exa] = await Promise.allSettled([
    serperSiteSearch(query, FILM_HOSTS, FILM_HOSTS.length, 10, serperKey, page, allintext),
    exaSearch(query, 10, { ...opts, includeDomains: FILM_HOSTS }, exaKey),
  ]);
  if (serper.status === "rejected") console.warn("film serper failed", serper.reason);
  if (exa.status === "rejected") console.warn("film exa failed", exa.reason);

  // Tagged per engine, not concatenated anonymously. Fusion recovers each engine's own
  // ranking by filtering on these names, so without them serper and exa were one undivided
  // list and neither could boost a hit the other also found. Namespaced, because `exa` is
  // also a source in its own right and its web ranking must not be mixed into film's.
  const results = [
    ...(serper.status === "fulfilled"
      ? serper.value.results.map((r) => ({ ...r, engines: ["film_serper"] }))
      : []),
    ...(exa.status === "fulfilled"
      ? exa.value.results.map((r) => ({ ...r, engines: ["film_exa"] }))
      : []),
  ]
    // `site:getyarn.io` also matches ads.getyarn.io and memes.getyarn.io, which serve adverts
    // and meme images rather than clips of a film. Only the three hosts themselves count.
    .filter((r) => {
      try {
        return FILM_HOSTS.includes(new URL(r.url).hostname.replace(/^www\./, ""));
      } catch {
        return false;
      }
    })
    .map(shape);

  return {
    results,
    serperCalls: serper.status === "fulfilled" ? serper.value.calls : 0,
    exaCost: exa.status === "fulfilled" ? exa.value.costDollars : 0,
  };
}
