/**
 * The domain map's head line, the listing's words and the scope's wire (PLAN, "The domain map: the
 * bottom panel as a picture of a domain's corpus"). The types mirror the record's `listing` and
 * `archive` (functions/src/listing.ts); everything here is pure, so what the header says is tested
 * (`web/test/domainMap.test.mjs`) and the component (`DomainMap.tsx`) only draws it. Since
 * 2026-11-24 a tile's words, the selection and the zoom are `facetView.ts`'s (PLAN, "The map as a
 * file explorer: facet paths and measures").
 *
 * Optional fields are optional on purpose. The contract grew while it was being built — the
 * denominator became the union of Common Crawl, the Wayback Machine and the site's own sitemaps —
 * and a field a server has not sent must leave the plain line, not a wrong one.
 */
import { parseScope, type Scope } from "./scope.ts";

/**
 * Pages per source. `cc`, `wayback`, `both` and `sitemapOnly` are exclusive and sum to `distinct`;
 * `inCc` (in Common Crawl, any crawl), `inWayback` and `inSitemap` are each source's own count and overlap. An
 * older listing carried only the first three. The cloner reads both archives: Common Crawl's newest 16
 * crawls first, then the Wayback Machine for the listed pages those lack.
 */
export interface BySource {
  cc: number;
  wayback: number;
  both: number;
  sitemapOnly?: number;
  inCc?: number;
  inWayback?: number;
  inSitemap?: number;
  /** Files of every type (from 2026-11-25; HTML pages before). */
  distinct?: number;
  /** Of them, web pages. Absent on a listing from before 2026-11-25, whose files were all pages. */
  pages?: number;
}

/** What the head line says, from an answer (`facetView.ts` `headResponse`). */
export interface MapHead {
  /** "/" for the whole domain, else what the map is zoomed into, in words. */
  path: string;
  /** One host the picture is inside, else null. */
  host?: string | null;
  /** How many hosts of the domain have pages. */
  hosts?: number;
  asOf: { listedAt: string | null; corpusVersion: number | null; corpusBuiltAt: string | null };
  denominator: "listed" | "none";
  total: { archived: number | null; cloned: number; words?: number; bySource?: BySource; stale?: number; variants?: number };
  /** "not joined": a large listing's map (corpusFacets), drawn from its files with no clone on them yet. */
  clone?: "not joined";
}

/** A listing stage's state (functions/src/listing.ts `StageState`). */
export type StageState = "pending" | "running" | "complete" | "refused" | "rate-limited" | "failed" | "capped" | string;

/** `domains/{domain}.listing` while a listing runs, and after. */
export interface ListingField {
  /** "held": finished, but not published because it was worse than the current listing (`held` says how); a resume carries it on. */
  state: "running" | "done" | "failed" | "cancelled" | "held" | string;
  held?: string | null;
  listed: number;
  crawls?: number | string[];
  startedAt?: number | string;
  updatedAt?: number | string;
  error?: string | null;
  stage?: "seed" | "cc" | "wayback" | "sitemap" | "finishing" | "done" | string;
  /** Null for a full listing; the stages a resume reruns. */
  resumed?: string[] | null;
  wayback?: { state: StageState; rows?: number; kept?: number; errors?: number };
  sitemap?: { state: StageState; files?: number; urls?: number };
}

/** `domains/{domain}.archive` once a listing is whole. */
export interface ArchiveField {
  urls: number;
  /** False when the listing has more files than its URL list holds: its map is corpusFacets' (absent before 2026-11-25). */
  urlsFile?: boolean;
  listedAt: number | string;
  source?: "cc" | "cc+wayback" | "cc+sitemap" | "cc+wayback+sitemap" | string;
  bySource?: BySource;
  crawls?: string[];
  /** The crawls Common Crawl named, how many were read, and those skipped as unreadable (absent before 2026-11-24). */
  commonCrawl?: { crawls?: number; read?: number; skipped?: { crawl: string; reason: string; transient?: true; from?: number }[]; cut?: string[]; note?: string | null };
  variants?: number;
  /** Pages with a Wayback capture time the cloner can replay; absent on a listing made before 2026-11-24. */
  waybackReplay?: number;
  /** `truncated`: answers at exactly the row limit with no resume key; `shards`: set when the query was split. Both absent before 2026-11-24. */
  wayback?: { state: StageState; rows?: number; note?: string | null; truncated?: number; shards?: unknown };
  sitemap?: { state: StageState; files?: number; urls?: number; skipped?: number; errors?: number; missing?: number; robots?: unknown; note?: string | null };
}

