/**
 * Whether a record's body is the one the archive's index names (PLAN, "Plan for reading the copies
 * found, free", 2026-12-27): the index gives the SHA-1 of the payload, in base32. A copy cut off on
 * its way, or another record than the one asked for, has another. It says nothing of a file the crawler
 * itself cut off, whose digest is of the cut file: `WARC-Truncated` says that (extract.ts).
 */
import { createHash } from "node:crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(b: Uint8Array): string {
  let out = "";
  let v = 0;
  let bits = 0;
  for (const x of b) {
    v = (v << 8) | x;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(v >>> (bits - 5)) & 31];
      bits -= 5;
    }
    v &= (1 << bits) - 1;
  }
  return bits ? out + ALPHABET[(v << (5 - bits)) & 31] : out;
}

/**
 * True when `body` has the digest. `parseWarc` leaves the record's closing blank line (CR LF CR LF) on
 * the body, which no digest covers: of 126 real records none matched with it, and all without it.
 */
export function hasDigest(body: Buffer, digest: string): boolean {
  const want = digest.replace(/^sha1:/i, "").toUpperCase();
  const of = (b: Buffer) => base32(createHash("sha1").update(b).digest());
  if (body.length >= 4 && body.subarray(-4).equals(Buffer.from("\r\n\r\n")) && of(body.subarray(0, -4)) === want) return true;
  return of(body) === want;
}
