// Query derivation: the parts that can be tested without a model call.
//
// The model-dependent half — what a model returns for a given instruction — cannot be asserted
// here, because it is a property of the model rather than of the code; scripts/derive-controls.mjs
// is for that. The byte-identity question it was written to answer is now structural instead: a
// terse input never reaches a model, so there is nothing left to go wrong with it.
import { strict as assert } from "node:assert";
import { usableReadings } from "../lib/ambiguity.js";
import { isNonLatin, parseQuery } from "../lib/query.js";
import {
  DERIVE_INSTRUCTION,
  MAX_DERIVED,
  MAX_DERIVED_TERMS,
  deriveKey,
  queryUnits,
  contradicts,
  inheritOperators,
  siblingOf,
  crossScriptFor,
  spanSwallowsOperator,
  inheritIntoPrompt,
  isSpanOf,
  phraseQuery,
  mixesScripts,
  CROSS_SCRIPT_INSTRUCTION,
  validQuery,
} from "../lib/derive.js";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

t("a derived query must be legal input to the parser the gate runs on", () => {
  // Everything downstream — the gate, every adapter — sits behind parseQuery. A derivation that
  // does not parse into clauses is not a query; it is text that would silently match nothing.
  assert.equal(validQuery("rag alternatives"), true);
  assert.equal(validQuery('"the rain in spain" -musical'), true);
  assert.equal(validQuery("semicolon site:newyorker.com"), true);
  assert.equal(validQuery(""), false);
  assert.equal(validQuery("   "), false);
  assert.equal(validQuery("site:example.org"), false, "operators alone leave nothing to match on");
});

t("a query with no clauses is rejected rather than searched", () => {
  assert.equal(validQuery("!!! ???"), false);
  assert.equal(validQuery("-only -exclusions"), false);
});

t("a newline or an essay is not a query", () => {
  assert.equal(validQuery("rag\nalternatives"), false);
  assert.equal(validQuery("word ".repeat(100)), false);
});

t("the cache key changes with version, language and input, and nothing else", () => {
  const base = deriveKey("1", "en", "rag alternatives");
  assert.equal(base, deriveKey("1", "en", "rag alternatives"));
  assert.notEqual(base, deriveKey("2", "en", "rag alternatives"));
  assert.notEqual(base, deriveKey("1", "de", "rag alternatives"));
  assert.notEqual(base, deriveKey("1", "en", "rag alternative"));
});

t("the instruction tells the model why short queries matter, not just that they do", () => {
  // The gate requires EVERY term, so query length is not a style preference: a six-term derived
  // query matches nothing. Measured on a real SERP — a seven-term derivation kept 0 of 62 hits
  // where a two-term query kept 47.
  assert.match(DERIVE_INSTRUCTION, /EVERY term in a query is REQUIRED/);
  assert.match(DERIVE_INSTRUCTION, /kept only if it contains ALL of them/);
});

t("the instruction teaches common words over precise ones, with the measurement", () => {
  // The whole skill, and the opposite of good writing. The numbers are in the prompt because an
  // instruction the model can verify beats one it has to take on trust.
  assert.match(DERIVE_INSTRUCTION, /COMMONEST words that name the topic, never the most precise/);
  assert.match(DERIVE_INSTRUCTION, /"grounding" in 1, and "private" in none/);
});

// ---- which inputs are searched as typed ----

t("the caps are what stop a derivation running away", () => {
  // Three queries, because N derived queries cost N times a search. That one IS a fitted decision
  // — the user's, about cost — so it is pinned.
  assert.equal(MAX_DERIVED, 3);
  assert.ok(DERIVE_INSTRUCTION.includes(String(MAX_DERIVED)));
});

// The term cap is asserted as a DECISION rather than a digit, which is the whole point of the
// number it now holds. Pinning `=== 5` is what this used to do, and it failed the day the constant
// legitimately moved — an assertion that can only be satisfied by the code as currently spelled
// argues against its own fix.
t("the term cap is a backstop, not a number fitted to the data", () => {
  // Measured 2026-09-13 over 90 stored derivations / 173 proposals: the longest proposal anyone
  // has produced is 7 terms. A cap sitting at 7 would be fitted to the observed maximum and would
  // acquire exactly the provenance the old 5 had — a number that fit the data in front of someone,
  // which is then inherited downstream by anything that reads it.
  const OBSERVED_MAX_PROPOSAL_TERMS = 7;
  assert.ok(
    MAX_DERIVED_TERMS > OBSERVED_MAX_PROPOSAL_TERMS + 2,
    `the cap (${MAX_DERIVED_TERMS}) must sit clear of the observed maximum (${OBSERVED_MAX_PROPOSAL_TERMS}), ` +
      "or it is a finding pretending to be a guard"
  );
  // And it must still be a guard: a cap high enough to admit an entire prompt is not one.
  assert.ok(MAX_DERIVED_TERMS < 20, "a cap that cannot reject a restated prompt guards nothing");
});

