import { onRequest } from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import { join } from "node:path";
import { CORPUS_BUCKET } from "./corpusMerge.js";
import { bucketStore } from "./merge/store.js";
import { rangeObjectStoreOf } from "./clone/store.js";
import { answerText, type PublicRecord, type TextDeps } from "./text/pages.js";
import { costMicros, dayOpen, type Meter } from "./text/budget.js";
import { ensureApp } from "./app.js";

export const TEXT_INVOKER = "public";

/** `domains/<d>.public` as the pages read it; anything else is "not public". */
export function publicOf(data: Record<string, unknown> | undefined): PublicRecord | null {
  const p = data?.public as { text?: unknown; index?: unknown } | undefined;
  if (!p || (p.text !== "full" && p.text !== "lines")) return null;
  const v = (data?.corpus as { version?: unknown } | undefined)?.version;
  return { text: p.text, ...(p.index === true ? { index: true } : {}), ...(typeof v === "number" && v >= 1 ? { version: v } : {}) };
}

const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

async function depsOf(): Promise<TextDeps> {
  await ensureApp();
  const { getFirestore, FieldValue, Timestamp } = await import("firebase-admin/firestore");
  const db = getFirestore();
  const st = rangeObjectStoreOf(await bucketStore(CORPUS_BUCKET));
  return {
    reader: st,
    record: async (domain) => publicOf((await db.collection("domains").doc(domain).get()).data()),
    publicDomains: async () => {
      const snap = await db.collection("domains").where("public.text", "in", ["full", "lines"]).get();
      return snap.docs.map((d) => ({ domain: d.id, version: publicOf(d.data())?.version }));
    },
    // The gate only reads; the charge is written after the answer (`charge`), when its time is known.
    spend: async () => dayOpen(Number((await db.collection("textDay").doc(utcDay(Date.now())).get()).data()?.micros ?? 0)),
    retryAfter: () => 86_400 - (Math.floor(Date.now() / 1_000) % 86_400),
  };
}

/** Charges an answered request to its day: a count by kind and its estimated cost (text/budget.ts). */
async function charge(fn: Meter, ms: number, bytes: number): Promise<void> {
  const { getFirestore, FieldValue, Timestamp } = await import("firebase-admin/firestore");
  const now = Date.now();
  await getFirestore()
    .collection("textDay")
    .doc(utcDay(now))
    .set({ [fn === "search" ? "searches" : "pages"]: FieldValue.increment(1), micros: FieldValue.increment(costMicros(fn, ms, bytes)), expireAt: Timestamp.fromMillis(now + 40 * 86_400_000) }, { merge: true });
}

type Req = { method: string; path: string; query: Record<string, unknown> };
type Res = { status(n: number): Res; set(h: Record<string, string>): Res; send(b: string): void };

async function serve(name: string, fn: Meter, req: Req, res: Res, more: (d: TextDeps) => TextDeps = (d) => d): Promise<void> {
  const t0 = Date.now();
  try {
    const a = await answerText({ method: req.method, path: req.path, query: req.query }, more(await depsOf()));
    logger.info(name, { [name]: true, kind: a.kind, domain: a.domain ?? null, status: a.status, ms: Date.now() - t0, chars: a.body.length });
    res.status(a.status).set(a.headers).send(req.method === "HEAD" ? "" : a.body);
    // A refusal is not charged (the day is spent already); a charge that fails loses one request's count.
    if (a.kind !== "spent" && a.kind !== "method" && a.kind !== "bad") await charge(fn, Date.now() - t0, req.method === "HEAD" ? 0 : Buffer.byteLength(a.body)).catch((e) => logger.error(name, { [name]: true, charge: (e as Error).message }));
  } catch (e) {
    logger.error(name, { [name]: true, error: (e as Error).message, ms: Date.now() - t0 });
    res.status(500).set({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" }).send("These pages could not be read just now. Try again later.\n");
  }
}

export const corpusText = onRequest({ region: "us-central1", invoker: TEXT_INVOKER, memory: "512MiB", timeoutSeconds: 60, concurrency: 20, maxInstances: 2 }, (req, res) => serve("corpusText", "page", req, res as unknown as Res));

export const corpusTextSearch = onRequest({ region: "us-central1", invoker: TEXT_INVOKER, memory: "4GiB", cpu: 2, timeoutSeconds: 120, concurrency: 4, maxInstances: 1 }, (req, res) =>
  serve("corpusTextSearch", "search", req, res as unknown as Res, (d) => ({
    ...d,
    search: async (o) => {
      const { publicSearch } = await import("./text/search.js");
      const { SEGMENT_CACHE, connection, localSegment } = await import("./read/localSegments.js");
      const st = d.reader as ReturnType<typeof rangeObjectStoreOf>;
      return publicSearch({
        ...o,
        c: await connection(),
        reader: st,
        indexDir: (n) => join(SEGMENT_CACHE, o.domain, n),
        localize: async (names) => {
          for (const n of names) await localSegment(st, o.domain, n, SEGMENT_CACHE);
        },
      });
    },
  })),
);
