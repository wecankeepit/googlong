import { PROVISIONAL_SCHEME } from "../common.js";
import { OnebrowserError, onebrowserRequest, type Envelope, type RequestStats } from "../onebrowser.js";
import { canonicalVideoUrl, parseDuration } from "./video.js";
import { filmLabel } from "./film.js";
import type { SourceResult } from "./types.js";

/**
 * §1 client budgets, measured from the write of the request document. The `engine` route has
 * its own 10 s budget on the mini as of contract 1.2.5, and the mini's pacer may sleep up to
 * 3 s of any budget waiting for a cadence slot — so 14 s here keeps the agreed 4 s margin over
 * the work itself rather than over the wait.
 */
export const OB_SEARCH_TIMEOUT_MS = 10_000;
export const OB_ENGINE_TIMEOUT_MS = 14_000;
/**
 * Three tokens cost 4 s of enforced spacing plus the lookups themselves; a live batch measured
 * 4051 ms. 8 s is their stated client budget for a batch of three, and the margin above it is for
 * claim latency rather than for a fourth token.
 */
export const OB_RESOLVE_TIMEOUT_MS = 10_000;
/** Tokens per resolve call. Their arithmetic: the site gap is 2 s, so n lookups cost 2(n-1) s. */
export const RESOLVE_BATCH = 3;
/**
 * Contract 1.2.6 makes the engine budget per recipe. Tapesearch gets 20 s on the mini because a
 * fresh search there really does take about 11 s, so the client allows 24 s for that one engine.
 */
/**
 * Per-recipe client timeouts, each a few seconds above the mini's own budget so a slow-but-
 * working request is not cut off from our side. Contract 1.2.10: ia_scholar and quodb now run
 * to 20 s on the mini, as tapesearch does.
 */
const OB_ENGINE_TIMEOUT_BY_RECIPE: Record<string, number> = {
  tapesearch: 24_000,
  ia_scholar: 24_000,
  quodb: 24_000,
};

function engineTimeout(engine: string): number {
  return OB_ENGINE_TIMEOUT_BY_RECIPE[engine] ?? OB_ENGINE_TIMEOUT_MS;
}

interface ObWebResult {
  position?: number;
  /** Terms Google dropped for this entry, from its "Missing: …" line; `[]` when absent (§4.2). */
  missingTerms?: string[];
  url?: string;
  title?: string;
  snippet?: string;
  publishedDate?: string | null;
  displayedUrl?: string;
  /**
   * Present only with `accept_unlinked`. Google now resolves its destinations server-side, so a
   * results page can carry titles and snippets and no links at all; the token is what the row's
   * real address is exchanged for through the `resolve` route.
   *
   * **`displayedUrl` is not a substitute and must never be parsed for a host.** In the mirrored
   * example the third row's `displayedUrl` reads `90+ comments · 8 months ago` and it resolves to
   * a `reddit.com` URL — a host taken from that slot would have been wrong about that row with
   * nothing downstream able to notice.
   */
  resolveToken?: string;
}

/** One exchanged token, per `examples/v1/resolve.success.json`. */
interface ObResolveResult {
  token?: string;
  url?: string;
}

interface ObVideoResult extends ObWebResult {
  thumbnail?: string;
  durationRaw?: string;
  durationSec?: number | null;
  platform?: string;
  channel?: string;
}

export interface ObScholarExtra {
  doi?: string | null;
  venue?: string | null;
  year?: number | null;
  authors?: string[];
  pdfUrl?: string | null;
  fatcatWorkId?: string | null;
  pages?: number | null;
}

interface ObEngineResult extends ObWebResult {
  extra?: ObScholarExtra;
}

const byPosition = (a: { position?: number }, b: { position?: number }) =>
  (a.position ?? 0) - (b.position ?? 0);

