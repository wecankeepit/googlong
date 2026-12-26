// The query grammar and the gate that enforces it. These are the rules a hit has to satisfy
// before it is shown, so a change here changes what the SERP contains.
import { strict as assert } from "node:assert";
import {
  parseQuery,
  matchesQuery,
  requiredTerms,
  stem,
  queryBranches,
  firstBranch,
  tokensOf,
  unhonouredTerm,
} from "../lib/query.js";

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

// ---- parser ----

t("parse: bare terms are all required", () => {
  const p = parseQuery("midreal Macaron Chen ai");
  assert.equal(p.required.length, 4);
  assert.deepEqual(p.required.map((c) => c.value), ["midreal", "macaron", "chen", "ai"]);
  assert.equal(p.excluded.length, 0);
});

t("parse: a quoted phrase is one clause", () => {
  const p = parseQuery('"machine learning" chen');
  assert.equal(p.required.length, 2);
  assert.equal(p.required[0].kind, "phrase");
  assert.equal(p.required[0].value, "machine learning");
});

t("parse: -term excludes, and -\"phrase\" too", () => {
  const p = parseQuery('chen -baywatch -"silicon valley"');
  assert.deepEqual(p.required.map((c) => c.value), ["chen"]);
  assert.deepEqual(p.excluded.map((c) => c.value), ["baywatch", "silicon valley"]);
  assert.equal(p.excluded[1].kind, "phrase");
});

t("parse: OR makes a group and leaves neither side required", () => {
  const p = parseQuery("chen macaron OR macaroon");
  assert.deepEqual(p.required.map((c) => c.value), ["chen"]);
  assert.equal(p.orGroups.length, 1);
  assert.deepEqual(p.orGroups[0].map((c) => c.value), ["macaron", "macaroon"]);
});

t("parse: site: is lifted out of the terms", () => {
  const p = parseQuery("chen site:example.org");
  assert.deepEqual(p.sites, ["example.org"]);
  assert.deepEqual(p.required.map((c) => c.value), ["chen"]);
});

t("parse: the bare form drops the operators", () => {
  assert.equal(parseQuery('chen -baywatch site:x.org "ai safety"').bare, "chen ai safety");
});

// ---- stemming ----

t("gate: a plural matches its singular, and the reverse, whatever the ending", () => {
  // One stemming rule cannot serve both "boxes"→box and "pages"→page, and guessing cost real
  // hits: `alternatives` stemmed to `alternativ` while `alternative` stayed whole, so a page
  // titled "RAG Alternative" failed a query for "alternatives" and was dropped.
  const pairs = [
    ["alternatives", "alternative"], ["alternative", "alternatives"],
    ["pages", "page"], ["files", "file"], ["cases", "case"],
    ["buses", "bus"], ["boxes", "box"], ["searches", "search"], ["policies", "policy"],
  ];
  for (const [q, t2] of pairs) {
    assert.equal(matchesQuery(parseQuery(q), { title: `a ${t2} b` }), true, `${q} vs ${t2}`);
  }
});

t("stem: plurals and the two common verb endings, and nothing else", () => {
  assert.equal(stem("macarons"), "macaron");
  assert.equal(stem("policies"), "policy");
  assert.equal(stem("running"), "runn");
  // Short words are left alone, or "ai" would become "a" and match everything.
  assert.equal(stem("ai"), "ai");
  assert.equal(stem("chen"), "chen");
});

// ---- gate ----

const Q = parseQuery("midreal Macaron Chen ai");

t("gate: a hit missing a required term is dropped", () => {
  // The PDF's offender: a podcast episode matching "chen" and nothing else.
  assert.equal(
    matchesQuery(Q, { title: "RHAP: Survivor with Ed Chen", snippet: "a recap podcast" }),
    false
  );
});

t("gate: a hit carrying every term is kept", () => {
  assert.equal(
    matchesQuery(Q, {
      title: "Midreal AI",
      snippet: "Macaron Chen on building an AI product",
    }),
    true
  );
});

t("gate: evidence is pooled across fields, not required in one", () => {
  assert.equal(
    matchesQuery(Q, {
      title: "Macaron Chen",
      url: "https://midreal.example/ai",
      snippet: "an interview",
    }),
    true
  );
});

t("gate: case and diacritics do not matter", () => {
  const p = parseQuery("Chén Café");
  assert.equal(matchesQuery(p, { title: "chen cafe" }), true);
});

t("gate: a phrase must be contiguous, not merely present", () => {
  const p = parseQuery('"silicon valley"');
  assert.equal(matchesQuery(p, { title: "Silicon Valley" }), true);
  assert.equal(matchesQuery(p, { title: "silicon in the valley" }), false);
});

