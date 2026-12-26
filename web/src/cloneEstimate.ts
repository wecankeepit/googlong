/**
 * A clone's estimate on the page, and a corpus run's progress (PLAN, "Step 5d: the estimate on the
 * page"). Words only: DomainMap.tsx and DomainPage.tsx draw them.
 *
 * **When.** Only when the server says the corpus cloner is the engine: `domainClone`'s start then
 * answers `estimateFirst` instead of starting, and the page asks `corpusCloneEstimate`. Under the
 * default engine `domainClone` starts the clone as it always has, so the page is today's page.
 *
 * **What is shown,** every number with what it counts: the server's sentence; documents by tier
 * (Common Crawl, the Wayback Machine on the mini) and by class; the hours both ways (at the measured
 * pace, and if Common Crawl refuses a quarter of requests); each skip reason with its count of files.
 * A verdict of `ask` takes a confirmation that names the hours; `refuse` starts nothing and says
 * what to do instead.
 */
import { n, bytes } from "./domains.ts";

export interface CloneEstimate {
  id: string;
  domain: string;
  files: number;
  fetch: {
    cc: { docs: number; byClass: Record<string, number>; bytes: number; hours: number; refused: { share: number; retried: number; slowest: number }; /** Of `docs` and `bytes`, those from other public collections. */ collections?: Record<string, { name: string; docs: number; bytes: number }> };
    wayback: { docs: number; byClass: Record<string, number>; hours: number; where: "home" };
  };
  skipped: { notText: number; tooLarge: number; held: number; noLocator: number; noCapture: number };
  truncatedPdfShare: number;
  mode: "files" | "index-walk";
  verdict: "ok" | "ask" | "refuse";
  sentence: string;
}

/** The selection an estimate is for: a scope's path prefixes, or the whole domain. */
export interface CloneSelection {
  scope?: string[];
}

/** A count with its unit, singular or plural. */
export const count = (x: number, one: string, many = `${one}s`) => `${n(x)} ${x === 1 ? one : many}`;

/** Hours as words: never a bare number. */
export function hoursWords(h: number): string {
  const min = h * 60;
  if (min < 1) return "under a minute";
  if (min < 90) return `about ${count(Math.round(min), "minute")}`;
  if (h < 48) return `about ${h < 10 ? h.toFixed(1) : Math.round(h)} hours`;
  return `about ${count(Math.round(h / 24), "day")}`;
}

/** A class of the map (facets.ts `ContentClass`), counted. */
const CLASS_WORDS: Record<string, [string, string]> = {
  page: ["page", "pages"],
  document: ["PDF or other document", "PDFs and other documents"],
  text: ["plain-text file", "plain-text files"],
  data: ["data file", "data files"],
  code: ["code file", "code files"],
  unknown: ["file of unknown type", "files of unknown type"],
};
function byClass(m: Record<string, number>): string {
  const parts = Object.entries(m)
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => count(v, ...(CLASS_WORDS[k] ?? [`${k} file`, `${k} files`])));
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** Why a file is not fetched, as the estimate counts it: each reason says what it counts. */
const SKIP_WORDS: Record<keyof CloneEstimate["skipped"], [string, string]> = {
  notText: ["file that cannot hold text (an image, a stylesheet, a download)", "files that cannot hold text (images, stylesheets, downloads)"],
  tooLarge: ["file whose record is over 5 MiB", "files whose records are over 5 MiB"],
  held: ["file the corpus already holds at the same or a newer capture", "files the corpus already holds at the same or a newer capture"],
  noLocator: ["file carried from an older listing without a Common Crawl locator", "files carried from an older listing without a Common Crawl locator"],
  noCapture: ["file no archive holds (named only by a sitemap)", "files no archive holds (named only by a sitemap)"],
};

/** The documents a run of this estimate would read. */
export const estimateDocs = (e: CloneEstimate) => e.fetch.cc.docs + e.fetch.wayback.docs;
/** Its wall-clock hours: the two tiers run side by side (Common Crawl in the cloud, Wayback on the mini). */
export const estimateHours = (e: CloneEstimate) => Math.max(e.fetch.cc.hours, e.fetch.wayback.hours);

/** The estimate, line by line: the sentence first, then the tiers, the hours both ways, and every skip with its count. */
export function estimateLines(e: CloneEstimate): string[] {
  const out: string[] = [e.sentence.charAt(0).toUpperCase() + e.sentence.slice(1) + "."];
  const cc = e.fetch.cc;
  const others = Object.values(cc.collections ?? {});
  if (cc.docs > 0) {
    out.push(
      `Common Crawl${others.map((c) => ` and the ${c.name}`).join("")}: ${count(cc.docs, "document")}${byClass(cc.byClass)}, ${bytes(cc.bytes)} of records; ${hoursWords(cc.hours)} at our pace, ` +
        `${hoursWords(cc.refused.retried)} if Common Crawl refuses ${Math.round(cc.refused.share * 100)}% of requests (as on 2026-11-25), ${hoursWords(cc.refused.slowest)} at the slowest pace.`
    );
  }
  for (const c of others) out.push(`Of those, ${count(c.docs, "document")} (${bytes(c.bytes)} of records) ${c.docs === 1 ? "is" : "are"} from the ${c.name}, and need nothing from the Wayback Machine.`);
  const wb = e.fetch.wayback;
  if (wb.docs > 0) out.push(`The Wayback Machine, read on the mini: ${count(wb.docs, "document")}${byClass(wb.byClass)}; ${hoursWords(wb.hours)} at one request a second.`);
  const skips = (Object.keys(SKIP_WORDS) as (keyof CloneEstimate["skipped"])[]).filter((k) => e.skipped[k] > 0).map((k) => count(e.skipped[k], ...SKIP_WORDS[k]));
  if (skips.length) out.push(`Skipped, of ${count(e.files, "file")} selected: ${skips.join("; ")}.`);
  if ((cc.byClass.document ?? 0) > 0) out.push(`Common Crawl cuts some PDFs short at 5 MiB (${(e.truncatedPdfShare * 100).toFixed(1)}% of PDF records in a sample); those are counted when they are read.`);
  if (estimateDocs(e) === 0 && e.mode === "files") out.push("Nothing would be fetched.");
  return out;
}

