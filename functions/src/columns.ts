/**
 * Two menus of ways to run one input: keyword queries for the index, briefs for the panel.
 *
 * **One generation call produces both columns**, cached on (input, language) like readings, and the
 * picker blocks the search while the reader chooses — no speculative spend, the same trade
 * `ambiguityFor` already makes.
 *
 * The searcher's own words are **never** asked for and never returned here. Code inserts the
 * verbatim into whichever column matches its shape, which is the A10 guarantee: a model cannot put
 * a prompt-shaped verbatim in the keyword column because a model is not consulted about it.
 */
import { type Reading } from "./ambiguity.js";
import { geminiVia, type GeminiAccess } from "./geminiRoute.js";
import { cleanText, db, expireAtFrom, sha1 } from "./common.js";
import { inheritIntoPrompt, siblingOf } from "./derive.js";

const COLUMNS_MODEL = "gemini-2.5-flash-lite";

/** Bump when `COLUMNS_INSTRUCTION` changes, so a cached pair is not served for a different prompt. */
export const COLUMNS_VERSION = "1";

/** Three of each. More is a menu rather than a choice, the same reason readings cap at four. */
export const COLUMNS_PER_SIDE = 3;

/**
 * The left column holds at most this many generated rows, plus the verbatim the code inserts.
 *
 * Readings and variants are both "ways to run this as a query", so they share one column and one
 * cap. Readings go first: when an input could mean four different subjects, phrasing variants of the
 * wrong subject are worth nothing, and losing them to a full reading set is the right trade.
 */
export const MAX_QUERY_COLUMN = 4;

const COLUMNS_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ColumnItem {
  /** The text that will actually run — gated and operator-inherited before it is ever displayed. */
  text: string;
  /** One line saying what this would find that its neighbours would not. Never what it means. */
  why: string;
}