export interface DomainListRequest {
  domain: string;
  action: "start" | "cancel" | "resume";
}

export interface DomainListResponse {
  ok: boolean;
  /** A resume with nothing to rerun: the server's sentence. */
  refused?: string;
}

// ---------- figures ----------

const nf = new Intl.NumberFormat("en-US");
const n = (x: number) => nf.format(Math.round(x));
const pages = (x: number) => `${n(x)} ${x === 1 ? "page" : "pages"}`;
const files = (x: number) => `${n(x)} ${x === 1 ? "file" : "files"}`;

/** A date as the page writes it: the day, from an ISO string or epoch milliseconds. */
export function day(at: string | number | null | undefined): string | null {
  if (at === null || at === undefined || at === "") return null;
  if (typeof at === "number") return Number.isFinite(at) ? new Date(at).toISOString().slice(0, 10) : null;
  return /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : at;
}

export const LISTING_RUNNING = "running";

/** The least the map is drawn at, however short the panel. */
export const MAP_MIN_HEIGHT = 140;

/** The map's height while the panel follows its content: 28% of the window, between 140 and 240 px. */
export function autoMapHeight(viewportHeight: number): number {
  return Math.round(Math.min(240, Math.max(MAP_MIN_HEIGHT, viewportHeight * 0.28)));
}

/** The panel as the map sees it (PLAN, "The map is always in view"). */
export interface PanelRoom {
  /** Whether the reader has dragged the panel to a size of their own. */
  dragged: boolean;
  /** The panel's height now. */
  size: number;
  /** The most the panel can have without pushing the top panel: the window less the top panel. */
  room: number;
}

/**
 * The map's height, so that the whole map is in view inside the panel (PLAN, "The map is always in
 * view, and scales with the panel"). `around` is everything in the map's section that is not the
 * map — the lines above it, and under it the reserved region (detail line and selection), which
 * has one height whether or not anything is selected — so a selection never changes it.
 *
 * - **Dragged:** the map takes what the panel has left after `around`, taller or shorter.
 * - **Not dragged:** the panel follows its content, which asks for the map's natural height
 *   (`autoMapHeight`), but never more than the panel's room: in a short window, or under a tall top
 *   panel, the map shrinks to fit instead of being cut. The room does not depend on the map's own
 *   height, so following the content cannot ratchet it down.
 * - **Floor:** never under `MAP_MIN_HEIGHT`; below that the panel scrolls.
 * - **No ceiling:** the panel cannot be taller than the window, so neither can the map.
 *
 * Until `around` has been measured (null), or with the panel closed, the map has its natural height.
 */
export function mapHeightFor(panel: PanelRoom | null, around: number | null, natural: number): number {
  if (!panel || around === null) return natural;
  const space = (panel.dragged ? panel.size : panel.room) - around;
  if (!(panel.dragged ? panel.size > 0 : panel.room > 0)) return natural;
  const want = panel.dragged ? space : Math.min(natural, space);
  return Math.max(MAP_MIN_HEIGHT, Math.floor(want));
}

/** "12 changed since cloned", or null when nothing has. */
export function staleLine(stale: number | undefined): string | null {
  return typeof stale === "number" && stale > 0 ? `${n(stale)} changed since cloned` : null;
}

