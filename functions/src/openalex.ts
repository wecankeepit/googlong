import { db, sha1 } from "./common.js";
import { openAlexAuth } from "./lengthLookup.js";

const OA_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OA_TIMEOUT_MS = 4_000;

/**
 * No personal address is sent to OpenAlex, as with Open Library. Its key (`openAlexAuth`, a header)
 * goes where the function declares the secret; without it the request is anonymous.
 */
const OA_HEADERS = { accept: "application/json", "user-agent": "googlong/1.0 (+https://your-project-id.web.app)" };

/** A page range this long is a data error, not a paper. */
const MAX_PAGES = 400;
/** Forms that really do run to a single page; anything else claiming one page is missing data. */
const SHORT_FORM = /letter|editorial|comment|erratum|correction|note|review/i;

export const PAPER_WORDS_PER_PAGE = 450;

const DOI_RE = /10\.\d{4,9}\/[^\s"'<>&?#]+/;

/** One author of a work, as OpenAlex knows them. */
export interface OaAuthor {
  /** "A5023888391" — the OpenAlex author id, with its URL prefix stripped. */
  id?: string;
  orcid?: string;
  name?: string;
}

export interface OaWork {
  /** OpenAlex work id, for debugging. */
  id?: string;
  doi?: string;
  type?: string;
  /** Open-access copies, in the order they should be tried. */
  pdfUrl?: string;
  oaUrl?: string;
  venue?: string;
  citedBy?: number;
  /** Printed pages from the biblio range, only when the range is believable. */
  pages?: number;
  /** Who wrote it, for placing a paper against a set of authors. */
  authors?: OaAuthor[];
}

export function normalizeTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/[^\p{L}\p{N} ]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function doiIn(...urls: (string | undefined | null)[]): string | null {
  for (const u of urls) {
    const m = u ? DOI_RE.exec(u) : null;
    if (m) return m[0];
  }
  return null;
}

interface RawWork {
  id?: string;
  doi?: string;
  title?: string;
  type?: string;
  open_access?: { oa_url?: string | null };
  best_oa_location?: { pdf_url?: string | null } | null;
  primary_location?: { source?: { display_name?: string } | null } | null;
  cited_by_count?: number;
  biblio?: { first_page?: string; last_page?: string };
  authorships?: {
    author?: { id?: string; orcid?: string | null; display_name?: string };
  }[];
}

/** "https://openalex.org/A5023888391" and "A5023888391" are the same author. */
export function shortAuthorId(id: string): string {
  return id.replace(/^.*\/([AaWw]\d+)$/, "$1");
}

/** "https://orcid.org/0000-0002-1825-0097" → "0000-0002-1825-0097". */
export function shortOrcid(orcid: string): string {
  const m = /(\d{4}-\d{4}-\d{4}-\d{3}[\dXx])/.exec(orcid);
  return m ? m[1].toUpperCase() : orcid.trim();
}

/**
 * A long author list is a particle-physics paper with a thousand names on it, where being one
 * of them says nothing about who did the work. Keeping the first forty also keeps the work
 * document small enough to cache.
 */
const MAX_AUTHORS = 40;

function authorsOf(raw: RawWork): OaAuthor[] | undefined {
  const list = (raw.authorships ?? [])
    .slice(0, MAX_AUTHORS)
    .map((a) => {
      const id = a.author?.id ? shortAuthorId(a.author.id) : undefined;
      const orcid = a.author?.orcid ? shortOrcid(a.author.orcid) : undefined;
      const name = a.author?.display_name?.trim() || undefined;
      return { ...(id ? { id } : {}), ...(orcid ? { orcid } : {}), ...(name ? { name } : {}) };
    })
    .filter((a) => a.id || a.orcid || a.name);
  return list.length ? list : undefined;
}

function pagesOf(raw: RawWork): number | undefined {
  const first = Number(raw.biblio?.first_page);
  const last = Number(raw.biblio?.last_page);
  if (!Number.isFinite(first) || !Number.isFinite(last) || last < first) return undefined;
  const pages = last - first + 1;
  if (pages > MAX_PAGES) return undefined;
  // A one-page range on an article or chapter means OpenAlex has only the opening page, not
  // that the work is one page: HAL files a book chapter as 1, which would estimate 450 words.
  if (pages < 2 && !SHORT_FORM.test(raw.type ?? "")) return undefined;
  return pages;
}

function compact(raw: RawWork): OaWork {
  return {
    id: raw.id,
    doi: raw.doi ?? undefined,
    type: raw.type ?? undefined,
    pdfUrl: raw.best_oa_location?.pdf_url ?? undefined,
    oaUrl: raw.open_access?.oa_url ?? undefined,
    venue: raw.primary_location?.source?.display_name ?? undefined,
    citedBy: typeof raw.cited_by_count === "number" ? raw.cited_by_count : undefined,
    pages: pagesOf(raw),
    authors: authorsOf(raw),
  };
}

/** OpenAlex declined to answer (a 429 or a 5xx): not the same as "no such work", and never cached. */
export const OA_REFUSED = Symbol("openalex refused");

/**
 * One GET. A 2xx is its JSON; a 404 or other 4xx is null (no such work); a 429 or 5xx is
 * `OA_REFUSED`. Until 2026-12-01 every non-2xx was null, and `loadWork` cached it for 30 days, so
 * while OpenAlex refused anonymous queries under load (it did on 2026-12-01) a paper lost its
 * open-access copy, page count and authors for a month.
 */
export async function getJson(url: string, fetchFn: typeof fetch = fetch): Promise<unknown | null | typeof OA_REFUSED> {
  const res = await fetchFn(url, { headers: { ...OA_HEADERS, ...openAlexAuth(new URL(url).hostname) }, signal: AbortSignal.timeout(OA_TIMEOUT_MS) });
  if (res.status === 429 || res.status >= 500) return OA_REFUSED;
  if (!res.ok) return null;
  return res.json();
}

/**
 * The OpenAlex record for one paper: by DOI when a URL carries one, else by title, accepting a
 * title hit only on an exact normalized match. Cached for 30 days; a miss is cached too, so a
 * paper OpenAlex does not know is not looked up again on every search.
 *
 * The title has to be normalized before it is sent: a "?" in "Punctuation as Rhetorical
 * Notation? From Colon to Semicolon" breaks `title.search` outright, and passing titles raw
 * cost two of ten resolutions when measured 2026-09-06.
 */
export async function loadWork(
  url: string,
  pdfUrl: string | undefined,
  title: string,
  /** A DOI a source stated outright, which beats scraping one out of a URL. */
  knownDoi?: string
): Promise<OaWork | null> {
  const doi = (knownDoi && DOI_RE.exec(knownDoi)?.[0]) || doiIn(url, pdfUrl);
  // `a2`: works cached before authorships were kept hold no authors, and would go on being
  // served authorless for thirty days, which reads as "no laureate wrote this".
  const key = sha1(`a2|${doi ? `doi:${doi}` : `title:${normalizeTitle(title)}`}`);
  const ref = db.collection("openalex").doc(key);
  try {
    const snap = await ref.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < OA_TTL_MS) return (d.work as OaWork) ?? null;
    }
  } catch (e) {
    console.warn("openalex cache read failed", e instanceof Error ? e.message : e);
  }

  let work: OaWork | null = null;
  let refused = false;
  const ask = async (url: string) => {
    const r = await getJson(url);
    if (r === OA_REFUSED) {
      refused = true;
      return null;
    }
    return r;
  };
  try {
    if (doi) {
      const raw = (await ask(`https://api.openalex.org/works/https://doi.org/${doi}`)) as RawWork | null;
      if (raw?.id) work = compact(raw);
    }
    if (!work && title.trim()) {
      const q = normalizeTitle(title).slice(0, 200);
      const data = (await ask(
        `https://api.openalex.org/works?filter=title.search:${encodeURIComponent(q)}&per-page=3`
      )) as { results?: RawWork[] } | null;
      const want = normalizeTitle(title);
      const hit = (data?.results ?? []).find((r) => normalizeTitle(r.title ?? "") === want);
      if (hit) work = compact(hit);
    }
  } catch (e) {
    console.warn("openalex lookup failed", title.slice(0, 60), e instanceof Error ? e.message : e);
    return null;
  }

  // A miss after a refusal is not a miss: the next search asks again.
  if (!work && refused) return null;
  await ref.set({ work, title, doi: doi ?? null, fetchedAt: Date.now() }).catch((e) => {
    console.warn("openalex cache write failed", e instanceof Error ? e.message : e);
  });
  return work;
}
