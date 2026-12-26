/**
 * What the Archive's refusal says, fit to be written down (the onebrowser manager, 2026-12-25: four
 * days of 429s without a `Retry-After`, and nobody had read the page that came with them).
 *
 * Such a page often names the address that asked, which here is the operator's home. So before a
 * character is kept, the tags go and every IP address, e-mail address, link and host name (a home
 * line's own name spells its address out) is masked; only then is it cut to length. The text goes to the
 * worker's own log on its machine and nowhere else: no job record, no upload, no event.
 */
export const SAID_CHARS = 200;
/** How much of a refusal's body is read, and for how long: the rest is not waited for. */
const READ_BYTES = 16 * 1024;
const READ_MS = 5_000;

/** Read from the plain text: enough for `SAID_CHARS` after masking, and small enough that no page can make the patterns slow. */
const PLAIN_CHARS = 2_000;
/** A page encoded in layers (`&amp;#46;`) is decoded until nothing changes, at most this often; what is still coded then is masked. */
const ROUNDS = 8;

/** Tags inside a word or a number: taken out without a gap, so an address split by one is whole again before it is looked for. */
const INLINE = /<\/?(?:a|abbr|b|bdi|bdo|code|em|font|i|kbd|mark|s|small|span|strong|sub|sup|tt|u|var|wbr)\b[^>]*>/gi;
const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", period: ".", colon: ":", commat: "@", sol: "/", hyphen: "-", dash: "-", lowbar: "_", percnt: "%", num: "#", semi: ";", ast: "*", lsqb: "[", rsqb: "]", shy: "" };
const char = (n: number) => (n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : " ");

/** One layer of markup and encoding off. */
const plainer = (t: string) =>
  t
    .replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
    .replace(/<(script|style)\b[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(INLINE, "")
    .replace(/<[a-z!?/][^>]*(?:>|$)/gi, " ")
    .replace(/&#x([0-9a-f]+);?/gi, (_, h: string) => char(parseInt(h, 16)))
    .replace(/&#(\d+);?/g, (_, d: string) => char(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n: string) => NAMED[n.toLowerCase()] ?? m)
    .replace(/%([2-7][0-9a-f])/gi, (_, h: string) => char(parseInt(h, 16)))
    // Characters that show nothing and could split an address, and the bytes between the letters of a UTF-16 page.
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\p{Co}]/gu, "")
    .replace(/[\0-\x08\x0e-\x1f\x7f-\x9f]/g, "")
    .normalize("NFKC")
    // The patterns below read the digits 0 to 9; another script's are not looked at, so they are not kept.
    .replace(/(?![0-9])\p{Nd}/gu, "?");

/** The numbers that name nobody and are worth reading: a date, a time of day, a known server's version. */
const KEEP = [
  /(?<![\w.:-])20\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])(?:T\d\d:\d\d(?::\d\d(?:\.\d{1,3})?)?Z?)?(?![\w-]|[.:]\d)/g,
  /(?<![\w.:-])(?:[01]?\d|2[0-3]):[0-5]\d:[0-5]\d(?![\w-]|\s?[.:]\s?[\da-f:])/gi,
  /(?<=(?<![\p{L}\p{N}])(?:nginx|openresty|apache|varnish|haproxy|envoy|litespeed)\/)\d{1,2}\.\d{1,2}\.\d{1,2}(?![\w-]|\s?\.\s?[\d*])/giu,
];
/** Kept numbers stand as private-use characters while the rest is masked (the page's own such characters were taken out). */
const aside = (m: string) => [...m].map((c) => String.fromCodePoint(0xe000 + c.codePointAt(0)!)).join("");
const back = (t: string) => t.replace(/[\ue000-\ue07f]/g, (c) => String.fromCodePoint(c.codePointAt(0)! - 0xe000));
const digits = (m: string) => m.replace(/\D/g, "").length;

/**
 * `raw` as plain text with everything that could name a machine or a person masked, at most
 * `SAID_CHARS`; null when nothing is left. `cut`: `raw` is only the start of the page.
 *
 * **In doubt, masked.** The first form looked for whole addresses; the googlong manager's review
 * (2026-12-25) got part of one through nine ways: three octets, which name a home's network; an
 * address glued to a word; one with dashes; one encoded twice. So any number that could be a piece of
 * an address goes, and the few kinds worth reading (`KEEP`) are named instead.
 */