const hasSitemap = (archive: ArchiveField | null | undefined, by?: BySource) =>
  (by?.inSitemap ?? 0) > 0 || (archive?.source ?? "").includes("sitemap");

/**
 * What the map is a picture of, and how current: e.g. "The archives and the site's sitemap list 412
 * pages (391 in Common Crawl, 405 in the Wayback Machine, 230 in the sitemap; listed 2026-11-18) ·
 * 376 cloned (version 5, 2026-11-18) · 12 changed since cloned". The sources are named from the
 * counts and the record, never assumed.
 */
export function freshnessLine(resp: MapHead, archive?: ArchiveField | null): string {
  const hostPart = resp.host ? `On ${resp.host}` : resp.hosts && resp.hosts > 1 && resp.host === null ? `Across ${n(resp.hosts)} hosts` : "";
  const pathPart = resp.path && resp.path !== "/" ? `under ${resp.path}` : "";
  const place = [hostPart, pathPart].filter(Boolean).join(", ");
  const where = place ? `${place[0].toUpperCase()}${place.slice(1)}: ` : "";
  const listedOn = day(resp.asOf.listedAt ?? archive?.listedAt ?? null);
  let listed: string;
  if (resp.denominator === "listed" && resp.total.archived !== null) {
    const by = resp.total.bySource;
    let lead: string;
    let counts: string | null = null;
    let count = resp.total.archived;
    if (by && typeof by.distinct === "number") {
      // The new form: the distinct pages, then each source's own (overlapping) count.
      count = by.distinct;
      const sitemap = hasSitemap(archive, by);
      lead = sitemap ? "The archives and the site's sitemap list" : "The archives list";
      counts = [
        typeof by.inCc === "number" ? `${n(by.inCc)} in Common Crawl` : null,
        typeof by.inWayback === "number" ? `${n(by.inWayback)} in the Wayback Machine` : null,
        sitemap && typeof by.inSitemap === "number" ? `${n(by.inSitemap)} in the sitemap` : null,
      ]
        .filter(Boolean)
        .join(", ");
    } else if (by) {
      lead = "The archives list";
      counts = `${n(by.cc)} in Common Crawl, ${n(by.wayback)} in the Wayback Machine`;
    } else {
      lead = archive?.source === "cc" ? "Common Crawl lists" : "The archives list";
    }
    const detail = [counts || null, listedOn ? `listed ${listedOn}` : null].filter(Boolean).join("; ");
    // Files where it means files, pages only where it means HTML: "The archives list 879 files (837 pages)".
    // A listing from before 2026-11-25 says no pages count, and its files were all pages.
    const what = typeof by?.pages === "number" ? `${files(count)} (${pages(by.pages)})` : pages(count);
    listed = `${lead} ${what}${detail ? ` (${detail})` : ""}`;
  } else {
    listed = "The archive has not been listed yet";
  }
  const v = resp.asOf.corpusVersion;
  const built = day(resp.asOf.corpusBuiltAt);
  const cloned =
    resp.clone === "not joined"
      ? "the clone is not drawn on a listing this large yet"
      : v === null && resp.total.cloned === 0
      ? "nothing cloned yet"
      : `${n(resp.total.cloned)} cloned${v !== null ? ` (version ${v}${built ? `, ${built}` : ""})` : ""}`;
  const stale = staleLine(resp.total.stale);
  return `${where}${listed} · ${cloned}${stale ? ` · ${stale}` : ""}`;
}

const STAGE_STATE: Record<string, string> = {
  failed: "failed",
  "rate-limited": "was stopped by the archive's rate limit",
  refused: "was refused",
  capped: "stopped at its cap",
  pending: "has not run",
  running: "had not finished",
};

/**
 * One muted line per source that did not complete, with its note; empty when every source did. An
 * archive from before the sitemap stage has no `sitemap`, and says nothing about it here (the resume
 * button is what offers it).
 */
