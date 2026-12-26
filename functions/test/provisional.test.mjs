// Stage 2 of the Google resolve route computes fusion against a provisional key and keeps
// nothing keyed by it. A token is not an identity: it expires, and two runs of the same search
// mint different tokens for the same page, so a cache entry keyed by one can never be hit again
// and a stored `url` holding one is a link that stops working.
//
// The assertion below is about the SHAPE OF THE KEY, not about a call site. A guard written next
// to today's callers is a guard tomorrow's caller does not inherit — "proximity is how a guard is
// inherited" is the mechanism that produced four unreachable guards in this repo already. So the
// structural test reads the source and asks a question of every function there is, rather than of
// a hand-kept list that goes stale the first time someone adds a URL-keyed cache.
//
// This is true whatever K, the cadence, or the ordering turn out to be.
import { strict as assert } from "node:assert";
import { readFileSync, readdirSync } from "node:fs";
import { isProvisionalUrl, PROVISIONAL_SCHEME, resolvedUrl, sha1 } from "../lib/common.js";
import { gradeKey } from "../lib/grade.js";
import { summaryKey, podcastKey } from "../lib/enrich.js";
import { pageKey } from "../lib/text.js";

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

// ---------- the shape ----------

t("the provisional scheme is recognised however it is cased or padded", () => {
  for (const u of ["goto:abc123", "GOTO:abc123", "  goto:abc123  ", "Goto:x"]) {
    assert.equal(isProvisionalUrl(u), true, u);
  }
});

t("a real url is not provisional, including one that mentions the scheme elsewhere", () => {
  for (const u of [
    "https://example.com/a",
    "https://example.com/?next=goto:abc",
    "https://goto.example.com/page",
    "https://example.com/goto:abc",
  ]) {
    assert.equal(isProvisionalUrl(u), false, u);
  }
});

t("non-strings are not provisional rather than throwing", () => {
  for (const u of [undefined, null, 0, {}, []]) assert.equal(isProvisionalUrl(u), false, String(u));
});

// ---------- the chokepoint ----------

t("resolvedUrl passes a real url through unchanged", () => {
  assert.equal(resolvedUrl("https://example.com/a", "test"), "https://example.com/a");
});

t("resolvedUrl throws on a token, and says where and what to do", () => {
  assert.throws(
    () => resolvedUrl("goto:tok", "somewhere"),
    (e) => /somewhere/.test(e.message) && /[Rr]esolve/.test(e.message),
    "the error has to name the caller and the fix; a bare throw here is a mystery at 3am"
  );
});

// ---------- every URL-keyed cache document ----------

// Each of these is a document id in a collection that outlives the request: grades/, summaries/,
// pages/. If one of them ever accepts a token the entry is written and never read again.
const BUILDERS = [
  ["gradeKey", (u) => gradeKey("1", "en", "q", u)],
  ["summaryKey", (u) => summaryKey("1", "en", "page", u, "q")],
  ["podcastKey", (u) => podcastKey("en", u, "q", true)],
  ["pageKey", (u) => pageKey(u)],
];

for (const [name, build] of BUILDERS) {
  t(`${name} refuses a provisional url`, () => {
    assert.throws(() => build("goto:tok"), /provisional/, `${name} keyed a cache on a token`);
  });
  t(`${name} still keys a real url`, () => {
    assert.match(build("https://example.com/a"), /^[0-9a-f]{40}$/);
  });
}

t("two tokens for the same page would have been two entries", () => {
  // Why the guard exists, stated as arithmetic rather than as a claim. If the guard were removed
  // these two keys would differ, so the second run of the same search pays for the same page again
  // and the first entry is unreachable forever.
  const a = sha1(`1\nen\nq\n${PROVISIONAL_SCHEME}aaa`);
  const b = sha1(`1\nen\nq\n${PROVISIONAL_SCHEME}bbb`);
  assert.notEqual(a, b);
});

// ---------- the structural assertion ----------

// The point of the whole file. Find every function in src/ that takes a parameter named `url` and
// builds a hash from it, and require that it routed the url through the guard. A URL-keyed cache
// added next month is covered by this without anyone remembering to extend a list.
const SRC = new URL("../src/", import.meta.url);

function bodyAfter(text, headerEnd) {
  let depth = 0;
  for (let i = headerEnd; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(headerEnd, i + 1);
    }
  }
  return text.slice(headerEnd);
}

// The question is not "does this function touch a url" — `openalex.loadWork` takes one and keys
// its cache on the DOI or the title, which is fine and which an over-broad check would flag every
// time. The question is whether a url flows INTO the hash. So: pull the argument of each `sha1(…)`
// call, and if it still mentions `url` after the guarded form is removed, the url is being keyed
// on unguarded.
function argOf(text, openParen) {
  let depth = 0;
  for (let i = openParen; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") {
      depth--;
      if (depth === 0) return text.slice(openParen + 1, i);
    }
  }
  return "";
}

// Comments are blanked rather than removed, so reported line numbers still point at real code.
// A docstring that says `sha1(url)` while explaining the guard is not a violation of it — this
// test flagged its own documentation before this line existed.
function stripComments(src) {
  const blank = (m) => m.replace(/[^\n]/g, " ");
  return src.replace(/\/\*[\s\S]*?\*\//g, blank).replace(/^[ \t]*\/\/.*$/gm, blank);
}

function unguardedUrlHashes(file) {
  const text = stripComments(readFileSync(new URL(file, SRC), "utf8"));
  const out = [];
  const call = /\bsha1\s*\(/g;
  let m;
  while ((m = call.exec(text))) {
    const arg = argOf(text, call.lastIndex - 1);
    if (!/\burl\b/.test(arg)) continue; // keyed on something else entirely
    const bare = arg.replace(/resolvedUrl\s*\(\s*url\b/g, "");
    const line = text.slice(0, m.index).split("\n").length;
    out.push({ file, line, guarded: !/\burl\b/.test(bare) });
  }
  return out;
}

t("every hash built from a url routes it through resolvedUrl", () => {
  const files = readdirSync(SRC).filter((f) => f.endsWith(".ts"));
  const found = [];
  for (const f of files) for (const h of unguardedUrlHashes(f)) found.push(h);

  // A scan that finds nothing is a scan that passes for the wrong reason — the same "emptiness
  // that looks like a finding" that cost us a field-lookup measurement. If `sha1` is renamed or a
  // builder moves to a class method this line says so instead of reporting all-clear.
  assert.ok(
    found.length >= 4,
    `the scan found ${found.length} hashes built from a url; it should see at least gradeKey, ` +
      "summaryKey, podcastKey and pageKey. If it found none, the scan broke, not the code."
  );

  const unguarded = found.filter((x) => !x.guarded).map((x) => `${x.file}:${x.line}`);
  assert.deepEqual(
    unguarded,
    [],
    "these build a cache key from a url without passing it through resolvedUrl, so a provisional " +
      `token would be persisted against: ${unguarded.join(", ")}`
  );
});

if (failures) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall provisional-key tests passed");
