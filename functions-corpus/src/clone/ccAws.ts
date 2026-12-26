import { createHash, createHmac } from "node:crypto";
import http from "node:http";
import https from "node:https";

export const CC_READER = { fn: "googlong-cc-reader", region: "us-east-1" } as const;

export function ccReaderRole(env: Record<string, string | undefined> = process.env): string | null {
  const r = (env.CC_READER_ROLE ?? "").trim();
  return /^arn:aws:iam::\d{12}:role\/[\w+=,.@-]+$/.test(r) ? r : null;
}

export interface AwsCreds { accessKeyId: string; secretAccessKey: string; sessionToken: string; expiresAt: number }

const sha256 = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
const hmac = (k: Buffer | string, s: string) => createHmac("sha256", k).update(s).digest();

/** SigV4 headers for one request (AWS's documented algorithm; the test checks it against AWS's own example). */
export function signV4(o: { method: string; url: string; body: string; service: string; region: string; creds: Omit<AwsCreds, "expiresAt"> & { sessionToken?: string }; now?: Date; headers?: Record<string, string> }): Record<string, string> {
  const u = new URL(o.url);
  const now = o.now ?? new Date();
  const amzDate = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { ...(o.headers ?? {}), host: u.host, "x-amz-date": amzDate };
  if (o.creds.sessionToken) headers["x-amz-security-token"] = o.creds.sessionToken;
  const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v.trim()]));
  const query = [...u.searchParams.entries()].map(([k, v]) => [encodeURIComponent(k), encodeURIComponent(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("&");
  const path = u.pathname.split("/").map((p) => encodeURIComponent(decodeURIComponent(p))).join("/");
  const canonical = [o.method, path, query, names.map((n) => `${n}:${lower[n]}\n`).join(""), names.join(";"), sha256(o.body)].join("\n");
  const scope = `${day}/${o.region}/${o.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${o.creds.secretAccessKey}`, day), o.region), o.service), "aws4_request");
  const sig = createHmac("sha256", key).update(toSign).digest("hex");
  return { ...headers, authorization: `AWS4-HMAC-SHA256 Credential=${o.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${sig}` };
}

/** The STS answer to AssumeRoleWithWebIdentity (JSON form). */
export function credsOf(json: unknown): AwsCreds {
  const c = (json as { AssumeRoleWithWebIdentityResponse?: { AssumeRoleWithWebIdentityResult?: { Credentials?: { AccessKeyId: string; SecretAccessKey: string; SessionToken: string; Expiration: number | string } } } })
    ?.AssumeRoleWithWebIdentityResponse?.AssumeRoleWithWebIdentityResult?.Credentials;
  if (!c?.AccessKeyId) throw new Error("STS gave no credentials");
  const exp = typeof c.Expiration === "number" ? c.Expiration * (c.Expiration < 1e12 ? 1000 : 1) : Date.parse(c.Expiration);
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiresAt: exp };
}

let cached: AwsCreds | null = null;

/**
 * The metadata server's ID-token address for the instance's own account: `service-accounts` (plural)
 * and `default/`, as Google's gcp-metadata asks it. The first three AWS trials (2026-12-05) asked
 * `service-account`, singular; the server answered "404 page not found" and every record was refused
 * before STS was asked.
 */
export function idTokenUrl(audience: string): string {
  return `http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity?audience=${encodeURIComponent(audience)}`;
}

async function googleIdToken(audience: string): Promise<string> {
  const res = await fetch(idTokenUrl(audience), { headers: { "Metadata-Flavor": "Google" } });
  if (!res.ok) {
    // What the server said, and which accounts it says it holds, into the log: the refusal's
    // sentence is cut to fit the run document (second trial, 2026-12-05: a 404 with `default/`).
    const body = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 300);
    const accounts = await fetch("http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/", { headers: { "Metadata-Flavor": "Google" } })
      .then(async (r) => `${r.status} ${(await r.text()).replace(/\s+/g, " ").slice(0, 300)}`)
      .catch((e) => `unread: ${e instanceof Error ? e.message : String(e)}`);
    console.error(`ccAws: metadata ID token ${res.status} from ${idTokenUrl(audience)}: body "${body}"; accounts listed: ${accounts}`);
    throw new Error(`metadata server answered ${res.status} for an ID token: ${body.slice(0, 50)}`);
  }
  return (await res.text()).trim();
}

