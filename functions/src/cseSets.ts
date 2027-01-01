import { db } from "./common.js";
import type { SourceName } from "./adapters/types.js";

const TTL_MS = 10 * 60 * 1000;

export type CseModality = "web" | "video" | "film" | "paper";
export const CSE_MODALITIES: CseModality[] = ["web", "video", "film", "paper"];

/**
 * Which modality each source's results belong to.
 *
 * Two jobs, and they have to agree or the app contradicts itself: fusion merges within a
 * modality before merging across, and cse mode windows a modality against a curated list. A
 * source whose modality is not one of `CSE_MODALITIES` — books, podcasts, TV news — has no list
 * that could window it, which is exactly why cse mode cannot search it.
 */
export const MODALITIES: Record<string, SourceName[]> = {
  web: ["exa", "google", "marginalia", "wikipedia"],
  video: ["video", "captions"],
  paper: ["scholar", "ia_scholar"],
  // Film is its own modality, as books are beside web: a transcript is not a video.
  film: ["film"],
  books: ["books"],
  podcast: ["podcast"],
  tv: ["tv"],
  // Books, audio and video in one list: its own modality, so ticking it cannot outvote theirs.
  archive: ["archive"],
};

/** The modality a source is windowed by in cse mode, or null when nothing curates it. */
export function curatedModality(src: SourceName): CseModality | null {
  for (const m of CSE_MODALITIES) {
    if ((MODALITIES[m] ?? []).includes(src)) return m;
  }
  return null;
}

export function cseSourcePlan(
  requested: SourceName[],
  cseSets: Record<CseModality, string>
): { searched: SourceName[]; skipped: SourceName[] } {
  const searched: SourceName[] = [];
  const skipped: SourceName[] = [];
  for (const src of requested) {
    const m = curatedModality(src);
    (m !== null && (cseSets[m] ?? "none") !== "none" ? searched : skipped).push(src);
  }
  return { searched, skipped };
}

/**
 * What a set's entries *are*. Both paper sets have modality "paper" but place a hit
 * differently: one is a list of people, and a paper is in it if one of its authors is; the
 * other is a list of papers, and a paper is in it if it is one of them. The user's framing —
 * "written by a laureate" against "a prize-winning paper" — is exactly this distinction, and
 * it has to be on the set rather than guessed from its id.
 */
/** An inclusive 1-based rank window over a set. */
export interface CseWindow {
  min: number;
  max: number;
}

export type CseMatchOn = "domain" | "channel" | "work" | "author";

/** One entry of a curated set. `key` is what a hit is matched against, per modality. */
export interface CseEntry {
  rank: number;
  /**
   * Root domain (web), YouTube channel id (video), "title|year" (film), a DOI or "title|year"
   * (a paper set of works), or a normalized personal name (a paper set of authors).
   */
  key: string;
  label?: string;
  extra?: Record<string, unknown>;
}

export interface CseSet {
  id: string;
  modality: CseModality;
  label: string;
  version: string;
  rankBy: string;
  /** How entries place a hit. Older set documents predate the field and are read by modality. */
  matchOn: CseMatchOn;
  count: number;
  entries: CseEntry[];
  /** Built on load: key to entry, for the O(1) lookup the filter does per hit. */
  byKey: Map<string, CseEntry>;
  /**
   * The same entries under whatever stronger identifiers they carry — "imdb:tt0170016",
   * "wd:Q131864". A name is the weakest way to match a work: an Oscars set names films by
   * their official Wikidata label ("Dr. Seuss' How the Grinch Stole Christmas") while an
   * archive uses the common one, so title matching alone dropped every Grinch hit. An id
   * matches or it does not.
   */
  byAlt: Map<string, CseEntry>;
  /**
   * Keys two or more entries shared. The loader keeps the best-ranked and drops the rest, so
   * without this the survivor would look like the one person of that name.
   */
  ambiguous: Set<string>;
}

/** Identifier fields worth indexing, and the prefix each gets so two id spaces cannot collide. */
const ALT_KEYS: [string, string][] = [
  ["imdbId", "imdb"],
  ["wikidata", "wd"],
  ["orcid", "orcid"],
  ["openalexId", "openalex"],
  // A work set keys on DOI, but 37 of the 731 prize papers have none; their title and year is
  // the only handle there is, and it is worth having for the other 694 as a fallback.
  ["titleYear", "ty"],
];

/** "imdb:tt0170016" — one comparable string per identifier an entry carries. */
export function altKey(kind: string, value: string): string {
  return `${kind}:${value.trim().toLowerCase()}`;
}

