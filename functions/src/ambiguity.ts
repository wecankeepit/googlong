/**
 * When one input could mean several different things.
 *
 * The user: *"when the input-to-index-shaped-query handler sees sufficient ambiguity in the input
 * that more than one index-shaped-query are likely to lead to very different SERP sets (i.e., could
 * mean very different things), we should have an option for the search user to choose one from a
 * multiple choice set where the query input options are each accompanied by a short natural
 * language explanation of the difference."*
 *
 * **This is a new question, not a filter over A10.** A10's siblings are alternative phrasings of one
 * meaning — `meaning life` and `meaning of life` return overlapping SERPs by design, because the
 * instruction asks for coverage of one question. Asking which of them "diverge" would find almost
 * none, since divergence is not what they were generated for. `mercury` as planet, element, marque
 * and singer is a different question to the model.
 *
 * **The firing rate is the whole risk.** A picker on every search is a nag that trains people to
 * dismiss it; a picker that never appears is dead code. So the control set is the inputs that must
 * produce **nothing** — `history of the semicolon` and `Bellingcat osint methods` raise no picker —
 * and the classifier is measured against the cache before any of it reaches a screen.
 */
import { cleanText, db, expireAtFrom, sha1 } from "./common.js";
import { geminiVia, type GeminiAccess } from "./geminiRoute.js";
import { normalize, parseQuery } from "./query.js";
import { validQuery } from "./derive.js";

const AMBIGUITY_MODEL = "gemini-2.5-flash-lite";
const AMBIGUITY_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** Bumped when the instruction changes or the stored shape does. Leads the cache key. */
export const AMBIGUITY_VERSION = "3";

/** At most four readings, plus the words they typed. More than that is a menu, not a question. */
export const MAX_OPTIONS = 4;

export interface Reading {
  /** The index-shaped query this reading would run. */
  query: string;
  /** One short line saying what this reading means, so the choice is checkable. */
  why: string;
}

export interface Ambiguity {
  /** Empty when the input has one obvious reading — which must be the common case. */
  readings: Reading[];
  cached: boolean;
  costDollars: number;
  ms: number;
}

export const AMBIGUITY_INSTRUCTION = `You decide whether a search input is genuinely ambiguous.

Ambiguous means the words could refer to **materially different subjects**, such that two searchers
typing them would want result pages with almost nothing in common. "mercury" is ambiguous: the
planet, the element, the car marque, the singer. "java" is ambiguous: the island, the language, the
coffee.

**Almost all searches are not ambiguous, and saying so is the expected answer.** A search that is
merely broad, or has several aspects, or could be answered at different depths, is NOT ambiguous —
those are one subject seen from different angles, and they belong in one result page.

- "history of the semicolon" — not ambiguous. One subject.
- "Bellingcat osint methods" — not ambiguous. One subject.
- "what is the meaning of life" — not ambiguous. Broad, but one question.
- "canal lock engineering" — not ambiguous.

If and only if the input is genuinely ambiguous, return two to ${MAX_OPTIONS} readings. Each is:
- "query": a keyword query that would find that reading and NOT the others. It must add a
  disambiguating word the input did not contain — that word is the whole point.
- "why": one short sentence naming the subject, in the reader's language, so a person can pick
  without running the search.

Return {"readings":[]} for anything not genuinely ambiguous. An empty list is the right answer far
more often than a full one.`;

/**
 * Whether a proposed set of readings is worth showing.
 *
 * **Two is the minimum and it is not arbitrary.** One reading is not a choice; it is the model
 * restating the input, which is A10's job and not this one. And every reading has to introduce a
 * word the input did not contain — without a disambiguator a "reading" is a rephrasing, and
 * rephrasings returning overlapping pages is exactly what this must not surface as a choice.
 */
export function usableReadings(input: string, readings: Reading[]): Reading[] {
  const inputTerms = new Set(parseQuery(input).required.map((c) => c.value));
  const seen = new Set<string>();
  const kept = readings.filter((r) => {
    const q = (r.query ?? "").trim();
    if (!q || !r.why?.trim() || !validQuery(q)) return false;
    const key = normalize(q).replace(/\s+/g, " ").trim();
    if (seen.has(key)) return false;
    const terms = parseQuery(q).required.map((c) => c.value);
    // A reading that adds nothing is a rephrasing, and rephrasings are A10's output, not a choice.
    if (!terms.some((t) => !inputTerms.has(t))) return false;
    // **And it must keep everything the searcher typed.** Measured over the cache, the commonest
    // false fire was a compound query split into its parts: `aardvark zaragoza` offered "aardvark
    // species" and "Zaragoza Spain", and a two-phrase query offered each phrase on its own. Those
    // are not readings of the input, they are halves of it — the searcher wrote both words, and a
    // picker that drops one is answering a question nobody asked.
    if ([...inputTerms].some((t) => !terms.includes(t))) return false;
    seen.add(key);
    return true;
  });
  return kept.length >= 2 ? kept.slice(0, MAX_OPTIONS) : [];
}

export function ambiguityKey(version: string, lang: string, input: string): string {
  return sha1(`${version}\n${lang}\n${input}`);
}

/** One model call on the input, cached per (version, language, input). */
export async function readingsFor(input: string, lang: string, apiKey: GeminiAccess): Promise<Ambiguity> {
  const t0 = Date.now();
  const raw = (input ?? "").trim();
  if (!raw) return { readings: [], cached: false, costDollars: 0, ms: 0 };

  const ref = db.collection("ambiguity").doc(ambiguityKey(AMBIGUITY_VERSION, lang, raw));
  const snap = await ref.get().catch(() => null);
  if (snap?.exists) {
    const d = snap.data()!;
    if (Date.now() - (d.createdAt as number) < AMBIGUITY_TTL_MS) {
      // Rebuilt from what the model proposed, never served as a stored conclusion — the rule the
      // derivation cache arrived at the hard way, applied here from the start.
      return {
        readings: usableReadings(raw, (d.proposed as Reading[]) ?? []),
        cached: true,
        costDollars: 0,
        ms: Date.now() - t0,
      };
    }
  }

  const r = await geminiVia(
    AMBIGUITY_MODEL,
    `${AMBIGUITY_INSTRUCTION}\n\nThe reader's language for "why" is ${lang}.\n\nINPUT:\n${raw}`,
    {
      temperature: 0,
      maxOutputTokens: 500,
      responseMimeType: "application/json",
      responseSchema: {
        type: "OBJECT",
        properties: {
          readings: {
            type: "ARRAY",
            items: {
              type: "OBJECT",
              properties: { query: { type: "STRING" }, why: { type: "STRING" } },
              required: ["query", "why"],
            },
          },
        },
        required: ["readings"],
      },
    },
    apiKey
  );

  let proposed: Reading[] = [];
  try {
    const parsed = JSON.parse(r.text) as { readings?: unknown };
    proposed = (Array.isArray(parsed.readings) ? parsed.readings : [])
      .map((x) => x as Record<string, unknown>)
      .map((x) => ({
        query: cleanText(String(x.query ?? "")).trim(),
        why: cleanText(String(x.why ?? "")).trim().slice(0, 200),
      }));
  } catch {
    return { readings: [], cached: false, costDollars: r.costDollars, ms: Date.now() - t0 };
  }

  const createdAt = Date.now();
  await ref
    .set({ proposed, input: raw, createdAt, expireAt: expireAtFrom(createdAt, AMBIGUITY_TTL_MS) })
    .catch(() => {});
  return {
    readings: usableReadings(raw, proposed),
    cached: false,
    costDollars: r.costDollars,
    ms: Date.now() - t0,
  };
}