t("gate: an excluded term rejects the hit", () => {
  const p = parseQuery("chen -baywatch");
  assert.equal(matchesQuery(p, { title: "Baywatch: Chen" }), false);
  assert.equal(matchesQuery(p, { title: "Chen on AI" }), true);
});

t("gate: an OR group needs any one member", () => {
  const p = parseQuery("chen macaron OR macaroon");
  assert.equal(matchesQuery(p, { title: "chen macaroon" }), true);
  assert.equal(matchesQuery(p, { title: "chen macaron" }), true);
  assert.equal(matchesQuery(p, { title: "chen biscuit" }), false);
});

t("gate: plurals match their singular", () => {
  const p = parseQuery("macaron");
  assert.equal(matchesQuery(p, { title: "the best macarons" }), true);
});

t("gate: CJK matches by substring, having no spaces to tokenise", () => {
  const p = parseQuery("马卡龙");
  assert.equal(matchesQuery(p, { title: "今天做了马卡龙和咖啡" }), true);
  assert.equal(matchesQuery(p, { title: "咖啡" }), false);
});

t("gate: no evidence is not a match", () => {
  assert.equal(matchesQuery(Q, {}), false);
});

t("gate: an empty query keeps everything", () => {
  assert.equal(matchesQuery(parseQuery(""), { title: "anything" }), true);
});

t("gate: transcript text counts as evidence", () => {
  // A Filmot or QuoDB hit carries the line it matched, so it satisfies itself.
  assert.equal(
    matchesQuery(parseQuery("macaron chen"), {
      title: "Some Episode",
      text: "and then Chen said the macaron was the best part",
    }),
    true
  );
});

t("requiredTerms: names what a zero-result page was asking for", () => {
  const p = parseQuery('midreal "ai safety" a OR b');
  assert.deepEqual(requiredTerms(p), ["midreal", '"ai safety"', "a OR b"]);
});

t("branches: OR becomes one query per alternative, keeping the rest", () => {
  const b = queryBranches(parseQuery('a OR b -c "d e"'));
  assert.equal(b.branches.length, 2);
  assert.deepEqual(b.branches, ['"d e" a -c', '"d e" b -c']);
  assert.equal(b.capped, false);
});

t("branches: a query without OR is one branch, unchanged in meaning", () => {
  const b = queryBranches(parseQuery("rag search"));
  assert.deepEqual(b.branches, ["rag search"]);
});

t("branches: the cartesian product is capped, and says so", () => {
  // Two groups of two is four queries for one search, and each is a real API call.
  const b = queryBranches(parseQuery("x OR y z OR w"));
  assert.equal(b.branches.length, 3);
  assert.equal(b.capped, true);
});

t("firstBranch: one real question, never the literal word OR", () => {
  // Filmot searches the phrase as given, so "rag OR retrieval augmented generation" matches
  // nothing at all: the token "OR" is in the phrase. One branch asks something answerable.
  const b = firstBranch(parseQuery("rag OR retrieval augmented generation"));
  assert.equal(b.total, 2);
  assert.ok(!/\bOR\b/.test(b.q), `branch still contains OR: ${b.q}`);
  assert.equal(b.q, "augmented generation rag");
});

t("firstBranch: other operators survive the narrowing", () => {
  const b = firstBranch(parseQuery('a OR b -c "d e"'));
  assert.equal(b.q, '"d e" a -c');
  assert.equal(b.total, 2);
});

t("firstBranch: a query without OR is untouched and reports one", () => {
  const b = firstBranch(parseQuery("rag search"));
  assert.equal(b.q, "rag search");
  assert.equal(b.total, 1);
});

// ---- scripts that do not write spaces ----

t("gate: a term inside a run of CJK is found, not lost in one giant token", () => {
  // Splitting on non-letters never separates words in Chinese, so "AI如何用记忆" was a single
  // token and a search for "ai" was reported missing from a page that says AI three times.
  assert.equal(matchesQuery(parseQuery("ai"), { title: "Macaron AI如何用记忆重新定义AI陪伴" }), true);
  assert.equal(matchesQuery(parseQuery("记忆"), { title: "在对话里造应用、借记忆读需求" }), true);
  assert.equal(matchesQuery(parseQuery("对话"), { title: "在对话里造应用" }), true);
});

t("gate: Thai and Lao terms match, having no spaces either", () => {
  // These were worse off than Chinese: the substring fallback covered CJK only, so a Thai term
  // went down the token path, met one token holding the whole sentence, and failed.
  assert.equal(matchesQuery(parseQuery("แมว"), { title: "ฉันมีแมวสองตัว" }), true);
  assert.equal(matchesQuery(parseQuery("ພາສາ"), { title: "ພາສາລາວເປັນພາສາ" }), true);
});

