/**
 * What one page is, wherever a page is counted (PLAN, "The data behind the map, as built" — "One
 * identity for a page"): the Common Crawl listing's key, the merge of the three sources, the map's
 * match of archived against cloned, and the cloner's "already held" check all call `pageIdentity`.
 *
 * The first live listing (paulgraham.com, 2026-11-18) showed why: 1,670 lines for a site of 250 to
 * 400 pages — the same essay under http and https, with and without `www.`, with `:80`, and with a
 * JSON web token in `?accessToken=`, somebody's credential, stored in our list.
 *
 * Also here: what is never stored. A query parameter that looks like a credential is dropped before
 * a URL is keyed or published (`canonicalUrl`), and its value replaced by "[removed]" where the URL
 * is kept as captured (`redactUrl`, the manifest's `capturedUrl`).
 */

/**
 * Query parameters that only say where a reader came from. The first live clone (paulgraham.com,
 * 2026-11-18) spent 80% of its fetches on them. ck_subscriber_id (ConvertKit) is a person's
 * subscriber id and _bhlid (beehiiv) a link id. `s` and `viewfullsite` stay — `s` is a search
 * parameter on many sites, and viewfullsite changes what is served.
 */
export const TRACKING = /^(utm_[a-z0-9_]+|ref|ref_src|ref_url|fbclid|gclid|dclid|msclkid|yclid|mc_cid|mc_eid|igshid|_hsenc|_hsmi|_ga|_gl|ck_subscriber_id|_bhlid)$/i;

/**
 * A parameter name that carries a credential: token, key, auth, session, sid, signature, sig,
 * password, secret or code — the whole name, or after a common prefix (access, api, id, refresh,
 * client, oauth, auth, bearer, private, app, user, csrf, xsrf, php, j, asp, net), with `-`, `_` or
 * `.` anywhere and an optional trailing "s" or "id". Case-insensitive.
 */
const CRED_NAME = /^(access|api|id|refresh|client|oauth|auth|bearer|private|app|user|csrf|xsrf|php|j|asp|net)*(token|key|apikey|auth|authorization|session|sessionid|sessid|sid|signature|sig|password|passwd|pwd|secret|code)s?(id)?$/;

export function isCredentialName(name: string): boolean {
  return CRED_NAME.test(name.toLowerCase().replace(/[-_.]/g, ""));
}

/** A JSON web token: "eyJ" (a base64url `{"`), then two dots. */
export const JWT_RE = /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*/;

/**
 * A value that looks like a credential: JWT-shaped anywhere in it, or a long opaque string — 32 or
 * more characters that are all hex, or all base64/base64url and mixing digits with both cases (an
 * article slug of 32 lower-case letters and hyphens is not one).
 */
export function isCredentialValue(v: string): boolean {
  if (JWT_RE.test(v)) return true;
  if (v.length < 32) return false;
  if (/^[0-9a-f]+$/i.test(v)) return true;
  return /^[A-Za-z0-9+/=_-]+$/.test(v) && /\d/.test(v) && /[a-z]/.test(v) && /[A-Z]/.test(v);
}

export const isCredentialParam = (name: string, value: string) => isCredentialName(name) || isCredentialValue(value);

export const REMOVED = "[removed]";

/** Path segments that are JWT-shaped become "[removed]": a reset link's token is a credential too. */
function redactPath(path: string): string {
  return JWT_RE.test(path) ? path.split("/").map((s) => (JWT_RE.test(decodeSafe(s)) ? REMOVED : s)).join("/") : path;
}

function decodeSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function parse(raw: string): URL | null {
  try {
    const u = new URL(raw);
    return u.protocol === "http:" || u.protocol === "https:" ? u : null;
  } catch {
    return null;
  }
}

/**
 * The URL a corpus or a listing publishes: no fragment, tracking parameters dropped, credential
 * parameters dropped, JWT-shaped path segments replaced, the remaining parameters in their own order.
 * A string that is not an http(s) URL comes back with any JWT in it replaced.
 */
export function canonicalUrl(raw: string): string {
  const u = parse(raw);
  if (!u) return raw.replace(new RegExp(JWT_RE.source, "g"), REMOVED);
  u.hash = "";
  u.pathname = redactPath(u.pathname);
  const all = [...u.searchParams];
  const kept = all.filter(([k, v]) => !TRACKING.test(k) && !isCredentialParam(k, v));
  if (kept.length === all.length) return u.search ? u.toString() : u.toString().replace(/\?$/, "");
  u.search = "";
  for (const [k, v] of kept) u.searchParams.append(k, v);
  return u.toString();
}

/**
 * The URL as captured, safe to store as provenance: every credential parameter's value replaced by
 * "[removed]" (the name kept, so the record still says one was there), JWT-shaped path segments
 * replaced, the fragment dropped; tracking parameters kept, as captured.
 */
export function redactUrl(raw: string): string {
  const u = parse(raw);
  if (!u) return raw.replace(new RegExp(JWT_RE.source, "g"), REMOVED);
  u.hash = "";
  u.pathname = redactPath(u.pathname);
  const all = [...u.searchParams];
  if (!all.some(([k, v]) => isCredentialParam(k, v))) return u.toString();
  u.search = "";
  for (const [k, v] of all) u.searchParams.append(k, isCredentialParam(k, v) ? REMOVED : v);
  return u.toString();
}

/**
 * The one identity of a page: the canonical URL (`canonicalUrl`) with the scheme dropped, the host
 * lower-cased with one leading `www.` dropped, ports 80 and 443 dropped (either scheme: the scheme is
 * gone), and the remaining query parameters sorted. `http://www.e.org:80/a?utm_source=x#top` and
 * `https://e.org/a` are one page. Real subdomains stay their own hosts: `blog.e.org/a` is not
 * `e.org/a`, and neither is a mistyped `articleswww.e.org/a`. Not merged: a trailing slash
 * (`/a` and `/a/`), letter case in the path, `index.html` against `/`.
 */
export function pageIdentity(raw: string): string {
  const u = parse(canonicalUrl(raw));
  if (!u) return raw;
  // A fully qualified name's trailing dot (`www.paulgraham.com.`) is the same host: Common Crawl's
  // 2008–2010 collections list 67 paulgraham.com pages under it, which counted each page twice.
  const host = u.hostname.toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  const port = u.port && u.port !== "80" && u.port !== "443" ? `:${u.port}` : "";
  const q = u.search.slice(1).split("&").filter(Boolean).sort();
  return `${host}${port}${u.pathname}${q.length ? `?${q.join("&")}` : ""}`;
}

/** The identity's host (with a non-default port, if any) and its path-and-query. */
export function splitIdentity(id: string): { host: string; path: string } {
  const i = id.indexOf("/");
  return i < 0 ? { host: id, path: "/" } : { host: id.slice(0, i), path: id.slice(i) };
}

/** The identity without its query: the page a query variant folds into. */
export const bareIdentity = (id: string) => (id.includes("?") ? id.slice(0, id.indexOf("?")) : id);
