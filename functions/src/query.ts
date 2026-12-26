/**
 * One query grammar, parsed once and shared.
 *
 * The user's rule is that googlong should behave like Google: bare terms are all required,
 * quoted phrases are exact, `-term` excludes, `OR` offers alternatives, `site:` narrows. Some
 * engines take that grammar as written; the rest have their own syntax or none at all, and for
 * those the grammar is enforced here instead — a hit that does not satisfy the query is not
 * shown, whatever engine found it.
 */

export type ClauseKind = "term" | "phrase";

export interface Clause {
  kind: ClauseKind;
  /** Normalised form, used for matching. */
  value: string;
  /** What the user actually wrote, for saying which terms were required. */
  raw: string;
}

export interface ParsedQuery {
  /** Bare terms and quoted phrases: every one must be present. */
  required: Clause[];
  /** `-term`: must be absent. */
  excluded: Clause[];
  /** `a OR b`: at least one member of each group must be present. */
  orGroups: Clause[][];
  /** `site:example.org`, passed through to engines that take it. */
  sites: string[];
  /** The query with operators removed, for engines that take no syntax at all. */
  bare: string;
  raw: string;
}

/** Case- and diacritic-insensitive; everything else compares on this form. */
export function normalize(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();
}

/**
 * Word segmentation for the scripts that have no spaces to split on — the same tool `countWords`
 * uses, for the same reason: splitting on non-letters is a rule about English punctuation wearing
 * the costume of a rule about language.
 */
const SEGMENTER =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "word" })
    : null;

/**
 * Tokens are runs of letters and digits, as Google's are — **plus** whatever `Intl.Segmenter`
 * finds, which is the only way to see words in a script that does not write spaces.
 *
 * The union, rather than a replacement, is deliberate. The splitter's tokens are what every
 * English match in this app has ever been decided on, and the two disagree in small ways that
 * would be invisible until they were not: the splitter turns "don't" into "don" and "t", and
 * "3.5" into "3" and "5", while the segmenter keeps each whole. Taking both means this change can
 * only ever turn a NO MATCH into a MATCH and never the reverse, so no hit that was kept can start
 * being dropped — the failure that would matter most here, since it would be invisible.
 *
 * Measured on the cached SERPs afterwards: zero English gate decisions changed.
 */
export function tokensOf(s: string): string[] {
  const flat = normalize(s);
  const out = flat.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  if (!SEGMENTER) return out;
  for (const seg of SEGMENTER.segment(flat)) {
    // `isWordLike` is false for spaces and punctuation, which is what we do not want here.
    if (seg.isWordLike && seg.segment) out.push(seg.segment);
  }
  return out;
}

/**
 * Light stemming only — plurals and the two commonest verb endings. Anything more aggressive
 * starts matching words the user did not ask for, which is the failure this whole gate exists
 * to stop. Short words are left alone: "ai" must not become "a".
 *
 * A single rule cannot do this. "boxes" wants two letters off and "pages" wants one, and both
 * end in "es"; "buses" and "cases" both end in "ses" and want different answers. Guessing cost
 * real hits — `alternatives` stemmed to `alternativ` while `alternative` stayed whole, so the
 * two never matched and the gate dropped pages that plainly answered the query. So instead of
 * choosing, every plausible form is generated and a match on any of them counts.
 */
export function stemVariants(w: string): string[] {
  if (w.length <= 3) return [w];
  const out = new Set<string>([w]);
  if (w.endsWith("ies") && w.length > 4) out.add(`${w.slice(0, -3)}y`);
  if (w.endsWith("es") && w.length > 4) out.add(w.slice(0, -2));
  if (w.endsWith("s") && !w.endsWith("ss")) out.add(w.slice(0, -1));
  if (w.endsWith("ing") && w.length > 5) out.add(w.slice(0, -3));
  if (w.endsWith("ed") && w.length > 4) out.add(w.slice(0, -2));
  return [...out];
}

/**
 * One canonical form, for callers and tests that want a single string. Matching does not use
 * it — `stemVariants` does — precisely because no single rule is right for every word.
 */
export function stem(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith("ies") && w.length > 4) return `${w.slice(0, -3)}y`;
  if (w.endsWith("es") && w.length > 4) return w.slice(0, -2);
  if (w.endsWith("s") && !w.endsWith("ss")) return w.slice(0, -1);
  if (w.endsWith("ing") && w.length > 5) return w.slice(0, -3);
  if (w.endsWith("ed") && w.length > 4) return w.slice(0, -2);
  return w;
}

