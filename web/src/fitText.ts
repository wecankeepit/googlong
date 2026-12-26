/**
 * Fitting a tile's label to its tile, the way the wwwtopdf prototype does (its
 * `render/fitText.ts` and `ui/TreemapView.tsx`): the whole name, wrapped and scaled so it fills the
 * tile, between a legibility floor and a ceiling. Pure, so `web/test/fitText.test.mjs` can hold it
 * to its promises without a browser:
 *
 * - a label is the full name or nothing: no "…", and no trailing characters dropped;
 * - every line fits the tile's width and all of them its height, at the size chosen;
 * - the size is the largest that fits, at half-pixel steps, and never under the floor.
 *
 * Widths come from a width model — the width of one character as a fraction of the font size — so
 * nothing here needs a DOM or a canvas. The component gives it one measured from the page's own
 * font where it can, and `sansWidth` otherwise.
 *
 * Three things differ from wwwtopdf, on purpose (the third is at `fitText`). When the name cannot fit at the floor, wwwtopdf draws
 * it at the floor and drops the lines that overflow; here nothing is drawn, because a cut name reads
 * as a different name, and the tile's accessible name, tooltip and the detail line still carry it
 * whole. And the ceiling is 96 px rather than 240: the map panel is at most 240 px high, and a
 * single tile's name at 200 px reads as a banner rather than as a label of the picture.
 */

/** The width of one character as a fraction of the font size. */
export type WidthModel = (ch: string) => number;

export interface FitOptions {
  minFont?: number;
  maxFont?: number;
  /** Line height as a multiple of the font size; wwwtopdf packs lines at 1.0. */
  lineHeight?: number;
}

export interface Fit {
  lines: string[];
  fontSize: number;
  lineHeight: number;
  /** Where the first line's top sits, inside the tile. */
  padX: number;
  padY: number;
}

export const MIN_FONT = 9;
export const MAX_FONT = 96;
const LINE_HEIGHT = 1.0;
// wwwtopdf's padding: a floor, then a share of the chosen font, capped, so a big label gets a
// little more room around it than a small one.
const PAD_FLOOR_X = 3;
const PAD_FLOOR_Y = 2;
const PAD_FONT_RATIO = 0.16;
const PAD_CAP = 18;

const NARROW = new Set([..."iljtfr.,;:'!|/()[]-1 I"]);
const WIDE = new Set([..."mwMW@%"]);

/**
 * A rough width model for a semibold system sans, used when the page's font cannot be measured
 * (and by the tests). It errs wide, so a label it fits does not spill out of its tile.
 */
export const sansWidth: WidthModel = (ch) => {
  if (NARROW.has(ch)) return 0.34;
  if (WIDE.has(ch)) return 0.92;
  if (ch >= "A" && ch <= "Z") return 0.7;
  if (ch >= "0" && ch <= "9") return 0.6;
  return 0.6;
};

/** The width of `text` at `fontSize` under `model`. */
export function textWidth(text: string, fontSize: number, model: WidthModel): number {
  let w = 0;
  for (const ch of text) w += model(ch);
  return w * fontSize;
}

/**
 * wwwtopdf's wrap: greedy and width-driven, so a line breaks wherever it is full, inside a word or a
 * file name such as `worked.html` too. Two kindnesses on top, as there: when the break lands inside
 * a word and a space sits one character earlier, the break moves to the space; and a continuation
 * line drops the spaces a break left at its start. Returns null when not even one character fits.
 */
export function wrapToWidth(text: string, width: number, fontSize: number, model: WidthModel): string[] | null {
  const chars = [...text];
  const len = chars.length;
  const lines: string[] = [];
  let i = 0;
  while (i < len) {
    if (lines.length > 0) {
      while (i < len && chars[i] === " ") i++;
      if (i >= len) break;
    }
    let j = i;
    let w = 0;
    while (j < len) {
      const cw = model(chars[j]) * fontSize;
      if (w + cw > width) break;
      w += cw;
      j++;
    }
    if (j === i) return null;
    if (j < len && j > i + 1 && chars[j - 1] !== " " && chars[j] !== " " && chars[j - 2] === " ") j--;
    lines.push(chars.slice(i, j).join(""));
    i = j;
  }
  return lines;
}

