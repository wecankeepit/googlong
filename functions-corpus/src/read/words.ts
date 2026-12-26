/**
 * A search's words looked for in a page's text directly (PLAN, "Where a search's time goes"): the answers of the
 * gate (query.ts), without the set of every form of every word it makes of a text, which for a page of a million
 * words was most of a search's computing. The gate's own code stays the rule: what is not plain here is asked of it,
 * and a test holds the two equal.
 */
import { containsBounded, matchesQuery, PUNCTUATED, SPACE_FREE, stemVariants, type Clause, type ParsedQuery } from "../vendor/query.js";

/**
 * The gate's `normalize`, for a long text: only what is not ASCII is taken apart, since nothing else can change but its case. (Marks are put
 * in order only among themselves, and are then dropped; the case is the whole text's, since a final sigma depends on its neighbours.)
 */
export const normalizeText = (s: string): string => s.replace(/[^\x00-\x7f]+/g, (x) => x.normalize("NFD").replace(/\p{M}+/gu, "")).toLowerCase();

/** The gate's `evidenceOf` form of these strings: `flat`, alone. White space of one plain space is as it should be, and is let be. */
export const flatOf = (...parts: string[]) => normalizeText(parts.filter((x) => x.length > 0).join("   ")).replace(/[^\S ]\s*| \s+/g, " ");

/** Whether a letter or digit stands just before `i`. */
function insideWord(s: string, i: number): boolean {
  if (!i) return false;
  const c = s.charCodeAt(i - 1);
  if (c < 128) return (c >= 48 && c < 58) || (c >= 65 && c < 91) || (c >= 97 && c < 123);
  return /[\p{L}\p{N}]$/u.test(s.slice(Math.max(0, i - 2), i));
}

/** What every token with one of these forms begins with; one that begins with another is found with it. */
function startsOf(forms: ReadonlySet<string>): string[] {
  const starts = [...new Set([...forms].flatMap((f) => (f.length > 1 && f.endsWith("y") ? [f, f.slice(0, -1)] : [f])))];
  return starts.filter((a) => !starts.some((b) => b !== a && a.startsWith(b)));
}

/**
 * A bare word: every token (a run of letters and digits) one of whose forms is one of the term's, the gate's own
 * test. A form is a token with its ending off, or with "ies" made "y", so such a token begins with one of the
 * term's forms, less a final "y": only the places where one stands are looked at, not every word of a long text.
 */
export function wordRanges(term: string, s: string, max = Infinity): [number, number][] {
  const forms = new Set(stemVariants(term));
  const least = startsOf(forms);
  const out: [number, number][] = [];
  const rest = /[\p{L}\p{N}]+/uy;
  /** A long text says the same few words over and over. */
  const known = new Map<string, boolean>();
  const isOne = (token: string) => {
    let x = known.get(token);
    if (x === undefined) known.set(token, (x = stemVariants(token).some((v) => forms.has(v))));
    return x;
  };
  for (const f of least) {
    for (let i = s.indexOf(f); i !== -1; ) {
      let end = i + 1;
      if (!insideWord(s, i)) {
        rest.lastIndex = i;
        const token = rest.exec(s)?.[0] ?? "";
        end = i + Math.max(1, token.length);
        if (token && isOne(token) && out.push([i, end]) >= max) return out;
      }
      i = s.indexOf(f, end);
    }
  }
  return least.length > 1 ? out.sort((a, b) => a[0] - b[0]) : out;
}

/** Whether a clause is met; null where only the gate can say. */
function met(c: Clause, flat: string): boolean | null {
  if (!c.value) return true;
  if (c.kind === "phrase" || SPACE_FREE.test(c.value) || c.value.includes(" ")) return flat.includes(c.value);
  if (PUNCTUATED.test(c.value)) return containsBounded(flat, c.value);
  if (wordRanges(c.value, flat, 1).length) return true;
  // No word of letters and digits is it. The gate also takes the words `Intl.Segmenter` finds, which may be a part of one
  // (beside a script without spaces) or hold an apostrophe: only where one could begin is it asked.
  return startsOf(new Set(stemVariants(c.value))).some((f) => flat.includes(f)) ? null : false;
}

/** The gate's answer (`matchesQuery`) for a page. */
export function gate(p: ParsedQuery, e: { title: string; url: string; text: string }): boolean {
  const flat = flatOf(e.title, e.url, e.text);
  let open = false;
  const no = (x: boolean | null) => (x === null && (open = true), x === false);
  for (const c of p.required) if (no(met(c, flat))) return false;
  for (const c of p.excluded) {
    const x = met(c, flat);
    if (no(x === null ? null : !x)) return false;
  }
  for (const g of p.orGroups) {
    const xs = g.map((c) => met(c, flat));
    if (no(xs.includes(true) ? true : xs.includes(null) ? null : false)) return false;
  }
  return open ? matchesQuery(p, e) : true;
}