function buildAlt(entries: CseEntry[]): Map<string, CseEntry> {
  const m = new Map<string, CseEntry>();
  for (const e of entries) {
    for (const [field, prefix] of ALT_KEYS) {
      const v = e.extra?.[field];
      // First entry wins, as it does for `key`: the file is in rank order, so the first is the
      // better rank.
      if (typeof v === "string" && v.trim()) {
        const k = altKey(prefix, v);
        if (!m.has(k)) m.set(k, e);
      }
    }
  }
  return m;
}

export interface CseIndexEntry {
  id: string;
  modality: CseModality;
  label: string;
  version: string;
  count: number;
}

const cache = new Map<string, { at: number; set: CseSet }>();
let indexCache: { at: number; sets: CseIndexEntry[] } | null = null;

/** The sets a user can choose from, per modality. */
export async function loadCseIndex(): Promise<CseIndexEntry[]> {
  if (indexCache && Date.now() - indexCache.at < TTL_MS) return indexCache.sets;
  const snap = await db.collection("cse").doc("index").get();
  const sets = ((snap.data()?.sets as CseIndexEntry[]) ?? []).filter((s) => s.id && s.modality);
  indexCache = { at: Date.now(), sets };
  return sets;
}

/**
 * One shared set by id. A "custom" id is the user's own list: it lives under their uid, is
 * loaded by `loadCustomSet`, and must never enter this shared cache.
 */
export async function loadCseSet(id: string): Promise<CseSet | null> {
  // Shared sets only. A user's own list is per-modality and per-user, so it has its own
  // loader and is deliberately not cached here, where the cache is shared.
  if (!id || id === "none" || id === "custom") return null;
  const hit = cache.get(id);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.set;

  const snap = await db.collection("cse").doc("sets").collection("items").doc(id).get();
  if (!snap.exists) return null;
  const d = snap.data() as Omit<CseSet, "byKey">;
  const entries = d.entries ?? [];
  const set: CseSet = {
    ...d,
    matchOn: d.matchOn ?? defaultMatchOn(d.modality),
    entries,
    byKey: new Map(entries.map((e) => [e.key, e])),
    byAlt: buildAlt(entries),
    ambiguous: new Set((d as { ambiguousKeys?: string[] }).ambiguousKeys ?? []),
  };
  cache.set(id, { at: Date.now(), set });
  return set;
}

/** What a set of this modality matches on when its document does not say. */
export function defaultMatchOn(modality: CseModality): CseMatchOn {
  return modality === "video" ? "channel" : modality === "web" ? "domain" : "work";
}

/** A user's custom set for one modality, which lives under their own document. */
export async function loadCustomSet(uid: string, modality: CseModality): Promise<CseSet | null> {
  const snap = await db.collection("users").doc(uid).collection("cseSets").doc(modality).get();
  if (!snap.exists) return null;
  const d = snap.data() as { version?: string; entries?: CseEntry[] };
  const entries = d.entries ?? [];
  return {
    id: "custom",
    modality,
    label: "custom",
    version: d.version ?? "0",
    rankBy: "the order you wrote them in",
    matchOn: defaultMatchOn(modality),
    count: entries.length,
    entries,
    byKey: new Map(entries.map((e) => [e.key, e])),
    byAlt: buildAlt(entries),
    ambiguous: new Set<string>(),
  };
}

/** The rank of a key inside the window, or null when it is outside the set or the window. */
export function rankInSet(set: CseSet, window: { min: number; max: number }, key: string): number | null {
  const e = set.byKey.get(key);
  if (!e) return null;
  return e.rank >= window.min && e.rank <= window.max ? e.rank : null;
}

/**
 * The rank of the first key that places the hit at all, strongest first. A hit that carries an
 * identifier should be matched on it and never fall through to its title, so the caller passes
 * ids ahead of names; a hit whose id is in the set but outside the window is out, rather than
 * getting a second chance on a title that happens to collide.
 */
export function rankInSetAny(
  set: CseSet,
  window: { min: number; max: number },
  keys: { alt?: string; key?: string }[]
): number | null {
  for (const k of keys) {
    const e = k.alt ? set.byAlt.get(k.alt) : k.key ? set.byKey.get(k.key) : undefined;
    if (e) return e.rank >= window.min && e.rank <= window.max ? e.rank : null;
  }
  return null;
}

/**
 * A person's name, flattened so two spellings of the same name meet: lowercased, accents
 * removed, punctuation dropped, whitespace collapsed. This is deliberately the *weakest* key
 * in the system, and is only ever used together with a date check.
 */