export function sourceNotes(archive: ArchiveField | null | undefined): string[] {
  const out: string[] = [];
  const line = (name: string, s: { state: string; note?: string | null } | undefined) => {
    if (!s || /^(done|ok|complete)$/.test(s.state)) return;
    out.push(`${name} ${STAGE_STATE[s.state] ?? s.state}${s.note ? `: ${s.note}` : ""}.`);
  };
  // A complete Wayback stage still says so when an answer may have been cut short, or the query was split.
  const wb = archive?.wayback;
  const flagged = wb && /^(done|ok|complete)$/.test(wb.state) && wb.note && ((wb.truncated ?? 0) > 0 || !!wb.shards);
  // Common Crawl's stage completes whatever it skips; a crawl it could not read is said here.
  // A crawl whose index for the domain was larger than one read: its later blocks were not listed.
  const cut = archive?.commonCrawl?.cut ?? [];
  if (cut.length) {
    const shown = cut.slice(0, 3).join(", ");
    const more = cut.length > 3 ? ` and ${n(cut.length - 3)} more` : "";
    out.push(`Common Crawl's index for this domain was larger than one read takes in ${n(cut.length)} ${cut.length === 1 ? "crawl" : "crawls"} (${shown}${more}), so files in its later blocks were not listed.`);
  }
  const skipped = archive?.commonCrawl?.skipped ?? [];
  if (skipped.length) {
    const named = archive?.commonCrawl?.crawls;
    const shown = skipped.slice(0, 3).map((x) => x.crawl).join(", ");
    const more = skipped.length > 3 ? ` and ${n(skipped.length - 3)} more` : "";
    out.push(`Common Crawl's listing skipped ${n(skipped.length)}${typeof named === "number" ? ` of ${n(named)}` : ""} ${skipped.length === 1 ? "crawl" : "crawls"} whose index could not be read or used: ${shown}${more}.`);
  }
  line("The Wayback Machine's listing", archive?.wayback);
  if (flagged) out.push(`The Wayback Machine's listing completed, but ${wb.note}.`);
  line("The site's sitemaps", archive?.sitemap);
  return out;
}

/**
 * Whether "resume the listing" is offered: a Wayback stage that failed or was rate-limited, or a
 * sitemap stage that failed or never ran, or a crawl of Common Crawl's cut short part-way (`transient`,
 * or by its reason on a listing from before 2026-12-27). A refusal is final, and a cap is a choice; neither resumes.
 * A held listing always does: the resume carries it on.
 */
export function canResume(archive: ArchiveField | null | undefined, listing?: ListingField | null): boolean {
  if (listing?.state === "held") return true;
  if (!archive || listing?.state === LISTING_RUNNING) return false;
  const wb = archive.wayback?.state;
  if (archive.commonCrawl?.skipped?.some((k) => k.transient || (!/gives no status or mime type/.test(k.reason) && /terminated|other side closed|fetch failed|timed out|ECONNRESET|answered 5\d\d/.test(k.reason)))) return true;
  return wb === "failed" || wb === "rate-limited" || !archive.sitemap || archive.sitemap.state === "failed";
}

const STAGE_WORDS: Record<string, string> = {
  seed: "finding the crawls to read",
  cc: "reading Common Crawl's index",
  wayback: "reading the Wayback Machine's index",
  sitemap: "reading the site's robots.txt and sitemaps",
  finishing: "merging the sources",
  done: "finishing",
};

/** Where a listing stands, or null when there is nothing to say. */
export function listingLine(listing: ListingField | null | undefined): string | null {
  if (!listing) return null;
  switch (listing.state) {
    case "running": {
      const stage = listing.stage ? STAGE_WORDS[listing.stage] ?? listing.stage : null;
      const resumed = listing.resumed && listing.resumed.length ? ` (resuming ${listing.resumed.map((r) => (r === "cc" ? "Common Crawl's unread parts" : r)).join(" and ")} only)` : "";
      // `listed` counts index rows read (every capture of every file, since the walkers stopped de-duplicating); files are counted at the merge.
      return `Listing this domain's files${resumed}${stage ? `: ${stage}` : ""} — ${n(listing.listed)} index rows read so far.`;
    }
    case "held":
      return `A newer listing is waiting and this map still shows the earlier one: ${listing.held ?? "it was not as complete"}.`;
    case "failed":
      return `The last listing failed${listing.error ? `: ${listing.error}` : ""}; an earlier listing, if any, stands.`;
    case "cancelled":
      return `The last listing was cancelled after ${n(listing.listed)} index rows read; an earlier listing, if any, stands.`;
    default:
      return null;
  }
}