/** The start button's words; null when there is nothing to start (refused, or nothing to read). */
export function startLabel(e: CloneEstimate): string | null {
  if (e.verdict === "refuse" || estimateDocs(e) === 0) return null;
  const what = `clone ${count(estimateDocs(e), "document")} (${hoursWords(estimateHours(e))})`;
  return e.verdict === "ask" ? `confirm: ${what}` : what;
}

/** What to do instead of a refused selection. */
export function refuseAdvice(whole: boolean): string {
  return whole ? "Select a part of the map below (a folder or a few tiles) and clone only those." : "Select a smaller part of the map (a folder or a few tiles) and ask again.";
}

/** A corpus run's own fields on the `clone` record (functions-corpus clone/cloud.ts `cloneFieldOf`). */
export interface CorpusCloneFields {
  engine?: string;
  pass?: number;
  refused?: number;
  unserved?: number;
  sentence?: string;
  wayback?: { planned: number; fetched: number; kept: number; failed: number } | null;
  jobs?: { queued: number; claimed: number; waiting: number; unreachable: number; waitingUntil: number | null; done: number; failed: number } | null;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** The mini's part of a corpus run, by its jobs' states: never a bare spinner. */
export function miniLine(c: CorpusCloneFields & { state: string }): string | null {
  const w = c.wayback;
  if (!w || w.planned === 0) return null;
  const left = w.planned - w.kept - w.failed;
  const head = `The Wayback Machine, read on the mini: ${count(w.kept, "document")} kept and ${count(w.failed, "document")} failed of ${count(w.planned, "document")}`;
  const j = c.jobs;
  if (!j || left <= 0) return `${head}.`;
  const parts: string[] = [];
  if (j.claimed) parts.push(`${count(j.claimed, "job")} being read now`);
  if (j.queued) parts.push(`${count(j.queued, "job")} waiting for the mini to take ${j.queued === 1 ? "it" : "them"}`);
  if (j.waiting) parts.push(`${count(j.waiting, "job")} paused after a 429 from the Archive${j.waitingUntil ? `, until ${clock(j.waitingUntil)}` : ""}`);
  if (j.unreachable) parts.push(`${count(j.unreachable, "job")} paused because the Archive could not be reached from the mini${j.waitingUntil ? `, until ${clock(j.waitingUntil)}` : ""}`);
  if (j.failed) parts.push(`${count(j.failed, "job")} failed`);
  return `${head}; ${count(left, "document")} waiting for the mini: ${parts.length ? parts.join("; ") : "no job has reported yet"}.`;
}

/** The Common Crawl part of a corpus run: the pass, and the records refused in it so far. */
export function corpusLine(c: CorpusCloneFields & { state: string; requested: number; fetched: number; kept: number; failed: number }): string | null {
  if (c.engine !== "corpus") return null;
  if (c.state === "listing") return "Planning the clone from the listing's files; nothing is fetched yet.";
  if (c.state === "fetching") {
    const pass = c.pass ?? 1;
    const refused = c.refused ?? 0;
    return (
      `Common Crawl, pass ${pass}: ${count(c.fetched, "record")} read of ${count(c.requested, "document")} planned, ${count(c.kept, "document")} kept, ` +
      `${count(c.failed, "document")} failed for their own reasons` +
      (refused ? `; ${count(refused, "record")} Common Crawl would not serve in this pass so far, to be asked again after a wait` : "") +
      "."
    );
  }
  if (c.state === "publishing") return `Writing the corpus${c.unserved ? `; Common Crawl would not serve ${count(c.unserved, "record")}` : ""}.`;
  return c.sentence ? `${c.sentence.charAt(0).toUpperCase()}${c.sentence.slice(1)}.` : null;
}

/**
 * What a clone button does, for both of them (the map's "clone only these" and the domain page's
 * whole-domain clone): `start` is `domainClone`'s start. Under the default engine it starts the clone
 * and that is all, exactly as before this step; under the corpus engine it answers `estimateFirst`,
 * and only then is the estimate asked for.
 */
export async function startOrEstimate(start: () => Promise<{ estimateFirst?: boolean } | undefined>, estimate: () => Promise<CloneEstimate>): Promise<{ started: true } | { estimate: CloneEstimate }> {
  const r = await start();
  if (!r?.estimateFirst) return { started: true };
  return { estimate: await estimate() };
}

/**
 * The lines a run shows on the domain page. A default run: its one line, exactly as before. A corpus
 * run: its Common Crawl line (the pass, what Common Crawl would not serve so far) and the mini's
 * (its jobs by state), each falling back to the default line where it has nothing to add.
 */
export function runLines(c: CorpusCloneFields & { state: string; requested: number; fetched: number; kept: number; failed: number }, defaultLine: string): string[] {
  if (c.engine !== "corpus") return [defaultLine];
  return [corpusLine(c) ?? defaultLine, miniLine(c)].filter((x): x is string => !!x);
}