export interface Columns {
  /** Keyword queries, every one already through `siblingOf`. The verbatim is NOT among them. */
  queries: ColumnItem[];
  /** Briefs for the panel, every one through `inheritIntoPrompt`. The verbatim is NOT among them. */
  briefs: ColumnItem[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

/**
 * **The operators paragraph is the load-bearing part and it is there because of a measurement.**
 *
 * Without it, asked to process `bellingcat osint -training site:bellingcat.com`, the model returned
 * items seeking *training* — 6 of 6 on one run, 3 of 6 on another. `siblingOf` rejected only the
 * literal `bellingcat osint training`; `tutorials` and `course` passed the gate and would have been
 * **displayed as runnable** queries that chase exactly what the searcher excluded. The gate held its
 * letter perfectly. A synonym is a different term, and no gate can catch one.
 *
 * So this fix lives in the instruction, which means **it cannot be tested, only measured** — see
 * `test/fixtures/columns-operator-evidence.json` for both runs, and re-measure whenever this text
 * changes. `COLUMNS_VERSION` exists so a cached pair is never served for a prompt that has moved.
 *
 * **The brief column cannot set the output format**, and saying so is not caution but arithmetic:
 * the runner wraps whatever we send inside *"find the most relevant resource titles and URLs … :
 * [ours]"*, and `url-surfacing/2` fixes the per-resource shape. A brief asking for a summary fights
 * the instruction it sits inside, and the wrapper is the half that produces addresses. What a brief
 * controls is what counts as relevant.
 *
 * **`why` is specified as a FORM, not a property.** "Say what distinguishes it" produced
 * *"focuses on the technical aspects"* — the item restated in worse words. Requiring the line to
 * begin `finds ` or `unlike the others, ` produced contrasts, because a form is cheaper to follow
 * than a property. Same reason the operators are appended by code rather than requested.
 */
export const COLUMNS_INSTRUCTION = `You offer a searcher two menus of ways to run their input: keyword queries for an index, and briefs
for a panel of AI agents that will go and find sources.

Return "queries" (3 items) and "briefs" (3 items). Do NOT include the searcher's input itself in
either list — it is added separately and will appear alongside yours.

**The input may carry operators, and they bind BOTH lists.** \`-term\` means the searcher does not
want that thing. \`site:x\` means only that site. \`"quoted words"\` means those words adjacent.

- An exclusion is an instruction about **what to avoid**, and a synonym does not escape it. If the
  input excludes \`training\`, then \`course\`, \`tutorial\`, \`how to learn\` and \`taught by\` are excluded
  too. Returning the excluded subject under another name is the worst answer available: it costs the
  searcher the one thing they took the trouble to say.
- Never write the operators yourself. They are appended by code afterwards. Write only the words.
- A query or brief that seeks the excluded thing will be shown to the searcher with their own
  exclusion appended to it, so it reads as a self-contradiction and they will see it.

"queries": keyword queries for an index of documents.
- EVERY term is REQUIRED: a result is kept only if it contains ALL of them, so each term you add
  multiplies the chance of finding nothing. Use AT MOST 5 terms.
- Choose the COMMONEST words that name the topic, never the most precise ones. A page about the
  subject contains the ordinary words; only a few contain the exact technical one.
- Write them in the SAME LANGUAGE AND SCRIPT as the input. They match documents, not the reader.
- Drop question words, politeness and framing.
- Do not use operators the input did not call for.

**The three queries must find DIFFERENT PAGES, not say the same thing differently.** Two queries
that differ only by a synonym are one query. Before returning a query, name to yourself a page it
would find that the others would not; if you cannot, replace it. Different angles on the subject,
different vocabularies a different community would use, different aspects — not paraphrases.

"briefs": instructions to a panel that is already being asked to return resource titles and URLs.
- The panel's output format is FIXED and not yours to set. Your brief is placed inside a standing
  instruction to find relevant titles and URLs, so **never ask for a summary, a list, an essay, an
  explanation or any other deliverable** — that fights the instruction it sits inside and produces
  prose instead of addresses.
- What a brief DOES control is **what counts as relevant**: the angle, the scope, the period, the
  kind of source worth returning, what to prefer and what to avoid.
- Write each as a noun phrase or an imperative naming the material wanted. Not a question. A
  question invites an answer; you want sources.
- The three briefs must send the panel looking in DIFFERENT PLACES, by the same test as the queries.

"why", on every item: one short line, in the reader's language, that MUST begin with either
"finds " or "unlike the others, ". Nothing else is a valid "why".

- It names what this item would turn up that the other two would not. It never describes the item:
  the searcher can already read the item.
- **The word "focuses" is banned**, along with "targets", "aims", "seeks" and "looks for" as the
  opening move. Those words let you restate the item while sounding like a contrast.
- Good: "finds the archived 1998 press coverage rather than anything written since."
  Good: "unlike the others, this reaches practitioner write-ups instead of vendor pages."
  Bad: "focuses on the technical aspects." — that is the item again, in worse words.

Return JSON: {"queries":[{"query":"...","why":"..."}],"briefs":[{"brief":"...","why":"..."}]}`;

interface RawItem {
  query?: unknown;
  brief?: unknown;
  why?: unknown;
}

/** A `why` that is really a restatement. The form is required, so a missing form is a rejected item. */
function usableWhy(why: string): boolean {
  const w = why.trim().toLowerCase();
  return w.length > 0 && (w.startsWith("finds ") || w.startsWith("unlike the others,"));
}

/**
 * Everything displayed must be runnable, and the rejection happens **here** rather than at selection.
 *
 * `siblingOf` returns the operator-inherited form or null; null means the model proposed something
 * that contradicts the input, is invalid, or is the input itself. The verbatim is added by the
 * caller, so an item equal to it is a duplicate and drops out for free.
 */
export function gateQueries(raw: string, items: RawItem[]): ColumnItem[] {
  const out: ColumnItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const why = cleanText(String(it.why ?? "")).trim().slice(0, 200);
    const text = siblingOf(raw, cleanText(String(it.query ?? "")).trim());
    if (!text || !usableWhy(why) || seen.has(text)) continue;
    seen.add(text);
    out.push({ text, why });
  }
  return out.slice(0, COLUMNS_PER_SIDE);
}

/**
 * Briefs carry the input's restrictions in prose, for the reason `inheritIntoPrompt` was written:
 * an agentic endpoint handed a brief that lost an exclusion goes looking for what was ruled out.
 *
 * Safe only alongside the operators paragraph. Before it, inheritance produced *"Bellingcat's free
 * OSINT training modules. … Exclude anything about training."* — a self-contradiction, worse than
 * omitting the constraint. Neither the prompt nor the inheritance is sufficient alone.
 */
export function gateBriefs(raw: string, items: RawItem[]): ColumnItem[] {
  const out: ColumnItem[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    const why = cleanText(String(it.why ?? "")).trim().slice(0, 200);
    const proposed = cleanText(String(it.brief ?? "")).trim();
    if (!proposed || !usableWhy(why)) continue;
    const text = inheritIntoPrompt(raw, proposed).slice(0, 500);
    if (seen.has(text)) continue;
    seen.add(text);
    out.push({ text, why });
  }
  return out.slice(0, COLUMNS_PER_SIDE);
}

/**
 * One left column out of two generators.
 *
 * The ambiguity picker and this one asked the same reader the same kind of question in two popups.
 * Folding them is not cosmetic: two dialogs on one search is the nag that trains people to dismiss
 * both. `readings` keep their own `why` — they were written to a different instruction, and holding
 * them to this one's form would silently drop every one of them.
 *
 * **Dedupe happens after `siblingOf`, not before.** A reading and a variant can differ as proposed
 * and be identical once the input's operators are inherited, and the reader would see one row twice.
 */
export function mergeQueryColumn(raw: string, readings: Reading[], variants: ColumnItem[]): ColumnItem[] {
  const out: ColumnItem[] = [];
  const seen = new Set<string>();
  const push = (text: string | null, why: string) => {
    if (!text || !why || seen.has(text) || out.length >= MAX_QUERY_COLUMN) return;
    seen.add(text);
    out.push({ text, why });
  };
  for (const r of readings) push(siblingOf(raw, cleanText(String(r.query ?? "")).trim()), cleanText(String(r.why ?? "")).trim().slice(0, 200));
  // Already gated, so `text` is the runnable form and passing it back through `siblingOf` would
  // measure it against operators it has: dedupe on it directly.
  for (const v of variants) push(v.text, v.why);
  return out;
}

export function columnsKey(version: string, lang: string, input: string): string {
  return sha1(`${version}\n${lang}\n${input}`);
}

/**
 * One model call per input, cached per (version, language, input).
 *
 * What is stored is what the model **proposed**, never the gated conclusion. A stored conclusion
 * survives a change to `siblingOf` or to the gate and goes on being displayed after the rule that
 * blessed it has gone — which for this feature means offering a query that no longer runs. Re-gating
 * on read costs a few microseconds and cannot drift.
 */
export async function columnsFor(raw: string, lang: string, apiKey: GeminiAccess): Promise<Columns> {
  const started = Date.now();
  const input = (raw ?? "").trim();
  if (!input) return { queries: [], briefs: [], cached: false, costDollars: 0, ms: 0 };

  const ref = db.collection("columns").doc(columnsKey(COLUMNS_VERSION, lang, input));
  const snap = await ref.get().catch(() => null);
  if (snap?.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < COLUMNS_TTL_MS) {
      return {
        queries: gateQueries(input, (d.queries as RawItem[]) ?? []),
        briefs: gateBriefs(input, (d.briefs as RawItem[]) ?? []),
        cached: true,
        costDollars: 0,
        ms: Date.now() - started,
      };
    }
  }