/**
 * Scripts written without spaces between words.
 *
 * This was CJK alone, which quietly left Thai and Lao worse off than Chinese: a Chinese term fell
 * back to a substring test and matched, while a Thai one went down the token path, met a single
 * token holding the whole sentence, and was reported missing. Named by script rather than by
 * hand-written code ranges, so the list says what it means and cannot drift off a block boundary.
 */
export const SPACE_FREE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}\p{Script=Tibetan}]/u;

/** Split on whitespace, keeping quoted runs whole. */
function lex(q: string): string[] {
  const out: string[] = [];
  const re = /-?"[^"]*"|\S+/g;
  for (const m of q.match(re) ?? []) out.push(m);
  return out;
}

function clause(raw: string, kind: ClauseKind): Clause {
  const inner = kind === "phrase" ? raw.replace(/^-?"|"$/g, "") : raw;
  return { kind, value: normalize(inner).replace(/\s+/g, " ").trim(), raw: inner };
}

export function parseQuery(q: string): ParsedQuery {
  const required: Clause[] = [];
  const excluded: Clause[] = [];
  const orGroups: Clause[][] = [];
  const sites: string[] = [];
  const bare: string[] = [];

  const parts = lex(q);
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    // `OR` joins the clause before it to the one after. Both leave `required`, because either
    // alone satisfies the query and demanding both would be the opposite of what OR means.
    if (/^or$/i.test(p) && required.length > 0 && i + 1 < parts.length) {
      const left = required.pop()!;
      const rightRaw = parts[++i];
      const right = rightRaw.startsWith('"') ? clause(rightRaw, "phrase") : clause(rightRaw, "term");
      const existing = orGroups.find((g) => g.includes(left));
      if (existing) existing.push(right);
      else orGroups.push([left, right]);
      bare.push(left.raw, right.raw);
      continue;
    }
    if (p.startsWith("-") && p.length > 1) {
      excluded.push(clause(p.slice(1), p.startsWith('-"') ? "phrase" : "term"));
      continue;
    }
    const site = /^site:(.+)$/i.exec(p);
    if (site) {
      sites.push(site[1].replace(/^www\./, "").toLowerCase());
      continue;
    }
    if (p.startsWith('"')) {
      const c = clause(p, "phrase");
      if (c.value) {
        required.push(c);
        bare.push(c.raw);
      }
      continue;
    }
    const c = clause(p, "term");
    if (c.value) {
      required.push(c);
      bare.push(c.raw);
    }
  }

  return { required, excluded, orGroups, sites, bare: bare.join(" "), raw: q };
}

/** Everything known about a hit that can bear on whether it matches. */
export interface Evidence {
  title?: string | null;
  url?: string | null;
  snippet?: string | null;
  /** Abstract, description, transcript or caption text — whatever longer text we hold. */
  text?: string | null;
  extra?: (string | null | undefined)[];
}

/**
 * What a hit's evidence is matched on: its text flattened (normalised, whitespace collapsed) and every
 * form of every token. Exported for the corpus reader (functions-corpus read/), whose index keys are
 * exactly these forms, so an index lookup and this gate cannot disagree.
 */
export function evidenceOf(e: Evidence): { flat: string; stems: Set<string> } {
  const parts = [e.title, e.url, e.snippet, e.text, ...(e.extra ?? [])]
    .filter((x): x is string => typeof x === "string" && x.length > 0);
  const flat = normalize(parts.join("   ")).replace(/\s+/g, " ");
  // Every form of every token, so a term matches whichever way either side pluralised.
  const stems = new Set(tokensOf(flat).flatMap(stemVariants));
  return { flat, stems };
}

/** A bare term holding something the tokeniser would split on — a dot, a hyphen, an apostrophe. */
export const PUNCTUATED = /[^\p{L}\p{N}]/u;

/**
 * Whether `term` occurs in `text` with a non-word character (or nothing) on each side.
 *
 * The token test this stands in for: "gpt-4" should match "the GPT-4 model" and not "GPT-4o".
 * Written by hand rather than with `\b`, because JavaScript's `\b` is defined against
 * `[A-Za-z0-9_]` — it would fail on the first accented or non-Latin character either side.
 */
export function containsBounded(text: string, term: string): boolean {
  const wordChar = /[\p{L}\p{N}]/u;
  let from = 0;
  for (;;) {
    const i = text.indexOf(term, from);
    if (i === -1) return false;
    const before = i === 0 ? "" : text[i - 1];
    const after = text[i + term.length] ?? "";
    if (!wordChar.test(before) && !wordChar.test(after)) return true;
    from = i + 1;
  }
}

