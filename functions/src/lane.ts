import { AsyncLocalStorage } from "node:async_hooks";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Firestore } from "firebase-admin/firestore";

export const VISITOR_DB = "visitors";
/** Read at each call and not at load, so a test can stand in either lane. */
export const isVisitorLane = (env: Record<string, string | undefined> = process.env) => env.K_SERVICE === "visitor";

export const VISITOR_KEYS = {
  EXA_API_KEY: "exa",
  SERPER_API_KEY: "serper",
  GEMINI_API_KEY: "gemini",
  YOUTUBE_API_KEY: "youtube",
  BOOKS_API_KEY: "books",
  FILMOT_RAPIDAPI_KEY: "filmot",
  VIMEO_ACCESS_TOKEN: "vimeo",
  MARGINALIA_API_KEY: "marginalia",
  OPENALEX_API_KEY: "openalex",
} as const;
export type VisitorKeys = Partial<Record<(typeof VISITOR_KEYS)[keyof typeof VISITOR_KEYS], string>>;

export interface Visitor {
  uid: string;
  keys: VisitorKeys;
}

const store = new AsyncLocalStorage<Visitor>();
export const asVisitor = <T>(v: Visitor, fn: () => T): T => store.run(v, fn);

/** The visitor this request is for. In the visitors' lane there always is one, or nothing may run. */
export function visitor(): Visitor | null {
  if (!isVisitorLane()) return null;
  const v = store.getStore();
  if (!v?.uid) throw new Error("the visitors' lane was used without a visitor");
  return v;
}

/** The keys as sent: known names, printable, one line, of a length a key can have. Anything else is dropped. */
export function readKeys(raw: unknown): VisitorKeys {
  const out: VisitorKeys = {};
  if (!raw || typeof raw !== "object") return out;
  for (const name of Object.values(VISITOR_KEYS)) {
    const v = (raw as Record<string, unknown>)[name];
    if (typeof v === "string" && /^[\x21-\x7e]{8,400}$/.test(v.trim())) out[name] = v.trim();
  }
  return out;
}

export function keyValue(name: string, own: () => string): string {
  const v = visitor();
  if (!v) return own();
  const field = (VISITOR_KEYS as Record<string, keyof VisitorKeys>)[name];
  return (field && v.keys[field]) || "";
}

/** A secret parameter whose `value()` is the caller's own in the visitors' lane. */
export function ofCaller<S extends { name: string; value(): string }>(param: S): S {
  return new Proxy(param, {
    get(t, p) {
      if (p === "value") return () => keyValue(t.name, () => t.value());
      const v = Reflect.get(t, p, t);
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

/** The lists everybody may choose from (`cse/index`, `cse/sets`): the only thing visitors share. Read, never written, by this lane. */
const SHARED = new Set(["cse"]);

/** Firestore for the visitors' lane: every path is under `visitors/{uid}`, whatever the code above asks for. */
export function partitioned(real: Firestore, who: () => string = () => visitor()!.uid): Firestore {
  const home = () => real.collection("visitors").doc(who());
  const own: Record<string, unknown> = {
    collection: (path: string) => (SHARED.has(path) ? real.collection(path) : home().collection(path)),
    doc: (path: string) => home().collection(path.slice(0, path.indexOf("/"))).doc(path.slice(path.indexOf("/") + 1)),
    runTransaction: (...a: Parameters<Firestore["runTransaction"]>) => real.runTransaction(...a),
    batch: () => real.batch(),
    getAll: (...a: Parameters<Firestore["getAll"]>) => real.getAll(...a),
  };
  return new Proxy(real, {
    get(_t, p) {
      if (typeof p === "symbol" || p in own) return own[p as string];
      throw new Error(`db.${p} is not for the visitors' lane`);
    },
  });
}

/** Nothing of a visitor's reaches the log but what went wrong, and that without their keys. */
export function redact(text: string, keys: VisitorKeys): string {
  let out = text;
  for (const k of Object.values(keys)) if (k) out = out.split(k).join("[key]").split(encodeURIComponent(k)).join("[key]");
  return out;
}
/** An error's words, before they are stored or shown: a service may quote the key it refused. */
export const withoutKeys = (text: string): string => redact(text, store.getStore()?.keys ?? {});
export function quietConsole(c: Pick<Console, "log" | "info" | "debug" | "warn" | "error">) {
  const say = { warn: c.warn.bind(c), error: c.error.bind(c) };
  const silent = { log: c.log.bind(c), info: c.info.bind(c), debug: c.debug.bind(c) };
  for (const k of ["log", "info", "debug"] as const) c[k] = (...a: unknown[]) => (store.getStore() ? undefined : silent[k](...a));
  // The first words name the place. What follows can hold a query or an address, so of it only an error's own kind is said.
  for (const k of ["warn", "error"] as const)
    c[k] = (...a: unknown[]) => {
      const v = store.getStore();
      if (!v) return say[k](...a);
      const place = typeof a[0] === "string" ? a[0].slice(0, 60) : "";
      const kinds = a.filter((x) => x instanceof Error).map((x) => (x as Error).name);
      say[k](redact([`visitor: ${place}`, ...kinds].join(" · "), v.keys));
    };
}

// ---------- addresses a visitor names ----------

const V4_PRIVATE = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^192\.0\.0\./, /^198\.1[89]\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^(22[4-9]|2[3-5]\d)\./];
export function privateAddress(ip: string): boolean {
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "");
  if (isIP(s) === 4) return V4_PRIVATE.some((re) => re.test(s));
  // Only the global unicast block is public, and the ranges in it that wrap an IPv4 address are refused whole.
  return !/^[23]/.test(s) || /^2002:|^2001:0?:|^2001::/.test(s);
}

/** Whether a page of the open web is at this address: no private network, no metadata server, no other port. */
export async function openWeb(raw: string, resolve: (host: string) => Promise<{ address: string }[]> = (h) => lookup(h, { all: true })): Promise<boolean> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(u.protocol) || u.port || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return !privateAddress(host);
  if (!host.includes(".") || /\.(internal|local|localhost)\.?$/i.test(host)) return false;
  const found = await resolve(host).catch(() => []);
  return found.length > 0 && found.every((f) => !privateAddress(f.address));
}

export async function fetchNamed(url: string, init: RequestInit): Promise<Response> {
  if (!visitor()) return fetch(url, init);
  let at = url;
  for (let hop = 0; hop < 6; hop++) {
    if (!(await openWeb(at))) throw new Error("not an address of the open web");
    const res = await fetch(at, { ...init, redirect: "manual" });
    const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!to) return res;
    await res.body?.cancel().catch(() => {});
    at = new URL(to, at).href;
  }
  throw new Error("too many redirects");
}

