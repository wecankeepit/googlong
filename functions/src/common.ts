import { HttpsError } from "firebase-functions/v2/https";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { createHash } from "node:crypto";
import { isVisitorLane, partitioned, quietConsole, VISITOR_DB } from "./lane.js";

// Guarded so a script can initialise the default app first (with its own options) and then import this.
if (!getApps().length) initializeApp();
/** The whole of this lane's database. Only the visitors' door (`visitor` in index.ts) and a hold kept for everybody use it by name. */
export const wholeDb = isVisitorLane() ? getFirestore(VISITOR_DB) : getFirestore();
wholeDb.settings({ ignoreUndefinedProperties: true });
/** What all the code reads and writes: in the visitors' lane, the visitor's own part of that lane's database (lane.ts). */
export const db = isVisitorLane() ? partitioned(wholeDb) : wholeDb;
if (isVisitorLane()) quietConsole(console);

export const ALLOWED_EMAILS = new Set(["you@example.com"]);
/**
 * How much page text we keep, as a matter of policy: ~20k words, which is a long article or a
 * short book and more than any prompt here reads.
 *
 * **This is not the safety limit.** It used to be described as bounding the Firestore document
 * too, and that was true only by luck of the number: 120 000 characters is at most 480 KB even
 * at four bytes a character, comfortably inside the 1 MiB cap. Raise it to 400 000 for long
 * books — a reasonable thing to want, since the other half of its stated job is model input —
 * and every Chinese page write starts failing, with no test catching it because a test written
 * in Latin passes either way. One constant cannot mean both "how much do we want" and "how much
 * fits"; `MAX_TEXT_BYTES` is the second.
 */
export const MAX_TEXT_CHARS = 120_000;

/**
 * The hard ceiling on a stored document's text, in BYTES, which is the unit Firestore's 1 MiB
 * limit is actually denominated in. A character is one byte of ASCII and three of Chinese, so a
 * limit written in characters is a limit that means different things in different languages.
 *
 * Headroom below 1 MiB for the rest of the document — url, title, word count, flags — and for
 * Firestore's own per-field overhead.
 *
 * **This guard is dormant today and that is the correct state — do not remove it as dead code.**
 * At `MAX_TEXT_CHARS = 120_000` the character cap always binds first: the worst case is
 * three-byte BMP CJK, which tops out at 360 000 bytes, well inside this ceiling. It begins to
 * engage only if the character cap is raised past about 300 000 (900 000 ÷ 3) — which is
 * precisely the change it exists to survive. A reader who measures it, finds it never fires and
 * deletes it will have removed the guard on the exact day before someone needs it.
 */
export const MAX_TEXT_BYTES = 900_000;

/**
 * The longest prefix of `s` that fits in `maxBytes` of UTF-8, cut on a character boundary.
 *
 * Binary search over character positions rather than a byte slice, because slicing a Buffer
 * would cut through the middle of a multi-byte sequence and produce a replacement character —
 * or, worse, a lone surrogate that Firestore rejects. The final step walks back off a surrogate
 * pair so an emoji or a rare CJK character is dropped whole rather than halved.
 */
export function sliceToBytes(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, "utf8") <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  // A high surrogate immediately before the cut has lost its pair; drop it too.
  const code = lo > 0 ? s.charCodeAt(lo - 1) : 0;
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? lo - 1 : lo);
}

/**
 * The text as it will be stored: the policy cap first, then the safety cap. Both, because they
 * answer different questions — and because whoever next tunes the policy cap should not have to
 * know about Firestore's document limit to do it safely.
 */
export function textForStorage(text: string): string {
  return sliceToBytes(text.slice(0, MAX_TEXT_CHARS), MAX_TEXT_BYTES);
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export function countWords(text: string): number {
  let n = 0;
  for (const seg of segmenter.segment(text)) if (seg.isWordLike) n++;
  return n;
}

/**
 * The first `n` words of a text, as a slice of the original.
 *
 * A slice rather than a re-join: `split(/\s+/).slice(0, n).join(" ")` loses the paragraph
 * breaks in English and, worse, inserts spaces into Chinese that were never there. And a
 * whitespace split counts a whole Chinese page as one word, so a cut at 1,200 never fires and
 * the entire text goes wherever the caller was about to send it.
 */
export function firstWords(text: string, n: number): string {
  if (n <= 0) return "";
  let seen = 0;
  for (const seg of segmenter.segment(text)) {
    if (!seg.isWordLike) continue;
    if (++seen >= n) return text.slice(0, seg.index + seg.segment.length);
  }
  return text;
}

export function snippetOf(text: string, max = 240): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (collapsed.length <= max) return collapsed;
  const cut = collapsed.slice(0, max);
  return cut.slice(0, cut.lastIndexOf(" ")) + "…";
}