function clauseMatches(c: Clause, ev: { flat: string; stems: Set<string> }): boolean {
  if (!c.value) return true;
  // A phrase is a phrase: the words in that order, not merely all present.
  if (c.kind === "phrase") return ev.flat.includes(c.value);
  // A script without spaces is segmented approximately at best, so containment is the honest
  // test: the evidence either holds these characters in this order or it does not. Stemming is
  // not applied to them either — English plural rules have nothing to say about 记忆.
  if (SPACE_FREE.test(c.value)) return ev.flat.includes(c.value);
  // A multi-word bare term can only have come from something like an unquoted operator value;
  // treat it as a phrase rather than silently dropping half of it.
  if (c.value.includes(" ")) return ev.flat.includes(c.value);
  // A term carrying punctuation cannot be looked up as a token, because the evidence was split
  // on that very punctuation: "qwen3.5-4b" becomes "qwen3.5" and "4b" on one side and stays
  // whole on the other, so a page that says "Qwen3.5-4B" in its title reported the term missing.
  // Every versioned model name, "GPT-4" and "covid-19" alike, was unmatchable. Containment is
  // the honest test here, bounded so "gpt-4" does not match "gpt-4o".
  if (PUNCTUATED.test(c.value)) return containsBounded(ev.flat, c.value);
  return stemVariants(c.value).some((v) => ev.stems.has(v));
}

/**
 * Whether a hit satisfies the query on the evidence held. Absence of evidence is not evidence
 * of a match: a required term that nothing we hold mentions fails, which is the point — the
 * caller decides whether to fetch more before asking again.
 */
export function matchesQuery(p: ParsedQuery, e: Evidence): boolean {
  const ev = evidenceOf(e);
  for (const c of p.required) if (!clauseMatches(c, ev)) return false;
  for (const c of p.excluded) if (clauseMatches(c, ev)) return false;
  for (const g of p.orGroups) if (!g.some((c) => clauseMatches(c, ev))) return false;
  return true;
}

/** The required terms, for telling the reader what a zero-result page was asking for. */
export function requiredTerms(p: ParsedQuery): string[] {
  return [
    ...p.required.map((c) => (c.kind === "phrase" ? `"${c.raw}"` : c.raw)),
    ...p.orGroups.map((g) => g.map((c) => c.raw).join(" OR ")),
  ];
}

/**
 * Scripts a query can be written in, and the language codes commonly written in each. A query
 * in Han characters is asking about something Chinese or Japanese whatever the reader's
 * interface language happens to be, so the script overrides the setting when it is unambiguous.
 */
const SCRIPTS: { re: RegExp; langs: string[] }[] = [
  { re: /[぀-ヿ]/, langs: ["ja"] },
  { re: /[가-힯]/, langs: ["ko"] },
  { re: /[一-鿿]/, langs: ["zh", "ja", "yue"] },
  { re: /[Ѐ-ӿ]/, langs: ["ru", "uk", "bg", "sr", "mk", "be", "kk"] },
  { re: /[؀-ۿ]/, langs: ["ar", "fa", "ur", "ps"] },
  { re: /[֐-׿]/, langs: ["he", "yi"] },
  { re: /[฀-๿]/, langs: ["th"] },
  { re: /[ऀ-ॿ]/, langs: ["hi", "mr", "ne", "sa"] },
];

/** "en-GB" and "EN" are both "en". */
export function baseLang(tag: string): string {
  return (tag || "").trim().toLowerCase().split(/[-_]/)[0];
}

/**
 * The caption languages a hit may plausibly be in for this query and reader: the reader's own
 * language, plus whatever the query's own script implies. A query written in Han characters
 * expects Chinese captions even from an English-speaking reader.
 */
export function acceptableLangs(query: string, readerLang: string): string[] {
  const out = new Set<string>();
  const base = baseLang(readerLang);
  if (base) out.add(base);
  for (const { re, langs } of SCRIPTS) {
    if (re.test(query)) for (const l of langs) out.add(l);
  }
  return [...out];
}

/**
 * Whether a caption track is one this query could sensibly have matched. Unknown language is
 * kept: silence is not evidence of a mismatch, and dropping on it would throw away every hit
 * from a source that simply does not report the field.
 */
export function captionLangOk(captionLang: string | undefined, acceptable: string[]): boolean {
  if (!captionLang) return true;
  if (acceptable.length === 0) return true;
  return acceptable.includes(baseLang(captionLang));
}

/** A clause as the user would have typed it, for rebuilding a query string. */
/** A clause back as the searcher would have typed it. Exported so a derived query can carry the
 * input's own operators forward in exactly the form the parser will read them back. */
export function asTyped(c: Clause): string {
  return c.kind === "phrase" ? `"${c.raw}"` : c.raw;
}

export interface Branches {
  /** One query string per OR branch; a query without OR yields exactly one. */
  branches: string[];
  /** How many branches the query really has, before the cap. */
  total: number;
  /** True when the product was larger than the cap and was cut. */
  capped: boolean;
}

