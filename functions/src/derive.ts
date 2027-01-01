/**
 * Every input, in every form a retriever can use.
 *
 * The premise is the user's: past a certain corpus size indexing is the only economically
 * possible way to make material searchable, so a keyword-shaped query is the common denominator
 * of all search. A prompt has to become one or more of those before it can reach an index.
 *
 * **Every input is processed, and identity is a legitimate result.** The user: *"we should always
 * process all input for potential change in both directions … where sometimes the output sent for
 * searching may be identical to input."* Their example is `what is the meaning of life?`, which is
 * six words of natural language and still a reasonable query — and which, measured against
 * Marginalia, retrieves a *different neighbourhood* as a question, as `meaning life`, as `meaning
 * of life` and as the quoted phrase. Twenty hits each, none a superset of another. These are not
 * candidates to choose between; they are complementary retrievals, which is what fusion exists to
 * merge. So nothing branches on shape any more.
 *
 * **The model is still never asked what shape the input is.** It was, in phase 1, and it was
 * unreliable in both directions. What replaced it — a measurement — is kept as *reported
 * arithmetic* and as context handed to the model, because knowing it received six terms rather
 * than thirty is useful to a derivation. It decides nothing. The counting work that measurement
 * required (segmented words, a phrase costing one) all survives; only the gate is gone.
 */
import { cleanText, countWords, db, expireAtFrom, sha1 } from "./common.js";
import { geminiVia, type GeminiAccess } from "./geminiRoute.js";
import { asTyped, containsBounded, isNonLatin, normalize, parseQuery } from "./query.js";

const DERIVE_MODEL = "gemini-2.5-flash-lite";
const DERIVE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Bumped when the instruction changes **or the stored shape does**. Leads the cache key, so old
 * derivations retire lazily.
 *
 * The second half of that sentence was learned rather than known: moving the document from storing
 * conclusions to storing proposals renamed `phrase` and `prompt` to `span` and `promptRaw`, and
 * without a bump every cached entry answered with an empty phrase and the raw input as its prompt.
 * The code was right and the documents were from a different schema.
 */
export const DERIVE_VERSION = "11";

/**
 * At most three *derived* queries, per the user's decision: the cap is what stops N-times-cost
 * fan-out. The input as typed is always carried alongside and is not counted against it — it is
 * not a derivation, it is the question.
 */
export const MAX_DERIVED = 3;

/**
 * The most required terms a *derived* query may carry. **A backstop, and deliberately untuned.**
 *
 * `12` is not fitted to anything and must not be read as a finding. It was raised from 5 on
 * 2026-09-13 once the measurement showed what 5 was doing, and the number was chosen *not* to sit
 * at the edge of the data — because **a fitted number is the one something downstream silently
 * inherits**, and 5 became a de-facto rule for exactly that reason.
 *
 * The measurement, recorded so the next reader can see this is a guard and not a conclusion:
 * across 90 stored derivations carrying 173 proposals, **107 were kept** and only **6 were
 * rejected by this cap**. The observed maximum was **7 terms**; proposals for prompt-shaped input
 * cluster at 4–5 and run 20–40% of their input's length. Setting the cap *to* 7 would have given
 * it precisely 5's provenance — a number that fit the data in front of someone.
 *
 * **What it is a guard against: a runaway derivation** — a "derived" query that has not derived
 * anything, one approaching its input's own length. That is a **relative** property, and an
 * absolute number only approximates it: loose on a terse input, where five terms from two is an
 * expansion and legal, and tight on a long one, where seven from thirty-five is plainly a
 * derivation and was refused. The relative rule is deliberately **not** built: not one runaway has
 * been observed, `contradicts` and `isSpanOf` already catch semantic drift, and a genuinely
 * runaway query fails visibly on the AND engines. Building it now would be building against a
 * hypothetical, which is how the 5 arrived.
 *
 * The earlier history, kept because it is the reason for the caution: it was briefly three, on a
 * measurement later found invalid — derived queries scored zero against a cached SERP retrieved
 * for a *different* query, so the zero was topic mismatch rather than rarity.
 */
