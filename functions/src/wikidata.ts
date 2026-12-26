import { db, sha1 } from "./common.js";

const TTL_MS = 90 * 24 * 60 * 60 * 1000;
const UA = "googlong/1.0 (+https://your-project-id.web.app)";

/**
 * A film's runtime in minutes, from Wikidata. Free and keyless, but the obvious query does not
 * work: an exact `rdfs:label` match on "Toy Story" returns the franchise, the video game and an
 * album, and not the film. So the title is resolved through `wbsearchentities` first — which
 * ranks the film for "Toy Story 1995" — and only then is P2047 fetched for that entity.
 *
 * Cached 90 days, misses included: a film's runtime does not change, and a title Wikidata does
 * not know should not be asked about on every search.
 */
/**
 * Which candidate a title resolves to. **A runtime (P2047) is required, with a year as without one**:
 * a work with no runtime is not what a film or episode page means, and resolving to it puts nothing
 * on the time axis. Without a year, "The Grinch" returned the 2000 video game; with one,
 * "Independence Day (1996)" returned the 1996 video game (Q6016025) before the film (Q105387), since
 * the year alone was checked (2026-11-25). A parsed year is still a hard constraint: if no candidate
 * with a runtime was published within a year of it, nothing is chosen. lengthLookup.ts's Wikidata
 * adapter applies the same rule to an id a hit carries.
 */
export function chooseFilm(candidates: string[], facts: Map<string, { year: number | null; dur: number | null }>, year: number | null): string | null {
  return (
    candidates.find((q) => {
      const f = facts.get(q);
      if (f?.dur == null) return false;
      return year ? f.year != null && Math.abs(f.year - year) <= 1 : true;
    }) ?? null
  );
}

export interface FilmFact {
  minutes: number | null;
  /** The Wikidata item the work resolved to, or null when nothing matched. */
  qid: string | null;
}

const MISS: FilmFact = { minutes: null, qid: null };

export async function filmRuntimeMinutes(title: string, year: number | null): Promise<FilmFact> {
  // `rt3_`: `rt_` docs held a runtime with no item id, and `rt2_` holds the item ids the old
  // description-text year match picked, which were sometimes a different work of the same name.
  // Those are wrong for ninety days unless the prefix moves.
  const key = sha1(`${title.toLowerCase().trim()}|${year ?? ""}`);
  // `rt7_` (2026-11-25): `rt6_` could hold a dated item with no runtime — "Independence Day (1996)"
  // resolved to the 1996 video game — for ninety days.
  const ref = db.collection("films").doc(`rt7_${key}`);
  try {
    const snap = await ref.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < TTL_MS) {
        return { minutes: (d.minutes as number) ?? null, qid: (d.qid as string) ?? null };
      }
    }
  } catch {
    // A cache miss is never worth failing over.
  }

  let minutes: number | null = null;
  let qid: string | null = null;
  try {
    const search = new URL("https://www.wikidata.org/w/api.php");
    search.searchParams.set("action", "wbsearchentities");
    // The title alone. Appending the year returns nothing at all — "Rio 2011" and
    // "Toy Story 1995" both come back with an empty search array — so the year is used to
    // disambiguate the results instead of to find them.
    search.searchParams.set("search", title);
    search.searchParams.set("language", "en");
    search.searchParams.set("type", "item");
    search.searchParams.set("limit", "5");
    search.searchParams.set("format", "json");
    const found = (await fetchJson(search)) as {
      search?: { id?: string; description?: string }[];
    } | null;
    const candidates = (found?.search ?? []).map((x) => x.id).filter((x): x is string => !!x);
    if (candidates.length) {
      // The publication year off the item itself, not off its description. Matching the year
      // against the description text is what resolved a 2005 Yarn clip of the American Office
      // to the British series, whose description is "British sitcom television series" and
      // carries no year to fail on. P577 is the fact; the description is prose.
      const values = candidates.map((q) => `wd:${q}`).join(" ");
      const sparql = new URL("https://query.wikidata.org/sparql");
      sparql.searchParams.set(
        "query",
        // P577 (publication date) is a film's year. A television series has none: it carries
        // P580 (start time) or P571 (inception) instead, which is why the American Office —
        // 2005, and the work every Yarn clip of it means — matched nothing on P577 alone and
        // sent a whole query's worth of cards to the unresolved pile.
        `SELECT ?item ?pub ?start ?inc ?dur WHERE { VALUES ?item { ${values} } ` +
          `OPTIONAL { ?item wdt:P577 ?pub } OPTIONAL { ?item wdt:P580 ?start } ` +
          `OPTIONAL { ?item wdt:P571 ?inc } OPTIONAL { ?item wdt:P2047 ?dur } }`
      );
      const res = (await fetchJson(sparql, "application/sparql-results+json")) as {
        results?: {
          bindings?: {
            item?: { value?: string };
            pub?: { value?: string };
            start?: { value?: string };
            inc?: { value?: string };
            dur?: { value?: string };
          }[];
        };
      } | null;
      const facts = new Map<string, { year: number | null; dur: number | null }>();
      for (const b of res?.results?.bindings ?? []) {
        const q = (b.item?.value ?? "").replace(/^.*\/(Q\d+)$/, "$1");
        if (!q) continue;
        const y = Number(
          (b.pub?.value ?? b.start?.value ?? b.inc?.value ?? "").slice(0, 4)
        );
        const d = Number(b.dur?.value);
        const prev = facts.get(q);
        facts.set(q, {
          // An item can carry several release dates (one per country); the earliest is the one
          // a transcript archive means by "(1995)".
          year: Number.isFinite(y) && y > 1880 ? Math.min(y, prev?.year ?? y) : (prev?.year ?? null),
          dur: Number.isFinite(d) && d > 0 && d < 1_000 ? Math.round(d) : (prev?.dur ?? null),
        });
      }
      const chosen = chooseFilm(candidates, facts, year);
      if (chosen) {
        qid = chosen;
        minutes = facts.get(chosen)?.dur ?? null;
      }
    }
  } catch (e) {
    console.warn("wikidata runtime failed", title.slice(0, 60), e instanceof Error ? e.message : e);
  }

  await ref.set({ minutes, qid, title, year: year ?? null, fetchedAt: Date.now() }).catch(() => {});
  return { minutes, qid };
}

