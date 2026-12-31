import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
  addUsage,
  countWords,
  db,
  looksLikeJunkText,
  MAX_TEXT_CHARS,
  resolvedUrl,
  sha1,
  textForStorage,
} from "./common.js";
import { fetchNamed } from "./lane.js";
import { exaPost, isExaTruncated } from "./adapters/exa.js";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) " +
  "Chrome/124.0.0.0 Safari/537.36";
const FETCH_TIMEOUT_MS = 4_000;
const FETCH_CAP_BYTES = 5 * 1024 * 1024;
const MIN_ACCEPTABLE_WORDS = 50;

/** How a page's text was obtained. "exa-search" arrived with the result list itself. */
export type MeasureSource =
  | "stored"
  | "exa-search"
  | "fetch"
  | "exa-contents"
  /** A podcast transcript from the mini's Tapesearch route, stored so the panel can read it. */
  | "onebrowser"
  /** A Google Books volume: its length comes from the catalogue's page count, not from text. */
  | "books"
  | "none";

/**
 * The id of a page's stored text. One function rather than five `sha1(url)` call sites, so the
 * provisional-url guard is carried by the key itself.
 */
export function pageKey(url: string): string {
  return sha1(resolvedUrl(url, "pageKey"));
}

export async function storePage(url: string, title: string, text: string, via: MeasureSource) {
  await db
    .collection("pages")
    .doc(pageKey(url))
    .set({
      url,
      title,
      text: textForStorage(text),
      words: countWords(text),
      truncated: isExaTruncated(text),
      via,
      fetchedAt: Date.now(),
    });
}

export async function loadStoredText(url: string): Promise<string | null> {
  return (await loadStoredPage(url))?.text ?? null;
}

/**
 * The stored text is capped by `textForStorage` but `words` was counted before the cap, so a
 * long page must report the stored count — re-counting the stored text would shrink every
 * page over ~20k words to exactly that.
 */
export async function loadStoredPage(
  url: string
): Promise<{ text: string; words: number; truncated: boolean } | null> {
  const snap = await db.collection("pages").doc(pageKey(url)).get();
  if (!snap.exists) return null;
  const d = snap.data();
  const text = (d?.text as string) ?? null;
  if (text === null) return null;
  return {
    text,
    words: typeof d?.words === "number" ? d.words : countWords(text),
    truncated: d?.truncated === true,
  };
}

/**
 * Text for a page the search results already carry, or bought from Exa if we never stored it.
 * A paper's `altUrl` (its open-access PDF) is read first: the landing page is an abstract at
 * best and a verification wall at worst, and summarising the wall puts confident nonsense on
 * the card. Junk is neither returned nor stored, here as in `measureUrl`.
 */
export async function loadPageText(
  url: string,
  title: string,
  exaKey: string,
  altUrls: string[] = []
): Promise<string | null> {
  if (UNMEASURABLE_HOSTS.has(hostOf(url)) && altUrls.length === 0) return null;
  const stored = await loadStoredText(url);
  if (stored) return looksLikeJunkText(stored) ? null : stored;

  for (const target of [...new Set([...altUrls.filter(Boolean), url])]) {
    const exa = await exaPost("contents", { urls: [target], text: true }, exaKey);
    await addUsage({ costDollars: exa.costDollars?.total ?? 0.001, measureExa: 1 });
    const text = (exa.results?.[0]?.text ?? "").trim();
    if (!text) continue;
    if (looksLikeJunkText(text)) {
      console.warn("page text rejected", target, `${countWords(text)}w`);
      continue;
    }
    await storePage(url, title, text, "exa-contents");
    return text.slice(0, MAX_TEXT_CHARS);
  }
  return null;
}

/**
 * Like loadPageText, but the caller decides whether what came back is worth keeping. Text that
 * fails the test is returned and not stored: persisting it would pin the failure, and the next
 * fetch may well get the real thing. Any doc already holding such text is removed for the same
 * reason. The Exa call is paid for either way.
 */
export async function loadPageTextChecked(
  url: string,
  title: string,
  exaKey: string,
  accept: (text: string) => boolean
): Promise<{ text: string | null; accepted: boolean }> {
  const stored = await loadStoredText(url);
  if (stored) {
    if (accept(stored)) return { text: stored, accepted: true };
    await db
      .collection("pages")
      .doc(pageKey(url))
      .delete()
      .catch((e) => console.warn("pages delete failed", url, e instanceof Error ? e.message : e));
    return { text: stored, accepted: false };
  }

  const exa = await exaPost("contents", { urls: [url], text: true }, exaKey);
  await addUsage({ costDollars: exa.costDollars?.total ?? 0.001, measureExa: 1 });
  const text = (exa.results?.[0]?.text ?? "").trim();
  if (!text) return { text: null, accepted: false };
  if (!accept(text)) return { text, accepted: false };
  await storePage(url, title, text, "exa-contents");
  return { text: text.slice(0, MAX_TEXT_CHARS), accepted: true };
}

/**
 * Drop a stored page the caller no longer trusts, buying nothing. Used for video hosts we have
 * stopped fetching from, so junk an earlier run left behind does not sit in `pages/` forever.
 */