export function personKey(name: string): string {
  return name
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** Film keys are compared as "title|year", lowercased, with punctuation flattened. */
export function filmKey(title: string, year: number | null): string {
  const t = title
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  return `${t}|${year ?? ""}`;
}

/** DOIs are case-insensitive and travel with and without their resolver prefix. */
export function doiKey(doi: string): string {
  return doi.trim().toLowerCase().replace(/^(?:https?:\/\/)?(?:dx\.)?doi\.org\//, "");
}

/** "title|year" for a paper, normalized the same way a film's key is. */
export function workKey(title: string, year: number | null): string {
  return filmKey(title, year);
}

/** Enough of a paper to place it against a set. */
export interface PaperIdent {
  doi?: string | null;
  title?: string | null;
  year?: number | null;
  authors?: { id?: string; orcid?: string; name?: string }[];
}

/** A placed paper: where it sits in the set, and what put it there. */
export interface PaperMatch {
  rank: number;
  /** The laureate's name for an author set, the paper's own label for a work set. */
  label: string;
  /** Which key matched, so a name-only match can be told from an identified one. */
  via: "doi" | "titleYear" | "orcid" | "openalex" | "name";
}

/**
 * How far either side of a laureate's first award their published work plausibly runs. A name
 * match outside this span is a different person with the same name; inside it, it is still only
 * a name, which is why `via` is reported.
 */
const SPAN_BEFORE = 50;
const SPAN_AFTER = 40;

/**
 * Whether a name is specific enough to match on at all. "J. Smith" and "Smith, J" name a
 * surname and a letter, which fits thousands of people; a full given name is the least that
 * makes a name-only match worth making. Precision over recall: the cost of a wrong match is a
 * card claiming a laureate wrote a paper they did not.
 */
export function hasGivenName(name: string): boolean {
  const parts = personKey(name).split(" ").filter(Boolean);
  return parts.length >= 2 && parts.some((p) => p.length > 1 && !/^\d+$/.test(p)) && parts[0].length > 1;
}

function inWindow(rank: number, window: { min: number; max: number }): boolean {
  return rank >= window.min && rank <= window.max;
}

/**
 * The rank of a paper inside a paper set, or null when it is outside the set or the window.
 *
 * A set of works is matched on its DOI, falling back to title and year. A set of authors is
 * matched author by author, identifiers first: ORCID, then the OpenAlex author id, then — only
 * when the paper's year falls inside the laureate's plausible working span — the normalized
 * name. The best (lowest) rank among the matched authors is the paper's rank, since a paper by
 * two laureates belongs at the higher-ranked one.
 */
export function rankPaperInSet(
  set: CseSet,
  window: { min: number; max: number },
  p: PaperIdent
): PaperMatch | null {
  if (set.matchOn === "work") {
    const e =
      (p.doi ? set.byKey.get(doiKey(p.doi)) : undefined) ??
      (p.title ? set.byAlt.get(altKey("ty", workKey(p.title, p.year ?? null))) : undefined);
    if (!e || !inWindow(e.rank, window)) return null;
    return { rank: e.rank, label: e.label ?? e.key, via: p.doi && set.byKey.has(doiKey(p.doi)) ? "doi" : "titleYear" };
  }

  let best: PaperMatch | null = null;
  for (const a of p.authors ?? []) {
    let hit: { e: CseEntry; via: PaperMatch["via"] } | null = null;
    const byOrcid = a.orcid ? set.byAlt.get(altKey("orcid", a.orcid)) : undefined;
    const byOa = a.id ? set.byAlt.get(altKey("openalex", a.id)) : undefined;
    if (byOrcid) hit = { e: byOrcid, via: "orcid" };
    else if (byOa) hit = { e: byOa, via: "openalex" };
    else if (a.name && hasGivenName(a.name)) {
      const key = personKey(a.name);
      // Two laureates of the same name means a name cannot say which, so it says neither.
      const e = set.ambiguous.has(key) ? undefined : set.byKey.get(key);
      // A name with no year to check it against is not evidence. Roughly three quarters of the
      // laureates carry neither an ORCID nor an OpenAlex id, so this is the path most of them
      // take, and it is the one that can put the wrong person's paper in the window.
      const first = typeof e?.extra?.firstAward === "number" ? (e.extra.firstAward as number) : null;
      // A user's own list is a dozen names they chose on purpose and carries no award years,
      // so there is nothing to check and nothing to disambiguate. The date gate exists for the
      // shared lists, where thousands of names were extracted automatically.
      const plausible =
        set.id === "custom"
          ? true
          : first != null && p.year != null && p.year >= first - SPAN_BEFORE && p.year <= first + SPAN_AFTER;
      if (e && plausible) hit = { e, via: "name" };
    }
    if (!hit || !inWindow(hit.e.rank, window)) continue;
    if (!best || hit.e.rank < best.rank) {
      best = { rank: hit.e.rank, label: hit.e.label ?? hit.e.key, via: hit.via };
    }
  }
  return best;
}
