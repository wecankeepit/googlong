/**
 * The markdown subset the right panel renders, as plain tokens (`Markdown.tsx` turns them into React
 * elements). Kept apart from the component so the safety properties are tested without a renderer:
 * no token ever carries HTML, and a link token exists only for an http(s) address.
 */
export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "link"; href: string; v: string }
  | { t: "strong"; v: string }
  | { t: "em"; v: string };

export type Block =
  | { t: "p"; lines: Inline[][] }
  | { t: "h"; level: number; v: Inline[] }
  | { t: "list"; ordered: boolean; items: Inline[][] }
  | { t: "code"; v: string };

const isHttp = (u: string) => /^https?:\/\//i.test(u);
const LIST = /^\s*([-*+]|\d+[.)])\s+/;

export function inlineTokens(s: string): Inline[] {
  const out: Inline[] = [];
  const re = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s)<>\]]+)|\*\*([^*]+)\*\*|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_/g;
  let last = 0;
  for (const m of s.matchAll(re)) {
    if (m.index! > last) out.push({ t: "text", v: s.slice(last, m.index) });
    if (m[1] !== undefined) out.push({ t: "code", v: m[1] });
    else if (m[2] !== undefined) out.push(isHttp(m[3]) ? { t: "link", href: m[3], v: m[2] } : { t: "text", v: m[0] });
    else if (m[4] !== undefined) out.push({ t: "link", href: m[4], v: m[4] });
    else if (m[5] !== undefined) out.push({ t: "strong", v: m[5] });
    else if (m[6] !== undefined) out.push({ t: "em", v: m[6] });
    else if (m[7] !== undefined) out.push({ t: "em", v: m[7] });
    last = m.index! + m[0].length;
  }
  if (last < s.length) out.push({ t: "text", v: s.slice(last) });
  // Adjacent text runs become one, so a refused link reads as the characters it was written in.
  return out.reduce<Inline[]>((acc, x) => {
    const prev = acc[acc.length - 1];
    if (x.t === "text" && prev?.t === "text") acc[acc.length - 1] = { t: "text", v: prev.v + x.v };
    else acc.push(x);
    return acc;
  }, []);
}

export function blockTokens(src: string): Block[] {
  const out: Block[] = [];
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    if (/^\s*```/.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) body.push(lines[i++]);
      i++;
      out.push({ t: "code", v: body.join("\n") });
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      out.push({ t: "h", level: h[1].length, v: inlineTokens(h[2]) });
      i++;
      continue;
    }
    if (LIST.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: Inline[][] = [];
      while (i < lines.length && LIST.test(lines[i])) items.push(inlineTokens(lines[i++].replace(LIST, "")));
      out.push({ t: "list", ordered, items });
      continue;
    }
    const para: Inline[][] = [];
    while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !/^#{1,6}\s/.test(lines[i]) && !LIST.test(lines[i])) {
      para.push(inlineTokens(lines[i++]));
    }
    out.push({ t: "p", lines: para });
  }
  return out;
}