/**
 * The same fact by IMDb id, which subslikescript hands over in its own URL. `wdt:P345` is an
 * exact match, so there is no franchise-versus-film ambiguity to resolve and no search step:
 * one query either finds the work or says the work is not in Wikidata.
 *
 * For an episode the id is the *series*, so P2047 there is the typical episode duration when
 * the series carries one — which is the best runtime available, since Wikidata does not hold a
 * per-episode length for most series.
 */
export async function filmFactByImdb(imdbId: string): Promise<FilmFact> {
  if (!/^tt\d{7,10}$/.test(imdbId)) return MISS;
  const ref = db.collection("films").doc(`imdb_${imdbId}`);
  try {
    const snap = await ref.get();
    if (snap.exists) {
      const d = snap.data()!;
      if (Date.now() - (d.fetchedAt as number) < TTL_MS) {
        return { minutes: (d.minutes as number) ?? null, qid: (d.qid as string) ?? null };
      }
    }
  } catch {
    // A cache miss is never worth failing over.
  }

  let minutes: number | null = null;
  let qid: string | null = null;
  try {
    const sparql = new URL("https://query.wikidata.org/sparql");
    sparql.searchParams.set(
      "query",
      `SELECT ?item ?dur WHERE { ?item wdt:P345 "${imdbId}" . OPTIONAL { ?item wdt:P2047 ?dur } } LIMIT 1`
    );
    const res = (await fetchJson(sparql, "application/sparql-results+json")) as {
      results?: { bindings?: { item?: { value?: string }; dur?: { value?: string } }[] };
    } | null;
    const b = res?.results?.bindings?.[0];
    const item = b?.item?.value;
    if (item) qid = item.replace(/^.*\/(Q\d+)$/, "$1");
    const n = Number(b?.dur?.value);
    if (Number.isFinite(n) && n > 0 && n < 1_000) minutes = Math.round(n);
  } catch (e) {
    console.warn("wikidata imdb lookup failed", imdbId, e instanceof Error ? e.message : e);
  }

  await ref.set({ minutes, qid, imdbId, fetchedAt: Date.now() }).catch(() => {});
  return { minutes, qid };
}

async function fetchJson(url: URL, accept = "application/json"): Promise<unknown | null> {
  const res = await fetch(url, {
    headers: { accept, "user-agent": UA },
    signal: AbortSignal.timeout(6_000),
  });
  return res.ok ? res.json() : null;
}