export const MAX_DERIVED_TERMS = 12;

/**
 * The number the **prompt** asks for, which is not the number the code permits.
 *
 * These were one constant until 2026-09-13, and raising the backstop from 5 to 12 silently
 * rewrote the instruction from *"use at most 5 terms"* to *"use at most 12"* — **moving judgement
 * out of `siblingOf` and into the prompt, which is the design we had just rejected.** A model told
 * it may use twelve will use more of them, and the measurement says that is the wrong direction:
 * non-zero-source rate is 84–89% at 3–6 terms and the cache holds **two searches past nine**, so
 * inviting 8–12 term queries aims the feature at a band we have never observed.
 *
 * So: **we ask for five and we permit twelve.** The model proposes short; the code declines to
 * reject a good six- or seven-term query it volunteers. That is the same split as everywhere else
 * here — an instruction is a request, a guard is a property we hold.
 *
 * It stays at 5 for a second reason: the rendered instruction is part of what produced every
 * cached derivation, and `DERIVE_VERSION` keys them. Restoring this number leaves the text
 * byte-identical to what those were written under, so nothing had to be retired and the history
 * that the raised cap just re-derived for free stays valid.
 */
const DERIVE_TERM_GUIDANCE = 5;

/**
 * What the input costs an index: one unit per clause it will actually be searched by.
 *
 * A bare term costs its own segmented words, which is what keeps Chinese honest — a Chinese
 * question is one clause and eleven words, and counting clauses would read it as terse.
 *
 * **A quoted phrase costs one, however many words are inside it.** That is not a convenience:
 * a phrase is a single containment test against the index, so `"Get Yer Ya-Ya's Out" "Sympathy
 * for the Devil"` is a two-clause query and not a nine-word sentence. Counting its words called
 * that a prompt and would have sent a pair of song titles to a model to be "turned into queries"
 * — the only input in 168 real cached searches the shape rule got wrong, found by putting the
 * verdict on screen. Someone who writes quotes has stated the shape of what they typed, and no
 * word count should out-vote them.
 */
export function queryUnits(input: string): number {
  const p = parseQuery((input ?? "").trim());
  const all = [...p.required, ...p.excluded, ...p.orGroups.flat()];
  let units = 0;
  for (const c of all) units += c.kind === "phrase" ? 1 : countWords(c.raw);
  return units;
}

/**
 * Whether the query spans writing systems — a Latin-script term beside a non-Latin one.
 *
 * **This is the trigger the shape rule could never be.** Shape asks whether an input is too long
 * to search as typed, which is a question about the *input*; `Macaron AI 记忆` is three terms of
 * clean query and fails nothing about its own shape. What it fails is a question about the
 * *indexes*: no engine we ask can tokenise `记忆`, so the English pages that answer it are
 * unreachable however well the query is written. Length was never going to catch that and no
 * threshold would have.
 *
 * The signal is Task 62's, read one stage earlier. `unhonouredTerm` asks whether an engine
 * honoured a term and answers once the hits are back, when the only move left is to throw them
 * away; asked before the search, the same signal says which query to also run. Same predicate —
 * `isNonLatin`, shared deliberately — with the outcome changed from losing good results to
 * finding them.
 *
 * **Latin beside non-Latin specifically, not "two scripts".** A query written wholly in one
 * non-Latin script is a different problem: the searcher wants pages in that script, and the fix
 * is an index that reads it rather than a translation of what they asked. Mixing is the case
 * where the query itself already spans both worlds, which is evidence the subject does too.
 */
