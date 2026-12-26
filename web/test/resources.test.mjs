// Resources out of an answer written to `url-surfacing/2` (`src/resources.ts`). Every answer below
// is written for the test, in the shapes sites decorate lists with; none was captured.
import { strict as assert } from "node:assert";
import { parseResources, resourcesFor, safeUrl } from "../src/resources.ts";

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

const WELL = `1. Title: The Semicolon, Cecelia Watson, 2019
URL: https://www.harpercollins.com/products/semicolon-cecelia-watson
What: A short book on the semicolon's history, about four hours to read.
Why: It traces how the mark's rules were invented, which bears directly on the question.

2. Title: "Semicolons; so tricky", The New Yorker, 2018
URL: https://www.newyorker.com/culture/semicolons
What: A magazine essay, a ten-minute read.
Why: It argues for the mark's use in modern prose.

Unconfirmed
- Lynne Truss, Eats, Shoots & Leaves (2003)`;

t("well-formed: four lines each, in order, and the Unconfirmed heading kept apart", () => {
  const r = parseResources(WELL);
  assert.equal(r.length, 3);
  assert.deepEqual(r[0], {
    title: "The Semicolon, Cecelia Watson, 2019",
    url: "https://www.harpercollins.com/products/semicolon-cecelia-watson",
    rawUrl: null,
    what: "A short book on the semicolon's history, about four hours to read.",
    why: "It traces how the mark's rules were invented, which bears directly on the question.",
    unconfirmed: false,
  });
  assert.equal(r[1].url, "https://www.newyorker.com/culture/semicolons");
  assert.equal(r[2].unconfirmed, true);
  assert.equal(r[2].url, null);
  assert.match(r[2].title, /Eats, Shoots/);
  const shown = resourcesFor(WELL);
  assert.equal(shown.listed.length, 2);
  assert.equal(shown.unconfirmed.length, 1);
});

t("markdown-decorated: bold labels, bold numbers, a title as a link, angle-bracketed and linked URLs", () => {
  const md = `**1.** **Title:** [The Semicolon](https://www.harpercollins.com/semicolon) — Cecelia Watson, 2019
   - **What:** *A short book.*
   - **Why:** Its history.

2) **Title**: Purdue OWL: Semicolons
   **URL:** <https://owl.purdue.edu/owl/general_writing/punctuation/semicolons.html>
   **What**: A writing guide page.
   **Why**: The rules, plainly.

### 3. Title: Grammar Girl
URL: [quickanddirtytips.com](https://www.quickanddirtytips.com/semicolons)
What: A podcast episode, 8 minutes.
Why: Usage examples.

## Unconfirmed
**Title:** A lecture I could not find`;
  const r = parseResources(md);
  const listed = r.filter((x) => !x.unconfirmed);
  assert.equal(listed.length, 3);
  assert.equal(listed[0].title, "The Semicolon — Cecelia Watson, 2019");
  assert.equal(listed[0].url, "https://www.harpercollins.com/semicolon", "a title's link is the URL when no URL line is given");
  assert.equal(listed[0].what, "A short book.");
  assert.equal(listed[1].url, "https://owl.purdue.edu/owl/general_writing/punctuation/semicolons.html");
  assert.equal(listed[2].url, "https://www.quickanddirtytips.com/semicolons", "a markdown link's href, not its text");
  const un = r.filter((x) => x.unconfirmed);
  assert.equal(un.length, 1);
  assert.equal(un[0].title, "A lecture I could not find");
});

t("partly missing: a resource with no URL line or no What is kept; with under two linkable, the panel falls back", () => {
  const partial = `1. Title: One
URL: https://one.org/a
Why: because.

2. Title: Two
What: no address here.`;
  const r = parseResources(partial);
  assert.equal(r.length, 2);
  assert.equal(r[0].what, "");
  assert.equal(r[1].url, null);
  assert.equal(resourcesFor(partial), null, "one linkable resource is not enough for cards");
  const two = `${partial}\n\n3. Title: Three\nURL: https://three.org/c`;
  assert.equal(resourcesFor(two).listed.length, 3, "positive control: two linkable resources make cards");
});

t("non-conforming: prose with addresses parses to nothing the panel shows as cards", () => {
  const prose = `Here are some good places to start. The Chicago Manual of Style (https://www.chicagomanualofstyle.org) covers it, and so does https://owl.purdue.edu/owl. Hope that helps!`;
  assert.equal(parseResources(prose).length, 0);
  assert.equal(resourcesFor(prose), null);
  assert.equal(resourcesFor(""), null);
  const unnumbered = `Title: A\nURL: https://a.org/1\nWhat: x\nWhy: y\nTitle: B\nURL: https://b.org/2`;
  assert.deepEqual(parseResources(unnumbered).map((x) => x.title), ["A", "B"], "an unnumbered list splits on each Title line");
  const numberInText = `1. Title: A\nURL: https://a.org/1\n2019 was the year it came out.\nWhy: y`;
  assert.equal(parseResources(numberInText).length, 1, "a line starting with a year is not a new item");
  assert.equal(parseResources(numberInText)[0].why, "y");
  assert.equal(parseResources(`#2 Title: Hashed\nURL: https://h.org/x`)[0].title, "Hashed");
});

t("control: an invented-looking or non-http address is never made into a link", () => {
  const bad = [
    "javascript:alert(1)",
    "ftp://files.example-host.org/x",
    "www.purdue.edu/owl",
    "https://example.com/article",
    "https://www.example.org/x",
    "https://localhost/x",
    "https://intranet/x",
    "https://doi.org/10.1000/…",
    "https://journal.org/articles/...",
    "https://[insert-url-here]",
    "https://site.com/<url>",
    "https://user:pw@evil.org/x",
    "https://a b.org/x",
    "data:text/html,hi",
  ];
  for (const u of bad) assert.equal(safeUrl(u), null, u);
  assert.equal(safeUrl("https://owl.purdue.edu/owl/x.html"), "https://owl.purdue.edu/owl/x.html", "positive control");
  assert.equal(safeUrl("https://en.wikipedia.org/wiki/Semicolon)."), "https://en.wikipedia.org/wiki/Semicolon", "trailing punctuation is not part of it");
  const ans = `1. Title: A\nURL: https://example.com/a\nWhat: x\nWhy: y\n\n2. Title: B\nURL: javascript:alert(1)\n\n3. Title: C\nURL: https://real.org/c`;
  const r = parseResources(ans);
  assert.equal(r[0].url, null);
  assert.equal(r[0].rawUrl, "https://example.com/a", "kept as written, not linked");
  assert.equal(r[1].url, null);
  assert.equal(r[2].url, "https://real.org/c");
  assert.equal(resourcesFor(ans), null, "one linkable resource: the fallback, which links only what urlsInText finds");
  const un = parseResources(`Unconfirmed\n1. Title: X\nURL: https://real.org/x`);
  assert.equal(un[0].url, null, "an Unconfirmed entry is never linked, even with an address");
});

if (failures > 0) {
  console.error(`\n${failures} failing`);
  process.exit(1);
}
console.log("\nall resources tests pass");
