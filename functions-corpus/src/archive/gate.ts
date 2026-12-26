/**
 * `corpusArchiveGate`: the mini's whole world (PLAN, "Step 5c" item 5, S7b). The worker on the mini
 * holds a service account whose only permission is to invoke this one function. It has no Firestore
 * role and no Storage role. Everything it does goes through here:
 *
 * | request | what the gate does |
 * |---|---|
 * | `POST /claim {worker, version}` | claims one "home" job of that build (`pickJob`), closes a dead attempt's open part (`settle`), and returns the job; in "signed" mode with a signed URL to read its input |
 * | `POST /renew {id, worker, checkpoint?}` | extends the lease, saving the checkpoint |
 * | `POST /report {id, worker, outcome}` | done, waiting (an hour's stop), an error, or given back |
 * | `POST /allocate {id, worker}` | a wayback-list job's next part number, never handed out twice |
 * | `POST /upload {id, worker, name, contentType}` | "signed" mode: a V4 signed URL to create that one object, only if absent |
 * | `PUT /object?id&worker&name` | "post" mode: the gate writes that one object, only if absent |
 * | `GET /input?id&worker` | "post" mode: the replay job's input |
 *
 * **Every request** must carry an identity token for the one account named by `ARCHIVE_GATE_SA`.
 * Cloud Run has already checked the token's signature and that the account may invoke this function
 * (`GATE_INVOKER` in archiveTasks.ts); the gate then refuses any other account all the same. With
 * `ARCHIVE_GATE_SA` unset it refuses everyone.
 *
 * **An object name** is accepted only when it belongs to the job the caller holds now (`ownsName`):
 * that attempt's own part for a replay, or a part number handed to that attempt for a wayback-list.
 * Never another job's, never another attempt's, never a published object, and never an object that
 * already exists. Nothing is deleted.
 */
import type { ObjectStore } from "../vendor/objectStore.js";
import { ownsName, type ArchiveJob, type JobStore, type Me, type Outcome } from "./jobs.js";
import { settle } from "./settle.js";

export type UploadMode = "post" | "signed";
/** The largest object the gate takes in "post" mode: a 1 MiB shard gzipped is a few hundred KB. */
export const GATE_PUT_MAX = 8 * 1024 * 1024;
/** A waiting job's `retryAt` is kept within this of now. */
const RETRY_MAX_MS = 24 * 3_600_000;

export interface GateRequest {
  method: string;
  path: string;
  query: Record<string, string | undefined>;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}
export interface GateResponse {
  status: number;
  json?: unknown;
  bytes?: Buffer;
}

export interface GateDeps {
  jobs: JobStore;
  /** The bucket, with the function's own permissions. */
  store: ObjectStore;
  /** Create an object only if it does not exist (`ifGenerationMatch: 0`). */
  putNew(path: string, data: Buffer, contentType: string): Promise<"written" | "exists">;
  /** A V4 signed URL for one object; "signed" mode only. */
  sign?(path: string, action: "read" | "write", contentType: string): Promise<{ url: string; headers: Record<string, string> }>;
  /** The one service account allowed through; null refuses everyone. */
  account: string | null;
  upload: UploadMode;
  now(): number;
}

const refuse = (status: number, why: string): GateResponse => ({ status, json: { refused: why } });

/** The caller's account, from the identity token Cloud Run has verified; or why not. */
export function callerOf(headers: GateRequest["headers"]): { email: string } | { refused: string } {
  const auth = headers.authorization ?? headers.Authorization;
  const m = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(String(Array.isArray(auth) ? auth[0] : (auth ?? "")));
  if (!m) return { refused: "no identity token" };
  try {
    const p = JSON.parse(Buffer.from(m[2], "base64url").toString("utf8")) as { email?: unknown; email_verified?: unknown };
    if (typeof p.email !== "string" || p.email_verified !== true) return { refused: "the identity token names no verified account" };
    return { email: p.email };
  } catch {
    return { refused: "an unreadable identity token" };
  }
}

const workerOf = (x: unknown) => (typeof x === "string" && /^[\w.:@-]{1,120}$/.test(x) ? x : null);

/** The job as the worker sees it: what it needs to run, nothing more. */
const forWorker = (j: ArchiveJob) => ({
  id: j.id, kind: j.kind, where: j.where, version: j.version, domain: j.domain, runId: j.runId, input: j.input, output: j.output, paceKey: j.paceKey,
  state: j.state, claim: j.claim, attempts: j.attempts, claims: j.claims, errors: j.errors, checkpoint: j.checkpoint, nextPart: j.nextPart, createdAt: j.createdAt,
});

function outcomeOf(x: unknown, now: number): Outcome | null {
  if (!x || typeof x !== "object") return null;
  const o = x as Record<string, unknown>;
  if ("done" in o) return { done: o.done };
  if (typeof o.waiting === "string") {
    const at = typeof o.retryAt === "number" ? o.retryAt : now;
    return { waiting: o.waiting.slice(0, 300), retryAt: Math.min(Math.max(at, now), now + RETRY_MAX_MS) };
  }
  if (typeof o.error === "string") return { error: o.error.slice(0, 300) };
  if (typeof o.release === "string") return { release: o.release.slice(0, 300) };
  return null;
}

