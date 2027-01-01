import type { HttpsCallable, HttpsCallableOptions, httpsCallable } from "firebase/functions";

export type KeyName = "exa" | "serper" | "gemini" | "youtube" | "books" | "filmot" | "vimeo" | "marginalia" | "openalex";
export type Keys = Partial<Record<KeyName, string>>;
export type Lane = "owner" | "visitor";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const box = (): Store => localStorage;
const keysAt = (uid: string) => `googlong.keys.${uid}`;
/** Stands for the account of somebody who isn't signed in. */
export const GUEST = "guest";
const GUEST_AT = "googlong.guest";
let guestHere = "";
/** The random number the server knows a guest's own searches by. Where nothing can be kept, it lasts as long as the page. */
export function guestNumber(store: Store = box()): string {
  try {
    const known = store.getItem(GUEST_AT);
    if (known && /^[0-9a-f]{32}$/.test(known)) return known;
  } catch {
    // unreadable storage: this page's own number
  }
  guestHere ||= [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  try {
    store.setItem(GUEST_AT, guestHere);
  } catch {
    // as above
  }
  return guestHere;
}

const laneAt = (uid: string) => `googlong.lane.${uid}`;

export function loadKeys(uid: string, store: Store = box()): Keys {
  try {
    const v: unknown = JSON.parse(store.getItem(keysAt(uid)) ?? "{}");
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).filter(([, k]) => typeof k === "string" && k)) : {};
  } catch {
    return {};
  }
}

export function saveKeys(uid: string, keys: Keys, store: Store = box()): void {
  const kept = Object.fromEntries(Object.entries(keys).map(([n, k]) => [n, (k ?? "").trim()]).filter(([, k]) => k));
  if (Object.keys(kept).length) store.setItem(keysAt(uid), JSON.stringify(kept));
  else store.removeItem(keysAt(uid));
}

/** Keys entered before signing in go to the account, unless it has some already. */
export function takeGuestKeys(uid: string, store: Store = box()): void {
  const theirs = loadKeys(GUEST, store);
  if (!Object.keys(theirs).length || Object.keys(loadKeys(uid, store)).length) return;
  saveKeys(uid, theirs, store);
  saveKeys(GUEST, {}, store);
}

/** Calls that are nothing without a Gemini key. Grading isn't one: free AI does it for who has none. They fail here, at once, and the page goes on without them as it does when one fails. */
const NEEDS_GEMINI = new Set(["enrich", "derive", "round2", "ambiguity", "columns"]);
const OWNERS_ONLY = new Set(["seatCatalog", "seatAsk", "seatStatus", "duoStatus", "duoRetry", "domainInfo", "domainClone", "corpusCloneEstimate", "corpusCloneStart", "domainFacets", "corpusFacets", "domainList", "domainInventory"]);

/** Why this call isn't made for a visitor, or null. */
export function notForVisitor(op: string, keys: Keys): string | null {
  if (OWNERS_ONLY.has(op)) return "Only the owner of this copy can use that. In your own copy it is yours.";
  if (NEEDS_GEMINI.has(op) && !keys.gemini) return "This needs a Gemini key.";
  return null;
}

const asked = new Map<string, Promise<Lane>>();
export function laneOf(uid: string, ask: () => Promise<boolean>, store: Store = box()): Promise<Lane> {
  if (uid === GUEST) return Promise.resolve("visitor");
  const known = store.getItem(laneAt(uid));
  if (known === "owner" || known === "visitor") return Promise.resolve(known);
  let p = asked.get(uid);
  if (!p) {
    p = ask().then(
      (owner) => {
        const lane: Lane = owner ? "owner" : "visitor";
        store.setItem(laneAt(uid), lane);
        return lane;
      },
      () => {
        asked.delete(uid);
        return "owner";
      }
    );
    asked.set(uid, p);
  }
  return p;
}

let currentLane: ((uid: string) => Promise<Lane>) | null = null;
export const whichLane = (uid: string): Promise<Lane> => currentLane?.(uid) ?? Promise.resolve("owner");
let deleteAll: (() => Promise<unknown>) | null = null;
/** Deletes everything the server keeps for the visitor. */
export const forgetMe = (): Promise<unknown> => deleteAll?.() ?? Promise.reject(new Error("not ready"));

/** `httpsCallable`, choosing the lane at each call. */
export function visitorCalls(real: typeof httpsCallable, uid: () => string | null): typeof httpsCallable {
  const make = <Req, Res, Chunk = unknown>(functions: Parameters<typeof httpsCallable>[0], name: string, options?: HttpsCallableOptions) => {
    const own = real<Req, Res, Chunk>(functions, name, options);
    const asGuest = () => (uid() ? {} : { guest: guestNumber() });
    const theirs = real<unknown, Res, Chunk>(functions, "visitor", { timeout: 120_000 });
    const who = real<unknown, { owner: boolean }>(functions, "visitor");
    currentLane ??= (id) => laneOf(id, async () => (await who({ op: "who" })).data.owner);
    deleteAll ??= () => who({ op: "forget", ...asGuest() });
    const route = async (data: unknown) => {
      const id = uid() ?? GUEST;
      if ((await whichLane(id)) === "owner") return null;
      const keys = loadKeys(id);
      const no = notForVisitor(name, keys);
      if (no) throw new Error(no);
      return { op: name, data: data ?? {}, keys, ...asGuest() };
    };
    const call = async (data?: Req | null) => {
      const v = await route(data);
      return v ? theirs(v) : own(data);
    };
    call.stream = async (data?: Req | null, o?: Parameters<HttpsCallable["stream"]>[1]) => {
      const v = await route(data);
      return v ? theirs.stream(v, o) : own.stream(data, o);
    };
    return call as HttpsCallable<Req, Res, Chunk>;
  };
  return make as typeof httpsCallable;
}