/**
 * `OR` written out as separate queries, for the engines that have no such operator.
 *
 * Most of what googlong searches is not Google and does not share its grammar. Marginalia has
 * no `OR` at all, so sending `a OR b` reaches it with the literal word "or" as a keyword — it
 * searches for it. Fanning the query into one branch per alternative asks the question the user
 * meant, and the union of the answers is what `OR` means.
 *
 * Capped, because the branches are a cartesian product across OR groups and each one costs a
 * real API call: two groups of two are four queries for a single search.
 */
export function queryBranches(p: ParsedQuery, cap = 3): Branches {
  const required = p.required.map(asTyped);
  const excluded = p.excluded.map((c) => `-${asTyped(c)}`);
  if (p.orGroups.length === 0) {
    const one = [...required, ...excluded].join(" ").trim();
    return { branches: [one || p.raw], total: 1, capped: false };
  }
  let combos: Clause[][] = [[]];
  for (const g of p.orGroups) combos = combos.flatMap((c) => g.map((alt) => [...c, alt]));
  const all = combos.map((combo) =>
    [...required, ...combo.map(asTyped), ...excluded].join(" ").trim()
  );
  return { branches: all.slice(0, cap), total: all.length, capped: all.length > cap };
}

/**
 * The query rebuilt using an engine's own OR operator, for engines that have one. Cheaper than
 * fanning out — one call rather than three — and it asks the engine the question directly
 * rather than asking three questions and unioning the answers ourselves.
 */
/**
 * The first OR branch, for engines that neither understand `OR` nor are worth fanning out —
 * a paid call, or a quota shared with something else. Sending the raw string instead would put
 * the literal token "OR" into a keyword or phrase query, which does not narrow the search so
 * much as poison it: Filmot's phrase mode matches nothing at all against it. One branch asks a
 * real question; the gate then admits a hit satisfying any branch, so nothing correct is lost
 * beyond the alternatives never asked for.
 */
export function firstBranch(p: ParsedQuery): { q: string; total: number } {
  const b = queryBranches(p, 1);
  return { q: b.branches[0], total: b.total };
}

export function queryWithOr(p: ParsedQuery, join: string): string {
  const parts = [
    ...p.required.map(asTyped),
    ...p.orGroups.map((g) => g.map(asTyped).join(join)),
    ...p.excluded.map((c) => `-${asTyped(c)}`),
  ];
  return parts.join(" ").trim() || p.raw;
}

/**
 * A term written in a script other than Latin. Asked of the runtime by Unicode script property
 * rather than listed, so it covers every writing system rather than the ones we thought of.
 */
const NON_LATIN_TERM = /[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

/**
 * Whether a term carries any character our indexes may be unable to tokenise.
 *
 * Exported so the derivation trigger and the trust rule below share **one** definition of the
 * risk. They are the same signal read at two different times: this asks, before anything is
 * searched, whether a query is likely to go unhonoured, and `unhonouredTerm` asks afterwards
 * whether it actually was. Two spellings of "non-Latin" that drifted apart would mean deriving
 * for one set of queries and gating a different one.
 */
export function isNonLatin(term: string): boolean {
  return NON_LATIN_TERM.test(term ?? "");
}

/**
 * Whether a trusted engine honoured this query, or only the part of it it could read.
 *
 * **Trust is per term, not per engine.** The all-terms exemption exists because these indexes
 * require every term, so a hit matches by construction even when its title and snippet show only
 * some of the words. An engine cannot require a term it cannot tokenise — Marginalia returns
 * nothing at all for `记忆`, `Дональд` or `ภาษาไทย`. Asked for `Macaron AI 记忆` it matched
 * `Macaron`, ignored the rest, and returned ten hits including a discount-code page and a French
 * dessert blog, every one admitted to the SERP unchallenged because the gate had been told this
 * engine could be trusted.
 *
 * Both signals are required and each fixes a flaw in the other. *No hit shows the term* alone
 * trips on 2.8% of ordinary Latin terms — a word that genuinely sits in the body of every hit —
 * which would change live results for queries that work today. *Non-Latin* alone would punish an
 * engine that handles the script perfectly well: Google Books returns real results for `记忆`, and
 * when it demonstrates that, it keeps its exemption.
 */
export function unhonouredTerm(p: ParsedQuery, evidences: Evidence[]): boolean {
  if (evidences.length === 0) return false;
  return p.required.some((c) => {
    if (!NON_LATIN_TERM.test(c.value)) return false;
    const one = { ...p, required: [c], excluded: [], orGroups: [] };
    return !evidences.some((e) => matchesQuery(one, e));
  });
}
