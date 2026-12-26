// Colour contrast, computed rather than looked at.
//
// *Ask the artefact, not the process* took us a long way, but **a diff cannot show a contrast ratio
// and neither can a passing suite.** A component shipped with hardcoded light-theme colours on a
// dark ground and was broken from the day it landed: the diffs were reviewed, colours read as
// colours, the build passed and 195 tests had nothing to say about it.
//
// A computed ratio is better than a rendered look, too, because `prefers-color-scheme` follows the
// machine — a page that looks right on a light laptop proves nothing about the reader's dark one.
//
// **Block-aware, because the naive version cries wolf.** A rule inside the dark block is only ever
// seen on the dark ground; a rule outside it is seen on light, and on dark too *unless* the dark
// block overrides that selector. Ignoring that reported `.badge.view-ALL_PAGES` as failing dark
// when it has an override three lines up — an audit that fails on things that are fine is an audit
// people learn to skip.
import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";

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

// Comments stripped first: a rule preceded by one parses as a selector that includes the comment,
// so `/* … */ .badge.view-ALL_PAGES` never matches `.badge.view-ALL_PAGES` and the override goes
// unseen. That was the third false alarm this audit produced, and all three were parsing rather
// than colour — the instrument took more fixing than the stylesheet it measures.
const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

const hexOf = (h) => {
  const n = h.replace("#", "");
  const v = n.length === 3 ? [...n].map((c) => c + c).join("") : n;
  return [0, 2, 4].map((i) => parseInt(v.slice(i, i + 2), 16));
};
const lin = (c) => { const s = c / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
const lum = (h) => { const [r, g, b] = hexOf(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
export const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
};

/** WCAG AA for body text. */
const AA = 4.5;
/**
 * Below this, the pass is reported with its margin.
 *
 * A test asserting `>= 4.5` is satisfied at 4.51 and says nothing about how close it came — so a
 * later change to `--bg` that pushes a 4.91 under the bar fails suddenly, to someone who had no
 * way of knowing it was thin. Printing the margin means the person who lightens the background has
 * been reading "thin: 0.41" in the output for weeks first. A number nobody is shown cannot warn
 * anyone, which is the coverage-number lesson pointed forward instead of backward.
 */
const THIN = 5.0;
const thin = [];
const check = (got, what) => {
  if (got >= AA && got < THIN) thin.push(`${what} — ${got.toFixed(2)}, thin by ${(got - AA).toFixed(2)}`);
  return got;
};

// **The dark theme is a class, not a media query, since 2026-11-17** (the shell's theme toggle):
// every dark value is a rule whose selectors all begin `:root.dark` or `.dark `. Those rules are
// read as the dark block, with the prefix taken off, so `.dark .error` overrides `.error` exactly
// as the old media block's `.error` did. Everything else is the light side. Counted rule by rule,
// not sliced by position: the old version had to count braces to find where a block ended, and
// got it wrong twice before it got it right.
const DARK_PREFIX = /^(?::root)?\.dark(?=[\s{.:#[]|$)\s*/;
const allRules = [...css.matchAll(/([^{}@]+)\{([^}]*)\}/g)].map(([, sel, body]) => ({ sel: sel.trim().replace(/\s+/g, " "), body }));
const isDark = (sel) => sel.split(",").every((x) => DARK_PREFIX.test(x.trim()));
const darkSrc = allRules
  .filter((r) => isDark(r.sel))
  .map((r) => `${r.sel.split(",").map((x) => x.trim().replace(DARK_PREFIX, "") || ":root").join(", ")} {${r.body}}`)
  .join("\n");
const lightSrc = allRules.filter((r) => !isDark(r.sel)).map((r) => `${r.sel} {${r.body}}`).join("\n");
// The audit must have found a dark theme to audit: an empty dark side passes every check vacuously.
const darkAt = darkSrc.length > 0 ? 0 : -1;

const varsIn = (text) =>
  Object.fromEntries([...text.matchAll(/(--[\w-]+)\s*:\s*(#[0-9a-fA-F]{3,6})/g)].map((m) => [m[1], m[2]]));
const lightVars = varsIn(lightSrc);
const darkVars = { ...lightVars, ...varsIn(darkSrc) };
const LIGHT_BG = lightVars["--bg"];
const DARK_BG = darkVars["--bg"];

const colourRules = (text) =>
  [...text.matchAll(/([^{}@]+)\{([^}]*)\}/g)]
    .map(([, sel, body]) => {
      const m = body.match(/(?:^|[;\s])color\s*:\s*(#[0-9a-fA-F]{3,6}|var\(--[\w-]+\))/);
      if (!m) return null;
      // An element that paints its own background is read against THAT, not against the page.
      // Without this the audit reports `button.primary { color: #fff }` as 1.05 on the page
      // ground — white on white — when it is white on the accent fill. A rule that fails on things
      // which are fine is a rule people learn to skip, which is the failure mode of an audit.
      const bg = body.match(/(?:^|[;\s])background(?:-color)?\s*:\s*(#[0-9a-fA-F]{3,6}|var\(--[\w-]+\))/);
      return { sel: sel.trim().replace(/\s+/g, " "), raw: m[1], ownBg: bg ? bg[1] : null };
    })
    .filter(Boolean);

const resolve = (raw, vars) => {
  const v = raw.match(/^var\((--[\w-]+)\)$/);
  return v ? vars[v[1]] : raw;
};

const darkRules = colourRules(darkSrc);
const overridden = new Set(darkRules.flatMap((r) => r.sel.split(",").map((x) => x.trim())));

t("every colour set in the dark block clears AA on the dark ground", () => {
  for (const r of darkRules) {
    const fg = resolve(r.raw, darkVars);
    if (!fg) continue;
    const ground = r.ownBg ? resolve(r.ownBg, darkVars) ?? DARK_BG : DARK_BG;
    const got = check(ratio(fg, ground), `${r.sel} on ${ground}`);
    assert.ok(got >= AA, `${r.sel} → ${fg} on ${ground} is ${got.toFixed(2)}, needs ${AA}`);
  }
});

t("every colour set outside it clears AA on light, and on dark unless overridden", () => {
  for (const r of colourRules(lightSrc)) {
    const fg = resolve(r.raw, lightVars);
    if (!fg) continue;
    const lightGround = r.ownBg ? resolve(r.ownBg, lightVars) ?? LIGHT_BG : LIGHT_BG;
    const onLight = check(ratio(fg, lightGround), `${r.sel} on ${lightGround}`);
    assert.ok(onLight >= AA, `${r.sel} → ${fg} on ${lightGround} is ${onLight.toFixed(2)}, needs ${AA}`);
    // A selector the dark block does not override is shown on the dark ground as written.
    const covered = r.sel.split(",").map((x) => x.trim()).every((x) => overridden.has(x));
    if (covered) continue;
    const darkFg = resolve(r.raw, darkVars);
    const darkGround = r.ownBg ? resolve(r.ownBg, darkVars) ?? DARK_BG : DARK_BG;
    const onDark = check(ratio(darkFg, darkGround), `${r.sel} on ${darkGround}`);
    assert.ok(onDark >= AA, `${r.sel} → ${darkFg} on ${darkGround} is ${onDark.toFixed(2)} and has no dark override`);
  }
});

// The pair node2bio asked for, so a warning can carry a ground rather than a bare border.
t("the warn pair is readable on its own ground, in both themes", () => {
  for (const [vars, where] of [[lightVars, "light"], [darkVars, "dark"]]) {
    const fg = vars["--warn"], bg = vars["--warn-bg"];
    assert.ok(fg && bg, `--warn / --warn-bg missing in ${where}`);
    const got = check(ratio(fg, bg), `--warn on --warn-bg (${where})`);
    assert.ok(got >= AA, `${where}: ${fg} on ${bg} is ${got.toFixed(2)}, needs ${AA}`);
  }
});

t("the dark theme was found, and it defines its own ground", () => {
  assert.ok(darkAt === 0, "no `.dark` rules in index.css — the dark theme would pass every check by being absent");
  assert.notEqual(DARK_BG, LIGHT_BG, "the dark block sets no --bg of its own");
});

/**
 * The palette itself, token by token, in both themes — the shell's grounds included. The rule audit
 * above reads rules; this reads the pairs the design promises, so a token change is caught even
 * before a rule uses it. `--surface` (bloomwinnow's muted) carries full-strength text only: muted
 * text on it measures 4.34 light, which is why the simulacrum box sits on `--field` instead.
 */
const PAIRS = [
  ["--fg", "--bg"], ["--muted", "--bg"], ["--accent", "--bg"], ["--warn", "--bg"],
  ["--fg", "--field"], ["--muted", "--field"], ["--accent", "--field"],
  ["--fg", "--surface"], ["--accent", "--surface"],
  ["--accent-fg", "--accent"], ["--warn", "--warn-bg"],
  // The domain map: a tile's label and figures sit on its one ground (no cloned-share fill since 2026-11-24).
  ["--fg", "--map-tile"],
];

t("every token pair the design uses clears AA in both themes", () => {
  for (const [vars, where] of [[lightVars, "light"], [darkVars, "dark"]]) {
    for (const [fg, bg] of PAIRS) {
      assert.ok(vars[fg] && vars[bg], `${where}: ${fg} or ${bg} is not defined`);
      const got = check(ratio(vars[fg], vars[bg]), `${fg} on ${bg} (${where})`);
      assert.ok(got >= AA, `${where}: ${fg} ${vars[fg]} on ${bg} ${vars[bg]} is ${got.toFixed(2)}, needs ${AA}`);
    }
  }
});

t("the two themes really differ, token by token, where the design says they must", () => {
  for (const k of ["--bg", "--fg", "--muted", "--line", "--surface", "--field"]) {
    assert.ok(lightVars[k] && darkVars[k], `${k} missing from a theme`);
    assert.notEqual(lightVars[k], darkVars[k], `${k} is the same in both themes`);
  }
});

if (thin.length > 0) {
  console.log(`\n${thin.length} passing thinly — a change to a ground would take these under:`);
  for (const line of [...new Set(thin)]) console.log(`     ${line}`);
}
/**
 * Hex literals in components, which the stylesheet audit above cannot see.
 *
 * **The test that exists because of an inline-style failure could not have caught it.** The
 * component whose back link measured 2.61:1 is inline styles in a `.tsx`; the audit parses
 * `index.css` and nothing else. Its colours are right today because someone fixed them, not
 * because anything holds them there.
 *
 * The rule is not "compute ratios for inline styles" — a test cannot know an inline style's ground,
 * which is the whole reason the CSS version has to reason about blocks and backgrounds. It is: **no
 * hex literal outside an allowlist that records why.** The value is that the next one has to be
 * argued for rather than typed, which is the same medicine as `FULL_TEXT_KINDS` and the coverage
 * chain — make the invariant explicit rather than trusting care.
 */
const ALLOWED = new Map([
  [
    "#cf4444",
    "Node2Bio.tsx WARN — a red border, not text. Measured 4.40 light / 4.04 dark, below the 4.5 " +
      "text bar and above the 3.0 non-text one, and no strong red clears 4.5 on both grounds. " +
      "Substituting our amber --warn would make a warning border a different thing.",
  ],
]);

t("no hex literal in a component without a recorded reason", () => {
  const dir = new URL("../src/", import.meta.url).pathname;
  const walk = (d) =>
    readdirSync(d, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory() ? walk(`${d}${e.name}/`) : [`${d}${e.name}`]
    );
  const files = walk(dir).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  assert.ok(files.length > 0, "no component files found");
  const found = [];
  for (const f of files) {
    // Comments stripped first: an incident write-up quoting the colours it is about would
    // otherwise trip the rule that exists because of that incident.
    const src = readFileSync(f, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const m of src.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
      if (!ALLOWED.has(m[0])) found.push(`${f.slice(dir.length)}: ${m[0]}`);
    }
  }
  assert.deepEqual(found, [], `hex literals outside the allowlist — use a CSS variable, or add an entry saying why not:\n     ${found.join("\n     ")}`);
});

t("every allowlist entry says why, not merely that", () => {
  for (const [colour, why] of ALLOWED) {
    assert.ok(why.length > 40, `${colour}: an exemption without a reason is a permission`);
    assert.match(why, /\d\.\d\d/, `${colour}: the reason must carry the measurement`);
  }
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
