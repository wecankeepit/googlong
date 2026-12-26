// A tile's label (web/src/fitText.ts), the wwwtopdf way: the whole name, wrapped and scaled to fill
// its tile, or nothing. Every "must not" here has a positive control beside it, so a fitter that
// drew nothing anywhere could not pass by never overflowing.
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { MAX_FONT, MIN_FONT, fitText, sansWidth, textWidth, tileText, wrapToWidth, wrapAtJoints } from "../src/fitText.ts";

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

/** Every character the same width: the arithmetic below can be done by hand. */
const mono = () => 0.5;

/** That a fit is inside its box: every line within the width, all of them within the height. */
function inside(fit, w, h, model) {
  for (const line of fit.lines) {
    assert.ok(fit.padX + textWidth(line, fit.fontSize, model) <= w - fit.padX + 1e-9, `"${line}" at ${fit.fontSize}px is wider than ${w}`);
  }
  assert.ok(fit.padY + fit.lines.length * fit.lineHeight <= h - fit.padY + 1e-9, `${fit.lines.length} lines at ${fit.lineHeight}px overflow ${h}`);
}

t("the label is the whole name: its lines joined are the name, with no ellipsis", () => {
  const names = ["worked.html", "hamming.html", "Not cloned yet: no length", "1,500 to 5,000 words", "210 more"];
  let drawn = 0;
  for (const name of names) {
    for (const [w, h] of [[300, 200], [80, 60], [40, 30], [140, 24]]) {
      const fit = fitText(name, w, h, sansWidth);
      if (!fit) continue;
      drawn++;
      assert.ok(!fit.lines.join("").includes("…"), `an ellipsis in ${name}`);
      // Only the spaces a break left at a line's start may go, as in wwwtopdf.
      assert.equal(fit.lines.join("").replace(/ /g, ""), name.replace(/ /g, ""), `${name} at ${w}×${h} lost characters`);
      inside(fit, w, h, sansWidth);
    }
  }
  assert.ok(drawn >= 12, `only ${drawn} fits drawn: the control that the fitter draws at all`);
});

t("no label when the name cannot fit at the floor, and one just inside it (positive control)", () => {
  // 11 characters at 9px, 0.5em each, is 49.5px on one line; with the floor's 3px padding a side.
  assert.equal(fitText("worked.html", 20, 10, mono), null, "a box shorter than one 9px line");
  assert.equal(fitText("worked.html", 8, 200, mono), null, "a box narrower than one character");
  const narrow = fitText("worked.html", 3 + 4.5 + 3, 11 * 9 + 4, mono);
  assert.ok(narrow, "one character a line, eleven lines, fits exactly");
  assert.equal(narrow.fontSize, MIN_FONT);
  assert.equal(narrow.lines.length, 11);
  // A box with room for most of the name but not all: nothing, never a part of it.
  assert.equal(fitText("worked.html", 3 + 4.5 * 5 + 3, 9 * 2 + 4, mono), null, "ten of eleven characters fit; none are drawn");
  assert.ok(fitText("worked.html", 3 + 4.5 * 6 + 3, 9 * 2 + 4, mono), "twelve places for eleven characters: drawn");
});

t("the font fills the box: the largest half-pixel size that fits, and half a pixel more does not", () => {
  // A name with no joint in it, so the width-driven wrap is the only one in play (a name with
  // joints may be drawn a little smaller to break at them; that rule has its own test below).
  for (const [w, h] of [[200, 120], [90, 90], [600, 60], [50, 300]]) {
    const fit = fitText("hamminghtml", w, h, mono);
    assert.ok(fit, `${w}×${h} draws`);
    inside(fit, w, h, mono);
    // Half a pixel more, inside the same padding, does not fit: the size is the largest.
    const bigger = fit.fontSize + 0.5;
    const lines = wrapToWidth("hamminghtml", w - 2 * fit.padX, bigger, mono);
    const fitsBigger = !!lines && lines.length * bigger <= h - 2 * fit.padY;
    assert.ok(!fitsBigger, `${w}×${h}: ${fit.fontSize}px chosen but ${bigger}px fits`);
    // And it fills: the lines take most of the height or most of the width (a control that the
    // size is not merely legal but large).
    const usedH = (fit.lines.length * fit.lineHeight) / (h - 2 * fit.padY);
    const usedW = Math.max(...fit.lines.map((l) => textWidth(l, fit.fontSize, mono))) / (w - 2 * fit.padX);
    assert.ok(usedH > 0.6 || usedW > 0.9, `${w}×${h}: ${Math.round(usedH * 100)}% high, ${Math.round(usedW * 100)}% wide`);
  }
});

t("the ceiling holds on a huge tile, and the floor on a small one", () => {
  const huge = fitText("2026", 4000, 3000, sansWidth);
  assert.equal(huge.fontSize, MAX_FONT);
  assert.equal(MAX_FONT, 96);
  const small = fitText("x", 20, 14, sansWidth);
  assert.ok(small && small.fontSize >= MIN_FONT && small.fontSize <= 10, `a 14px-high tile gets ${small?.fontSize}`);
});

t("padding grows with the font, as wwwtopdf's does", () => {
  const big = fitText("ab", 400, 200, mono);
  const small = fitText("ab", 30, 16, mono);
  assert.ok(big.padX > small.padX, `${big.padX} vs ${small.padX}`);
  assert.ok(big.padX <= 18 && small.padX >= 3);
});