export function mixesScripts(input: string): boolean {
  const p = parseQuery((input ?? "").trim());
  const clauses = [...p.required, ...p.excluded, ...p.orGroups.flat()];
  let latin = false;
  let other = false;
  for (const c of clauses) {
    // Per word, not per clause: a phrase can hold both, and `记忆 机制` is one clause of two.
    for (const w of c.value.split(/\s+/).filter(Boolean)) {
      if (isNonLatin(w)) other = true;
      else if (/\p{Script=Latin}/u.test(w)) latin = true;
    }
  }
  return latin && other;
}

/**
 * The second instruction, for a query whose terms span scripts.
 *
 * Separate from `DERIVE_INSTRUCTION` on purpose. That one says to write in the input's own
 * language and script, which is **correct** and is not being relaxed: a Chinese query is the
 * right query for an index of Chinese documents. This asks for the *other* form, to be carried
 * alongside rather than instead of it, for the indexes that cannot read the first.
 */
export const CROSS_SCRIPT_INSTRUCTION = `You rewrite a search query into Latin script.

The query below mixes scripts. Some search indexes cannot tokenise the non-Latin words at all, so
they silently ignore them and return pages matching only the rest. Write ONE query, entirely in
Latin script, that would find the same thing in an English-language index.

How to write it:
- Translate the non-Latin words into the ordinary English word for the same thing.
- Leave names, products and acronyms exactly as they are — they are already Latin script and are
  what makes the page findable.
- EVERY term is REQUIRED: a result is kept only if it contains all of them. Use AT MOST ${DERIVE_TERM_GUIDANCE}
  terms, and choose the commonest word for each idea rather than the most precise one.
- Do not add anything the original query did not ask for.

Return {"query": "..."}. If the query is already entirely Latin script, or you cannot translate it
faithfully, return {"query": ""}.`;

export interface Derivation {
  /** One to three keyword queries. **Empty** when a prompt could not be translated at all. */
  queries: string[];
  /**
   * The input as an exact phrase, to be matched verbatim — its own retrieval, not a keyword query
   * with quotes on. **The finished query**: quoted, and carrying the input's own operators. Empty
   * when no contiguous run of the input is worth a containment test.
   *
   * On the user's own example it is the strongest of the four forms: `"what is the meaning of
   * life"` returns pages actually titled that and answering it, where the unquoted question drags
   * in a film and a TV series.
   */
  phrase: string;
  /**
   * A search-focused natural-language phrasing.
   *
   * **Nothing consumes this today, and it should not be presented as if something did.** Every
   * source runs in explicit keyword mode by the user's standing instruction, so no semantic leg
   * exists for it to feed. It is input for Task B's agentic endpoint and for any semantic
   * retrieval that arrives later.
   */
  prompt: string;
  /**
   * A Latin-script form of the same search, for the indexes that cannot tokenise the input's
   * script. Carried **alongside** `queries`, never replacing them. Empty unless the query mixes
   * scripts and the cross-script trigger was asked for.
   */
  crossScript: string[];
  /**
   * The derivation added no keyword form beyond the input itself. A result, not a failure: the
   * user's instruction is explicit that identity is a legitimate output.
   */
  unchanged: boolean;
  cached: boolean;
  costDollars: number;
}

export function deriveKey(version: string, lang: string, input: string): string {
  return sha1(`${version}\n${lang}\n${input}`);
}

/**
 * The instruction. Exported so a test can assert the shipped prompt still carries the rules that
 * matter — a prompt is the whole behaviour of this function.
 *
 * The constraint that shapes everything here is that **the gate requires every term**. A derived
 * query of eight words is a query that matches nothing, so the model is told the semantics rather
 * than merely told to be brief: it needs to know *why* short.
 */