export async function gateHandle(req: GateRequest, d: GateDeps): Promise<GateResponse> {
  if (!d.account) return refuse(403, "the gate has no worker account set (ARCHIVE_GATE_SA): it lets no one through");
  const who = callerOf(req.headers);
  if ("refused" in who) return refuse(401, who.refused);
  if (who.email !== d.account) return refuse(403, `${who.email} is not the Archive worker's account`);
  const now = d.now();
  let body: Record<string, unknown> = {};
  if (req.method === "POST") {
    try {
      body = JSON.parse(req.body.toString("utf8") || "{}") as Record<string, unknown>;
    } catch {
      return refuse(400, "the body is not JSON");
    }
  }
  const worker = workerOf(req.method === "POST" ? body.worker : req.query.worker);
  if (!worker) return refuse(400, "say which worker you are (worker)");
  // `ocr`: the worker's node has the OCR command (it may then claim a job that needs it; jobs.ts `pickJob`).
  const me = (version: string): Me => ({ worker, address: "home", version, ...(body.ocr === true ? { ocr: true } : {}) });
  const id = String((req.method === "POST" ? body.id : req.query.id) ?? "");
  /** The job, when this worker holds it now. */
  const held = async (): Promise<ArchiveJob | GateResponse> => {
    const j = await d.jobs.get(id);
    if (!j) return refuse(404, `no job ${id}`);
    if (j.state !== "claimed" || j.claim?.worker !== worker || j.claim.leaseUntil <= now) return refuse(409, `job ${id} is not held by ${worker}`);
    return j;
  };
  const isResp = (x: unknown): x is GateResponse => !!x && typeof x === "object" && "status" in x;

  if (req.method === "POST" && req.path === "/claim") {
    const version = typeof body.version === "string" ? body.version : "";
    if (!version) return refuse(400, "say which build you are (version)");
    const { job, otherBuild } = await d.jobs.claim(me(version), now);
    if (!job) return { status: 200, json: { job: null, otherBuild: [...new Set(otherBuild.map((j) => j.version))] } };
    // A dead attempt's open part is closed here: the worker can write only its own attempt's objects.
    const ck = await settle(d.store, job);
    let run = job;
    if (ck !== job.checkpoint) {
      await d.jobs.renew(job.id, me(version), now, ck);
      run = { ...job, checkpoint: ck };
    }
    const inputUrl = d.upload === "signed" && run.kind === "replay" && run.input.path && d.sign ? (await d.sign(run.input.path, "read", "application/gzip")).url : null;
    return { status: 200, json: { job: forWorker(run), upload: d.upload, inputUrl } };
  }
  if (req.method === "POST" && req.path === "/renew") {
    const ok = await d.jobs.renew(id, me(""), now, "checkpoint" in body ? body.checkpoint : undefined);
    return ok ? { status: 200, json: { ok } } : refuse(409, `job ${id} is not held by ${worker}`);
  }
  if (req.method === "POST" && req.path === "/report") {
    const o = outcomeOf(body.outcome, now);
    if (!o) return refuse(400, "an outcome is done, waiting, error or release");
    const ok = await d.jobs.report(id, me(""), o, now);
    return ok ? { status: 200, json: { ok } } : refuse(409, `job ${id} is not held by ${worker}`);
  }
  if (req.method === "POST" && req.path === "/allocate") {
    const j = await held();
    if (isResp(j)) return j;
    if (j.kind !== "wayback-list") return refuse(400, "only a wayback-list job is handed part numbers");
    const n = await d.jobs.allocate(id, me(""), now);
    return n === null ? refuse(409, `job ${id} is not held by ${worker}`) : { status: 200, json: { n } };
  }
  if (req.method === "POST" && req.path === "/upload") {
    if (d.upload !== "signed" || !d.sign) return refuse(400, "this gate takes uploads itself: PUT /object");
    const j = await held();
    if (isResp(j)) return j;
    const name = String(body.name ?? "");
    if (!ownsName(j, name)) return refuse(403, `${name} is not an object of job ${id}'s attempt ${j.claim!.attempt}`);
    const type = typeof body.contentType === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(body.contentType) ? body.contentType : "application/octet-stream";
    return { status: 200, json: await d.sign(name, "write", type) };
  }
  if (req.method === "PUT" && req.path === "/object") {
    if (d.upload !== "post") return refuse(400, "this gate hands out signed URLs: POST /upload");
    const j = await held();
    if (isResp(j)) return j;
    const name = String(req.query.name ?? "");
    if (!ownsName(j, name)) return refuse(403, `${name} is not an object of job ${id}'s attempt ${j.claim!.attempt}`);
    if (req.body.length > GATE_PUT_MAX) return refuse(413, `an object over ${GATE_PUT_MAX / 1048576} MiB`);
    const type = String(req.headers["content-type"] ?? "application/octet-stream").slice(0, 80);
    return (await d.putNew(name, req.body, type)) === "written" ? { status: 200, json: { ok: true } } : refuse(409, `${name} exists: nothing is overwritten`);
  }
  if (req.method === "GET" && req.path === "/input") {
    const j = await held();
    if (isResp(j)) return j;
    if (j.kind !== "replay" || !j.input.path) return refuse(400, "only a replay job has an input");
    const b = await d.store.read(j.input.path);
    return b ? { status: 200, bytes: b } : refuse(404, `the job's input ${j.input.path} is not there`);
  }
  return refuse(404, `no ${req.method} ${req.path}`);
}