t("a query at the term cap is legal and one beyond it is not", () => {
  assert.equal(validQuery("better alternatives to rag search"), true, "a real human query");
  // Built from the constant rather than written out, so the boundary is asserted and the digit is
  // not. The previous literal here was a 7-term query, which this cap now admits on purpose.
  const at = Array.from({ length: MAX_DERIVED_TERMS }, (_, i) => `term${i}`).join(" ");
  const over = `${at} onemore`;
  assert.equal(validQuery(at), true, "a query exactly at the cap is legal");
  assert.equal(validQuery(over), false, "one term beyond it is not");
  // The case that motivated raising the cap: seven terms, refused before, admitted now.
  assert.equal(validQuery("erdogan turkey fascism illiberal democracy putin russia"), true);
});

// The only real input in 168 cached searches the shape rule got wrong, and the reason the
// measurement is clause-aware. A phrase is one containment test against the index however long
// it is, so counting the words inside it called two song titles a prompt and would have sent
// them to a model to be improved.
t("a pair of quoted phrases is a query, not a nine-word sentence", () => {
  const q = `"Get Yer Ya-Ya's Out" "Sympathy for the Devil"`;
  assert.equal(queryUnits(q), 2, "each phrase costs one, whatever is inside it");
  assert.equal(queryUnits(`${q} extra`), 3, "and the words around a phrase still count one each");
});

// The Chinese case the word count exists for. A phrase discount must not reintroduce clause
// counting, which reads a whole Chinese question as one clause and searches it verbatim.
t("phrase-aware counting leaves unquoted Chinese exactly as it was", () => {
  assert.equal(queryUnits("如果我想了解大模型的记忆机制，应该读什么？"), 11);
  assert.equal(queryUnits("Macaron AI 记忆"), 3);
});

t("an excluded term is still a term", () => {
  assert.equal(queryUnits("canal locks -minecraft"), 3);
});

// The trigger the shape rule could never be. `Macaron AI 记忆` is three terms of clean query and
// fails nothing about its own shape; what it fails is that no index we ask can tokenise one of
// its terms. Both cached mixed-script queries are below the threshold, so length would never have
// reached either.
t("a mixed-script query fires the trigger however short it is", () => {
  assert.equal(mixesScripts("Macaron AI 记忆"), true);
  assert.equal(mixesScripts("Macaron AI 记忆 小工具"), true);
  assert.equal(queryUnits("Macaron AI 记忆"), 3, "three terms — length would never have reached it");
});

// Latin beside non-Latin specifically. A query written wholly in one non-Latin script wants an
// index that reads it, not a translation of what was asked, so it is deliberately not a trigger.
t("a query in one script alone does not fire, in either direction", () => {
  assert.equal(mixesScripts("canal locks"), false);
  assert.equal(mixesScripts("记忆"), false);
  assert.equal(mixesScripts("如果我想了解大模型的记忆机制，应该读什么？"), false);
  assert.equal(mixesScripts("Дональд"), false);
});

t("digits and punctuation are not a script", () => {
  assert.equal(mixesScripts("GPT-4 2026"), false, "Common-script characters must not read as Latin's partner");
  assert.equal(mixesScripts("记忆 2026"), false, "nor stand in for the Latin half");
});

// A phrase can hold both halves, and `记忆 机制` is one clause of two words, so the split has to
// be per word rather than per clause.
t("the scripts are read per word, not per clause", () => {
  assert.equal(mixesScripts('"Macaron AI 记忆"'), true);
});

// The trigger and the trust rule are the same signal read at two different times: before the
// search, which query to also run; after it, whether the term was honoured. Two spellings of
// "non-Latin" that drifted apart would derive for one set of queries and gate a different one.
t("the trigger and the trust rule share one definition of non-Latin", () => {
  for (const term of ["记忆", "Дональд", "ภาษาไทย", "memory", "GPT-4"]) {
    const mixed = mixesScripts(`Macaron ${term}`);
    assert.equal(mixed, isNonLatin(term), `disagreement on ${term}`);
  }
});

