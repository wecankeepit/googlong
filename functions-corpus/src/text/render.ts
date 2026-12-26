/**
 * A text page as blocks, written out as minimal HTML or as Markdown (PLAN, "Agent pages", "Revised
 * after reading the field", point 2: HTML first, Markdown as the twin). No script, no style sheet,
 * and every link a full address: a fetch tool may refuse an address it has not seen and cannot
 * resolve a relative one.
 */
export type Inline = string | { href: string; text: string };
export type Block = { h: 1 | 2; t: string } | { p: Inline[] } | { ul: Inline[][] } | { pre: string[] };

export interface Page {
  title: string;
  blocks: Block[];
  /** This page's own full address, without `fmt`. */
  self: string;
  /** Keep search engines from listing the page (the domain's switch decides). */
  noindex: boolean;
}

export type Format = "html" | "md";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** An address in a format: the Markdown twin is the same address with `fmt=md`. */
export function inFormat(href: string, fmt: Format): string {
  if (fmt !== "md") return href;
  return `${href}${href.includes("?") ? "&" : "?"}fmt=md`;
}

const htmlInline = (xs: Inline[]) => xs.map((x) => (typeof x === "string" ? esc(x) : `<a href="${esc(x.href)}">${esc(x.text)}</a>`)).join("");
const mdInline = (xs: Inline[]) => xs.map((x) => (typeof x === "string" ? x : `[${x.text.replace(/[[\]]/g, " ")}](${x.href.replace(/\)/g, "%29").replace(/\s/g, "%20")})`)).join("");

export function toHtml(p: Page): string {
  const out: string[] = [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<title>${esc(p.title)}</title>`,
    `<link rel="alternate" type="text/markdown" href="${esc(inFormat(p.self, "md"))}">`,
    ...(p.noindex ? ['<meta name="robots" content="noindex">'] : []),
    "</head>",
    "<body>",
  ];
  for (const b of p.blocks) {
    if ("h" in b) out.push(`<h${b.h}>${esc(b.t)}</h${b.h}>`);
    else if ("p" in b) out.push(`<p>${htmlInline(b.p)}</p>`);
    else if ("ul" in b) out.push("<ul>", ...b.ul.map((li) => `<li>${htmlInline(li)}</li>`), "</ul>");
    else out.push(`<pre>${b.pre.map(esc).join("\n")}</pre>`);
  }
  out.push("</body>", "</html>", "");
  return out.join("\n");
}

/** Markdown: the numbered lines sit in a tilde fence, which no numbered line can close (each starts with its number). */
export function toMarkdown(p: Page): string {
  const out: string[] = [];
  for (const b of p.blocks) {
    if ("h" in b) out.push(`${"#".repeat(b.h)} ${b.t}`, "");
    else if ("p" in b) out.push(mdInline(b.p), "");
    else if ("ul" in b) out.push(...b.ul.map((li) => `- ${mdInline(li)}`), "");
    else out.push("~~~~", ...b.pre, "~~~~", "");
  }
  return out.join("\n");
}

/** Every address a page prints, in order. */
export function linksOf(p: Page): string[] {
  const out: string[] = [];
  const take = (xs: Inline[]) => {
    for (const x of xs) if (typeof x !== "string") out.push(x.href);
  };
  for (const b of p.blocks) {
    if ("p" in b) take(b.p);
    else if ("ul" in b) b.ul.forEach(take);
  }
  return out;
}
