/**
 * Resources out of an answer written to `url-surfacing/2` (functions/src/bloomwinnow.ts): a numbered
 * list, each item four lines — Title, URL, What, Why — and an "Unconfirmed" heading for things the
 * site could not give an address for.
 *
 * Tolerant of how sites decorate it: any numbering ("1.", "1)", "#1", "**1.**"), bullets, bold or
 * italic labels and values, a label on the numbered line itself, a title that is a markdown link,
 * a URL in angle brackets or as a markdown link, a missing line. A resource without a URL is kept
 * (shown without a link); an address is made into a link only by `safeUrl`, never because the
 * answer called it a URL.
 */

export interface Resource {
  title: string;
  /** Null when there was no address, or the one given is not one googlong will link. */
  url: string | null;
  /** The address as written, when it was given but not linked. */
  rawUrl: string | null;
  what: string;
  why: string;
  /** Listed under "Unconfirmed": shown apart, never linked. */
  unconfirmed: boolean;
}

/** Reserved names (RFC 2606/6761) and placeholders: an address on one is invented, never a link. */
const INVENTED_HOST = /(^|\.)(example\.(com|org|net)|example|test|invalid|localhost)$/i;
const PLACEHOLDER = /[[\]{}<>…]|\.\.\.|\b(insert|placeholder|your-?url|url-?here|link-?here)\b/i;

/**
 * An address googlong will make a link: http or https, a host with a dot and a letter TLD, not a
 * reserved or placeholder name, no ellipsis, no spaces. Null otherwise.
 */
export function safeUrl(raw: string): string | null {
  // Judged on the address as written first: a trailing "..." is a cut address, not punctuation.
  if (PLACEHOLDER.test(raw.trim())) return null;
  const s = raw.trim().replace(/[.,;:!?)\]*_]+$/u, "");
  if (!/^https?:\/\//i.test(s) || /\s/.test(s) || PLACEHOLDER.test(s)) return null;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const host = u.hostname.toLowerCase();
  if (!/\.[a-z]{2,}$/i.test(host) || INVENTED_HOST.test(host) || u.username || u.password) return null;
  return s;
}

/** Bold/italic/code markers and surrounding quotes off a value. */
const plain = (s: string) =>
  s
    .replace(/^\s*(\*\*|__|\*|_|`)+/u, "")
    .replace(/(\*\*|__|\*|_|`)+\s*$/u, "")
    .replace(/\*\*|__/gu, "")
    .trim();

/** A markdown link `[text](href)` → its parts; else null. */
function mdLink(s: string): { text: string; href: string } | null {
  const m = /^\s*\[([^\]]*)\]\(\s*<?([^)\s>]+)>?\s*\)\s*(.*)$/u.exec(s);
  return m ? { text: (m[1]! + (m[3] ? ` ${m[3]}` : "")).trim(), href: m[2]! } : null;
}

/** The address in a URL line's value: a markdown link's href, an `<…>` address, or the first token. */
function urlValue(v: string): string {
  const s = plain(v);
  const link = mdLink(s);
  if (link) return link.href;
  const angle = /<\s*(https?:\/\/[^>\s]+)\s*>/iu.exec(s);
  if (angle) return angle[1]!;
  const bare = /https?:\/\/\S+/iu.exec(s);
  return bare ? bare[0] : s;
}

// A number with its punctuation ("1.", "1)", "1:") or after "#" ("#1"); a bare "2019 was…" is not an item.
const ITEM = /^\s*(?:#{1,6}\s*)?(?:[-*+]\s*)?(?:\*\*|__)?\s*(?:#\d{1,3}\s*[.):]?|\d{1,3}\s*[.)\]:])(?:\*\*|__)?\s+(.*)$/u;
const FIELD = /^\s*(?:[-*+]\s*)?(?:\*\*|__|\*|_)?\s*(title|url|link|address|what|why)\s*(?:\*\*|__|\*|_)?\s*[:：]\s*(?:\*\*|__|\*|_)?\s*(.*)$/iu;
const UNCONFIRMED = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*unconfirmed\b[^a-z]*$/iu;

type Field = "title" | "url" | "what" | "why";
const fieldOf = (k: string): Field => (k.toLowerCase() === "link" || k.toLowerCase() === "address" ? "url" : (k.toLowerCase() as Field));

/** Every resource in the text, in order; unconfirmed ones flagged. */
export function parseResources(text: string): Resource[] {
  const out: Resource[] = [];
  let cur: { title: string; rawUrl: string | null; what: string; why: string; unconfirmed: boolean } | null = null;
  let unconfirmed = false;
  const close = () => {
    if (!cur) return;
    const title = plain(cur.title);
    const url = cur.rawUrl && !cur.unconfirmed ? safeUrl(cur.rawUrl) : null;
    if (title || cur.rawUrl) out.push({ title: title || (cur.rawUrl ?? ""), url, rawUrl: cur.rawUrl && !url ? cur.rawUrl : null, what: plain(cur.what), why: plain(cur.why), unconfirmed: cur.unconfirmed });
    cur = null;
  };
  const set = (field: Field, value: string) => {
    if (!cur) cur = { title: "", rawUrl: null, what: "", why: "", unconfirmed };
    if (field === "url") {
      if (!cur.rawUrl) cur.rawUrl = urlValue(value) || null;
      return;
    }
    if (field === "title") {
      const link = mdLink(plain(value));
      if (link) {
        cur.title = link.text;
        if (!cur.rawUrl) cur.rawUrl = link.href;
        return;
      }
    }
    if (!cur[field]) cur[field] = value;
  };
  for (const line of text.split(/\r?\n/u)) {
    if (!line.trim()) continue;
    if (UNCONFIRMED.test(line)) {
      close();
      unconfirmed = true;
      continue;
    }
    const item = ITEM.exec(line);
    if (item) {
      close();
      cur = { title: "", rawUrl: null, what: "", why: "", unconfirmed };
      const rest = item[1]!;
      const f = FIELD.exec(rest);
      if (f) set(fieldOf(f[1]!), f[2]!);
      else set("title", rest);
      continue;
    }
    const f = FIELD.exec(line);
    if (f) {
      const field = fieldOf(f[1]!);
      // A Title line with one already set starts the next resource (an unnumbered list).
      if (field === "title" && cur && cur.title) close();
      set(field, f[2]!);
      continue;
    }
    // Under "Unconfirmed", a bullet without fields is a resource of its own.
    if (unconfirmed && /^\s*[-*+]\s+\S/u.test(line)) {
      close();
      cur = { title: line.replace(/^\s*[-*+]\s+/u, ""), rawUrl: null, what: "", why: "", unconfirmed: true };
    }
  }
  close();
  return out;
}

/**
 * What the panel shows for one answer: the resources as cards when at least two with a linkable
 * address parsed; otherwise null, and the panel falls back to the rendered text and the addresses
 * found in it.
 */
export function resourcesFor(text: string): { listed: Resource[]; unconfirmed: Resource[] } | null {
  const all = parseResources(text);
  const listed = all.filter((r) => !r.unconfirmed);
  if (listed.filter((r) => r.url).length < 2) return null;
  return { listed, unconfirmed: all.filter((r) => r.unconfirmed) };
}
