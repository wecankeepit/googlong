/**
 * The tree's builder (tree.ts is its shape and its reading): one pass over the addresses in tree
 * order, writing files and sub-directory lists as directories close and the directories themselves,
 * sorted, at the end. Apart from tree.ts so the public pages' module graph holds nothing that writes.
 */
import { gzipSync } from "node:zlib";
import type { Writer } from "../vendor/corpusLayout.js";
import { KID_CHUNK, LEAF_CHUNK, NODE_CHUNK, TOP_KIDS, TOP_OVER, TREE_FORMAT, chunkName, cmpKey, segsOf, segsOfNode, sortKeyOf, treeIndexPath, type TreeEntry, type TreeIndex, type TreeKid, type TreeLeaf, type TreeNode } from "./tree.js";

const pack = (rows: unknown[]) => gzipSync(Buffer.from(`${rows.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8"));

/** Rows written in order as chunks of a fixed size, so a row is found by its rank alone. */
class Ranked<T> {
  rows = 0;
  private buf: T[] = [];
  constructor(
    private w: Writer,
    private dir: string,
    private kind: string,
    private size: number,
  ) {}
  async push(xs: readonly T[]): Promise<void> {
    for (const x of xs) {
      this.buf.push(x);
      this.rows++;
      if (this.buf.length === this.size) await this.flush();
    }
  }
  async flush(): Promise<void> {
    if (!this.buf.length) return;
    await this.w.write(chunkName(this.dir, this.kind, Math.ceil(this.rows / this.size) - 1), pack(this.buf), "application/gzip");
    this.buf = [];
  }
}

interface Agg {
  n: number;
  l: number;
  c: number;
  w: number;
  cls: Record<string, number>;
  m0: string | null;
  m1: string | null;
}
const agg0 = (): Agg => ({ n: 0, l: 0, c: 0, w: 0, cls: {}, m0: null, m1: null });
function addEntry(a: Agg, e: TreeEntry): void {
  a.n++;
  if (e.listed) a.l++;
  if (e.doc) {
    a.c++;
    a.w += e.doc.words;
  }
  a.cls[e.cls] = (a.cls[e.cls] ?? 0) + 1;
  if (e.month) {
    if (!a.m0 || e.month < a.m0) a.m0 = e.month;
    if (!a.m1 || e.month > a.m1) a.m1 = e.month;
  }
}
function addAgg(a: Agg, b: Agg): void {
  a.n += b.n;
  a.l += b.l;
  a.c += b.c;
  a.w += b.w;
  for (const [k, v] of Object.entries(b.cls)) a.cls[k] = (a.cls[k] ?? 0) + v;
  if (b.m0 && (!a.m0 || b.m0 < a.m0)) a.m0 = b.m0;
  if (b.m1 && (!a.m1 || b.m1 > a.m1)) a.m1 = b.m1;
}
const leafOf = (e: TreeEntry): TreeLeaf => [e.url, e.listed ? 1 : 0, e.cls, e.month, e.wb ?? null, e.doc?.id ?? null, e.doc?.words ?? null, e.doc?.captured ?? null, e.doc?.title ?? null];

interface Frame {
  seg: string;
  key: string;
  /** Addresses at exactly this place. */
  own: TreeLeaf[];
  /** Addresses under it that no directory below took. */
  pend: TreeLeaf[];
  kids: TreeKid[];
  agg: Agg;
}

export interface TreeBuilder {
  /** The next address, in tree order (`sortKeyOf(segsOf(key))` ascending); one out of order throws. */
  add(e: TreeEntry): Promise<void>;
  /** Writes what is left and the index; returns it. */
  finish(o: { builtAt: string; listing: TreeIndex["listing"] }): Promise<TreeIndex>;
}

export function treeBuilder(w: Writer, domain: string, version: number, dir: string): TreeBuilder {
  const kids = new Ranked<TreeKid>(w, dir, "kids", KID_CHUNK);
  const leaves = new Ranked<TreeLeaf>(w, dir, "leaves", LEAF_CHUNK);
  const nodes: TreeNode[] = [];
  const byKey = new Map<string, TreeNode>();
  const stack: Frame[] = [{ seg: "", key: "", own: [], pend: [], kids: [], agg: agg0() }];
  let last: string | null = null;

  const emit = async (t: Frame, files: TreeLeaf[]): Promise<void> => {
    const node: TreeNode = { k: t.key, ...t.agg, d: t.kids.length, kr: kids.rows, f: files.length, fr: leaves.rows };
    if (t.kids.length > TOP_OVER) node.top = [...t.kids].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, TOP_KIDS);
    for (const [name] of t.kids) {
      const parts = name.split("/");
      if (parts.length > 1) byKey.get(sortKeyOf([...segsOfNode(t.key), ...parts]))!.up = parts.length;
    }
    await kids.push(t.kids);
    await leaves.push(files);
    nodes.push(node);
    byKey.set(node.k, node);
  };
  const close = async (): Promise<void> => {
    const t = stack.pop()!;
    const p = stack[stack.length - 1];
    addAgg(p.agg, t.agg);
    const below = t.agg.n - t.own.length;
    if (below >= 1 && t.agg.n >= 2) {
      const files = t.own.concat(t.pend);
      // Nothing here but one sub-directory: the parent lists that one, by its longer name.
      if (!files.length && t.kids.length === 1) p.kids.push([`${t.seg}/${t.kids[0][0]}`, t.kids[0][1], t.kids[0][2]]);
      else {
        await emit(t, files);
        p.kids.push([t.seg, t.agg.n, t.agg.c]);
      }
    } else {
      for (const x of t.own) p.pend.push(x);
      for (const x of t.pend) p.pend.push(x);
    }
  };

  return {
    async add(e) {
      const segs = segsOf(e.key);
      const sk = sortKeyOf(segs);
      if (last !== null && cmpKey(sk, last) < 0) throw new Error(`the tree's addresses are out of order at ${e.key}`);
      last = sk;
      let common = 0;
      while (common < segs.length && common + 1 < stack.length && stack[common + 1].seg === segs[common]) common++;
      while (stack.length - 1 > common) await close();
      for (let i = common; i < segs.length; i++) stack.push({ seg: segs[i], key: sortKeyOf(segs.slice(0, i + 1)), own: [], pend: [], kids: [], agg: agg0() });
      const top = stack[stack.length - 1];
      top.own.push(leafOf(e));
      addEntry(top.agg, e);
    },
    async finish(o) {
      while (stack.length > 1) await close();
      const root = stack[0];
      await emit(root, root.own.concat(root.pend));
      await kids.flush();
      await leaves.flush();
      nodes.sort((a, b) => cmpKey(a.k, b.k));
      const nodeFirst: string[] = [];
      for (let i = 0; i < nodes.length; i += NODE_CHUNK) {
        nodeFirst.push(nodes[i].k);
        await w.write(chunkName(dir, "nodes", i / NODE_CHUNK), pack(nodes.slice(i, i + NODE_CHUNK)), "application/gzip");
      }
      const index: TreeIndex = {
        tree: TREE_FORMAT, domain, version, builtAt: o.builtAt, listing: o.listing, dir,
        nodes: nodes.length, kids: kids.rows, leaves: leaves.rows,
        nodeChunk: NODE_CHUNK, kidChunk: KID_CHUNK, leafChunk: LEAF_CHUNK,
        nodeFirst, root: nodes[0],
      };
      // The index is written last: a reader sees a whole tree or the previous one.
      await w.write(treeIndexPath(domain, version), Buffer.from(JSON.stringify(index), "utf8"), "application/json");
      return index;
    },
  };
}
