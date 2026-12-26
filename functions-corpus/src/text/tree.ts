/**
 * A version's tree by address (PLAN, "Agent pages", "The tree by directory"): every address the
 * listing names and every address the version holds, as directories with counts, so a reader that
 * cannot search can choose a branch by what is in it, and can see what the site has that this
 * corpus does not.
 *
 * **What a directory is.** An address is its host and its path's segments (empty segments dropped;
 * a query stays with the last segment). A prefix of segments is a directory when at least two
 * addresses sit at or under it and at least one sits under it: `media/123/download` alone does not
 * make `media/123` a directory, it is a file of `media`. An address is listed in the nearest
 * directory at or above it (a directory's own address is its first file). A prefix that would hold
 * nothing but one sub-directory is not a directory either: its parent lists that sub-directory by
 * its longer name (`b/c`), so no page is a hop with one way on.
 *
 * **Built in one pass over the addresses in tree order** (`sortKeyOf`: segments joined by U+0000, so
 * a directory's own address comes straight before everything under it). Memory is the open
 * directories and their own files, never the listing. Files and sub-directory lists are written as
 * directories close; the directories themselves are few and are written sorted at the end, so one is
 * found by its key in one read.
 *
 * This module is the tree's shape and its reading, which the public pages import; the builder that
 * writes one is treeWrite.ts, which they do not. Pure of DuckDB and Firebase.
 */
import { gunzipSync } from "node:zlib";
import type { Reader } from "../vendor/corpusLayout.js";
import { splitIdentity } from "../vendor/pageIdentity.js";

export const TREE_FORMAT = 1;
export const NODE_CHUNK = 1_000;
export const KID_CHUNK = 2_000;
export const LEAF_CHUNK = 1_000;
/** A directory with more sub-directories than a page shows keeps its largest by name, so the page can say where the bulk is. */
export const TOP_KIDS = 10;
export const TOP_OVER = 100;

const SEP = "\u0000";

/** One address as the tree takes it. */
export interface TreeEntry {
  /** Its identity (`pageIdentity`): host and path, without scheme and `www.`. */
  key: string;
  url: string;
  /** Whether the listing names it. */
  listed: boolean;
  /** Its content class (`contentClass`). */
  cls: string;
  /** The newest month an archive captured it; null when no archive lists it. */
  month: string | null;
  /** The Wayback capture a listing names for it (14 digits), when it does. */
  wb?: string;
  /** The document this version holds for it. */
  doc?: { id: string; words: number; captured: string; title: string };
}

/** An address's place: its host, then its path's segments. */
export function segsOf(key: string): string[] {
  const { host, path } = splitIdentity(key);
  const q = path.indexOf("?");
  const segs = (q < 0 ? path : path.slice(0, q)).split("/").filter(Boolean);
  if (q >= 0) {
    if (segs.length) segs[segs.length - 1] += path.slice(q);
    else segs.push(path.slice(q));
  }
  return [host, ...segs];
}
export const sortKeyOf = (segs: readonly string[]) => segs.join(SEP);
/** Tree order: the keys' UTF-8 bytes, which is also how a database sorts them (treeFeed.ts). */
export const cmpKey = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
export const segsOfNode = (k: string) => (k === "" ? [] : k.split(SEP));

/** A directory. */
export interface TreeNode {
  /** Its key: its segments joined by U+0000; "" is the root, above the hosts. */
  k: string;
  /** Addresses at or under it; of them listed, and cloned (a document here); words cloned. */
  n: number;
  l: number;
  c: number;
  w: number;
  /** Addresses by content class. */
  cls: Record<string, number>;
  /** The earliest and the newest archive month among them. */
  m0: string | null;
  m1: string | null;
  /** Its sub-directories: how many, and the rank of the first in the kids file. */
  d: number;
  kr: number;
  /** The addresses listed in it: how many, and the rank of the first in the leaves file. */
  f: number;
  fr: number;
  /** How many segments above it its parent directory is, when not one (the prefixes between are not directories). */
  up?: number;
  /** Its largest sub-directories, when it has more than a page of them. */
  top?: [name: string, n: number, c: number][];
}
/** A sub-directory in its parent's list: its name under the parent (segments joined by `/`: more than one where the prefixes between are not directories), its addresses, and how many are cloned. */
export type TreeKid = [name: string, n: number, c: number];
/** An address in a directory's list. */
export type TreeLeaf = [url: string, listed: 0 | 1, cls: string, month: string | null, wb: string | null, docId: string | null, words: number | null, captured: string | null, title: string | null];

