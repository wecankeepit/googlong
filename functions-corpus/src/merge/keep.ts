/**
 * What a merge has finished, kept in the store so a later attempt carries on from it (PLAN, "The merge that could
 * not end"): the staged rows, the plan, and each partition's lines. Kept beside the listing's parts, under the
 * run's own working folder, and removed once the artifact is whole.
 *
 * - `{prefix}stage/NNNNN.parquet`, then `{prefix}plan.json`: the plan is written last, so it names only what is there.
 * - `{prefix}pieces/{name}.parquet`, then `{name}.json`: likewise. A piece is named for its range.
 *
 * `plan.json` carries a key of the code and of the parts it was made from; any other key and all of it is ignored.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { MergeStore } from "./store.js";
import type { Partition } from "./merge.js";

export interface Staged {
  rows: number;
  parts: number;
  crawls: string[];
}
export interface KeptPlan {
  key: string;
  staged: Staged;
  chunks: string[];
  partitions: Partition[];
}
export interface Piece {
  rows: number;
  drift: number;
}

const PARQUET = "application/vnd.apache.parquet";
export const pieceName = (p: Partition) => createHash("sha1").update(`${p.lo}\n${p.hi}`).digest("hex");

async function json<T>(store: MergeStore, path: string): Promise<T | null> {
  if ((await store.size(path)) === null) return null;
  const chunks: Buffer[] = [];
  for await (const b of await store.open(path)) chunks.push(b as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** `null` prefix: nothing is kept, and nothing is found. */
export function keeper(store: MergeStore, prefix: string | null, key: string) {
  const at = (p: string) => `${prefix}${p}`;
  const put = (path: string, v: unknown) => store.write(at(path), Buffer.from(JSON.stringify(v)), "application/json");
  return {
    async plan(): Promise<KeptPlan | null> {
      const k = prefix === null ? null : await json<KeptPlan>(store, at("plan.json"));
      return k && k.key === key ? k : null;
    },
    /** The staged files into `dir`, as the stage left them. */
    async fetchStage(chunks: string[], dir: string): Promise<void> {
      await Promise.all(chunks.map((n) => store.download(at(`stage/${n}`), join(dir, n))));
    },
    async saveStage(dir: string, staged: Staged, chunks: string[], partitions: Partition[]): Promise<void> {
      if (prefix === null) return;
      await Promise.all(chunks.map((n) => store.upload(join(dir, n), at(`stage/${n}`), PARQUET)));
      await this.savePlan(staged, chunks, partitions);
    },
    async savePlan(staged: Staged, chunks: string[], partitions: Partition[]): Promise<void> {
      if (prefix !== null) await put("plan.json", { key, staged, chunks, partitions } satisfies KeptPlan);
    },
    async piece(p: Partition, file: string): Promise<Piece | null> {
      const m = prefix === null ? null : await json<Piece & { key: string }>(store, at(`pieces/${pieceName(p)}.json`));
      if (!m || m.key !== key) return null;
      await store.download(at(`pieces/${pieceName(p)}.parquet`), file);
      return { rows: m.rows, drift: m.drift };
    },
    async savePiece(p: Partition, file: string, got: Piece): Promise<void> {
      if (prefix === null) return;
      await store.upload(file, at(`pieces/${pieceName(p)}.parquet`), PARQUET);
      await put(`pieces/${pieceName(p)}.json`, { key, ...got });
    },
    /** The artifact is whole: the pieces are of no more use. `plan.json` first, so what is left is never taken for whole. */
    async clear(): Promise<void> {
      if (prefix === null) return;
      await store.remove(at("plan.json"));
      for (const n of await store.list(prefix)) if (/\/(stage|pieces)\/[0-9a-f]+\.(parquet|json)$/.test(n)) await store.remove(n);
    },
  };
}