t("gate: a term genuinely absent from CJK text still fails", () => {
  // The fix must not become "keep everything": the gate's whole job is dropping what is missing.
  assert.equal(matchesQuery(parseQuery("cat"), { title: "ฉันมีแมวสองตัว" }), false);
  assert.equal(matchesQuery(parseQuery("音乐"), { title: "在对话里造应用、借记忆读需求" }), false);
});

t("gate: an apostrophe in a term no longer makes it unmatchable", () => {
  // Found by measuring the change against every cached SERP: the evidence was split on the
  // apostrophe while the term kept it, so "children's suffrage" could never match a page
  // titled "Exploring Children's Suffrage". 72 English hits were being dropped this way.
  assert.equal(matchesQuery(parseQuery("children's"), { title: "Exploring Children's Suffrage" }), true);
  assert.equal(matchesQuery(parseQuery('"here\'s looking"'), { title: "Here's looking at you" }), true);
});

t("gate: the apostrophe fix does not match a bare stem", () => {
  // "children's" must not match a page that only says "children": that would be the gate
  // loosening, which is worse than the bug it fixes.
  assert.equal(matchesQuery(parseQuery("children's"), { title: "Children and voting age" }), false);
});

t("tokens: English tokenisation keeps every token it always had", () => {
  // The union is what makes this change safe: segmentation is ADDED to the old splitter, never
  // substituted for it, so no hit that was kept can start being dropped.
  for (const s of ["better alternatives to rag search", "Qwen3.5-4B easy build", "don't stop"]) {
    const old = s.normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const now = tokensOf(s);
    for (const w of old) assert.ok(now.includes(w), `token "${w}" lost from "${s}"`);
  }
});

// ---- trust is per term, not per engine ----
//
// The all-terms exemption exists because a trusted index requires every term. An engine cannot
// require a term it cannot tokenise: Marginalia returns nothing at all for 记忆, so asked for
// "Macaron AI 记忆" it matched Macaron, ignored the rest, and returned a discount-code page and a
// French dessert blog — every one admitted unchallenged because the gate had been told to trust it.

t("an engine that shows a non-Latin term in none of its hits loses trust for it", () => {
  const p = parseQuery("Macaron AI 记忆");
  const hits = [
    { title: "Macaron AI - AI Productivity Tool" },
    { title: "Le Mini Macaron Discount Codes - 15% off" },
    { title: "Saffron & Blueberry: The Taste of Cherries" },
  ];
  assert.equal(unhonouredTerm(p, hits), true);
});

t("an engine that DOES show the term keeps its exemption", () => {
  // Google Books returns real results for 记忆. An engine handling the script must not be
  // punished for the one that cannot — which is why "non-Latin" alone is not the rule.
  const p = parseQuery("Macaron AI 记忆");
  const hits = [
    { title: "Macaron AI - AI Productivity Tool" },
    { title: "记忆与人工智能", snippet: "Macaron AI 记忆机制" },
  ];
  assert.equal(unhonouredTerm(p, hits), false);
});

t("a Latin term shown by no hit does NOT withdraw trust", () => {
  // The other half of the rule, and the one that keeps live results unchanged. Measured over the
  // cache, "no hit shows this term" alone fires on 2.8% of ordinary Latin terms — a word that
  // genuinely sits in the body of every hit — so it would have changed searches that work today.
  const p = parseQuery("war and peace complete text");
  const hits = [{ title: "War and Peace" }, { title: "Tolstoy: War and Peace" }];
  assert.equal(unhonouredTerm(p, hits), false);
});

t("an all-Latin query can never withdraw trust, whatever the hits show", () => {
  // Stated as the invariant rather than the mechanism: 368 all-Latin cached searches produce
  // byte-identical decisions before and after this change.
  const p = parseQuery("quokka zaragoza");
  assert.equal(unhonouredTerm(p, [{ title: "something else entirely" }]), false);
});

t("an engine that returned nothing is not accused of ignoring anything", () => {
  assert.equal(unhonouredTerm(parseQuery("Macaron 记忆"), []), false);
});

t("Cyrillic and Thai are covered, not just CJK", () => {
  // By Unicode script property rather than a list of the scripts we happened to think of.
  for (const q of ["Дональд Trump", "ภาษาไทย history"]) {
    assert.equal(unhonouredTerm(parseQuery(q), [{ title: "Trump history in English" }]), true, q);
  }
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