/** What a listing reads, said where it is offered: the one place anything here touches the live site. */
export const LISTING_READS =
  "Listing reads the archives' indexes and the site's own robots.txt and the sitemaps it names — never a page of the site. Cloning reads the archives only.";

// ---------- the path and the selection ----------

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The rectangle a drag from one corner to the other covers, whichever way it went. */
export function dragRect(x0: number, y0: number, x1: number, y1: number): Rect {
  return { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) };
}

/** Whether two rectangles share any area: touching at an edge is not touching. */
export function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/** The keys of the tiles a dragged rectangle touches, in the tiles' order. */
export function tilesTouched<K>(tiles: readonly (Rect & { key: K })[], rect: Rect): K[] {
  if (!(rect.w > 0) || !(rect.h > 0)) return [];
  return tiles.filter((t) => overlaps(t, rect)).map((t) => t.key);
}

/** A scope in words, for the chip and the results header: "/drugs/, /food/". */
export function scopeLabel(scope: Scope | null | undefined): string {
  return !scope || scope.prefixes.length === 0 ? "the whole corpus" : scope.prefixes.join(", ");
}

/** The request field a scope adds: nothing for the whole corpus, so an unscoped query is unchanged. */
export function scopeField(scope: Scope | null | undefined): { scope?: Scope } {
  return !scope || scope.prefixes.length === 0 ? {} : { scope: { prefixes: [...scope.prefixes] } };
}

/** A scope in a domain page's URL: one `ds` parameter a prefix, after `dq`. Empty for the whole corpus. */
export function scopeParams(scope: Scope | null | undefined): string {
  return !scope ? "" : scope.prefixes.map((p) => `&ds=${encodeURIComponent(p)}`).join("");
}

/**
 * The scope a domain page's URL carries, or null for none. A malformed one is passed on as written,
 * so the server refuses it with its sentence: dropping it here would widen the search to the whole
 * corpus, which is the one thing a scope must never do silently.
 */
export function scopeFromSearch(search: string): Scope | null {
  const prefixes = new URLSearchParams(search).getAll("ds");
  if (prefixes.length === 0) return null;
  const s = parseScope({ prefixes });
  if (typeof s === "string") return { prefixes };
  return s.prefixes.length === 0 ? null : s;
}

/**
 * The counted half of "clone only these": how many selected pages each archive holds, and what a run
 * reads — Common Crawl's newest 16 crawls first, then the Wayback Machine for the pages those lack,
 * which needs a listing that kept capture times (from 2026-11-24). Empty without counts.
 */
export function cloneCounts(can: { cloneable: number; archived: number; inWayback: number | null } | null, archive?: ArchiveField | null): string {
  if (!can) return "";
  const wb = can.inWayback !== null ? ` and ${n(can.inWayback)} in the Wayback Machine` : "";
  const head = ` ${n(can.cloneable)} of the ${n(can.archived)} selected pages are in Common Crawl${wb}.`;
  const replay = archive?.waybackReplay;
  const reads =
    typeof replay === "number" && replay > 0
      ? " A run reads Common Crawl's newest 16 crawls first, then the Wayback Machine for the pages those lack, so a page in either archive can be cloned."
      : " A run reads Common Crawl's newest 16 crawls, then the Wayback Machine for the pages those lack; this listing was made before capture times were kept, so its Wayback pages are fetched only after the domain is listed again.";
  return head + reads;
}