t("the cross-script instruction keeps names and asks for one query only", () => {
  assert.match(CROSS_SCRIPT_INSTRUCTION, /Latin script/);
  assert.match(CROSS_SCRIPT_INSTRUCTION, /names, products and acronyms/i);
  assert.match(CROSS_SCRIPT_INSTRUCTION, /ONE query/);
  // The empty answer has to be available, or a model with nothing to say invents something.
  assert.ok(CROSS_SCRIPT_INSTRUCTION.includes('{"query": ""}'), "must permit declining");
});

// The failure the always-derive change would otherwise have shipped. Measured, not imagined:
// asked to process `bellingcat osint -training`, the model returned `bellingcat osint training`.
// A derived query that merely differs is a complementary retrieval and welcome; one that requires
// what the input excludes is the opposite question wearing the same clothes.
t("a derived query may not require what the input excludes", () => {
  assert.equal(contradicts("bellingcat osint -training", "bellingcat osint training"), true);
  assert.equal(contradicts("bellingcat osint -training", "bellingcat osint"), false, "narrower is fine");
  assert.equal(contradicts("bellingcat osint -training", "bellingcat geolocation"), false);
});

t("an input with no exclusions can never be contradicted", () => {
  assert.equal(contradicts("canal locks", "canal lock engineering"), false);
  assert.equal(contradicts("canal locks", "anything at all"), false);
});

t("exclusion is compared on the parser's own normalised value", () => {
  // Case and accents are normalised by parseQuery, so `-Training` must still catch `training`.
  assert.equal(contradicts("osint -Training", "osint training"), true);
});

// A verbatim-match form that matches something the person did not write finds nothing and looks
// like a bad index rather than a bad query. The model is asked for a span; the span is checked.
t("a phrase must be a contiguous run of the input", () => {
  const q = "how do canal locks actually work, and who invented them?";
  assert.equal(isSpanOf(q, "how do canal locks actually work"), true);
  assert.equal(isSpanOf(q, "canal locks work"), false, "words in order but not contiguous");
  assert.equal(isSpanOf(q, "canal lock mechanics"), false, "tidied into something never written");
  assert.equal(isSpanOf(q, ""), false);
});

t("the span check survives punctuation and case, as the matcher does", () => {
  assert.equal(isSpanOf("What is the Meaning of Life?", "meaning of life"), true);
});

t("a script that writes no spaces is compared the same way", () => {
  assert.equal(isSpanOf("如果我想了解大模型的记忆机制", "大模型的记忆机制"), true);
  assert.equal(isSpanOf("如果我想了解大模型的记忆机制", "记忆大模型"), false);
});

t("the phrase form is quoted, so the parser reads it as one clause", () => {
  assert.equal(phraseQuery("meaning of life"), '"meaning of life"');
  assert.equal(queryUnits(phraseQuery("meaning of life")), 1);
  assert.equal(phraseQuery("  "), "", "nothing to match is not an empty phrase query");
});

// The user's instruction is that identity is a legitimate output. Asking a model to honour that is
// what phase 1 was withdrawn for and it failed again here — five of ten controls came back
// altered, three destructively — so the property is structural rather than instructed.
t("the instruction still tells the model identity is a correct answer", () => {
  assert.match(DERIVE_INSTRUCTION, /identical to the input/i);
  assert.match(DERIVE_INSTRUCTION, /not a failure/i);
});

t("the instruction asks for a copied span, not a tidied one", () => {
  assert.match(DERIVE_INSTRUCTION, /contiguous run of words copied from the input/i);
  assert.match(DERIVE_INSTRUCTION, /nothing added,\s*reordered, translated or corrected/i);
});

// The quiet half of the defect. `contradicts` caught a sibling that REQUIRED what the input
// excluded; nothing caught one that merely dropped the exclusion, and both hand back results the
// searcher ruled out. Requiring and permitting differ in loudness, not in kind.
t("a sibling inherits an exclusion it dropped", () => {
  assert.equal(inheritOperators("bellingcat osint -training", "bellingcat osint"),
    "bellingcat osint -training");
});

t("a sibling inherits a site it escaped", () => {
  assert.equal(inheritOperators("semicolon history site:newyorker.com", "semicolon history"),
    "semicolon history site:newyorker.com");
});

t("an operator the sibling already carries is not doubled", () => {
  assert.equal(inheritOperators("a -b site:x.com", "a c -b site:x.com"), "a c -b site:x.com");
});

t("an excluded phrase is re-quoted as the parser will read it back", () => {
  assert.equal(inheritOperators('a -"b c"', "a d"), 'a d -"b c"');
});