/**
 * Google relaxes a query when it cannot satisfy it, and says so on the entry: "Missing: X |
 * Must include: X". The mini reads that line into `missingTerms` (contract 1.2.9). A hit with
 * anything in it is a hit Google itself says does not answer the query, which is precisely
 * what the keyword-first rule excludes — and the only way to tell a relaxed Google hit from a
 * genuine one, since everything else about them looks the same.
 *
 * Tolerant of the field being absent: until the mini ships it, `missingTerms` is undefined and
 * nothing is dropped, which is today's behaviour rather than a silent change.
 */
function relaxed(r: { missingTerms?: unknown }): boolean {
  return Array.isArray(r.missingTerms) && r.missingTerms.length > 0;
}

/**
 * Results the mini returned with no `url`.
 *
 * Contract §4.2 is being amended to make `url` nullable: Google resolves its destinations
 * server-side now, so a results page can carry titles and snippets and no links at all. We do not
 * opt into `accept_unlinked`, **so this should never be non-zero — which is exactly why it is
 * counted rather than trusted.** A silent drop is one nobody can check, and a counter that is
 * supposed to stay at zero is the only kind whose first non-zero reading means something.
 */
/**
 * Rows with neither a link nor a way to get one — still dropped, still counted, and still meant to
 * stay at zero. A row carrying a `resolveToken` is **not** counted here: it has an address, it just
 * costs a request to read. Before `accept_unlinked` every linkless row was in this number; now only
 * the genuinely unreachable ones are, which is what makes a non-zero reading mean something again.
 */
export function countUnlinked(envelope: Envelope<ObWebResult>): number {
  return (envelope.results ?? []).filter(
    (r) => !(typeof r.url === "string" && r.url) && !(typeof r.resolveToken === "string" && r.resolveToken)
  ).length;
}

/**
 * The address of a row we can reach but have not yet read: `goto:<token>`.
 *
 * It exists so fusion can rank the row — a rank is computed and thrown away, which is the only
 * stage entitled to hold one. `resolvedUrl()` in common.ts refuses it at every cache key, so the
 * constraint is carried by the shape of the key rather than by anyone remembering it here.
 */
export function provisionalUrl(token: string): string {
  return `${PROVISIONAL_SCHEME}${token}`;
}

export function mapWeb(envelope: Envelope<ObWebResult>): SourceResult[] {
  return (envelope.results ?? [])
    .slice()
    .sort(byPosition)
    .filter((r) => (typeof r.url === "string" && r.url) || (typeof r.resolveToken === "string" && r.resolveToken))
    .filter((r) => !relaxed(r as { missingTerms?: unknown }))
    .map((r) => ({
      // A real url when Google published one, otherwise the provisional address of a row we can
      // reach. Never `displayedUrl`, which is prose as often as it is a host.
      url: r.url || provisionalUrl(r.resolveToken as string),
      title: (r.title ?? "").trim() || (r.url as string) || "",
      snippet: (r.snippet ?? "").trim(),
      publishedDate: r.publishedDate ?? null,
      author: null,
      text: null,
      source: "google" as const,
    }));
}

export function mapVideos(envelope: Envelope<ObVideoResult>): SourceResult[] {
  const seen = new Set<string>();
  const results: SourceResult[] = [];
  for (const v of (envelope.results ?? []).slice().sort(byPosition)) {
    if (!v.url) continue;
    if (relaxed(v as { missingTerms?: unknown })) continue;
    const url = canonicalVideoUrl(v.url);
    if (seen.has(url)) continue;
    seen.add(url);
    results.push({
      url,
      title: (v.title ?? "").trim() || url,
      snippet: (v.snippet ?? "").trim(),
      publishedDate: v.publishedDate ?? null,
      author: v.channel?.trim() || null,
      text: null,
      source: "video",
      kind: "video",
      // onebrowser parses the duration; durationRaw is the fallback and the debugging aid.
      durationSec: typeof v.durationSec === "number" ? v.durationSec : parseDuration(v.durationRaw),
      channel: v.channel?.trim() || undefined,
      platform: v.platform?.trim() || undefined,
      thumbnail: v.thumbnail,
    });
  }
  return results;
}

