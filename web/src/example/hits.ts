import { ESSAYS } from "./essays.ts";

export interface ExampleHit {
  title: string;
  url: string;
  words: number;
  minutes: number;
}

/** The named essays, each with the length its own page was measured at. One not measured is left out, never guessed. */
export function exampleHits(rows: readonly { h: string; p: string; w: number | null }[], wpm: number): ExampleHit[] {
  const at = new Map(rows.filter((r) => r.h === "paulgraham.com" && r.w).map((r) => [r.p, r.w as number]));
  return ESSAYS.flatMap(([page, title]) => {
    const words = at.get(`/${page}.html`);
    return words ? [{ title, url: `https://paulgraham.com/${page}.html`, words, minutes: words / wpm }] : [];
  });
}