// Dropping an ordinary word is legitimate broadening and is the whole value of the feature. A fix
// that killed `meaning life` would be a worse bug than the one it fixes.
t("dropping an ordinary word stays legal", () => {
  assert.equal(inheritOperators("what is the meaning of life?", "meaning life"), "meaning life");
  assert.equal(inheritOperators("canal lock engineering", "canal engineering"), "canal engineering");
});

// A neat consequence rather than a special case: a sibling whose only difference was the missing
// operator becomes the input once it inherits, so it stops being a sibling at all.
t("a sibling that differed only by the dropped operator collapses into the input", () => {
  assert.equal(
    inheritOperators("bellingcat osint -training", "bellingcat osint"),
    "bellingcat osint -training",
    "which the caller then drops as a duplicate of the input"
  );
});

t("the natural-language form carries restrictions in prose", () => {
  const p = inheritIntoPrompt("bellingcat osint -training", "information about bellingcat osint training");
  assert.match(p, /Exclude anything about training\./);
  const q = inheritIntoPrompt("semicolon history site:newyorker.com", "The history of the semicolon");
  assert.match(q, /Only pages on newyorker\.com\./);
});

t("a prompt for an input with no operators is untouched", () => {
  const p = "The mechanics of canal locks.";
  assert.equal(inheritIntoPrompt("canal locks", p), p);
});

// `contradicts` is kept although inheritance should make it unreachable. A guard that stops firing
// is how you find out that the thing upstream of it broke.
t("the contradiction backstop is still wired and still correct", () => {
  assert.equal(contradicts("bellingcat osint -training", "bellingcat osint training"), true);
});

// The guard did not fail to fire — it was never asked. `contradicts` was wired to the keyword
// siblings and to neither of the two forms added after it, so a guard nobody could see was
// unreachable stayed unreachable. These assert it is REACHED for each form, which is the property
// that was missing, not that it returns true on a contradiction.
t("the backstop is reached by the keyword form", () => {
  assert.equal(siblingOf("bellingcat osint -training", "bellingcat osint training"), null);
});

t("the backstop is reached by the cross-script form", () => {
  // The real case: the model translated the EXCLUDED term into a required one.
  assert.equal(crossScriptFor("Macaron AI 记忆 -recipe", "Macaron AI memory recipe"), "");
  // And an honest rewrite still comes through, carrying the exclusion.
  assert.equal(crossScriptFor("Macaron AI 记忆 -recipe", "Macaron AI memory"),
    "Macaron AI memory -recipe");
});

t("the backstop is reached by the phrase form", () => {
  // A span containing the excluded word requires a string holding it and forbids the word.
  assert.equal(siblingOf("macaron ai memory recipe -recipe", '"macaron ai memory recipe"'), null);
});

// `siblingOf` checks contradiction on both sides of inheritance, and the second check is
// unreachable *because* of this invariant rather than by luck. Asserting the invariant is what
// keeps it that way: if inheritance ever learns to add a required term, this fails and tells
// whoever changed it that the second check has just become live.
t("inheritance only ever adds exclusions and sites, never a required term", () => {
  for (const [input, sibling] of [
    ["a -b site:x.com", "c d"],
    ["bellingcat osint -training", "bellingcat geolocation"],
    ['a -"b c"', "a d"],
  ]) {
    const before = parseQuery(sibling);
    const after = parseQuery(inheritOperators(input, sibling));
    assert.deepEqual(
      after.required.map((c) => c.value),
      before.required.map((c) => c.value),
      `inheritance changed the required clauses of ${sibling}`
    );
    assert.deepEqual(after.orGroups, before.orGroups);
  }
});

t("an excluded term inside a required phrase is a contradiction", () => {
  assert.equal(contradicts("a -recipe", '"macaron memory recipe"'), true);
  assert.equal(contradicts("a -recipe", '"macaron memory recipes"'), false, "bounded, not substring");
});

// Measured before deciding: 1 of 169 cached queries uses OR, none uses site: or an exclusion. The
// frequency argues for leaving it; the cache cannot answer the question, because it records how a
// feature was used before the feature existed.
t("a span that swallowed an operator is refused", () => {
  assert.equal(spanSwallowsOperator("semicolon OR colon punctuation -grammar",
    "semicolon or colon punctuation"), true);
  assert.equal(spanSwallowsOperator("a b site:x.com", "a b site:x.com"), true);
  assert.equal(spanSwallowsOperator("a b -c", "a b -c"), true);
});

