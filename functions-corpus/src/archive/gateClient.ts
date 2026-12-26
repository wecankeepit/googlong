/**
 * The mini's side of `corpusArchiveGate` (gate.ts): the job store and the object store the worker
 * runs on, both over HTTPS to the one function its account may invoke. No Firestore client, no
 * Storage client: the account has neither role.
 *
 * - The job store: claim, renew (with the checkpoint), report and allocate. Making, reading or
 *   cancelling jobs is the cloud's alone, and refused here.
 * - The object store of a claimed job: it reads only that job's input and writes only its objects,
 *   each once: through the gate ("post" mode), or to a signed URL the gate hands out ("signed" mode),
 *   with `x-goog-if-generation-match: 0` so Cloud Storage refuses an object that already exists. It
 *   cannot list or delete.
 */
import type { ObjectStore } from "../vendor/objectStore.js";
import type { ArchiveJob, JobStore } from "./jobs.js";

type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: Buffer | string }) => Promise<Response>;

export function gateClient(o: { url: string; token: () => Promise<string>; fetch?: Fetch }): { jobs: JobStore; storeFor(job: ArchiveJob): ObjectStore } {
  const base = o.url.replace(/\/+$/, "");
  const f: Fetch = o.fetch ?? ((url, init) => fetch(url, init as RequestInit));
  /** The claim's answers kept for the job's store: the upload mode and the input's signed URL. */
  const claims = new Map<string, { worker: string; upload: "post" | "signed"; inputUrl: string | null }>();
  const call = async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<Response> => {
    const res = await f(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${await o.token()}`, ...(body !== undefined && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...extra },
      ...(body === undefined ? {} : { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) }),
    });
    return res;
  };
  const json = async (path: string, body: unknown): Promise<{ ok: boolean; status: number; data: Record<string, unknown> }> => {
    const res = await call("POST", path, body);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { ok: res.ok, status: res.status, data };
  };
  const fail = (what: string, r: { status: number; data: Record<string, unknown> }) => new Error(`the gate refused ${what} (${r.status}): ${String(r.data.refused ?? "no reason given")}`);
  const notHere = async (): Promise<never> => {
    throw new Error("not from the mini: jobs are made, read and cancelled by the cloud");
  };

  const jobs: JobStore = {
    async claim(me) {
      const r = await json("/claim", { worker: me.worker, version: me.version, ...(me.ocr ? { ocr: true } : {}) });
      if (!r.ok) throw fail("a claim", r);
      const job = r.data.job as ArchiveJob | null;
      if (!job) return { job: null, otherBuild: ((r.data.otherBuild as string[] | undefined) ?? []).map((version) => ({ version }) as ArchiveJob) };
      claims.set(job.id, { worker: me.worker, upload: r.data.upload === "signed" ? "signed" : "post", inputUrl: typeof r.data.inputUrl === "string" ? r.data.inputUrl : null });
      return { job, otherBuild: [] };
    },
    async renew(id, me, _now, checkpoint) {
      const r = await json("/renew", { id, worker: me.worker, ...(checkpoint !== undefined ? { checkpoint } : {}) });
      if (r.status === 409) return false;
      if (!r.ok) throw fail("a renewal", r);
      return true;
    },
    async report(id, me, outcome) {
      const r = await json("/report", { id, worker: me.worker, outcome });
      claims.delete(id);
      if (r.status === 409) return false;
      if (!r.ok) throw fail("a report", r);
      return true;
    },
    async allocate(id, me) {
      const r = await json("/allocate", { id, worker: me.worker });
      if (r.status === 409) return null;
      if (!r.ok) throw fail("a part number", r);
      return Number(r.data.n);
    },
    create: notHere,
    get: notHere,
    ofRun: notHere,
    cancel: notHere,
  };

  const storeFor = (job: ArchiveJob): ObjectStore => {
    const c = () => {
      const x = claims.get(job.id);
      if (!x) throw new Error(`job ${job.id} is not claimed here`);
      return x;
    };
    const q = (more: Record<string, string>) => `?${new URLSearchParams({ id: job.id, worker: c().worker, ...more })}`;
    return {
      async read(path) {
        if (path !== job.input.path) throw new Error(`a job reads only its input, not ${path}`);
        const x = c();
        const res = x.inputUrl ? await f(x.inputUrl) : await call("GET", `/input${q({})}`);
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`the job's input could not be read (${res.status})`);
        return Buffer.from(await res.arrayBuffer());
      },
      async write(path, data, contentType = "application/octet-stream") {
        const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
        const x = c();
        if (x.upload === "signed") {
          const r = await json("/upload", { id: job.id, worker: x.worker, name: path, contentType });
          if (!r.ok) throw fail(`a URL for ${path}`, r);
          const res = await f(String(r.data.url), { method: "PUT", headers: r.data.headers as Record<string, string>, body });
          if (!res.ok) throw new Error(`Cloud Storage refused ${path} (${res.status})`);
          return;
        }
        const res = await call("PUT", `/object${q({ name: path })}`, body, { "content-type": contentType });
        if (!res.ok) throw fail(`${path}`, { status: res.status, data: (await res.json().catch(() => ({}))) as Record<string, unknown> });
      },
      list: async () => {
        throw new Error("the mini lists nothing");
      },
      remove: async () => {
        throw new Error("the mini deletes nothing");
      },
    };
  };
  return { jobs, storeFor };
}