// ---------- how much ----------

/**
 * What the site's own server gives away in a UTC day. The searches are paid by the visitor; the seconds of computing and the
 * database are the site's. So a person has a ceiling, everybody together has one, and the function has few instances.
 */
/** `all.seconds`: the time instances may be at work in a day, for everybody. A month of it is two thirds of Google's free 180,000 processor-seconds,
 *  and about $3.20 when those are used up. The second database has no free allowance of its own; at the full 400 searches a day it adds a dollar or two. */
export const DAILY = { one: { search: 100, call: 6_000 }, all: { search: 400, seconds: 4_000 } };

/**
 * An instance's own time at work: from the first of the calls that overlap to the last one's end, which is what Google bills.
 * `flush` is given what has passed since the last time, and answers the day's total over all instances.
 */
export function busyMeter(flush: (seconds: number) => Promise<number>, now: () => number = Date.now, everyMs = 30_000) {
  let open = 0;
  let since = 0;
  let unsaved = 0;
  let saved = now();
  let total = 0;
  let day = "";
  const take = () => {
    if (open > 0) {
      unsaved += now() - since;
      since = now();
    }
  };
  const save = async (force: boolean) => {
    take();
    if (!force && now() - saved < everyMs) return;
    const seconds = unsaved / 1000;
    unsaved = 0;
    saved = now();
    total = await flush(seconds);
  };
  return {
    /** Run a call on the meter; refused with `spent` when the day's time is used up. */
    async run<T>(spent: () => Error, call: () => Promise<T>): Promise<T> {
      const today = new Date(now()).toISOString().slice(0, 10);
      const first = day !== today;
      if (first) {
        day = today;
        total = 0;
      }
      if (open++ === 0) since = now();
      const timer = setInterval(() => void save(false).catch(() => {}), everyMs);
      timer.unref?.();
      try {
        // A new instance, and a new day, ask what the others have used before the first call goes on.
        if (first) await save(true);
        if (total >= DAILY.all.seconds) throw spent();
        return await call();
      } finally {
        clearInterval(timer);
        take();
        open--;
        await save(false).catch(() => {});
      }
    },
  };
}
export type Count = { search?: number; call?: number };
export const ALL_SPENT = "This site has given all it can today. It starts again at midnight UTC. Your own copy has no such limit.";
/** Why this call is over the day's limit, or null. A `search` count is given only for a search. */
export function overLimit(mine: Count, all: Count): string | null {
  if ((mine.call ?? 0) >= DAILY.one.call || (mine.search ?? 0) >= DAILY.one.search)
    return `That is the most one person can do here in a day (${DAILY.one.search} searches). It starts again at midnight UTC.`;
  if ((all.search ?? 0) >= DAILY.all.search) return ALL_SPENT;
  return null;
}