export const DERIVE_INSTRUCTION = `You process a search input into the forms different retrievers can use.

The input may be a terse query, a question, or a sentence. Return all three forms below.

**Any form may be identical to the input. That is a correct answer, not a failure.** Do not change
an input that is already well shaped in order to look useful — a query the person typed carefully
is the query they meant.

"queries": one to ${MAX_DERIVED} keyword queries.
- EVERY term in a query is REQUIRED. A result is kept only if it contains ALL of them, so each
  term you add multiplies the chance of finding nothing. Use AT MOST ${DERIVE_TERM_GUIDANCE} terms
  per query.
- **Choose the COMMONEST words that name the topic, never the most precise ones.** This is the
  opposite of good writing and it is the whole skill here. A page about the subject will contain
  the ordinary words; only a few pages contain the exact technical one. Measured on a real result
  set of 62 pages: "alternatives" appeared in 48 of them, "grounding" in 1, and "private" in none
  — so a query containing "private" returns nothing at all, however well it describes the need.
- Use SEPARATE queries for genuinely different angles, not one longer query. Two short queries of
  common words beat one long precise one, always.
- Drop question words, politeness and framing — "what are the best", "can you find me".
- Write the queries in the SAME LANGUAGE AND SCRIPT as the input. They have to match an index of
  documents, not the reader.
- You may use "a quoted phrase" for words that must be adjacent, -term to exclude, and a OR b for
  genuine alternatives. Do not use operators the input did not call for.
- If the input is already a good keyword query, return it unchanged as the only query.

"phrase": a run of words to be matched verbatim, or "" for none.
- It MUST be a contiguous run of words copied from the input, in order, with nothing added,
  reordered, translated or corrected. Do not include quote marks.
- Use it when that run could plausibly appear word for word in a page's title or text —
  "what is the meaning of life" could; one person's account of their own situation could not.
- Return "" when no run of the input is worth matching verbatim.

"prompt": one sentence stating what the person wants to find out, written as an information need
rather than a question.`;

interface Raw {
  queries?: unknown;
  phrase?: unknown;
  prompt?: unknown;
}

/**
 * Whether a derived query contradicts the input instead of complementing it.
 *
 * Measured, not feared: asked to process `bellingcat osint -training`, the model returned
 * `bellingcat osint training`. The exclusion did not survive — it was inverted, and the derived
 * query asks for precisely the pages the searcher said to keep out. `"the rain in spain"` came
 * back as `rain spain`, a phrase turned into a two-term AND, and `site:newyorker.com` was dropped
 * outright.
 *
 * The instruction says not to *add* operators the input did not call for and says nothing about
 * keeping the ones it did, which is the gap. It is closed here rather than in the prompt because
 * an instruction is a request and this is a property we can check. Derived queries that merely
 * differ are fine — they are complementary retrievals and fusion is what merges them. A derived
 * query that requires what the input excludes is not another way to ask; it is the opposite
 * question.
 */
/**
 * The queries for an input: the input itself, then whatever survived of what the model proposed.
 *
 * **The document stores what the model proposed; every read rebuilds what we would run.** That is
 * the single rule for all three forms, and it exists because the alternative kept failing the same
 * way: a finished value stored by an older version is served unchanged by a newer one, so a fix
 * lands in the code and not in the answer. It cost two rounds here — once with the as-typed query
 * missing, once with the phrase form still escaping a `site:` — and both times the code was right
 * and the cache was not. Recomputing is cheap; trusting a stored conclusion is not.
 */
/**
 * The one place a candidate becomes a sibling, or does not.
 *
 * **Every form goes through this**, and that is the whole point of it existing. `contradicts` was
 * wired to the keyword siblings and to nothing else, so the cross-script and phrase forms — the
 * two added most recently — skipped the backstop entirely. `Macaron AI 记忆 -recipe` translated the
 * *excluded* term into a *required* one and then inherited the exclusion, producing
 * `Macaron AI memory recipe -recipe`: a query that can never match anything.
 *
 * The guard did not fail to fire. **It was never asked.** A guard you expect never to fire is one
 * you will not notice has become unreachable, which is why enforcement belongs at the point a
 * sibling is made rather than at each call site — the call-site version is exactly the shape that
 * let the phrase form nearly ship escaping a `site:`.
 *
 * Contradiction is checked on both sides of inheritance. The second check is **currently
 * unreachable**, and deliberately kept: inheritance only appends exclusions and sites, neither of
 * which is a required clause, so it cannot turn an innocent candidate contradictory. A test
 * asserts that invariant rather than this branch — if inheritance ever learns to add a required
 * term, the test fails and says so, and this line is already here to catch what follows.
 */