/**
 * §4.7 recipe-driven engines. `ia_scholar` is the only registered recipe beyond Google and
 * Tapesearch; its `extra` carries what Scholar packs into publicationInfo and more besides,
 * already parsed on the mini.
 */
export function mapEngine(envelope: Envelope<ObEngineResult>, source: "ia_scholar"): SourceResult[] {
  return (envelope.results ?? [])
    .slice()
    .sort(byPosition)
    .filter((r) => typeof r.url === "string" && r.url)
    .map((r): SourceResult => {
      const x = r.extra ?? {};
      const year = typeof x.year === "number" ? x.year : undefined;
      return {
        url: r.url as string,
        title: (r.title ?? "").trim() || (r.url as string),
        snippet: (r.snippet ?? "").trim(),
        publishedDate: r.publishedDate ?? (year ? String(year) : null),
        author: x.authors?.length ? x.authors.join(", ") : null,
        text: null,
        source,
        kind: "paper",
        pdfUrl: x.pdfUrl ?? undefined,
        venue: x.venue ?? undefined,
        year,
        doi: x.doi ?? undefined,
        fatcatWorkId: x.fatcatWorkId ?? undefined,
        // `extra.pages` is null by design for ia_scholar — scholar.archive.org publishes no
        // page ranges and the recipe's parser stays strict rather than reporting DOI fragments
        // as pages — so OpenAlex remains the page-range source and a null here is silent, not
        // a warning. A page count from another recipe would be used as OpenAlex's is.
        ...(typeof x.pages === "number" && x.pages > 1
          ? { pageCount: x.pages, pagesSource: "ia" as const }
          : {}),
      };
    });
}

interface ObPodcastResult extends ObWebResult {
  episodeId?: string;
  show?: string;
  matchTimestampSec?: number | null;
  durationSec?: number | null;
  audioUrl?: string | null;
}

export interface ObSegment {
  startSec: number;
  text: string;
}

export interface ObEpisode {
  url?: string;
  episodeId?: string;
  title?: string;
  show?: string;
  publishedDate?: string | null;
  durationSec?: number | null;
  audioUrl?: string | null;
  /** §4.5: null when the page carries no transcript at all — different from an empty one. */
  transcript: {
    text?: string;
    /** null when a transcript exists but the page offers no timings. */
    segments?: ObSegment[] | null;
    wordCount?: number;
    truncated?: boolean;
    segmentsOmitted?: boolean;
  } | null;
}

/** §4.4 Tapesearch transcript search. Duration is null here; §4.5 carries it. */
export function mapPodcasts(envelope: Envelope<ObPodcastResult>): SourceResult[] {
  return (envelope.results ?? [])
    .slice()
    .sort(byPosition)
    .filter((r) => typeof r.url === "string" && r.url)
    .map((r): SourceResult => ({
      url: r.url as string,
      title: (r.title ?? "").trim() || (r.url as string),
      snippet: (r.snippet ?? "").trim(),
      publishedDate: r.publishedDate ?? null,
      author: r.show?.trim() || null,
      text: null,
      source: "podcast",
      kind: "podcast",
      show: r.show?.trim() || undefined,
      episodeId: r.episodeId || undefined,
      durationSec: typeof r.durationSec === "number" ? r.durationSec : null,
      matchTimestampSec: typeof r.matchTimestampSec === "number" ? r.matchTimestampSec : null,
    }));
}

/**
 * Tapesearch search goes through §4.7's `engine` route. Contract 1.2.6 settled this: there is
 * no named `tapesearch/search` route, while `tapesearch/episode` keeps its own name because it
 * fetches one page rather than searching.
 */
export async function obTapesearch(query: string, page = 1, exact = false) {
  const { envelope, stats } = await onebrowserRequest<ObPodcastResult>(
    "engine",
    // §4.4: recipe options travel in `params`, not at the top level. `exact` wraps the query in
    // double quotes, the site's own exact-phrase mode; an already-quoted query passes through
    // untouched, so a query built of per-term phrases is sent as written.
    { engine: "tapesearch", q: query, page, params: { transcripts: true, ...(exact ? { exact: true } : {}) } },
    engineTimeout("tapesearch")
  );
  return { results: mapPodcasts(envelope), stats };
}