export function domainOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * Identity for dedupe across sources: https, no www, no fragment, no tracking params,
 * no trailing slash. Two sources very often differ only in these.
 */
export function normalizeUrl(raw: string): string {
  try {
    const u = new URL(raw);
    u.protocol = "https:";
    u.hash = "";
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    for (const k of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(k) || k.toLowerCase() === "fbclid") u.searchParams.delete(k);
    }
    if (u.pathname.length > 1 && u.pathname.endsWith("/")) u.pathname = u.pathname.slice(0, -1);
    return u.toString();
  } catch {
    return raw.trim().toLowerCase();
  }
}

export function sha1(s: string): string {
  return createHash("sha1").update(s).digest("hex");
}

/**
 * When a cache document should be reaped, derived from the same constant that decides staleness.
 *
 * **A Firestore TTL policy reaps only documents that carry the field**, and only when it holds a
 * *timestamp*. A number is ignored, silently and for ever — which is how `ambiguity` accumulated two
 * complete dead copies of itself: 528 documents on 2026-09-16, of which 175 were unreachable at
 * `AMBIGUITY_VERSION` 1 and 175 at version 2, because the key leads with the version and a bump
 * makes every prior document unreachable rather than invalid. So this returns a `Date`, which the
 * Admin SDK stores as a timestamp, and never a number.
 *
 * **Exactly the staleness window, not longer.** A TTL shorter than the window would reap a document
 * a read would still have called fresh — a cache that misses on inputs it answered yesterday,
 * silently, and re-pays for them. Equal is the shortest safe value: at `createdAt + ttlMs` the read
 * check `now - createdAt < ttlMs` is already false, so nothing is lost that would have been served.
 * Firestore deletes some time *after* the expiry rather than at it, which only ever adds margin in
 * the safe direction. Longer than the window would keep documents no read can use.
 *
 * Both values come from one constant on purpose: a TTL and a staleness window that are written
 * separately are two numbers that agree until someone edits one.
 */
export function expireAtFrom(createdAt: number, ttlMs: number): Date {
  return new Date(createdAt + ttlMs);
}

/**
 * The scheme a Google result wears before it has been resolved. The mini's google route hands
 * back a redirector token rather than the page's own address, and until the resolve route has
 * turned that token into a real URL the hit has no durable identity: the token expires, and two
 * runs of the same search mint different tokens for the same page.
 *
 * Fusion may use it — a rank is computed and thrown away. Nothing that outlives the request may.
 * A cache keyed by a token is a cache that can never be hit again; a `url` field holding one is
 * a link that stops working. Same rule as `requestedAt` not moving on a partial refresh, and as
 * an `exaResolved` label describing the results actually served: what persists has to stay true.
 */
export const PROVISIONAL_SCHEME = "goto:";

export function isProvisionalUrl(u: unknown): boolean {
  return typeof u === "string" && u.trim().toLowerCase().startsWith(PROVISIONAL_SCHEME);
}

/**
 * The chokepoint every URL-keyed cache document is built through, so the constraint is carried
 * by the shape of the key rather than by a list of call sites — call sites get added, and a
 * guard that lives next to one of them is a guard the next one does not inherit. A new
 * URL-keyed cache that skips this fails `test/provisional.test.mjs`, which reads the source
 * rather than a hand-kept list.
 */
export function resolvedUrl(url: string, where: string): string {
  if (isProvisionalUrl(url)) {
    throw new Error(
      `${where}: refusing to build a cache key from a provisional url (${PROVISIONAL_SCHEME}…). ` +
        "Resolve it to the page's own address first; fusion is the only stage that may see a token."
    );
  }
  return url;
}