/**
 * The same text wrapped only at its own joints: after a space, before a dot (so `.html` moves down
 * whole), and after `-`, `_` or `/`. Greedy, as above. Null when a piece between two joints is wider
 * than the line, which is when only the width-driven wrap can place the name.
 */
export function wrapAtJoints(text: string, width: number, fontSize: number, model: WidthModel): string[] | null {
  // Pieces end after a run of spaces, hyphens, underscores or slashes, and a new one starts at a dot.
  const pieces: string[] = [];
  let cur = "";
  const chars = [...text];
  chars.forEach((ch, i) => {
    if (ch === "." && cur) {
      pieces.push(cur);
      cur = "";
    }
    cur += ch;
    const sep = ch === " " || ch === "-" || ch === "_" || ch === "/";
    const next = chars[i + 1];
    const nextSep = next === " " || next === "-" || next === "_" || next === "/";
    if (sep && !nextSep) {
      pieces.push(cur);
      cur = "";
    }
  });
  if (cur) pieces.push(cur);
  const lines: string[] = [];
  let line = "";
  for (const piece of pieces) {
    const tried = line + piece;
    if (textWidth(tried.trimEnd(), fontSize, model) <= width) {
      line = tried;
      continue;
    }
    if (line.trim()) lines.push(line.trim());
    if (textWidth(piece.trimEnd(), fontSize, model) > width) return null;
    line = piece;
  }
  if (line.trim()) lines.push(line.trim());
  return lines.length ? lines : null;
}

type Wrap = (text: string, width: number, fontSize: number, model: WidthModel) => string[] | null;

/**
 * How much smaller a name may be drawn so that it breaks at its own joints rather than wherever a
 * line happens to fill: "210 more" over "210 mo / re", "worked / .html" over "worke / d.html". Past
 * this the width-driven wrap wins, since on a small tile size is what makes a name readable at all.
 */
const JOINT_SHARE = 0.75;
/** A phrase gives up more: a break inside one of its words misreads worse than one inside a file name. */
const PHRASE_SHARE = 0.5;

/** The largest font, at half-pixel steps, at which the text wraps inside the box; null below `min`. */
function largest(text: string, w: number, h: number, model: WidthModel, min: number, max: number, lhr: number, wrap: Wrap = wrapToWidth): { fontSize: number; lines: string[] } | null {
  if (w <= 0 || h <= 0) return null;
  const fits = (f: number) => {
    const lines = wrap(text, w, f, model);
    return lines && lines.length * f * lhr <= h ? lines : null;
  };
  // No font above the height of a single line can fit, whatever the width.
  const upper = Math.floor(Math.min(max, h / lhr) * 2) / 2;
  if (upper < min) return null;
  const atMin = fits(min);
  if (!atMin) return null;
  let best = { fontSize: min, lines: atMin };
  let lo = min;
  let hi = upper;
  while (hi - lo > 0.25) {
    const mid = Math.round(((lo + hi) / 2) * 2) / 2;
    if (mid <= lo) break;
    const lines = fits(mid);
    if (lines) {
      best = { fontSize: mid, lines };
      lo = mid;
    } else {
      hi = mid - 0.5;
    }
  }
  // The search narrows to one candidate it never tried when the two ends meet on it.
  if (lo < hi) {
    const lines = fits(hi);
    if (lines) best = { fontSize: hi, lines };
  }
  return best;
}

const padFor = (font: number) => ({
  padX: Math.min(PAD_CAP, Math.max(PAD_FLOOR_X, font * PAD_FONT_RATIO)),
  padY: Math.min(PAD_CAP, Math.max(PAD_FLOOR_Y, font * PAD_FONT_RATIO * 0.65)),
});