t("the wrap breaks where a line is full, inside a file name too", () => {
  // Ten characters at 10px, 0.5em each, is 50px: five a line.
  assert.deepEqual(wrapToWidth("worked.html", 25, 10, mono), ["worke", "d.htm", "l"]);
  assert.deepEqual(wrapToWidth("worked.html", 1000, 10, mono), ["worked.html"], "one line when it fits (control)");
});

t("the wrap moves a break back one character to a space, and drops a continuation's leading spaces", () => {
  // "ab cde" in 3-character lines: greedy breaks "ab " | "cde"; at 4 a line, "ab c" would break inside
  // "cde" with a space one back, so it moves to "ab " | "cde".
  assert.deepEqual(wrapToWidth("ab cdef", 4 * 5, 10, mono), ["ab ", "cdef"]);
  // Without a space one character back, a break stays where the line is full (control).
  assert.deepEqual(wrapToWidth("abcdefgh", 4 * 5, 10, mono), ["abcd", "efgh"]);
  assert.deepEqual(wrapToWidth("abc   def", 3 * 5, 10, mono), ["abc", "def"]);
  assert.equal(wrapToWidth("abc", 4, 10, mono), null, "not one character fits");
});

t("the figures go under the name where there is room, and give way to it where there is not", () => {
  const roomy = tileText("2026", ["369 / 407"], 300, 200, sansWidth);
  assert.ok(roomy.extra, "a big tile has room for its figures");
  assert.deepEqual(roomy.extra.lines, ["369 / 407"]);
  assert.ok(roomy.extra.fontSize < roomy.name.fontSize && roomy.extra.fontSize >= MIN_FONT);
  assert.ok(roomy.extra.y >= roomy.name.padY + roomy.name.lines.length * roomy.name.lineHeight - 1e-9, "under the name, not over it");
  assert.ok(roomy.extra.y + roomy.extra.lines.length * roomy.extra.lineHeight <= 200, "inside the tile");
  const tight = tileText("2026", ["369 / 407"], 40, 14, sansWidth);
  assert.ok(tight && tight.extra === null, "a tile one line high keeps the name and drops the figures");
  assert.equal(tileText("2026", ["369 / 407"], 4, 4, sansWidth), null, "no room for the name: nothing");
  // Two extra lines, and room for one: the first stays, the last goes.
  const one = tileText("ab", ["10 / 12", "3 changed"], 120, 40, sansWidth);
  assert.ok(one.extra && one.extra.lines.length >= 1 && one.extra.lines[0] === "10 / 12");
  const none = tileText("ab", [], 120, 40, sansWidth);
  assert.equal(none.extra, null, "nothing extra asked for, nothing drawn");
});

// The real picture, laid out at the panel's size: a check on scale rather than on hand-made boxes.
// The default view of paulgraham.com through the server's engine (the harness's fixture).
const { memoryEngine } = await import("../../functions/src/facets.ts");
const { DEFAULT_PATH, layoutTree, tileName } = await import("../src/facetView.ts");
const fixture = JSON.parse(readFileSync(new URL("../src/example/paulgraham-rows.json", import.meta.url), "utf8"));
t("on paulgraham.com's default view, every label drawn is whole and inside its tile", () => {
  const answer = memoryEngine(fixture.rows).query([...DEFAULT_PATH], "files", []);
  const { leaves, notShown } = layoutTree(answer.root, { x: 0, y: 0, w: 1200, h: 320 });
  assert.equal(leaves.length + notShown, 523);
  let drawn = 0;
  for (const p of leaves) {
    const name = tileName(answer, p.chain);
    const fit = fitText(name, p.w, p.h, sansWidth);
    if (!fit) continue;
    drawn++;
    assert.equal(fit.lines.join("").replace(/ /g, ""), name.replace(/ /g, ""));
    inside(fit, p.w, p.h, sansWidth);
  }
  // 523 tiles share 1200 × 320; ~500 single pages at about 26 px a side, where only a short name fits at 9 px.
  // The count when this was written is in the message; the bounds hold it near that, not at it.
  assert.ok(drawn >= 3 && drawn < leaves.length, `${drawn} of ${leaves.length} labelled`);
  console.log(`     ${drawn} of ${leaves.length} drawn tiles labelled at 1200 × 320 (${notShown} too small to draw)`);
});

t("a name breaks at its own joints when that costs little size, and anywhere when it would cost much", () => {
  assert.deepEqual(wrapAtJoints("210 more", 60, 20, sansWidth), ["210", "more"]);
  assert.deepEqual(wrapAtJoints("worked.html", 50, 12, sansWidth), ["worked", ".html"]);
  assert.equal(wrapAtJoints("worked.html", 20, 12, sansWidth), null, "a piece wider than the line cannot be placed at a joint");
  const more = fitText("210 more", 110, 300, sansWidth);
  assert.deepEqual(more.lines, ["210", "more"], "never \"210 mo / re\" where the words fit whole");
  const name = fitText("worked.html", 70, 60, sansWidth);
  assert.equal(name.lines.join(""), "worked.html");
  assert.deepEqual(name.lines, ["worked", ".html"]);
  // Positive control: where the joints would cost most of the size, the width-driven wrap still wins.
  const tight = fitText("superlinear.html", 30, 60, sansWidth);
  assert.ok(tight && tight.lines.length >= 3 && tight.lines.join("") === "superlinear.html", "a long name on a narrow tile breaks where it must");
  assert.notDeepEqual(tight.lines, ["superlinear", ".html"]);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