export function siblingOf(raw: string, candidate: string): string | null {
  const q = (candidate ?? "").trim();
  if (!q || q === raw || !validQuery(q) || contradicts(raw, q)) return null;
  const inherited = inheritOperators(raw, q);
  if (inherited === raw || !validQuery(inherited) || contradicts(raw, inherited)) return null;
  return inherited;
}

/**
 * Whether a span has swallowed one of the input's operators and would quote it as vocabulary.
 *
 * Measured before deciding: of 169 distinct cached queries **one** uses `OR` and none uses `site:`
 * or an exclusion — and that one is our own test query. So the frequency argues for leaving this
 * alone, and I am not leaning on it, because the cache cannot answer this question: it records how
 * a feature was used before the feature existed. The reasons to refuse are that the failure is a
 * query which cannot usefully match, that the check cannot touch an input carrying no operators,
 * and that an absent form is honest where a useless one is noise.
 *
 * `site:` and a leading `-` are only ever operators, so a span containing either has crossed one.
 * **`or` is different and is treated differently**: the parser reads any bare `or` as an operator,
 * but in prose it is an ordinary word, and refusing every span containing it would cost far more
 * than it saves. It disqualifies a span only when the input actually used `OR` as an operator.
 */
export function spanSwallowsOperator(input: string, span: string): boolean {
  if (/(^|\s)-\S/.test(span) || /(^|\s)site:/i.test(span)) return true;
  return parseQuery(input).orGroups.length > 0 && /(^|\s)or(\s|$)/i.test(span);
}

