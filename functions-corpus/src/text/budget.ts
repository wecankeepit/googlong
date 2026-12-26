export const MONTHLY_CEILING_USD = 50;
/** The day's share in millionths of a dollar: the ceiling over the longest month. */
export const DAY_MICROS = Math.floor((MONTHLY_CEILING_USD * 1_000_000) / 31);

/** Cloud Run's request-based list prices, us-central1, in millionths of a dollar. */
const VCPU_MS = 0.024;
const GIB_MS = 0.0025;
/** An instance's millisecond by the function's size (corpusText.ts declares the same sizes). */
export const RATE_MS = { page: 1 * VCPU_MS + 0.5 * GIB_MS, search: 2 * VCPU_MS + 4 * GIB_MS } as const;
/** A request's fixed part (an estimate): the invocation, two Firestore reads and a write, a few bucket reads. */
export const REQUEST_MICROS = 6;
/** A byte sent out through Hosting, at 0.15 dollars a GB. */
export const BYTE_MICROS = 0.00015;

export type Meter = keyof typeof RATE_MS;

/** A request's estimated cost in millionths of a dollar, rounded up (never 0). */
export function costMicros(fn: Meter, ms: number, bytes: number): number {
  return Math.ceil(REQUEST_MICROS + Math.max(0, ms) * RATE_MS[fn] + Math.max(0, bytes) * BYTE_MICROS);
}

/** Whether a day that has been charged `micros` may answer another request. */
export const dayOpen = (micros: number) => !(micros >= DAY_MICROS);