export function maskedRefusal(raw: string, cut = false): string | null {
  let t = raw;
  for (let n = 0, was = ""; n < ROUNDS && t !== was; n++) {
    was = t;
    t = plainer(t);
  }
  if (plainer(t) !== t) t = t.replace(/\S*[&%<]\S*/g, "<coded>");
  // "203[.]0[.]113[.]97", as security pages write one.
  t = t.replace(/\s?[[({]\s?(?:\.|dot)\s?[\])}]\s?/gi, ".").replace(/\s+/g, " ").trim();
  if (t.length > PLAIN_CHARS) {
    t = t.slice(0, PLAIN_CHARS);
    cut = true;
  }
  // The end of a page read in part may be part of an address, which no pattern knows: the last word goes, and before it every word with a digit or without a letter.
  if (cut) t = t.replace(/\S+$/, "").replace(/(?:(?<!\S)(?:\S*\d\S*|[^\p{L}\s]+)\s)+$/u, "");
  for (const k of KEEP) t = t.replace(k, aside);
  t = t
    // Numbers first: a host's name after a spaced address would take its last octet and leave the others.
    // IPv4, whole or from two dots on (three octets, or "203.0.*"), with a range or a port; and "203.0/16".
    .replace(/\d+(?:\s?[.\u3002\u00b7]\s?(?:\d+|\*|x(?!\p{L}))){2,}(?:\s?[:/]\s?\d+)?/giu, "<ip>")
    .replace(/\d+\.\d+\/\d+/g, "<ip>")
    .replace(/(?<!\S)\S*:\/\/\S*/g, "<link>")
    .replace(/(?<!\S)\S+\s?@\s?\S+/g, "<email>")
    // IPv6: hexadecimal groups between colons, spaced or not.
    .replace(/(?<![0-9a-f])[0-9a-f]*(?:\s?:\s?[0-9a-f]*){2,}(?:%\w+|\/\d+)?/gi, "<ip> ")
    .replace(/(?<![\p{L}\p{N}_.-])(?:[\p{L}\p{N}_-]+\.)+\p{L}{2,}(?:[:/]\S*)?/gu, "<link>")
    // An address with dashes, alone or in a host's name: "cpe203-0-113-97", "2001-db8-85a3--7334".
    .replace(/(?<![\p{L}\p{N}_-])[\p{L}\p{N}]*(?:[-_]+[\p{L}\p{N}]*)+/gu, (m) => ((m.match(/[-_]/g)?.length ?? 0) >= 2 && digits(m) >= 3 ? "<ip>" : m))
    // An address as one number, decimal or hexadecimal. A Unix time looks the same and goes too.
    .replace(/(?<![\p{L}\p{N}])[\p{L}\p{N}]*?[0-9a-f]{8,}[\p{L}\p{N}]*/giu, (m) => (digits(m) ? "<ip>" : m))
    .replace(/\s+/g, " ")
    .trim();
  return back(t).slice(0, SAID_CHARS) || null;
}

/** The start of a refusal's body, masked. Never throws and never waits long: a body that breaks or stalls gives what came, or null. */
export async function readRefusal(res: Response): Promise<string | null> {
  const r = res.body?.getReader();
  if (!r) return null;
  const parts: Uint8Array[] = [];
  let n = 0;
  let whole = false;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((ok) => (timer = setTimeout(() => ok(null), READ_MS)));
  try {
    while (n < READ_BYTES) {
      const c = await Promise.race([r.read(), late]);
      if (c === null) break;
      if (c.done) {
        whole = true;
        break;
      }
      parts.push(c.value);
      n += c.value.byteLength;
    }
  } catch {
    // What came before the break is still worth a line.
  } finally {
    clearTimeout(timer);
    if (!whole) void r.cancel().catch(() => undefined);
  }
  return maskedRefusal(Buffer.concat(parts).toString("utf8"), !whole);
}