/** The phrase form we would actually run, rebuilt from the span the model proposed. */
function phraseFor(raw: string, span: string): string {
  const clean = (span ?? "").replace(/"/g, "").trim();
  if (!clean || !isSpanOf(raw, clean) || spanSwallowsOperator(raw, clean)) return "";
  return siblingOf(raw, `"${clean}"`) ?? "";
}

function queriesFor(raw: string, proposed: string[]): string[] {
  const kept = proposed
    .map((q) => siblingOf(raw, q))
    .filter((q): q is string => q !== null);
  return [raw, ...kept].slice(0, MAX_DERIVED + 1);
}

/**
 * A derived sibling carries the input's own operators.
 *
 * **Dropping an ordinary word is legitimate broadening and must stay legal** — `meaning life` from
 * `what is the meaning of life?` is the whole value of the feature. Dropping an *operator* is not
 * broadening. Operators are the part of a query that is an instruction rather than a term, and a
 * sibling that loses one hands back results the searcher excluded: `bellingcat osint` returns
 * exactly the training pages `-training` was written to keep out, and two of the three siblings
 * for `semicolon history site:newyorker.com` escape the publication the searcher scoped to.
 *
 * That is a third thing, neither contradicting nor complementary — **ignoring**. Requiring
 * `training` and merely permitting it differ in loudness, not in kind, and both were shipping
 * because only the loud one had a guard.
 *
 * Appended here rather than asked of the model, for the reason identity is: an instruction is a
 * request, and this is a property we can hold. `contradicts` stays as a backstop that should now
 * never fire — a guard that goes quiet is how you find out what was upstream of it broke.
 */
export function inheritOperators(input: string, derived: string): string {
  const a = parseQuery(input);
  const b = parseQuery(derived);
  const add: string[] = [];
  for (const c of a.excluded) {
    if (!b.excluded.some((x) => x.value === c.value)) add.push(`-${asTyped(c)}`);
  }
  for (const site of a.sites) if (!b.sites.includes(site)) add.push(`site:${site}`);
  return add.length > 0 ? `${derived} ${add.join(" ")}` : derived;
}

/**
 * The same inheritance for the natural-language form, which loses a restriction just as quietly.
 *
 * `bellingcat osint -training` produced the prompt *"information about bellingcat osint
 * training"* — the exclusion gone, and inverted into the thing being asked for.
 *
 * **Consumed by the duo brief from 2026-09-16 onward**, so the sentence this returns is dispatched
 * to a panel that reads it and goes looking. What it produces is no longer only inspectable.
 *
 * **It is safe only together with the instruction's operators paragraph, and neither alone is
 * sufficient.** This function restores a restriction the model dropped; it cannot restore one the
 * model evaded. Measured 2026-09-16 on `bellingcat osint -training site:bellingcat.com`, two runs
 * each: without that paragraph the model proposed `bellingcat osint tutorials`, which inherits
 * `-training` cleanly, passes every gate, and asks an index for the excluded subject under another
 * word. No gate catches a synonym — `test/fixtures/columns-operator-evidence.json` holds both runs.
 *
 * Stated in prose rather than as operators, because prose is what will read it.
 */
export function inheritIntoPrompt(input: string, prompt: string): string {
  const a = parseQuery(input);
  if (a.sites.length === 0 && a.excluded.length === 0) return prompt;
  const head = prompt.trim();
  const parts = [/[.!?]$/.test(head) ? head : `${head}.`];
  if (a.sites.length > 0) parts.push(`Only pages on ${a.sites.join(" or ")}.`);
  if (a.excluded.length > 0) {
    parts.push(`Exclude anything about ${a.excluded.map((c) => c.raw).join(", ")}.`);
  }
  return parts.join(" ");
}

export function contradicts(input: string, derived: string): boolean {
  const a = parseQuery(input);
  if (a.excluded.length === 0) return false;
  const b = parseQuery(derived);
  const required = [...b.required, ...b.orGroups.flat()];
  return a.excluded.some((ex) =>
    required.some((r) =>
      // A bare term matches by value. A *phrase* has to be looked inside: `"macaron ai memory
      // recipe" -recipe` requires a string containing the excluded word and forbids the word, so
      // it can never match — the same guaranteed zero, hidden one level down.
      r.value === ex.value || (r.kind === "phrase" && containsBounded(r.value, ex.value))
    )
  );
}

/**
 * Whether a proposed phrase is genuinely a contiguous run of the input.
 *
 * The one thing a verbatim-match form must not do is match something the person did not say. A
 * model asked for "a phrase from the input" will otherwise tidy it — fix the grammar, drop a
 * filler word, translate it — and the result is a containment test against a sentence nobody
 * wrote, which finds nothing and looks like a bad index rather than a bad query.
 *
 * Checked by normalised substring rather than by token windows, because the same comparison has to
 * hold in a script that writes no spaces. `normalize` is the parser's own, so this agrees with
 * what the phrase would actually be matched against.
 */
export function isSpanOf(input: string, phrase: string): boolean {
  const hay = normalize(input ?? "").replace(/\s+/g, " ").trim();
  const needle = normalize(phrase ?? "").replace(/\s+/g, " ").trim();
  if (!needle || !hay) return false;
  return hay.includes(needle);
}

/**
 * The phrase form as a query: quoted, so the parser reads it as one containment test — and
 * carrying the input's operators, because a containment test that escaped a `site:` would be one
 * more sibling quietly ignoring what was typed.
 */
export function phraseQuery(phrase: string, input = ""): string {
  const p = (phrase ?? "").replace(/"/g, "").trim();
  if (!p) return "";
  return input ? inheritOperators(input, `"${p}"`) : `"${p}"`;
}

/**
 * Whether a derived string is something the rest of the app can actually run.
 *
 * The gate and every adapter sit downstream of `parseQuery`, so a derivation that does not parse
 * into real clauses is not a query — it is text that would silently match nothing. Length is
 * capped for the same reason the instruction explains it: every term is required.
 */
export function validQuery(q: string): boolean {
  const s = (q ?? "").trim();
  if (!s || s.length > 300 || /[\n\r]/.test(s)) return false;
  const p = parseQuery(s);
  const clauses = [...p.required, ...p.orGroups.flat()];
  if (clauses.length === 0) return false;
  // At least one clause has to carry a letter or a digit. Punctuation parses into clauses and,
  // since terms with punctuation are matched by containment, "!!!" would even match a page that
  // happens to shout — which is not a search, it is noise that looks like one.
  if (!clauses.some((c) => /[\p{L}\p{N}]/u.test(c.value))) return false;
  return p.required.length + p.orGroups.length <= MAX_DERIVED_TERMS;
}

export interface DeriveOpts {
  /**
   * Run the cross-script derivation when the query mixes scripts. **Default off**, because it is
   * a model call on inputs that are otherwise free — a mixed-script query is usually terse, and
   * terse has never cost anything.
   */
  crossScript?: boolean;
}

/**
 * What survives of a proposed cross-script rewrite.
 *
 * Separate and exported so the backstop's reachability on *this* form can be asserted without a
 * model call. It was unreachable here for two commits, and nothing would have shown that: the
 * guard is silent when it is wired and silent when it is not.
 */
export function crossScriptFor(raw: string, proposed: string): string {
  const q = (proposed ?? "").trim();
  // Held to what it was asked for as well as to the shared gate: a rewrite still carrying the
  // input's script has not done the job it exists to do.
  if (!q || mixesScripts(q) || isNonLatin(q)) return "";
  return siblingOf(raw, q) ?? "";
}

/** One Latin-script form of a mixed-script query, or none. */
async function deriveCrossScript(
  raw: string,
  apiKey: GeminiAccess
): Promise<{ query: string; costDollars: number }> {
  const r = await geminiVia(
    DERIVE_MODEL,
    `${CROSS_SCRIPT_INSTRUCTION}\n\nQUERY:\n${raw}`,
    {
      temperature: 0,
      maxOutputTokens: 200,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: { query: { type: "STRING" } },
        required: ["query"],
      },
    },
    apiKey
  );
  let q = "";
  try {
    q = cleanText(String((JSON.parse(r.text) as { query?: unknown }).query ?? "")).trim();
  } catch {
    return { query: "", costDollars: r.costDollars };
  }
  return { query: crossScriptFor(raw, q), costDollars: r.costDollars };
}

/**
 * Both shapes of one input, plus a cross-script form when the query spans writing systems.
 *
 * One model call per derivation that is actually needed, cached together per (version, language,
 * input). A derivation that comes back unusable — unparseable JSON, no legal query — falls back
 * to the input itself marked unchanged. That is the behaviour the app has today, so a failure
 * here costs the derivation rather than the search.
 */
export async function deriveQueries(
  input: string,
  lang: string,
  apiKey: GeminiAccess,
  opts: DeriveOpts = {}
): Promise<Derivation> {
  const raw = (input ?? "").trim();
  const asTyped = (costDollars = 0): Derivation => ({
    queries: [raw],
    phrase: "",
    prompt: raw,
    crossScript: [],
    unchanged: true,
    cached: false,
    costDollars,
  });
  if (!raw) return asTyped();

  const wantCross = opts.crossScript === true && mixesScripts(raw);

  const ref = db.collection("derivations").doc(deriveKey(DERIVE_VERSION, lang, raw));
  const snap = await ref.get().catch(() => null);
  if (snap?.exists) {
    const d = snap.data()!;
    const cross = Array.isArray(d.crossScript) ? (d.crossScript as string[]) : [];
    // A cached entry written without the cross-script leg cannot answer a request that wants one.
    if (Date.now() - (d.createdAt as number) < DERIVE_TTL_MS && (!wantCross || cross.length > 0)) {
      const proposed = Array.isArray(d.proposed) ? (d.proposed as string[]) : [];
      const queries = queriesFor(raw, proposed);
      return {
        queries,
        phrase: phraseFor(raw, (d.span as string) ?? ""),
        prompt: inheritIntoPrompt(raw, (d.promptRaw as string) ?? raw),
        crossScript: cross.map((q) => inheritOperators(raw, q)),
        unchanged: queries.length === 1,
        cached: true,
        costDollars: 0,
      };
    }
  }

  // Both legs at once when both are wanted: they are independent questions about the same string,
  // and running them in series would double the latency of the case that needs both.
  const [main, cross] = await Promise.all([
    geminiVia(
      DERIVE_MODEL,
      `${DERIVE_INSTRUCTION}\n\nThe reader's language for "prompt" is ${lang}.\n\n` +
        // The measurement, handed over as context rather than as a decision. Knowing it received
        // six search terms rather than thirty is useful to a derivation; it gates nothing.
        `This input is ${queryUnits(raw)} search terms long.\n\nINPUT:\n${raw}`,
      {
        temperature: 0,
        maxOutputTokens: 500,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: {
            queries: { type: "ARRAY", items: { type: "STRING" } },
            phrase: { type: "STRING" },
            prompt: { type: "STRING" },
          },
          required: ["queries", "phrase", "prompt"],
        },
      },
      apiKey
    ),
    wantCross ? deriveCrossScript(raw, apiKey) : Promise.resolve(null),
  ]);

  const crossScript = cross?.query ? [cross.query] : [];
  const costDollars = main.costDollars + (cross?.costDollars ?? 0);

  let parsed: Raw;
  try {
    parsed = JSON.parse(main.text) as Raw;
  } catch {
    return { ...asTyped(costDollars), crossScript };
  }

  // **The input as typed is always the first query, put there by us rather than by the model.**
  //
  // The user's instruction is that every input is processed and that identity is a legitimate
  // output. Asking a model to honour that is what phase 1 was withdrawn for, and it fails again
  // here: five of ten byte-identity controls came back altered, three of them destructively.
  // Guaranteeing the as-typed form in code makes the property structural — a model that "improves"
  // a query can now only *add* a sibling, never replace what was asked. That is exactly the
  // complementary-retrieval shape the user described, and fusion already merges siblings.
  const proposed = (Array.isArray(parsed.queries) ? parsed.queries : [])
    .map((q) => cleanText(String(q ?? "")).trim())
    .filter(Boolean);
  const queries = queriesFor(raw, proposed);
  // A phrase the input does not contain is not a phrase form of it, whatever it reads like.
  const span = cleanText(String(parsed.phrase ?? "")).replace(/"/g, "").trim();
  const phrase = phraseFor(raw, span);
  const promptRaw = cleanText(String(parsed.prompt ?? "")).slice(0, 400) || raw;
  const prompt = inheritIntoPrompt(raw, promptRaw);

  const unchanged = queries.length === 1;
  const out: Derivation = {
    queries,
    phrase,
    prompt,
    crossScript,
    unchanged,
    cached: false,
    costDollars,
  };
  await write(ref, raw, out, proposed, span, promptRaw);
  return out;
}

/** What the model proposed is stored; what we run is rebuilt from it on every read. */
function write(
  ref: FirebaseFirestore.DocumentReference,
  raw: string,
  out: Derivation,
  proposed: string[],
  span: string,
  promptRaw: string
): Promise<unknown> {
  const createdAt = Date.now();
  return ref
    .set({
      // Proposals, not conclusions: see `queriesFor`.
      proposed,
      span,
      promptRaw,
      crossScript: out.crossScript,
      unchanged: out.unchanged,
      input: raw,
      createdAt,
      expireAt: expireAtFrom(createdAt, DERIVE_TTL_MS),
    })
    .catch(() => {});
}
