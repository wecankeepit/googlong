/**
 * The few object-store calls the cloner, the archive listing and the domain map make, behind one
 * interface so their logic runs offline in tests against a map in memory (PLAN, "The data behind the
 * map, as built"). The live store is the corpora bucket.
 */
import { gunzipSync, gzipSync } from "node:zlib";
import { getStorage } from "firebase-admin/storage";

export interface ObjectStore {
  /** The object's bytes, or null when there is none. */
  read(path: string): Promise<Buffer | null>;
  write(path: string, data: Buffer | string, contentType?: string): Promise<void>;
  /** Every object name under a prefix. */
  list(prefix: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

export function gcsStore(bucketName: string): ObjectStore {
  const bucket = () => getStorage().bucket(bucketName);
  return {
    async read(path) {
      try {
        const [buf] = await bucket().file(path).download();
        return buf;
      } catch (e) {
        if ((e as { code?: number }).code === 404) return null;
        throw e;
      }
    },
    async write(path, data, contentType = "application/octet-stream") {
      await bucket().file(path).save(typeof data === "string" ? Buffer.from(data, "utf8") : data, { contentType, resumable: false });
    },
    async list(prefix) {
      const [files] = await bucket().getFiles({ prefix });
      return files.map((f) => f.name);
    },
    async remove(path) {
      await bucket().file(path).delete({ ignoreNotFound: true });
    },
  };
}

/** Lines of JSON, gzipped: the format of every list file here. */
export async function writeJsonl(store: ObjectStore, path: string, lines: string[]): Promise<void> {
  await store.write(path, gzipSync(Buffer.from(lines.length ? `${lines.join("\n")}\n` : "", "utf8")), "application/gzip");
}

/** The lines of a gzipped JSON-lines object; null when it does not exist. */
export async function readJsonl(store: ObjectStore, path: string): Promise<string[] | null> {
  const buf = await store.read(path);
  if (!buf) return null;
  return gunzipSync(buf).toString("utf8").split("\n").filter(Boolean);
}

export async function readJson<T>(store: ObjectStore, path: string): Promise<T | null> {
  const buf = await store.read(path);
  return buf ? (JSON.parse(buf.toString("utf8")) as T) : null;
}

/** Remove every object under a prefix (best effort per object). */
export async function removePrefix(store: ObjectStore, prefix: string, keep: (name: string) => boolean = () => false): Promise<void> {
  for (const name of await store.list(prefix)) if (!keep(name)) await store.remove(name).catch(() => undefined);
}
