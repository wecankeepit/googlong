import { shouldDeriveFor } from "./derived.ts";

export interface PickItem {
  /** Runnable as-is. Everything here has passed the server's gate before it was sent. */
  text: string;
  /** What this one would find, and what the others would not. */
  why: string;
  /** True for the row the code inserted. Exactly one row in exactly one column. */
  verbatim: boolean;
}

export interface Picker {
  /** The words typed, byte-for-byte. */
  input: string;
  /** Ways to run it as a keyword query. */
  left: PickItem[];
  /** Ways to run it as a brief for the panel. */
  right: PickItem[];
  /** The selected text in each column. One per column, never none while the column has rows. */
  leftPick: string | null;
  rightPick: string | null;
  /**
   * The "other" row of each column: a text box prefilled with the words typed, for line edits.
   * Kept when the reader moves to another row, so going back finds their edit.
   */
  leftOther: string;
  rightOther: string;
  /** Which row kind is selected: a listed row, the "other" box, or (panel only) "skip panel search". */
  leftOn: "pick" | "other";
  rightOn: "pick" | "other" | "skip";
}

/**
 * Which column the typed words belong in.
 *
 * `shouldDeriveFor` already draws this line — it is the classifier that decides whether an input is
 * prose the keyword engines cannot use. Reusing it means one classifier rather than two that agree
 * today and drift apart later.
 */
export function verbatimSide(input: string): "left" | "right" {
  return shouldDeriveFor(input) ? "right" : "left";
}

const VERBATIM_WHY = "finds what these words find, unchanged";

/**
 * Build the popup: rows, the inserted verbatim, and the two pre-selections.
 *
 * **Pre-selected: the verbatim in its own column, the top-ranked item in the other.** Enter with no
 * interaction therefore runs the words as typed against the index they suit, and asks the panel the
 * best-ranked version of the other question. A reader who wants exactly what they typed presses one
 * key; the menu costs them a glance, not a decision.
 */
export function buildPicker(input: string, queries: PickItem[], briefs: PickItem[]): Picker {
  const side = verbatimSide(input);
  const verbatim: PickItem = { text: input, why: VERBATIM_WHY, verbatim: true };
  const strip = (items: PickItem[]) => items.filter((i) => i.text !== input).map((i) => ({ ...i, verbatim: false }));
  const left = side === "left" ? [verbatim, ...strip(queries)] : strip(queries);
  // Last, not first, when the input is query-shaped: it is the fallback rather than the offer, and a
  // row above the generated briefs would read as the recommendation.
  const right = side === "right" ? [verbatim, ...strip(briefs)] : [...strip(briefs), verbatim];
  return {
    input,
    left,
    right,
    leftPick: (side === "left" ? verbatim : left[0])?.text ?? null,
    // `right[0]` is the top generated brief when there is one, and the verbatim when there is not —
    // so a generation that produced nothing still leaves the panel a legal question rather than
    // falling through to whatever the server would have guessed.
    rightPick: (side === "right" ? verbatim : right[0])?.text ?? null,
    leftOther: input,
    rightOther: input,
    leftOn: "pick",
    rightOn: "pick",
  };
}

/**
 * Choose in one column without touching the other.
 *
 * Radio semantics, and the reason they are radio: a column with nothing selected would be a column
 * whose search silently does not happen, and the reader would read that as a failure rather than as
 * their own click. There is no way to reach an unselected column from here.
 */
export function pickIn(p: Picker, side: "left" | "right", text: string): Picker {
  const column = side === "left" ? p.left : p.right;
  if (!column.some((i) => i.text === text)) return p;
  return side === "left" ? { ...p, leftPick: text, leftOn: "pick" } : { ...p, rightPick: text, rightOn: "pick" };
}

/**
 * Select a column's "other" row, and set its text when given. Focusing the box or typing in it
 * selects it: an edit the reader made is never left unselected while another row is searched.
 */
export function otherIn(p: Picker, side: "left" | "right", text?: string): Picker {
  return side === "left"
    ? { ...p, leftOn: "other", ...(text !== undefined ? { leftOther: text } : {}) }
    : { ...p, rightOn: "other", ...(text !== undefined ? { rightOther: text } : {}) };
}

/** "skip panel search": nothing is asked; the right panel offers "add panel search" after the results. */
export const skipPanel = (p: Picker): Picker => ({ ...p, rightOn: "skip" });

/**
 * Why the search button cannot run what is selected, or null when it can. An "other" box selected
 * and blank is the only case: it is said, and nothing else is searched in its place.
 */
export function blankOther(p: Picker): string | null {
  if (p.leftOn === "other" && !/\S/u.test(p.leftOther)) return "the index's other box is empty";
  if (p.rightOn === "other" && !/\S/u.test(p.rightOther)) return "the panel's other box is empty";
  return null;
}

export interface Chosen {
  /** The keyword query to run. */
  query: string;
  /** The words typed, when `query` is not them. Null when the reader kept their own words. */
  typed: string | null;
  /** The brief for the panel: the row picked, or the "other" text byte-verbatim. Null when the panel is skipped. */
  brief: string | null;
  /** "skip" when the reader chose "skip panel search": nothing is asked with the search. */
  panel: "ask" | "skip";
  /** Which kind of row each side came from, for the trace. */
  from: { left: "pick" | "other"; right: "pick" | "other" | "skip" };
}

/**
 * What the two picks mean to the rest of the app.
 *
 * **An empty left column runs the input, and that is not a hole in the guarantee.** A10 is about
 * what is *displayed*; when the generation produced nothing runnable there is no menu to show and
 * searching the typed words is what the app has always done — `derivedQueryFrom` returning null is
 * the same fallback. Refusing to search because a menu was empty would spend the reader's input on
 * a model's bad minute.
 */
export function chosenFrom(p: Picker): Chosen {
  // The "other" text is a query like any picked row: it takes the same path from here on, with
  // nothing special-cased, and `typed` keeps the words typed whenever the query is not them.
  const query = p.leftOn === "other" ? p.leftOther : p.leftPick ?? p.input;
  return {
    query,
    typed: query === p.input ? null : p.input,
    brief: p.rightOn === "skip" ? null : p.rightOn === "other" ? p.rightOther : p.rightPick,
    panel: p.rightOn === "skip" ? "skip" : "ask",
    from: { left: p.leftOn, right: p.rightOn },
  };
}

/**
 * The panel box's choice, as the panel decision reads it: skip, the "other" text byte-verbatim, or
 * the row picked (the typed words when the column offered nothing else).
 */
export function panelPickOf(p: Picker): { kind: "skip" } | { kind: "pick" | "other"; text: string } {
  if (p.rightOn === "skip") return { kind: "skip" };
  if (p.rightOn === "other") return { kind: "other", text: p.rightOther };
  return { kind: "pick", text: p.rightPick ?? p.input };
}
