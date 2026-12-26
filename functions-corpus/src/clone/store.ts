/**
 * The merge's store (`MergeStore`: streams and local copies) as the corpus layout's object store
 * (`ObjectStore`: whole objects), so the planner, the cloner and the publish share one bucket client.
 */
import type { MergeStore } from "../merge/store.js";
import type { ObjectStore } from "../vendor/objectStore.js";

export function objectStoreOf(st: MergeStore): ObjectStore {
  return {
    async read(path) {
      if ((await st.size(path)) === null) return null;
      const chunks: Buffer[] = [];
      for await (const c of await st.open(path)) chunks.push(c as Buffer);
      return Buffer.concat(chunks);
    },
    write: (path, data, contentType) => st.write(path, Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8"), contentType ?? "application/octet-stream"),
    list: (prefix) => st.list(prefix),
    remove: (path) => st.remove(path),
  };
}

/** An object store that can also read one byte range of an object (the layout-3 reader's, below). */
export interface RangeObjectStore extends ObjectStore {
  readRange(path: string, off: number, len: number): Promise<Buffer | null>;
}

/**
 * `objectStoreOf` with the range read of the merge store behind it. Only the keyword search takes this
 * one (the other callers read whole objects and would gain nothing); `readTexts` and `texts` read a
 * layout-3 document by its member's range when their reader has `readRange`, and never otherwise.
 */
export function rangeObjectStoreOf(st: MergeStore): RangeObjectStore {
  return { ...objectStoreOf(st), readRange: (path, off, len) => st.readRange(path, off, len) };
}