/**
 * The whole text, wrapped and scaled to fill a `w` × `h` box, or null when it cannot fit at the
 * floor. wwwtopdf's two passes: a probe with the floor's padding finds a size, then a refit with
 * the padding that size calls for; the probe stands when the refit no longer fits.
 */
export function fitText(text: string, w: number, h: number, model: WidthModel, opts: FitOptions = {}): Fit | null {
  if (!text) return null;
  const anywhere = fitWith(text, w, h, model, opts, wrapToWidth);
  if (!anywhere) return null;
  // A third difference from wwwtopdf, added after seeing the first render ("21 / 0 / mo / re"): the
  // name breaks at its own joints when that costs it no more than a quarter of its size (half, for a
  // phrase with spaces in it).
  const jointed = fitWith(text, w, h, model, opts, wrapAtJoints);
  const share = text.trim().includes(" ") ? PHRASE_SHARE : JOINT_SHARE;
  return jointed && jointed.fontSize >= anywhere.fontSize * share ? jointed : anywhere;
}

function fitWith(text: string, w: number, h: number, model: WidthModel, opts: FitOptions, wrap: Wrap): Fit | null {
  const min = opts.minFont ?? MIN_FONT;
  const max = opts.maxFont ?? MAX_FONT;
  const lhr = opts.lineHeight ?? LINE_HEIGHT;
  const floor = { padX: PAD_FLOOR_X, padY: PAD_FLOOR_Y };
  const probe = largest(text, w - 2 * floor.padX, h - 2 * floor.padY, model, min, max, lhr, wrap);
  if (!probe) return null;
  const pad = padFor(probe.fontSize);
  const refit = largest(text, w - 2 * pad.padX, h - 2 * pad.padY, model, min, max, lhr, wrap);
  // Drawn with the padding it was fitted with. wwwtopdf recomputes the padding from the refit's
  // size when it draws, which can differ from the padding the lines were wrapped for.
  if (refit) return { ...refit, lineHeight: refit.fontSize * lhr, ...pad };
  return { ...probe, lineHeight: probe.fontSize * lhr, ...floor };
}

export interface TileText {
  name: Fit;
  /** The smaller block under the name — the figures, and what changed — or null when it has no room. */
  extra: { lines: string[]; fontSize: number; lineHeight: number; y: number } | null;
}

/** The figures' size against the name's: a fraction of it, between the floor and 16 px. */
const extraFont = (nameFont: number, min: number) => Math.max(min, Math.min(16, Math.round(nameFont * 0.4 * 2) / 2));
const EXTRA_LH = 1.2;

/**
 * A tile's text: its name fitted as above, and under it, where there is room, the short lines
 * `extra` gives (each kept on one line, never wrapped: a figure split across lines misreads). The
 * name always wins: the extra lines go first, the last of them first, and with none left the name
 * is fitted to the whole tile. Null when the name itself cannot fit at the floor.
 */
export function tileText(name: string, extra: readonly string[], w: number, h: number, model: WidthModel, opts: FitOptions = {}): TileText | null {
  const whole = fitText(name, w, h, model, opts);
  if (!whole) return null;
  const min = opts.minFont ?? MIN_FONT;
  for (let k = extra.length; k > 0; k--) {
    const lines = extra.slice(0, k);
    const f = extraFont(whole.fontSize, min);
    const lh = f * EXTRA_LH;
    const reserve = lines.length * lh;
    const nameFit = fitText(name, w, h - reserve, model, opts);
    if (!nameFit) continue;
    const top = nameFit.padY + nameFit.lines.length * nameFit.lineHeight;
    const wideEnough = lines.every((l) => textWidth(l, f, model) <= w - 2 * nameFit.padX);
    if (!wideEnough || top + reserve > h - PAD_FLOOR_Y) continue;
    return { name: nameFit, extra: { lines, fontSize: f, lineHeight: lh, y: top } };
  }
  return { name: whole, extra: null };
}