// `or` is an ordinary English word far more often than it is an operator, and refusing every span
// containing it would cost more than it saves. It disqualifies a span only when the input really
// used OR as an operator.
t("an ordinary 'or' in prose is not an operator", () => {
  assert.equal(spanSwallowsOperator("is the meaning of life joy or duty?",
    "the meaning of life joy or duty"), true, "this input DID parse an OR group");
  assert.equal(spanSwallowsOperator("what is the meaning of life?",
    "what is the meaning of life"), false);
  assert.equal(spanSwallowsOperator("canal locks and weirs", "canal locks and weirs"), false);
});

t("a span from an operator-free input is never refused", () => {
  for (const q of ["what is the meaning of life?", "canal lock engineering", "quokka zaragoza"]) {
    assert.equal(spanSwallowsOperator(q, q), false, q);
  }
});

// ---------- the two surfaces that answer "what shall we actually search" ----------
//
// A11 offers readings of an ambiguous input; A2 proposes index queries for a prompt-shaped one.
// They are about to be live together, and if they both fired on one input they could disagree
// about what gets searched. **They cannot**, and the reason is a mechanism rather than a habit:
// `usableReadings` requires a reading to keep EVERY term the searcher typed and add one, so the
// longer the input the less any reading can be index-shaped.
//
// Measured over the cache: 525 ambiguity records, 26 yield a picker, every one of those inputs is
// 1-4 terms and every reading 2-5. But two independent filters happening to agree is a coincidence
// until a test says it is a rule, so this asserts the mechanism rather than the statistics.

/** A reading in the shape the model returns them. */
const reading = (query, why = "a reason") => ({ query, why });

t("a picker cannot form on prompt-shaped input, because a reading must keep every word typed", () => {
  const prompt = "are there any longform youtube videos about whether erdogan of turkey is like putin of russia";
  // The best readings anyone could propose for a prompt: index-shaped, and therefore dropping
  // most of what was typed. Every one of them is refused.
  const proposals = [
    reading("erdogan putin authoritarianism"),
    reading("erdogan turkey fascism"),
    reading("putin russia illiberal democracy"),
  ];
  assert.deepEqual(
    usableReadings(prompt, proposals),
    [],
    "if a picker could form here it would compete with the derivation for the same input"
  );
});

t("a reading that did keep every word typed is not index-shaped, which is the same fact", () => {
  const prompt = "why did the semicolon fall out of favour in english prose";
  const kept = usableReadings(prompt, [
    reading(`${prompt} punctuation`),
    reading(`${prompt} typography`),
  ]);
  // These satisfy the filter — and they are the input plus a word, which is the shape the
  // derivation exists to replace. The picker offering them is not a competing answer; it is
  // the filter demonstrating that on a long input it has nothing useful to offer.
  for (const r of kept) {
    assert.ok(
      r.query.split(/\s+/).length > 10,
      "a reading of a long input is at least as long as the input, never an index query"
    );
  }
});

t("a picker forms on terse input, which is where the derivation has least to do", () => {
  const kept = usableReadings("mercury", [
    reading("mercury planet"),
    reading("mercury element"),
    reading("mercury roman god"),
  ]);
  assert.equal(kept.length, 3);
  // And every reading is already index-shaped, so a chosen one needs no derivation of its own.
  for (const r of kept) assert.ok(r.query.split(/\s+/).length <= 5, r.query);
});

// ---------- what we ask for is not what we permit ----------
//
// These were one constant, and raising the backstop from 5 to 12 silently rewrote the instruction
// from "use at most 5 terms" to "use at most 12" — moving judgement out of `siblingOf` and into the
// prompt, which is the design we had just rejected. It shipped that way for one commit and was
// caught by reading the file, not by any test. This is the test.

t("the prompt asks for five terms, whatever the code permits", () => {
  // The measurement says short: 84-89% non-zero sources at 3-6 terms, and TWO searches in the
  // whole cache past nine. Inviting 8-12 term queries aims the feature at a band never observed.
  assert.match(DERIVE_INSTRUCTION, /AT MOST 5 terms/);
  assert.match(CROSS_SCRIPT_INSTRUCTION, /AT MOST 5\n?\s*terms/);
});

t("the backstop never reaches the prompt", () => {
  // The separation itself: a guard is a property we hold, an instruction is a request. If the
  // permitted number is interpolated into either prompt, the two have merged again.
  for (const [name, text] of [["derive", DERIVE_INSTRUCTION], ["cross-script", CROSS_SCRIPT_INSTRUCTION]]) {
    assert.ok(
      !text.includes(String(MAX_DERIVED_TERMS)),
      `${name} prompt names the backstop (${MAX_DERIVED_TERMS}); asking for what we merely permit is option 2 by the back door`
    );
  }
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