export async function purgeStoredPageIf(
  url: string,
  isJunk: (text: string) => boolean
): Promise<boolean> {
  const stored = await loadStoredText(url);
  if (stored === null || !isJunk(stored)) return false;
  await db
    .collection("pages")
    .doc(pageKey(url))
    .delete()
    .catch((e) => console.warn("pages delete failed", url, e instanceof Error ? e.message : e));
  console.log("purged junk page text", url);
  return true;
}

function looksLikePdf(url: string, contentType: string | null): boolean {
  return /\.pdf($|\?)/i.test(url) || (contentType ?? "").toLowerCase().includes("application/pdf");
}

/** Read at most FETCH_CAP_BYTES from the body, so a huge page cannot exhaust memory. */
async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > FETCH_CAP_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
  }
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

/** Fetch the page ourselves and run Readability. Returns null for PDFs, errors and thin pages. */
async function fetchAndExtract(url: string): Promise<string | null> {
  if (looksLikePdf(url, null)) return null;
  const res = await fetchNamed(url, {
    headers: { "user-agent": BROWSER_UA, accept: "text/html,application/xhtml+xml" },
    redirect: "follow",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const ctype = res.headers.get("content-type");
  if (looksLikePdf(res.url || url, ctype)) return null;
  if (ctype && !/text\/html|application\/xhtml/i.test(ctype)) return null;

  const html = await readCapped(res);
  if (!html) return null;
  const { document } = parseHTML(html);
  const article = new Readability(document as unknown as Document).parse();
  const text = (article?.textContent ?? "").trim();
  return countWords(text) >= MIN_ACCEPTABLE_WORDS ? text : null;
}

/**
 * Get a word count for one URL: stored page, then our own fetch, then Exa contents with
 * livecrawl. Anything we obtain is stored so enrich never buys the same page twice.
 */
export async function measureUrl(
  url: string,
  title: string,
  exaKey: string,
  /**
   * A paper's open-access copies, tried before the publisher's landing page: Scholar's own
   * pdfUrl first, then OpenAlex's. The landing page is a wall on most publishers.
   */
  altUrls: string[] = [],
  /**
   * Shortest text that could be the document. A scholarly paper is never 90 words, so a
   * publisher's "short preview" stub has to be rejected on length even when it reads as prose.
   */
  minWords = 0
): Promise<{ words: number | null; source: MeasureSource; truncated?: boolean }> {
  const unmeasurableHost = UNMEASURABLE_HOSTS.has(hostOf(url));
  const usable = (text: string) =>
    !looksLikeJunkText(text) && countWords(text) >= minWords;

  const stored = await loadStoredPage(url);
  if (stored) {
    // Junk stored before a rule existed keeps answering with it, so the check runs on stored
    // text too and clears what fails, exactly as the video path does.
    if (!unmeasurableHost && usable(stored.text)) {
      return { words: stored.words, source: "stored", truncated: stored.truncated };
    }
    console.warn("measure discarding stored text", url, `${stored.words}w`);
    await db
      .collection("pages")
      .doc(pageKey(url))
      .delete()
      .catch((e) => console.warn("pages delete failed", url, e instanceof Error ? e.message : e));
  }
  // A Google Books link has no readable page and no PDF; a fetch there is money for nothing.
  if (unmeasurableHost && altUrls.length === 0) return { words: null, source: "none" };

  // The PDF first when there is one: a paper's landing page is an abstract, the PDF is the
  // paper. Whatever is read is stored under `url`, which is the result's identity.
  const targets = [...new Set([...altUrls.filter(Boolean), url])];

  for (const target of targets) {
    try {
      const text = await fetchAndExtract(target);
      if (text && usable(text)) {
        await Promise.all([storePage(url, title, text, "fetch"), addUsage({ measureFetch: 1 })]);
        return { words: countWords(text), source: "fetch" };
      }
    } catch (e) {
      console.warn("measure fetch failed", target, e instanceof Error ? e.message : e);
    }
  }

  for (const target of targets) {
    try {
      const exa = await exaPost(
        "contents",
        { urls: [target], text: true, livecrawl: "fallback", livecrawlTimeout: 8_000 },
        exaKey
      );
      await addUsage({ costDollars: exa.costDollars?.total ?? 0.001, measureExa: 1 });
      const text = (exa.results?.[0]?.text ?? "").trim();
      if (!text) continue;
      // A bot wall answers 200 with prose in it. Storing it would pin a reading time on a
      // page we never read; leaving it unstored lets a later attempt get the real document.
      if (!usable(text)) {
        console.warn("measure rejected text", target, `${countWords(text)}w`);
        continue;
      }
      await storePage(url, title, text, "exa-contents");
      // Contents hits the same ceiling as search, so the count is a floor there too.
      return { words: countWords(text), source: "exa-contents", truncated: isExaTruncated(text) };
    } catch (e) {
      console.warn("measure exa-contents failed", target, e instanceof Error ? e.message : e);
    }
  }

  return { words: null, source: "none" };
}

/** Hosts with nothing to read: a viewer, not a document. */
const UNMEASURABLE_HOSTS = new Set(["books.google.com", "books.google.co.uk"]);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}