/** An hour's credentials of the invoker role, kept until five minutes before they lapse. */
export async function readerCreds(role: string, now = Date.now()): Promise<AwsCreds> {
  if (cached && cached.expiresAt - now > 5 * 60_000) return cached;
  const token = await googleIdToken(CC_READER.fn);
  const q = new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: role, RoleSessionName: "googlong-corpus", WebIdentityToken: token, DurationSeconds: "3600" });
  const res = await fetch(`https://sts.amazonaws.com/?${q}`, { headers: { Accept: "application/json" } });
  const text = await res.text();
  if (!res.ok) throw new Error(`STS answered ${res.status}: ${text.replace(/\s+/g, " ").slice(0, 200)}`);
  cached = credsOf(JSON.parse(text));
  return cached;
}

/** The Lambda's answer: the record's bytes, or its status and error. */
export type ReaderAnswer = { status: number; body?: Buffer; error?: string };

/** What an invoke's POST came back with. */
interface Posted { status: number; functionError: boolean; text: string }
type Post = (url: string, headers: Record<string, string>, body: string, timeoutMs: number) => Promise<Posted>;

const postShort: Post = async (url, headers, body, timeoutMs) => {
  const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, functionError: !!res.headers.get("x-amz-function-error"), text: await res.text() };
};

/**
 * The same POST for an answer that takes minutes. Node's own `fetch` gives up when no header has come for 300 s,
 * whatever its signal says ("fetch failed", UND_ERR_HEADERS_TIMEOUT), and an invoke sends none until the function
 * ends: a long scan's OCR was lost that way, and paid for (2026-12-24, PLAN). TCP keep-alive holds the quiet
 * connection open. `timeoutMs` is the whole call's limit.
 */
export const postLong: Post = (url, headers, body, timeoutMs) =>
  new Promise((resolve, reject) => {
    const { host: _host, ...rest } = headers;
    const req = (url.startsWith("http:") ? http : https).request(url, { method: "POST", headers: { ...rest, "content-length": String(Buffer.byteLength(body)) }, agent: false }, (res) => {
      const parts: Buffer[] = [];
      res.on("data", (b: Buffer) => parts.push(b));
      res.on("error", fail);
      res.on("end", () => {
        clearTimeout(limit);
        resolve({ status: res.statusCode ?? 0, functionError: !!res.headers["x-amz-function-error"], text: Buffer.concat(parts).toString("utf8") });
      });
    });
    const fail = (e: Error) => {
      clearTimeout(limit);
      reject(e);
    };
    const limit = setTimeout(() => {
      const e = new Error(`no answer in ${Math.round(timeoutMs / 1000)} s`);
      e.name = "TimeoutError";
      req.destroy(e);
    }, timeoutMs);
    req.on("socket", (s) => s.setKeepAlive(true, 30_000));
    req.on("error", fail);
    req.end(body);
  });

export async function invokeLambda(fn: string, payload: unknown, creds: AwsCreds, timeoutMs: number, send: Post = postShort): Promise<{ answer: unknown } | { error: string; throttled: boolean }> {
  const url = `https://lambda.${CC_READER.region}.amazonaws.com/2015-03-31/functions/${fn}/invocations`;
  const body = JSON.stringify(payload);
  const headers = signV4({ method: "POST", url, body, service: "lambda", region: CC_READER.region, creds, headers: { "content-type": "application/json" } });
  const { status, functionError, text } = await send(url, headers, body, timeoutMs);
  if (status < 200 || status > 299) return { error: `lambda answered ${status}: ${text.replace(/\s+/g, " ").slice(0, 160)}`, throttled: status === 429 };
  if (functionError) return { error: `the function failed: ${text.replace(/\s+/g, " ").slice(0, 160)}`, throttled: false };
  return { answer: JSON.parse(text) };
}

/** Read one record through the Lambda. */
export async function readViaAws(item: { file: string; offset: number; length: number }, creds: AwsCreds): Promise<ReaderAnswer> {
  const r = await invokeLambda(CC_READER.fn, { file: item.file, offset: item.offset, length: item.length }, creds, 40_000);
  if ("error" in r) return { status: r.throttled ? 503 : 502, error: r.error };
  const a = r.answer as { status: number; body?: string; error?: string };
  return a.body ? { status: a.status, body: Buffer.from(a.body, "base64") } : { status: a.status, error: a.error };
}
