
export const LENGTH_UA = "googlong-lengths/1 (+https://your-project-id.web.app)";

let callersKey: (() => string) | null = null;
export function openAlexKeyFrom(read: () => string) {
  callersKey = read;
}
export const OPENALEX_HOST = "api.openalex.org";
export function openAlexAuth(host: string = OPENALEX_HOST, env?: Record<string, string | undefined>): Record<string, string> {
  // Through globalThis: the web's build compiles this file too, and a browser has no `process`.
  const e = env ?? (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  // In the visitors' lane the caller's own key, which index.ts knows how to find.
  const k = (env ? e.OPENALEX_API_KEY : callersKey ? callersKey() : e.OPENALEX_API_KEY)?.trim();
  return k && host === OPENALEX_HOST ? { Authorization: `Bearer ${k}` } : {};
}

/** Minimum gap between calls to one host. Apple's public search: at most one every 3 s. */
/**
 * The longest one catalogue call may take. Until 2026-12-01 there was none: on the first signed-in
 * search with estimates (2026-11-30) lookups took 31 s and 59 s, and one ran into the callable's 60 s
 * limit, so its hit got no answer at all.
 */
export const FETCH_TIMEOUT_MS = 8_000;

export const PACE_MS: Record<string, number> = {
  "itunes.apple.com": 3_000,
  "api.crossref.org": 1_000,
  "api.openalex.org": 1_000,
  "openlibrary.org": 1_000,
  "www.wikidata.org": 1_000,
};

// ---------- what a hit carries, and what it is ----------

/** The fields of a search hit this module reads. Everything else a hit carries is ignored. */
export interface HitFields {
  kind?: string | null;
  source?: string | null;
  title?: string | null;
  url?: string | null;
  show?: string | null;
  author?: string | null;
  venue?: string | null;
  year?: number | null;
  snippet?: string | null;
  publishedDate?: string | null;
  doi?: string | null;
  film?: { title?: string | null; year?: number | null; season?: number | null; episode?: number | null; wikidata?: string | null } | null;
}

export type Identity =
  | { type: "podcast-episode"; show: string; episode: string; date: string | null }
  | { type: "article"; title: string; doi: string | null; year: number | null }
  | { type: "book"; title: string; author: string | null; year: number | null }
  | { type: "talk"; title: string }
  | { type: "film"; title: string; year: number | null; wikidata: string | null }
  | { type: "tv-episode"; series: string; year: number | null; season: number; episode: number; wikidata: string | null }
  | { type: "web-page"; title: string };

const hostOf = (u: string | null | undefined): string => {
  try {
    return new URL(u ?? "").hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
};
const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
/** "Hitch (2005)" → "Hitch", 2005. */
function splitYear(title: string): { title: string; year: number | null } {
  const m = /^(.*?)\s*\((\d{4})\)\s*$/.exec(title);
  return m ? { title: m[1].trim(), year: Number(m[2]) } : { title, year: null };
}
/** The first author's surname from a Scholar-style "B Pease, A Pease" or "Elizabeth Kuhnke". */
function firstSurname(author: string | null | undefined): string | null {
  const first = clean(author).split(/,|;| and /)[0]?.replace(/…$/, "").trim();
  if (!first) return null;
  const parts = first.split(" ").filter((p) => p.length > 1 || /[a-z]/i.test(p));
  const last = parts[parts.length - 1];
  return last && last.length > 1 ? last : null;
}
const yearOf = (h: HitFields): number | null => {
  if (typeof h.year === "number" && h.year > 1000) return h.year;
  const m = /^(\d{4})/.exec(h.publishedDate ?? "");
  return m ? Number(m[1]) : null;
};

/**
 * What the hit is, from the fields it carries alone. Order matters: a Scholar "paper" whose URL is a
 * Google Books or Open Library page is a book; one filmed at a talk is a talk; a film hit with a
 * season and episode is a TV episode.
 */
export function identify(h: HitFields): Identity {
  const kind = (h.kind ?? h.source ?? "").toLowerCase();
  const title = clean(h.title);
  const host = hostOf(h.url);
  if (kind === "podcast" && clean(h.show)) {
    const show = clean(h.show);
    // Tapesearch titles read "Show - Episode": the show prefix is not part of the episode's title.
    const ep = title.toLowerCase().startsWith(`${show.toLowerCase()} - `) ? title.slice(show.length + 3) : title;
    return { type: "podcast-episode", show, episode: clean(ep), date: h.publishedDate ?? null };
  }
  if (h.film && (kind === "film" || kind === "tv" || kind === "broadcast")) {
    const f = h.film;
    const series = splitYear(clean(f.title) || title);
    if (typeof f.season === "number" && typeof f.episode === "number") {
      return { type: "tv-episode", series: series.title, year: f.year ?? series.year, season: f.season, episode: f.episode, wikidata: f.wikidata ?? null };
    }
    return { type: "film", title: series.title, year: f.year ?? series.year, wikidata: f.wikidata ?? null };
  }
  if (kind === "book" || /^books\.google\./.test(host) || host === "openlibrary.org") {
    return { type: "book", title: title.split(":")[0].trim() || title, author: firstSurname(h.author), year: yearOf(h) };
  }
  if (/^Filmed\b/i.test(clean(h.venue)) || host === "ted.com" || /(^|\.)youtube\.com$|^youtu\.be$|^vimeo\.com$/.test(host)) {
    return { type: "talk", title };
  }
  if (kind === "paper" || h.doi || host === "doi.org" || host === "dx.doi.org" || host === "arxiv.org") {
    return { type: "article", title, doi: clean(h.doi) || doiFromUrl(h.url) || null, year: yearOf(h) };
  }
  return { type: "web-page", title };
}

function doiFromUrl(u: string | null | undefined): string | null {
  const m = /\b(10\.\d{4,9}\/[^\s?#]+)/.exec(decodeURIComponentSafe(u ?? ""));
  return m ? m[1].replace(/[.)]+$/, "") : null;
}
function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------- matching ----------

/** Lower case, no accents, punctuation as spaces, collapsed. */
export function norm(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * How alike two titles are, 0 to 1: 1 when equal after `norm`; otherwise the share of the shorter
 * title's words found in the longer, scaled by how near their lengths are. A Scholar title cut with
 * "…" still matches its full form; a different episode of the same show does not.
 */
export function titleMatch(a: string, b: string): number {
  const x = norm(a.replace(/…$/, ""));
  const y = norm(b.replace(/…$/, ""));
  if (!x || !y) return 0;
  if (x === y) return 1;
  const xs = x.split(" ");
  const ys = y.split(" ");
  const [short, long] = xs.length <= ys.length ? [xs, ys] : [ys, xs];
  const pool = new Map<string, number>();
  for (const w of long) pool.set(w, (pool.get(w) ?? 0) + 1);
  let hit = 0;
  for (const w of short) {
    const n = pool.get(w) ?? 0;
    if (n > 0) {
      hit++;
      pool.set(w, n - 1);
    }
  }
  const cover = hit / short.length;
  // A truncated title ("…") may be much shorter than the full one; otherwise lengths must be near.
  const truncated = /…$/.test(a) || /…$/.test(b);
  const near = truncated ? 1 : short.length / long.length;
  return cover * Math.sqrt(near);
}

/** Words that mark a rerun or a compilation of an episode, not the episode itself. */
const RERUN = /^(selects?|encore|rerun|re-?broadcast|replay|best of|classic|from the archive|vault)\b|\b(rebroadcast|encore presentation)\b/i;

// ---------- what a lookup returns ----------

export interface LengthEstimate {
  unit: "minutes" | "words" | "pages";
  value: number;
  low: number;
  high: number;
  evidence: { source: string; what: string; url: string };
  matchedTitle: string;
}

export interface Net {
  /** A JSON GET; resolves null on any network failure or non-2xx after one back-off. */
  getJson(url: string): Promise<unknown | null>;
}

export interface Adapter {
  name: string;
  applies(id: Identity): boolean;
  lookup(id: Identity, net: Net): Promise<LengthEstimate | null>;
}

const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const str = (x: unknown) => (typeof x === "string" ? x : "");
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);

// ---------- Apple podcasts ----------

/**
 * Apple's public search (`itunes.apple.com/search?entity=podcastEpisode`), term = show + episode with
 * punctuation removed (a title with a comma, "Episode 1,222", was missed with it in). A candidate
 * must be in a show matching the hit's (0.8) with a title matching the episode's (0.85), and not a
 * rerun ("Selects:", "Encore") unless the hit's own title is one. With the hit's date, only candidates
 * released within 7 days count; without it, the matches must agree within 10%. Otherwise null.
 *
 * `trackTimeMillis` is the file's length, which can differ from what a listener hears: a source
 * disagreed on one episode (Apple 21.7 min, Tapesearch 22, the player 29:52 with ads inserted). So
 * the range runs from 0.95 to 1.4 of it.
 */
export const apple: Adapter = {
  name: "apple",
  applies: (id) => id.type === "podcast-episode",
  async lookup(id, net) {
    if (id.type !== "podcast-episode") return null;
    const term = norm(`${id.show} ${id.episode}`).slice(0, 200);
    const u = `https://itunes.apple.com/search?${new URLSearchParams({ term, entity: "podcastEpisode", limit: "25", media: "podcast" })}`;
    const body = obj(await net.getJson(u));
    const hitIsRerun = RERUN.test(id.episode);
    let cands = arr(body?.results)
      .map(obj)
      .filter((r): r is Record<string, unknown> => !!r && num(r.trackTimeMillis) !== null && num(r.trackTimeMillis)! > 0)
      .filter((r) => titleMatch(str(r.collectionName), id.show) >= 0.8 && titleMatch(str(r.trackName), id.episode) >= 0.85)
      .filter((r) => hitIsRerun || !RERUN.test(str(r.trackName)));
    if (id.date) {
      const t = Date.parse(id.date);
      if (Number.isFinite(t)) cands = cands.filter((r) => Math.abs(Date.parse(str(r.releaseDate)) - t) <= 7 * 86_400_000);
    }
    if (!cands.length) return null;
    const mins = cands.map((r) => num(r.trackTimeMillis)! / 60_000);
    if (Math.max(...mins) > 1.1 * Math.min(...mins)) return null;
    const best = cands[0];
    const v = mins[0];
    return {
      unit: "minutes",
      value: v,
      low: v * 0.95,
      high: v * 1.4,
      evidence: { source: "Apple Podcasts search", what: `trackTimeMillis ${num(best.trackTimeMillis)} (${v.toFixed(1)} min)`, url: str(best.trackViewUrl) || u },
      matchedTitle: `${str(best.collectionName)} — ${str(best.trackName)}`,
    };
  },
};

// ---------- page ranges: Crossref and OpenAlex ----------

/** "123-145", "e123-e130", "S12–S19" → 23, 8, 8. Null for one page or nonsense. */
export function pagesFromRange(first: string, last?: string): number | null {
  let a = first;
  let b = last;
  if (b === undefined) {
    const m = /^\s*([A-Za-z]*)(\d+)\s*[-–—]\s*([A-Za-z]*)(\d+)\s*$/.exec(first);
    if (!m) return null;
    a = m[2];
    b = m[4];
  } else {
    a = /(\d+)\s*$/.exec(first)?.[1] ?? "";
    b = /(\d+)\s*$/.exec(b)?.[1] ?? "";
  }
  const x = Number(a);
  let y = Number(b);
  if (!Number.isInteger(x) || !Number.isInteger(y) || !a || !b) return null;
  // "1123-45" written short.
  if (y < x && b.length < a.length) y = Number(a.slice(0, a.length - b.length) + b);
  const n = y - x + 1;
  return n >= 2 && n <= 1_500 ? n : null;
}

function yearOk(id: { year: number | null }, y: number | null): boolean {
  return id.year === null || y === null || Math.abs(id.year - y) <= 1;
}

/** Crossref: by DOI when the hit carries one, else a bibliographic query; the title must match (0.9) and the year (±1). */
export const crossref: Adapter = {
  name: "crossref",
  applies: (id) => id.type === "article",
  async lookup(id, net) {
    if (id.type !== "article") return null;
    const select = "DOI,title,page,issued,container-title";
    const items = id.doi
      ? [obj(obj(await net.getJson(`https://api.crossref.org/works/${encodeURIComponent(id.doi)}`))?.message)]
      : arr(obj(obj(await net.getJson(`https://api.crossref.org/works?${new URLSearchParams({ "query.bibliographic": id.title, rows: "5", select })}`))?.message)?.items).map(obj);
    for (const it of items) {
      if (!it) continue;
      const t = str(arr(it.title)[0]);
      const y = num(arr(arr(obj(it.issued)?.["date-parts"])[0])[0]);
      if (!id.doi && (titleMatch(t, id.title) < 0.9 || !yearOk(id, y))) continue;
      const pages = pagesFromRange(str(it.page));
      if (!pages) continue;
      return {
        unit: "pages",
        value: pages,
        low: pages,
        high: pages,
        evidence: { source: "Crossref", what: `page ${str(it.page)}${str(arr(it["container-title"])[0]) ? ` in ${str(arr(it["container-title"])[0])}` : ""}`, url: `https://doi.org/${str(it.DOI)}` },
        matchedTitle: t,
      };
    }
    return null;
  },
};

export const openalex: Adapter = {
  name: "openalex",
  applies: (id) => id.type === "article",
  async lookup(id, net) {
    if (id.type !== "article") return null;
    if (id.doi) {
      const w = obj(await net.getJson(`https://api.openalex.org/works/doi:${encodeURIComponent(id.doi)}?select=id,doi,title,publication_year,biblio`));
      const b = w && obj(w.biblio);
      const pages = b && str(b.first_page) && str(b.last_page) ? pagesFromRange(str(b.first_page), str(b.last_page)) : null;
      // The DOI is the identity, so no title test; a work without page numbers falls through to nothing.
      if (w && pages) {
        return {
          unit: "pages",
          value: pages,
          low: pages,
          high: pages,
          evidence: { source: "OpenAlex", what: `biblio pages ${str(b!.first_page)}–${str(b!.last_page)}`, url: str(w.id) },
          matchedTitle: str(w.title),
        };
      }
      if (w) return null;
    }
    const u = `https://api.openalex.org/works?${new URLSearchParams({ search: id.title.replace(/…$/, ""), "per-page": "5", select: "id,doi,title,publication_year,biblio" })}`;
    for (const w of arr(obj(await net.getJson(u))?.results).map(obj)) {
      if (!w) continue;
      if (titleMatch(str(w.title), id.title) < 0.9 || !yearOk(id, num(w.publication_year))) continue;
      const b = obj(w.biblio);
      const pages = b && str(b.first_page) && str(b.last_page) ? pagesFromRange(str(b.first_page), str(b.last_page)) : null;
      if (!pages) continue;
      return {
        unit: "pages",
        value: pages,
        low: pages,
        high: pages,
        evidence: { source: "OpenAlex", what: `biblio pages ${str(b!.first_page)}–${str(b!.last_page)}`, url: str(w.id) },
        matchedTitle: str(w.title),
      };
    }
    return null;
  },
};

// ---------- Open Library ----------

/**
 * Open Library's search: the title (before any subtitle) must match (0.9) and, when the hit names an
 * author, that surname must be among the work's authors. `number_of_pages_median` across editions;
 * the range is ±15%, since editions of one work differ by about that.
 */
export const openLibrary: Adapter = {
  name: "openlibrary",
  applies: (id) => id.type === "book",
  async lookup(id, net) {
    if (id.type !== "book") return null;
    const q: Record<string, string> = { title: id.title, limit: "5", fields: "key,title,author_name,number_of_pages_median,first_publish_year" };
    if (id.author) q.author = id.author;
    for (const d of arr(obj(await net.getJson(`https://openlibrary.org/search.json?${new URLSearchParams(q)}`))?.docs).map(obj)) {
      if (!d) continue;
      if (titleMatch(str(d.title).split(":")[0], id.title) < 0.9) continue;
      if (id.author && !arr(d.author_name).some((a) => norm(str(a)).split(" ").includes(norm(id.author!)))) continue;
      const pages = num(d.number_of_pages_median);
      if (!pages || pages < 10) continue;
      return {
        unit: "pages",
        value: pages,
        low: pages * 0.85,
        high: pages * 1.15,
        evidence: { source: "Open Library", what: `number_of_pages_median ${pages}`, url: `https://openlibrary.org${str(d.key)}` },
        matchedTitle: str(d.title),
      };
    }
    return null;
  },
};

// ---------- Wikidata: films and TV episodes ----------

/** Classes a film hit may be an instance of: film, feature film, short, animated, TV film, documentary. */
const FILM_CLASSES = new Set(["Q11424", "Q24869", "Q24862", "Q202866", "Q506240", "Q93204", "Q229390"]);
/** Classes a TV series hit may be an instance of. */
const SERIES_CLASSES = new Set(["Q5398426", "Q1259759", "Q526877", "Q581714", "Q117467246", "Q21191270"]);
/** Wikidata units for P2047 duration. */
const UNIT_MINUTES: Record<string, number> = { Q7727: 1, Q25235: 60, Q11574: 1 / 60 };

function claimIds(e: Record<string, unknown>, p: string): string[] {
  return arr(obj(e.claims)?.[p]).map((c) => str(obj(obj(obj(obj(c)?.mainsnak)?.datavalue)?.value)?.id)).filter(Boolean);
}
function claimYear(e: Record<string, unknown>, p: string): number[] {
  return arr(obj(e.claims)?.[p])
    .map((c) => /^[+-](\d{4})/.exec(str(obj(obj(obj(obj(c)?.mainsnak)?.datavalue)?.value)?.time))?.[1])
    .filter(Boolean)
    .map(Number);
}
/** P2047 in minutes, when stated once (or all statements agree within 10%). */
function durationMinutes(e: Record<string, unknown>): number | null {
  const vals = arr(obj(e.claims)?.P2047)
    .map((c) => obj(obj(obj(obj(c)?.mainsnak)?.datavalue)?.value))
    .map((v) => {
      const unit = str(v?.unit).split("/").pop() ?? "";
      const amt = Number(str(v?.amount));
      return UNIT_MINUTES[unit] !== undefined && Number.isFinite(amt) ? amt * UNIT_MINUTES[unit] : null;
    })
    .filter((x): x is number => x !== null && x > 0);
  if (!vals.length) return null;
  if (Math.max(...vals) > 1.1 * Math.min(...vals)) return null;
  return vals[0];
}
/** The English label, else the default-language ("mul") one: many items now carry only the latter. */
const label = (e: Record<string, unknown>) => str(obj(obj(e.labels)?.en)?.value) || str(obj(obj(e.labels)?.mul)?.value);

async function entities(net: Net, ids: string[]): Promise<Record<string, unknown>[]> {
  if (!ids.length) return [];
  const u = `https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: "wbgetentities", ids: ids.join("|"), props: "claims|labels", languages: "en|mul", format: "json" })}`;
  return Object.values(obj(obj(await net.getJson(u))?.entities) ?? {}).map(obj).filter((x): x is Record<string, unknown> => !!x);
}
async function searchIds(net: Net, title: string): Promise<string[]> {
  const u = `https://www.wikidata.org/w/api.php?${new URLSearchParams({ action: "wbsearchentities", search: title, language: "en", type: "item", limit: "10", format: "json" })}`;
  return arr(obj(await net.getJson(u))?.search).map((s) => str(obj(s)?.id)).filter(Boolean);
}

/**
 * Wikidata `P2047` (duration). A film: by the hit's own Wikidata id when it carries one, else a label
 * search on the title with any "(YYYY)" taken off, kept only to films (P31) of the right year (P577,
 * ±1) whose label matches; more than one left is null. A TV episode: the series' stated duration,
 * which is a typical episode's, with a ±25% range — Wikidata rarely states one episode's.
 */
export const wikidata: Adapter = {
  name: "wikidata",
  applies: (id) => id.type === "film" || id.type === "tv-episode",
  async lookup(id, net) {
    if (id.type !== "film" && id.type !== "tv-episode") return null;
    const title = id.type === "film" ? id.title : id.series;
    const classes = id.type === "film" ? FILM_CLASSES : SERIES_CLASSES;
    let found: Record<string, unknown>[] = [];
    let note = "";
    // The hit's own Wikidata id is used only when it is of the right class and states a duration.
    // A search resolved "Independence Day (1996)" to Q6016025, a video game (2026-11-25): trusting it
    // left the film unmeasured. Otherwise the title-and-year search below decides.
    if (id.wikidata) {
      found = (await entities(net, [id.wikidata])).filter((e) => claimIds(e, "P31").some((c) => classes.has(c)) && durationMinutes(e) !== null);
      if (!found.length) note = ` (the hit's Wikidata id ${id.wikidata} is not a ${id.type === "film" ? "film" : "series"} with a duration; found by title and year)`;
    }
    if (!found.length) {
      const ents = await entities(net, (await searchIds(net, title)).slice(0, 10));
      found = ents.filter(
        (e) => claimIds(e, "P31").some((c) => classes.has(c)) && titleMatch(label(e), title) >= 0.9 && (id.year === null || claimYear(e, id.type === "film" ? "P577" : "P580").concat(claimYear(e, "P577")).some((y) => Math.abs(y - id.year!) <= 1))
      );
    }
    const withDur = found.filter((e) => durationMinutes(e) !== null);
    if (withDur.length !== 1) return null;
    const e = withDur[0];
    const v = durationMinutes(e)!;
    const qid = str(e.id);
    return {
      unit: "minutes",
      value: v,
      low: id.type === "film" ? v : v * 0.75,
      high: id.type === "film" ? v * 1.05 : v * 1.25,
      evidence: { source: "Wikidata", what: (id.type === "film" ? `P2047 duration ${v} min` : `series P2047 duration ${v} min (a typical episode, not S${id.season}E${id.episode} itself)`) + note, url: `https://www.wikidata.org/wiki/${qid}` },
      matchedTitle: label(e),
    };
  },
};

export const ADAPTERS: Adapter[] = [apple, crossref, openalex, openLibrary, wikidata];

/** The adapters that apply to an identity, in order. */
export const adaptersFor = (id: Identity) => ADAPTERS.filter((a) => a.applies(id));

// ---------- the network, paced and honest ----------

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
export const realClock: Clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

/**
 * A `Net` over a fetch: the one User-Agent, one call at a time per host at its `PACE_MS`, and one
 * back-off on 429 or 503 (Retry-After when given, else 10 s, at most 60 s). Any other failure is null.
 * Each call gives up after `timeoutMs` (`FETCH_TIMEOUT_MS`); a timeout or a network error counts in
 * `failed`, a refusal in `limited`, so the caller can tell "no answer" from "no such thing".
 */
export function pacedNet(
  fetchFn: (url: string, init: { headers: Record<string, string>; signal?: AbortSignal }) => Promise<{ status: number; headers?: { get(n: string): string | null }; json(): Promise<unknown> }>,
  clock: Clock = realClock,
  /**
   * `waitOnLimit: false` answers a 429 or 503 at once with null and counts it in `limited` instead of
   * waiting it out — what a callable wants: it never sits in a back-off, and the caller does not
   * cache a refusal as an answer.
   */
  opts: { waitOnLimit?: boolean; timeoutMs?: number } = {}
): Net & { calls: number; limited: number; failed: number } {
  const next = new Map<string, number>();
  /** With `waitOnLimit: false`: a host that refused is not asked again until this time (epoch ms). */
  const refusedUntil = new Map<string, number>();
  const waitOut = opts.waitOnLimit ?? true;
  const timeoutMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  const self = {
    calls: 0,
    limited: 0,
    failed: 0,
    async getJson(url: string): Promise<unknown | null> {
      const host = new URL(url).hostname;
      // A host inside its refusal window answers "no answer" at once. Until 2026-12-01 the window was
      // folded into the pacing slot, so every later call slept out the rest of it: lookups of 20 s and
      // 45 s after one OpenAlex 429.
      if (!waitOut && (refusedUntil.get(host) ?? 0) > clock.now()) {
        self.limited++;
        return null;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const gap = PACE_MS[host] ?? 1_000;
        const t = clock.now();
        const at = Math.max(t, next.get(host) ?? 0);
        next.set(host, at + gap);
        if (at > t) await clock.sleep(at - t);
        self.calls++;
        let res;
        try {
          res = await fetchFn(url, { headers: { "User-Agent": LENGTH_UA, Accept: "application/json", ...openAlexAuth(host) }, signal: AbortSignal.timeout(timeoutMs) });
        } catch {
          // A timeout or a dropped connection is not an answer: counted, so the caller does not cache it.
          self.failed++;
          return null;
        }
        if ((res.status === 429 || res.status === 503) && !waitOut) {
          self.limited++;
          const ra = Number(res.headers?.get("retry-after"));
          refusedUntil.set(host, clock.now() + Math.min(60_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 60_000));
          return null;
        }
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          const ra = Number(res.headers?.get("retry-after"));
          const wait = Math.min(60_000, Number.isFinite(ra) && ra > 0 ? ra * 1000 : 10_000);
          next.set(host, clock.now() + wait);
          continue;
        }
        if (res.status < 200 || res.status >= 300) return null;
        try {
          return await res.json();
        } catch {
          return null;
        }
      }
      return null;
    },
  };
  return self;
}

/**
 * The cache key of a hit's identity: what the thing is, not the query that found it, so every search
 * that finds the same episode or paper shares one answer. A podcast's key leaves out the date, so a
 * duration the mini states for an episode (`enrich.ts`) is found by a later search of it. Null for a
 * web page or a talk: no catalogue answers for them, so there is nothing to cache.
 */
export function lengthKey(id: Identity): string | null {
  switch (id.type) {
    case "podcast-episode":
      return `podcast|${norm(id.show)}|${norm(id.episode)}`;
    case "article":
      return id.doi ? `doi|${id.doi.toLowerCase()}` : `article|${norm(id.title.replace(/…$/, ""))}|${id.year ?? ""}`;
    case "book":
      return `book|${norm(id.title)}|${norm(id.author ?? "")}`;
    case "film":
      return `film|${norm(id.title)}|${id.year ?? ""}`;
    case "tv-episode":
      return `tv|${norm(id.series)}|${id.year ?? ""}|${id.season}|${id.episode}`;
    default:
      return null;
  }
}

/**
 * Which adapter's answer to trust first for an identity, from the trial of 2026-11-25 (PLAN): OpenAlex
 * before Crossref on articles (1.39x against 1.52x on full texts); the only one that applies elsewhere.
 */
export const PREFERENCE: Record<Identity["type"], string[]> = {
  "podcast-episode": ["apple"],
  article: ["openalex", "crossref"],
  book: ["openlibrary"],
  film: ["wikidata"],
  "tv-episode": ["wikidata"],
  talk: [],
  "web-page": [],
};

/** The best of `lookupAll`'s answers by `PREFERENCE`; null when none answered. */
export function bestEstimate(identity: Identity, results: { adapter: string; estimate: LengthEstimate | null }[]): (LengthEstimate & { adapter: string }) | null {
  for (const name of PREFERENCE[identity.type]) {
    const r = results.find((x) => x.adapter === name && x.estimate);
    if (r?.estimate) return { ...r.estimate, adapter: name };
  }
  return null;
}

/** Every adapter that applies, each with its own answer or null; the caller decides which to trust. */
export async function lookupAll(h: HitFields, net: Net): Promise<{ identity: Identity; results: { adapter: string; estimate: LengthEstimate | null }[] }> {
  const identity = identify(h);
  const results: { adapter: string; estimate: LengthEstimate | null }[] = [];
  for (const a of adaptersFor(identity)) results.push({ adapter: a.name, estimate: await a.lookup(identity, net).catch(() => null) });
  return { identity, results };
}