// Models drift into markdown ("**Venue:** *Name*") even when told not to; every string we
// show in the UI goes through here.
export function cleanText(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/^\**\s*(?:venue|summary|answer|backstory)\s*:?\s*\**/i, "")
    .replace(/[*_`#]/g, "")
    .trim();
}

export function requireAllowed(email: string | undefined, verified: boolean | undefined) {
  if (!email || !verified || !ALLOWED_EMAILS.has(email)) {
    throw new HttpsError("permission-denied", "Not allowed");
  }
}

export function monthKey(): string {
  return new Date().toISOString().slice(0, 7);
}

export async function addUsage(fields: Record<string, number>) {
  const inc: Record<string, FieldValue> = {};
  for (const [k, v] of Object.entries(fields)) inc[k] = FieldValue.increment(v);
  await db.collection("usage").doc(monthKey()).set(inc, { merge: true });
}

/** Placeholder secrets are provisioned so deploys succeed before the keys exist. */
export function keyPresent(v: string | undefined): boolean {
  const s = (v ?? "").trim();
  return s !== "" && s.toLowerCase() !== "unset";
}

// ---------- text quality ----------

/**
 * Bot walls and "we could not load this" pages come back as ordinary 200s with text in them.
 * Measured 2026-09-06: hal.science answered a Scholar PDF request with 176 words of "Making
 * sure you're not a bot!", which would otherwise have been stored and counted as a reading time.
 */
const BLOCKED_MARKERS = [
  /not a bot/i,
  /client challenge/i,
  /complete this challenge/i,
  /verification required/i,
  /couldn'?t load/i,
  /can'?t load/i,
  /enable javascript/i,
  /please enable js/i,
  /unusual traffic/i,
  /rate limit reached/i,
  // Publisher stubs that answer 200 with a few dozen words about not showing you the document.
  /short preview of the document/i,
  /access to the complete full text/i,
  // Internet Archive's viewer chrome, which a Wayback capture URL often resolves to instead
  // of the scanned document: 400 words of navigation and fundraising, all of it prose.
  /free download, borrow, and streaming/i,
  /keep the news in the wayback machine/i,
];

/**
 * scholar.archive.org's landing card for a work — title, journal, date, citation count,
 * abstract heading — reads as ordinary prose at 300-700 words and is not the paper. Measured
 * 2026-09-06: three of nine "measured" papers were this card or IA's viewer chrome.
 */
const CATALOGUE_CARD = /published:\s*\d{4}-\d{2}-\d{2}\.\s*\d+\s+citations?\./i;
/** Above this the card is a header on the real document, not the document. */
const CATALOGUE_CARD_MAX_WORDS = 1_500;
/**
 * Below this share of plain words the text is CSS, script or markup rather than prose.
 *
 * Every punctuation mark is a token of its own here, so ordinary prose never scores 1: a paper's
 * citations, a reference list or Exa's Markdown pull it down. The floor was 0.7 until 2026-12-01,
 * when the measure and enrich logs showed it throwing away whole documents: an arXiv paper (10,300
 * words, 0.644), a Springer article (9,744, 0.668), a Nature review (6,362, 0.633), a HelpGuide
 * article (3,669, 0.686) and eight more, all between 0.633 and 0.705, none caught by any marker.
 * Against that, 116 files of real code and markup (stylesheets, minified bundles, source maps,
 * commented JavaScript, JSON, HTML, base64) scored at most 0.563. 0.6 lies between the two.
 */
export const WORDLIKE_SHARE_MIN = 0.6;

/** Share of whitespace-separated tokens that are plain words once edge punctuation is dropped. */
export function proseShare(text: string): number {
  // Segmented, not split on spaces. Chinese and Japanese are written without them, so a
  // whitespace split makes a whole clause one token, and its internal punctuation then fails
  // the all-letters test — a genuine Chinese article scored 0.00 and was thrown away as junk,
  // while `countWords` read it correctly at 39 words. Every CJK page was unmeasurable and
  // unsummarisable because of it. The segmenter is the same one `countWords` already uses, so
  // the two agree about what a word is.
  let wordy = 0;
  let total = 0;
  for (const seg of segmenter.segment(text)) {
    if (!seg.segment.trim()) continue;
    total++;
    if (seg.isWordLike) wordy++;
  }
  return total === 0 ? 0 : wordy / total;
}

/**
 * Text that is not the document we asked for: a challenge page, or markup and script rather
 * than prose. Applies to every measured page, not only video transcripts — a Scholar result
 * behind a bot wall is the same failure wearing different clothes.
 */
export function looksLikeJunkText(text: string): boolean {
  if (!text) return true;
  if (BLOCKED_MARKERS.some((re) => re.test(text))) return true;
  // Only when the card is the whole document. Exa often returns the card as a header on the
  // full text, and rejecting on the marker alone threw away two genuinely measured papers of
  // 8,042 and 3,076 words.
  if (CATALOGUE_CARD.test(text) && countWords(text) < CATALOGUE_CARD_MAX_WORDS) return true;
  return proseShare(text) < WORDLIKE_SHARE_MIN;
}
