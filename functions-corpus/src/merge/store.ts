/**
 * Where the merge reads parts and writes its artifact: a directory in tests and scripts, the corpus
 * bucket in production. Paths are object names relative to the store's root, with `/` separators.
 */
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ensureApp } from "../app.js";

export interface MergeStore {
  describe: string;
  /** Object names under a prefix, sorted. */
  list(prefix: string): Promise<string[]>;
  /** A stream of one object's bytes, as stored (no decompression). */
  open(path: string): Promise<Readable>;
  /**
   * Exactly `len` bytes of one object from byte `off`, as stored; null when the object is absent. A
   * range the object does not hold whole (it ends first) throws: a short answer is never returned,
   * because the caller would take it for the member it asked for. The request carries the range
   * (the object's download is never fetched whole and sliced).
   */
  readRange(path: string, off: number, len: number): Promise<Buffer | null>;
  /** Copy a local file to `path`. */
  upload(localFile: string, path: string, contentType: string): Promise<void>;
  write(path: string, data: Buffer, contentType: string): Promise<void>;
  /** Copy an object to a local file. */
  download(path: string, localFile: string): Promise<void>;
  remove(path: string): Promise<void>;
  size(path: string): Promise<number | null>;
}

/** A range that cannot be asked for: refused before any request. */
export function checkRange(path: string, off: number, len: number): void {
  if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 1) throw new RangeError(`${path}: ${len} bytes at ${off} is not a byte range`);
}
/** What came back is what was asked for, or this throws. */
export function exactRange(path: string, off: number, len: number, got: Buffer): Buffer {
  if (got.length !== len) throw new Error(`${path}: asked for ${len} bytes at ${off}, the object gave ${got.length} (it ends before the range does)`);
  return got;
}

/**
 * One ranged read of a GCS object: `download({start, end})` (end inclusive), so the request carries the
 * range and the bytes outside it are never sent. Takes the part of a bucket it uses, so a test can
 * stand a fake with GCS's semantics in its place.
 */
export async function gcsReadRange(bucket: { file(name: string): { download(o: { start: number; end: number; validation: false }): Promise<[Buffer]> } }, path: string, off: number, len: number): Promise<Buffer | null> {
  checkRange(path, off, len);
  let got: Buffer;
  try {
    // A range request cannot be checksummed against the whole object; the length check below is what there is.
    [got] = await bucket.file(path).download({ start: off, end: off + len - 1, validation: false });
  } catch (e) {
    if ((e as { code?: number }).code === 404) return null;
    throw e;
  }
  return exactRange(path, off, len, got);
}

export function dirStore(root: string): MergeStore {
  const abs = (p: string) => join(root, ...p.split("/"));
  return {
    describe: `dir:${root}`,
    async list(prefix) {
      const out: string[] = [];
      const base = prefix.replace(/\/+$/, "");
      const walk = (rel: string) => {
        const d = abs(rel);
        if (!existsSync(d) || !statSync(d).isDirectory()) return;
        for (const e of readdirSync(d, { withFileTypes: true })) {
          const r = rel ? `${rel}/${e.name}` : e.name;
          if (e.isDirectory()) walk(r);
          else out.push(r);
        }
      };
      walk(base);
      return out.sort();
    },
    async open(p) {
      return createReadStream(abs(p));
    },
    async readRange(p, off, len) {
      checkRange(p, off, len);
      if (!existsSync(abs(p))) return null;
      const f = await open(abs(p), "r");
      try {
        const b = Buffer.alloc(len);
        const { bytesRead } = await f.read(b, 0, len, off);
        return exactRange(p, off, len, b.subarray(0, bytesRead));
      } finally {
        await f.close();
      }
    },
    async upload(localFile, p) {
      mkdirSync(dirname(abs(p)), { recursive: true });
      copyFileSync(localFile, abs(p));
    },
    async write(p, data) {
      mkdirSync(dirname(abs(p)), { recursive: true });
      writeFileSync(abs(p), data);
    },
    async download(p, localFile) {
      mkdirSync(dirname(localFile), { recursive: true });
      await pipeline(createReadStream(abs(p)), createWriteStream(localFile));
    },
    async remove(p) {
      rmSync(abs(p), { force: true });
    },
    async size(p) {
      return existsSync(abs(p)) ? statSync(abs(p)).size : null;
    },
  };
}

/** The corpus bucket, through firebase-admin's storage client (the runtime's own service account). */
export async function bucketStore(bucketName: string): Promise<MergeStore> {
  const { getStorage } = await import("firebase-admin/storage");
  await ensureApp();
  const bucket = getStorage().bucket(bucketName);
  return {
    describe: `gs://${bucketName}`,
    async list(prefix) {
      const [files] = await bucket.getFiles({ prefix });
      return files.map((f) => f.name).sort();
    },
    async open(p) {
      return bucket.file(p).createReadStream({ validation: false });
    },
    readRange: (p, off, len) => gcsReadRange(bucket, p, off, len),
    async upload(localFile, p, contentType) {
      await bucket.upload(localFile, { destination: p, resumable: false, contentType, validation: "crc32c" });
    },
    async write(p, data, contentType) {
      await bucket.file(p).save(data, { resumable: false, contentType });
    },
    async download(p, localFile) {
      mkdirSync(dirname(localFile), { recursive: true });
      await bucket.file(p).download({ destination: localFile });
    },
    async remove(p) {
      await bucket.file(p).delete({ ignoreNotFound: true });
    },
    async size(p) {
      const [exists] = await bucket.file(p).exists();
      if (!exists) return null;
      const [m] = await bucket.file(p).getMetadata();
      return Number(m.size ?? 0);
    },
  };
}