export interface TreeIndex {
  tree: typeof TREE_FORMAT;
  domain: string;
  version: number;
  builtAt: string;
  /** The listing whose addresses are in it; null when the version's own addresses are all it has. */
  listing: { runId: string; listedAt: string | null; rows: number } | null;
  /** Where its chunks are. */
  dir: string;
  nodes: number;
  kids: number;
  leaves: number;
  nodeChunk: number;
  kidChunk: number;
  leafChunk: number;
  /** The first key of each chunk of directories. */
  nodeFirst: string[];
  root: TreeNode;
}

export const treeIndexPath = (domain: string, version: number) => `corpora/${domain}/tree/v${version}.json`;
export const chunkName = (dir: string, kind: string, i: number) => `${dir}/${kind}/${String(i).padStart(6, "0")}.jsonl.gz`;
// ---------- reading ----------

export async function readTreeIndex(r: Reader, domain: string, version: number): Promise<TreeIndex | null> {
  const b = await r.read(treeIndexPath(domain, version));
  if (!b) return null;
  const x = JSON.parse(b.toString("utf8")) as TreeIndex;
  return x.tree === TREE_FORMAT ? x : null;
}

/** A chunk's rows, kept while the reader keeps the chunk's bytes (a reader that reads afresh keeps nothing here). */
const parsed = new WeakMap<Buffer, unknown[]>();
async function rowsOf<T>(r: Reader, path: string): Promise<T[]> {
  const b = await r.read(path);
  if (!b) throw new Error(`tree chunk ${path} is missing`);
  let rows = parsed.get(b);
  if (!rows) parsed.set(b, (rows = gunzipSync(b).toString("utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown)));
  return rows as T[];
}

/** The directory with this key; null when the tree has none. */
export async function readNode(r: Reader, ix: TreeIndex, key: string): Promise<TreeNode | null> {
  if (key === "") return ix.root;
  if (!ix.nodeFirst.length) return null;
  // The last chunk whose first key is at or before this one, in tree order.
  let i = 0;
  for (let lo = 0, hi = ix.nodeFirst.length - 1; lo <= hi; ) {
    const mid = (lo + hi) >> 1;
    if (cmpKey(ix.nodeFirst[mid], key) <= 0) {
      i = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return (await rowsOf<TreeNode>(r, chunkName(ix.dir, "nodes", i))).find((x) => x.k === key) ?? null;
}

/**
 * The directory an address is listed in: the nearest at or above its place. At most `tries` prefixes
 * are looked up (a read each, often of one chunk); past them the answer is the root.
 */
export async function dirOfAddress(r: Reader, ix: TreeIndex, key: string, tries = 4): Promise<string[]> {
  const segs = segsOf(key);
  for (let i = segs.length; i > 0 && i > segs.length - tries; i--) {
    const at = segs.slice(0, i);
    if (await readNode(r, ix, sortKeyOf(at))) return at;
  }
  return [];
}

/** `count` rows from rank `from` of a ranked file. */
async function slice<T>(r: Reader, ix: TreeIndex, kind: "kids" | "leaves", from: number, count: number): Promise<T[]> {
  const size = kind === "kids" ? ix.kidChunk : ix.leafChunk;
  const out: T[] = [];
  for (let at = from; at < from + count; ) {
    const rows = await rowsOf<T>(r, chunkName(ix.dir, kind, Math.floor(at / size)));
    const off = at % size;
    const take = rows.slice(off, off + (from + count - at));
    if (!take.length) throw new Error(`the tree's ${kind} end before rank ${at}`);
    out.push(...take);
    at += take.length;
  }
  return out;
}
export const readKids = (r: Reader, ix: TreeIndex, node: TreeNode, from: number, count: number) => slice<TreeKid>(r, ix, "kids", node.kr + from, Math.max(0, Math.min(count, node.d - from)));
export const readLeaves = (r: Reader, ix: TreeIndex, node: TreeNode, from: number, count: number) => slice<TreeLeaf>(r, ix, "leaves", node.fr + from, Math.max(0, Math.min(count, node.f - from)));