/** §4.5 one episode with its transcript. 20 s: the mini's own budget for this route is 15 s. */
export async function obEpisode(url: string) {
  const { envelope, stats } = await onebrowserRequest<never>("tapesearch/episode", { url }, 20_000);
  return { episode: (envelope as unknown as { episode?: ObEpisode }).episode ?? null, stats };
}

/** How many entries Google itself said it had relaxed, so the drop can be reported, not silent. */
export function countRelaxed(envelope: {
  results?: { missingTerms?: unknown }[];
  cached?: boolean;
  fetchedAt?: string;
}): number {
  const rows = envelope.results ?? [];
  // Present-but-empty and absent are different facts: one says Google relaxed nothing, the
  // other says the mini is not sending the field yet. A drop count of zero cannot tell them
  // apart, and that ambiguity has cost time twice already.
  //
  // `cached` and `fetchedAt` come with it because an answer the mini cached before its parser
  // learned to read the "Missing:" line would carry no `missingTerms` however correct the
  // current parser is — an absent field on a stale answer means something quite different from
  // an absent field on a fresh one.
  const withField = rows.filter((r) => Array.isArray(r.missingTerms)).length;
  const dropped = rows.filter((r) => relaxed(r)).length;
  console.log(
    `[missingTerms] ${rows.length} results, ${withField} carry the field, ${dropped} relaxed; ` +
      `cached=${envelope.cached ?? "(none)"} fetchedAt=${envelope.fetchedAt ?? "(none)"}`
  );
  return dropped;
}

export async function obSearch(query: string, page = 1) {
  const { envelope, stats } = await onebrowserRequest<ObWebResult>(
    "search",
    // `accept_unlinked` is what REVEALS the tokens, not a request to display rows we cannot
    // place: without it a linkless row is dropped before a token could be attached to it. Our
    // stated adoption trigger was the day the resolve route exists, and it does.
    { q: query, page, gl: "us", hl: "en", params: { accept_unlinked: true } },
    OB_SEARCH_TIMEOUT_MS
  );
  return {
    results: mapWeb(envelope),
    relaxedDropped: countRelaxed(envelope),
    unlinked: countUnlinked(envelope),
    stats,
  };
}

/**
 * Exchange tokens for the addresses they stand for.
 *
 * **The batch is three, and it is arithmetic rather than taste.** google.com's site lever spaces
 * requests two seconds apart, so n lookups cost 2(n-1) seconds against an 8 s budget: three fits,
 * five is the whole budget spent on politeness. A live batch of three measured 4051 ms. Raising it
 * means raising the budget or agreeing that a 235-byte redirect lookup need not be spaced like a
 * page load, and that is a decision for both sides.
 *
 * **No hourly limit binds a single call** — the two-second gap does. Planning around "40 an hour"
 * would make the wall-clock cost of one call a surprise.
 *
 * A resolve renders nothing: `/goto` answers 302 with the target in `location` and a 235-byte
 * body, which is why this costs a redirect lookup rather than a page load.
 *
 * Returns only what came back. A token absent from the reply is a token that did not resolve, and
 * the caller must treat that as "no address" rather than filling one in.
 */
export async function obResolve(tokens: string[]) {
  const { envelope, stats } = await onebrowserRequest<ObResolveResult>(
    "resolve",
    // FIELD NAME UNCONFIRMED. The response is mirrored in `examples/v1/resolve.success.json`;
    // the REQUEST body is specified nowhere — not in the contract, not in the examples (which are
    // responses only, by their README), not in the handshake. `tokens` is the obvious analogue of
    // `search`'s `q`, and an obvious analogue is a guess. A wrong name fails loudly with
    // `bad_request` on the first call rather than silently, and is a one-line fix here.
    { tokens },
    OB_RESOLVE_TIMEOUT_MS
  );
  const byToken = new Map<string, string>();
  for (const r of envelope.results ?? []) {
    if (typeof r.token === "string" && typeof r.url === "string" && r.url) byToken.set(r.token, r.url);
  }
  return { byToken, warnings: envelope.warnings ?? [], stats };
}

