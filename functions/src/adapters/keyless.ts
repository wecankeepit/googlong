/**
 * Sources that ask for no key, for somebody who hasn't brought one (PLAN, "Searching without signing in").
 *
 * Each stands in for the engine a key would have paid for, under the same source name and with its own engine name on the hit:
 * Open Library for Google Books, Crossref for Google Scholar, Apple's podcast directory for the home machine's, SepiaSearch (the
 * index of PeerTube's video sites) for the video engines, and Wikipedia where there is no web search. Only the services' own public APIs, one request a search, and a caller that says who it is.
 */
import type { OlDoc } from "../openlibrary.js";
import { isWorkMatch } from "../openlibrary.js";
import type { SourceResult } from "./types.js";

/** No personal address is sent, as in openlibrary.ts. */
const AGENT = "googlong/1.0 (+https://your-project-id.web.app)";
/** Marginalia's own key for trying it out; its answers are CC-BY-NC-SA 4.0, and everybody without a key shares its rate. */
export const MARGINALIA_PUBLIC = "public";

/** `again`: a service that takes one request a second from everybody at an address is asked once more, a little later. */
async function ask(name: string, url: string, again = 0): Promise<unknown> {
  const res = await fetch(url, { headers: { "user-agent": AGENT, accept: "application/json" }, signal: AbortSignal.timeout(12_000) });
  if (res.status === 429 && again > 0) {
    await res.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, again));
    return ask(name, url);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`${name} ${res.status}`);
  }
  return res.json();
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const code = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "");
/** Text out of a snippet's or an abstract's markup. */
export function plainText(s: unknown): string {
  return typeof s !== "string"
    ? ""
    : s
        .replace(/<[^>]*>/g, (tag) => (/^<\/?(span|i|b|em|strong|sub|sup)\b/i.test(tag) || /^<\/?jats:(italic|bold|sub|sup)\b/i.test(tag) ? "" : " "))
        .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => (/^#x/i.test(e) ? code(parseInt(e.slice(2), 16)) : e[0] === "#" ? code(Number(e.slice(1))) : (NAMED[e] ?? m)))
        .replace(/\s+/g, " ")
        .trim();
}
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** Books from the works Open Library already answered with (`loadWorks`): their length is the median over all editions. */
export function booksFromWorks(works: OlDoc[], query: string, n: number): SourceResult[] {
  return works
    .filter((w) => /^\/works\/OL\d+W$/.test(w.key) && w.title)
    .slice(0, n)
    .map((w) => ({
      url: `https://openlibrary.org${w.key}`,
      title: w.title!,
      snippet: [w.first_publish_year ? `First published in ${w.first_publish_year}.` : "", (w.edition_count ?? 0) > 1 ? `${w.edition_count} editions.` : ""].filter(Boolean).join(" "),
      publishedDate: w.first_publish_year ? String(w.first_publish_year) : null,
      author: w.author_name?.length ? w.author_name.join(", ") : null,
      text: null,
      source: "books",
      kind: "book",
      engines: ["open_library"],
      workKey: w.key,
      ...(isWorkMatch(w, query) ? { workMatch: true } : {}),
      ...(w.edition_count ? { editionCount: w.edition_count } : {}),
      ...(w.number_of_pages_median ? { pageCount: w.number_of_pages_median, pagesSource: "ol" as const } : {}),
    }));
}

/** What Crossref registers beside papers: journals, issues, figures, peer reviews. None of it is something to read. */
const PAPERS = new Set(["journal-article", "proceedings-article", "book-chapter", "posted-content", "report", "dissertation", "monograph", "book", "edited-book", "reference-entry"]);
/** "123-145" as 23 pages. One page alone is mostly a missing last page, so it says nothing. */
export function pagesIn(range: unknown): number | undefined {
  const m = /^\s*[a-z]?(\d{1,6})\s*[-–]\s*[a-z]?(\d{1,6})\s*$/i.exec(typeof range === "string" ? range : "");
  if (!m) return undefined;
  const to = m[2].length < m[1].length ? Number(m[1].slice(0, m[1].length - m[2].length) + m[2]) : Number(m[2]);
  const pages = to - Number(m[1]) + 1;
  return pages > 1 && pages < 2_000 ? pages : undefined;
}

/** Papers from Crossref, the register of DOIs. It matches loosely, so its hits go through the evidence gate and more are asked for. */
export async function crossrefSearch(query: string, n: number, page = 1): Promise<SourceResult[]> {
  const p = new URLSearchParams({ "query.bibliographic": query, rows: String(n), offset: String((page - 1) * n), select: "DOI,title,subtitle,author,issued,container-title,page,abstract,type,is-referenced-by-count,publisher" });
  const data = (await ask("Crossref", `https://api.crossref.org/works?${p}`, 1_300 + Math.random() * 700)) as { message?: { items?: unknown } };
  return list(data?.message?.items).flatMap((w): SourceResult[] => {
    const doi = str(w.DOI);
    const title = plainText((w.title as unknown[] | undefined)?.[0]);
    if (!doi || !title || !PAPERS.has(String(w.type))) return [];
    const sub = plainText((w.subtitle as unknown[] | undefined)?.[0]);
    const authors = list(w.author).map((a) => [str(a.given), str(a.family) ?? str(a.name)].filter(Boolean).join(" ")).filter(Boolean);
    const year = num(((w.issued as { "date-parts"?: unknown[][] } | undefined)?.["date-parts"] ?? [])[0]?.[0]);
    const pages = pagesIn(w.page);
    const abstract = plainText(w.abstract).replace(/^abstract[:.]?\s+/i, "");
    return [
      {
        url: `https://doi.org/${encodeURI(doi)}`,
        title: sub && !title.includes(sub) ? `${title}: ${sub}` : title,
        snippet: abstract.slice(0, 600),
        publishedDate: year ? String(year) : null,
        author: authors.length ? authors.slice(0, 6).join(", ") + (authors.length > 6 ? ", and others" : "") : null,
        text: null,
        source: "scholar",
        kind: "paper",
        engines: ["crossref"],
        doi,
        venue: plainText((w["container-title"] as unknown[] | undefined)?.[0]) || str(w.publisher),
        ...(year ? { year } : {}),
        ...(num(w["is-referenced-by-count"]) !== undefined ? { citedBy: num(w["is-referenced-by-count"]) } : {}),
        // The page range is what OpenAlex would have given; the card says it is an estimate either way.
        ...(pages ? { pageCount: pages, pagesSource: "openalex" as const } : {}),
      },
    ];
  });
}

/** Podcast episodes from Apple's directory, each linked to its page there. The words and the running time only: no artwork, no previews. */
export async function applePodcasts(query: string, n: number): Promise<SourceResult[]> {
  const p = new URLSearchParams({ term: query, media: "podcast", entity: "podcastEpisode", limit: String(n) });
  const data = (await ask("Apple Podcasts", `https://itunes.apple.com/search?${p}`)) as { results?: unknown };
  return list(data?.results).flatMap((e): SourceResult[] => {
    const url = str(e.trackViewUrl)?.replace(/&(amp;)?uo=\d+$/, "");
    const title = str(e.trackName);
    if (!url || !/^https:\/\/podcasts\.apple\.com\//.test(url) || !title) return [];
    const about = plainText(e.description ?? e.shortDescription);
    const ms = num(e.trackTimeMillis);
    return [
      {
        url,
        title,
        snippet: about.slice(0, 600),
        description: about.slice(0, 4_000),
        publishedDate: str(e.releaseDate) ?? null,
        author: null,
        text: null,
        source: "podcast",
        kind: "podcast",
        engines: ["apple_podcasts"],
        show: str(e.collectionName),
        durationSec: ms && ms > 0 ? Math.round(ms / 1000) : null,
      },
    ];
  });
}

/** Videos from PeerTube sites, by SepiaSearch, the index PeerTube's makers keep. No picture is taken along: it would be fetched from a stranger's server. */
export async function peertubeSearch(query: string, n: number): Promise<SourceResult[]> {
  const p = new URLSearchParams({ search: query, count: String(n), nsfw: "false", isLive: "false", sort: "-match" });
  const data = (await ask("SepiaSearch", `https://sepiasearch.org/api/v1/search/videos?${p}`)) as { data?: unknown };
  return list(data?.data).flatMap((v): SourceResult[] => {
    const url = str(v.url);
    const title = str(v.name);
    if (!url || !/^https:\/\/[^/]+\//.test(url) || !title || v.nsfw === true || v.isLive === true) return [];
    const about = plainText(v.description ?? v.truncatedDescription);
    return [
      {
        url,
        title,
        snippet: about.slice(0, 600),
        description: about.slice(0, 4_000),
        publishedDate: str(v.publishedAt) ?? null,
        author: null,
        text: null,
        source: "video",
        kind: "video",
        engines: ["peertube"],
        platform: "PeerTube",
        channel: str((v.channel as { displayName?: unknown } | undefined)?.displayName),
        durationSec: num(v.duration) || null,
      },
    ];
  });
}

/** Wikipedia in the reader's language. Its search says how many words an article has, which is all this app wants to know. */
export async function wikipediaSearch(query: string, n: number, language: string, page = 1): Promise<SourceResult[]> {
  const lang = /^[a-z]{2,3}(?=-|$)/.exec(language.toLowerCase())?.[0] ?? "en";
  const p = new URLSearchParams({ action: "query", list: "search", srsearch: query, srlimit: String(n), sroffset: String((page - 1) * n), srprop: "snippet|wordcount|timestamp", format: "json", formatversion: "2" });
  const data = (await ask("Wikipedia", `https://${lang}.wikipedia.org/w/api.php?${p}`)) as { query?: { search?: unknown }; error?: { code?: unknown } };
  if (!data?.query) throw new Error(`Wikipedia: ${String(data?.error?.code ?? "no answer").slice(0, 60)}`);
  return list(data.query.search).flatMap((a): SourceResult[] => {
    const title = str(a.title);
    if (!title) return [];
    return [
      {
        url: `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_")).replace(/%2F/g, "/").replace(/%3A/g, ":").replace(/%2C/g, ",")}`,
        title,
        snippet: plainText(a.snippet),
        publishedDate: str(a.timestamp) ?? null,
        author: null,
        text: null,
        source: "wikipedia",
        ...(num(a.wordcount) ? { words: num(a.wordcount) } : {}),
      },
    ];
  });
}
