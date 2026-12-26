/**
 * A document's index keys, and a query's plan over them (PLAN, "Step 6a: reading a large corpus").
 *
 * **One definition of a match: the gate's.** googlong's grammar is query.ts (`parseQuery`,
 * `matchesQuery`, vendored whole): bare terms required by light-stem variants of whole tokens,
 * "phrases" as substrings of the flattened text, `-term` excluded, `OR` groups, terms in space-free
 * scripts and terms carrying punctuation by bounded containment. The index never decides a match on
 * its own terms; it can only narrow which documents the gate is asked about.
 *
 * **The keys are the gate's own evidence.** A document's word keys are `evidenceOf({title, url,
 * text}).stems`: every light-stem variant of every token, tokens being runs of letters and digits
 * plus what `Intl.Segmenter` finds. A bare term matches exactly when one of its variants is a key,
 * so a query of bare terms (AND, OR, NOT) is answered exactly from the postings, no text read.
 *
 * **Substrings are narrowed, then checked.** A phrase, a punctuated term, a multi-word term and a
 * term in a space-free script are substring tests in the gate. The plan turns each into conditions
 * every match must meet, and the candidates' text is then read and the gate applied:
 * - a phrase's inner words are whole tokens; its first word ends a token, its last word begins one
 *   (looked up in the segment's dictionary); a one-word phrase is inside a token;
 * - a punctuated term's words are whole tokens (bounded containment);
 * - a space-free term's character bigrams (one character: the character) are keys: every run of
 *   space-free characters in a document is indexed as its characters and their bigrams.
 * No stemming beyond the gate's, no stopwords, no case or diacritics (the gate's `normalize`).
 */
import { PUNCTUATED, SPACE_FREE, asTyped, evidenceOf, normalize, stemVariants, type Clause, type ParsedQuery } from "../vendor/query.js";

/** Space-free keys are marked so they can never equal a word key. */
export const SF = "\u0001";
const SF_CHAR = new RegExp(SPACE_FREE.source, "u");

/** A document's keys: the gate's word forms, and its space-free characters and bigrams. */
export function docKeys(d: { title?: string | null; url?: string | null; text?: string | null }): Set<string> {
  const ev = evidenceOf({ title: d.title, url: d.url, text: d.text });
  const keys = new Set(ev.stems);
  let prev = "";
  for (const ch of ev.flat) {
    if (SF_CHAR.test(ch)) {
      keys.add(SF + ch);
      if (prev) keys.add(SF + prev + ch);
      prev = ch;
    } else prev = "";
  }
  return keys;
}

/** How one clause narrows: keys that must all be present (an AND of ORs), and whether the text must be read. */
export type Cond =
  | { exact: string[] } // a document matches iff it holds one of these keys
  | { all: Cond[] }
  | { any: Cond[] }
  | { prefix: string } // some key begins with it
  | { suffix: string } // some key ends with it
  | { infix: string } // some key contains it
  | { every: true }; // no narrowing

export interface Plan {
  /** Every match satisfies this (a superset when `verify`). */
  cond: Cond;
  /** Excluded clauses decided exactly by the postings: subtract their documents. */
  minus: string[][];
  /** True when the gate must read the candidates' text: phrases, punctuated, space-free, multi-word or excluded such clauses. */
  verify: boolean;
  /** `site:` hosts: a document's URL host is one of them or under one (domainCorpus's rule). */
  sites: string[];
}

const wordsOf = (v: string) => v.split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** A clause the postings decide exactly: a plain bare term. */
export function exactOf(c: Clause): string[] | null {
  if (!c.value || c.kind === "phrase" || SPACE_FREE.test(c.value) || c.value.includes(" ") || PUNCTUATED.test(c.value)) return null;
  return stemVariants(c.value);
}