export async function obVideos(query: string, page = 1) {
  const { envelope, stats } = await onebrowserRequest<ObVideoResult>(
    "videos",
    { q: query, page, gl: "us", hl: "en", params: { accept_unlinked: true } },
    OB_SEARCH_TIMEOUT_MS
  );
  return {
    results: mapVideos(envelope),
    relaxedDropped: countRelaxed(envelope),
    unlinked: 0,
    stats,
  };
}

export async function obEngine(engine: "ia_scholar" | "quodb", query: string, page = 1) {
  const { envelope, stats } = await onebrowserRequest<ObEngineResult>(
    "engine",
    { engine, q: query, page },
    engineTimeout(engine)
  );
  return {
    results: engine === "quodb" ? mapQuodb(envelope) : mapEngine(envelope, engine),
    stats,
  };
}

/**
 * quodb rows are lines of film dialogue, one per hit, with the film they come from and the
 * second they are said at. That is the same unit Yarn already produces, so it is shaped the
 * same way: the line is the snippet and the single caption hit, capped so a long row stays a
 * pointer to the source rather than standing in for it. `context[]` arrives empty by design
 * and is never assembled into a longer passage.
 *
 * `imdbId` is null on every row — the site's attribute is blank — so identity and runtime go
 * through the title+year Wikidata path, which is also what the cse film set keys on.
 */
export function mapQuodb(envelope: Envelope<ObEngineResult>): SourceResult[] {
  return (envelope.results ?? [])
    .slice()
    .sort(byPosition)
    .filter((r) => typeof r.url === "string" && r.url)
    .map((r): SourceResult | null => {
      const x = (r.extra ?? {}) as {
        film?: string;
        year?: number | null;
        timestampSec?: number | null;
        line?: string | null;
      };
      const title = typeof x.film === "string" ? x.film.trim() : "";
      // A row with no film names no work, and a film card that cannot say what it is about is
      // worse than one fewer result.
      if (!title) return null;
      const year = typeof x.year === "number" ? x.year : null;
      const line = String(x.line ?? r.snippet ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, QUODB_LINE_CHARS);
      const at = typeof x.timestampSec === "number" ? x.timestampSec : null;
      return {
        url: r.url as string,
        title: filmLabel({ title, year }),
        snippet: line,
        publishedDate: year ? String(year) : null,
        author: null,
        text: null,
        source: "film",
        kind: "film",
        film: { title, year, host: "quodb.com", confident: true, resolved: false },
        ...(line && at !== null ? { captionHits: [{ startSec: at, text: line }] } : {}),
        engines: ["quodb"],
      };
    })
    .filter((r): r is SourceResult => r !== null);
}

/** One rendered line of dialogue. Longer than this is the page, not the quote. */
const QUODB_LINE_CHARS = 300;

// ---------- health: which engines the mini's own probe has found broken ----------

/**
 * `health.engines` (contract §4.7, 1.2.23-draft) carries, per engine, `last_probe` and
 * `broken_since`. An engine can be `ready` — its profile is fine — and broken at the same time:
 * `ia_scholar` sits behind an ALTCHA proof-of-work check on the anonymous profile, has failed every
 * weekly probe, and read `ready` throughout. googlong paid 4.7 s and a failed line for it on every
 * search. Reading `broken_since` first turns that into "not asked, and why".
 *
 * One read per search, shared by every source (`HealthRead` travels in the round options). A read
 * that fails is not a reason to skip anything: every engine is asked as before, and the trace says
 * the read failed.
 */
export const OB_HEALTH_TIMEOUT_MS = 4_000;

export interface EngineHealth {
  brokenSince: { at: string; reason: string } | null;
  lastProbe: { at: string; result: string; detail: string } | null;
}