  const r = await geminiVia(
    COLUMNS_MODEL,
    `${COLUMNS_INSTRUCTION}\n\nThe reader's language for "why" is ${lang}.\n\nINPUT:\n${input}`,
    {
      temperature: 0,
      maxOutputTokens: 900,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          queries: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { query: { type: "STRING" }, why: { type: "STRING" } },
              required: ["query", "why"],
            },
          },
          briefs: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { brief: { type: "STRING" }, why: { type: "STRING" } },
              required: ["brief", "why"],
            },
          },
        },
        required: ["queries", "briefs"],
      },
    },
    apiKey
  );

  let parsed: { queries?: RawItem[]; briefs?: RawItem[] } = {};
  try {
    parsed = JSON.parse(r.text) as { queries?: RawItem[]; briefs?: RawItem[] };
  } catch {
    // An unusable generation is an empty pair, never a thrown search: the verbatim is always there,
    // so the picker still has one legal choice in each column and the reader loses only the menu.
    parsed = {};
  }
  const queries = Array.isArray(parsed.queries) ? parsed.queries : [];
  const briefs = Array.isArray(parsed.briefs) ? parsed.briefs : [];
  const createdAt = Date.now();
  await ref
    .set({ queries, briefs, input, createdAt, expireAt: expireAtFrom(createdAt, COLUMNS_TTL_MS) })
    .catch(() => {});

  return {
    queries: gateQueries(input, queries),
    briefs: gateBriefs(input, briefs),
    cached: false,
    costDollars: r.costDollars,
    ms: Date.now() - started,
  };
}