/** The condition a clause puts on every document that matches it. */
export function condOf(c: Clause): Cond {
  if (!c.value) return { every: true };
  const exact = exactOf(c);
  if (exact) return { exact };
  if (SPACE_FREE.test(c.value)) {
    // flat.includes(value): every bigram of each space-free run in the value is in the document.
    const runs = c.value.match(new RegExp(`(?:${SPACE_FREE.source})+`, "gu")) ?? [];
    const conds: Cond[] = [];
    for (const r of runs) {
      const chars = [...r];
      if (chars.length === 1) conds.push({ exact: [SF + chars[0]] });
      for (let i = 1; i < chars.length; i++) conds.push({ exact: [SF + chars[i - 1] + chars[i]] });
    }
    // The value's Latin words, if any, sit beside the run: inner ones are whole tokens; narrowing on
    // them is optional, so only the space-free part narrows.
    return conds.length ? { all: conds } : { every: true };
  }
  const words = wordsOf(c.value);
  if (!words.length) return { every: true };
  if (c.kind === "term" && PUNCTUATED.test(c.value) && !c.value.includes(" ")) {
    // Bounded containment: the term's words are whole tokens of the document.
    return { all: words.map((w) => ({ exact: [w] })) };
  }
  // A substring of the flattened text: a phrase, or a multi-word bare term.
  if (words.length === 1) return { infix: words[0] };
  const value = normalize(c.value);
  // An edge word is a whole token only when the value itself ends there with a separator.
  const firstBounded = /^[^\p{L}\p{N}]/u.test(value);
  const lastBounded = /[^\p{L}\p{N}]$/u.test(value);
  const conds: Cond[] = words.map((w, i) => {
    if (i === 0) return firstBounded ? { exact: [w] } : { suffix: w };
    if (i === words.length - 1) return lastBounded ? { exact: [w] } : { prefix: w };
    return { exact: [w] };
  });
  return { all: conds };
}

/** The plan for a parsed query: what narrows, what the postings decide, whether text is read. */
export function planOf(p: ParsedQuery): Plan {
  const conds: Cond[] = [];
  let verify = false;
  for (const c of p.required) {
    conds.push(condOf(c));
    if (!exactOf(c)) verify = true;
  }
  for (const g of p.orGroups) {
    conds.push({ any: g.map(condOf) });
    if (g.some((c) => !exactOf(c))) verify = true;
  }
  const minus: string[][] = [];
  for (const c of p.excluded) {
    const e = exactOf(c);
    if (e) minus.push(e);
    else if (c.value) verify = true;
  }
  return { cond: conds.length ? { all: conds } : { every: true }, minus, verify, sites: p.sites };
}

/** domainCorpus.ts's rule for `site:`: the URL's host is the site or under it. */
export function siteOk(url: string, sites: string[]): boolean {
  if (!sites.length) return true;
  let host = "";
  try {
    host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return false;
  }
  return sites.some((s) => host === s || host.endsWith(`.${s}`));
}

/**
 * A query with every condition the postings cannot decide exactly (a phrase, a term with punctuation,
 * a multi-word term) relaxed to its words, for the one case where the exact answer would read too much
 * text (the keyword search's `relaxed`): a phrase becomes its words, all required; in an OR group, any
 * of its words; an excluded one of these is not applied. What is left is decided by the postings
 * alone, so its total is exact for what it is. Null when nothing needed relaxing, or when the query has
 * a term in a script without spaces (no word to relax it to; that query is answered exactly).
 */
export interface Relaxed {
  parsed: ParsedQuery;
  /** What was done to each relaxed clause, as the reader typed it. */
  conditions: string[];
  /** The relaxed clauses as a noun phrase: `both words of "food safety"`. */
  described: string[];
}
export function relaxedOf(p: ParsedQuery): Relaxed | null {
  const all = [...p.required, ...p.orGroups.flat(), ...p.excluded];
  if (all.some((c) => c.value && SPACE_FREE.test(c.value))) return null;
  const conditions: string[] = [];
  const described: string[] = [];
  const wordsAs = (c: Clause): Clause[] => wordsOf(c.value).map((w) => ({ kind: "term" as const, value: w, raw: w }));
  const how = (c: Clause, n: number) => (n === 1 ? `the word of ${asTyped(c)}` : n === 2 ? `both words of ${asTyped(c)}` : `all ${n} words of ${asTyped(c)}`);
  const relax = (c: Clause, group: boolean): Clause[] => {
    if (!c.value || exactOf(c)) return [c];
    const ws = wordsAs(c);
    if (!ws.length) return [];
    conditions.push(`${asTyped(c)}: ${group ? "any of its words" : "all of its words, wherever they are"}`);
    described.push(group ? `any of the words of ${asTyped(c)}` : how(c, ws.length));
    return ws;
  };
  const required = p.required.flatMap((c) => relax(c, false));
  const orGroups = p.orGroups.map((g) => g.flatMap((c) => relax(c, true)));
  const excluded = p.excluded.filter((c) => {
    if (!c.value || exactOf(c)) return true;
    conditions.push(`-${asTyped(c)}: not applied`);
    return false;
  });
  if (!conditions.length) return null;
  return { parsed: { ...p, required, orGroups, excluded }, conditions, described };
}