export type HealthRead =
  | { ok: true; engines: Record<string, EngineHealth>; startedAt: number; ms: number }
  | { ok: false; code: string; message: string; startedAt: number; ms: number };

/** `engines` as the mini sends it: a map keyed by engine id. Anything not shaped so is skipped, not guessed. */
export function parseHealthEngines(envelope: unknown): Record<string, EngineHealth> {
  const raw = (envelope as { engines?: unknown })?.engines;
  const out: Record<string, EngineHealth> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object") continue;
    const e = v as { broken_since?: unknown; last_probe?: unknown };
    const b = e.broken_since as { at?: unknown; reason?: unknown } | null | undefined;
    const p = e.last_probe as { at?: unknown; result?: unknown; detail?: unknown } | null | undefined;
    out[id] = {
      brokenSince: b && typeof b.at === "string" ? { at: b.at, reason: typeof b.reason === "string" ? b.reason : "" } : null,
      lastProbe: p && typeof p.at === "string" ? { at: p.at, result: String(p.result ?? ""), detail: String(p.detail ?? "") } : null,
    };
  }
  return out;
}

/** The health read for one search. Never throws: a failure is a value the trace reports. */
export async function obHealth(now: () => number = Date.now): Promise<HealthRead> {
  const startedAt = now();
  try {
    const { envelope } = await onebrowserRequest<unknown>("health", {}, OB_HEALTH_TIMEOUT_MS);
    return { ok: true, engines: parseHealthEngines(envelope), startedAt, ms: now() - startedAt };
  } catch (e) {
    return {
      ok: false,
      code: e instanceof OnebrowserError ? e.code : "error",
      message: (e instanceof Error ? e.message : String(e)).slice(0, 160),
      startedAt,
      ms: now() - startedAt,
    };
  }
}

/**
 * How long the mini's own probe evidence may keep an engine unasked: 24 hours.
 *
 * onebrowser confirmed (handshake 19b0703, 2026-11-17) that `broken_since` clears only when the
 * weekly probe reads the engine's results page again, and that a consumer's failed request never
 * writes it. So an engine that recovered the day after a probe would stay "broken" in health for up
 * to six more days, and googlong — which skips a broken engine — would never ask it and never see
 * it answer. Past 24 hours the evidence is stale: the engine is asked once per search, and its real
 * answer (results, or a refusal with its own code) stands in the trace instead of the probe's.
 *
 * The freshest evidence is the probe's: `last_probe.at` when that probe found it broken, otherwise
 * `broken_since.at`. A time that does not parse dates nothing, so it cannot keep an engine unasked.
 */
export const BROKEN_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function brokenEvidenceAt(e: EngineHealth): string | null {
  if (!e.brokenSince) return null;
  return e.lastProbe && e.lastProbe.result === "broken" ? e.lastProbe.at : e.brokenSince.at;
}

/** Whether this engine's broken record is fresh enough to skip it on (`BROKEN_EVIDENCE_MAX_AGE_MS`). */
export function brokenIsFresh(e: EngineHealth, now: number): boolean {
  const at = Date.parse(brokenEvidenceAt(e) ?? "");
  return Number.isFinite(at) && now - at < BROKEN_EVIDENCE_MAX_AGE_MS;
}

/**
 * When this engine was found broken, and why — or null: not broken, broken on stale evidence
 * (asked anyway), or the health read failed.
 */
export function brokenSince(h: HealthRead | null, engine: string, now: number = Date.now()): { at: string; reason: string } | null {
  if (!h || !h.ok) return null;
  const e = h.engines[engine];
  if (!e?.brokenSince || !brokenIsFresh(e, now)) return null;
  return e.brokenSince;
}

/** The words a skipped engine is reported with: what the probe saw, and since when. */
export function brokenReason(engine: string, b: { at: string; reason: string }): string {
  return `${engine}: ${b.reason || "found broken by the mini's own probe"} since ${b.at.slice(0, 10)}`;
}
