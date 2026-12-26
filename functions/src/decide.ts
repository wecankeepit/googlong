import { BW_BASE, type Fetch } from "./bloomwinnow.js";

export type Question =
  /** A level on an ordered rubric, WORST FIRST: `levels[0]` is the bottom. */
  | { type: "score"; instructions: string; levels: string[] }
  | { type: "noul"; instructions: string }
  /** Option name to what it means. */
  | { type: "choice"; instructions: string; options: Record<string, string> };

export type Answer =
  /** `probabilities[i]` is the share on `levels[i]`; they sum to 1. */
  | { type: "score"; probabilities: number[]; confidence: number }
  | { type: "noul"; p: number }
  | { type: "choice"; choice: string; confidence: number };

export interface Decision {
  answers: Record<string, Answer>;
  /** The exact version that answered. */
  model: string;
  /** null when the provider did not count. */
  tokensIn: number | null;
  /** Money charged. 0 on a plan. */
  costUsd: number;
  /** What the call took from the plan's allowance, at list price. */
  listUsd: number | null;
}

/**
 * Why a decision was not given, in the words the engine acts on:
 * - `refused`: the provider will not judge this text. Final for this text and this model.
 * - `too_large`: more than the model takes. Smaller pieces may fit.
 * - `allowance`: the plan's allowance is used up. Nothing more will be answered until `resetsAt`.
 * - `rate`: too fast, or the provider is overloaded. Wait `retryAfterMs` and send again.
 * - `off`: the lane is switched off, this key may not use it, or no plan serves the model.
 * - `bad`: we asked wrongly. Never resent.
 * - `key`: bloomwinnow could not read the plan's key or its meters. Nothing was sent; it seldom clears in seconds.
 * - `transient`: anything else. May be resent.
 */
export type DecideCode = "refused" | "too_large" | "allowance" | "rate" | "off" | "bad" | "key" | "transient";

export class DecideError extends Error {
  constructor(
    readonly code: DecideCode,
    message: string,
    readonly retryAfterMs: number | null = null,
    readonly resetsAt: string | null = null
  ) {
    super(message);
  }
}

export interface ServedModel {
  model: string;
  /** List price of a million input tokens; output is free on every decision model. */
  usdPerMInput: number;
  plan: string;
}

/** What a read would meet now. `off`: the lane cannot be used at all, and `why` says it in a sentence. */
export type Lane =
  | { state: "off"; why: string }
  | { state: "out"; plan: string; resetsAt: string | null; models: ServedModel[] }
  /** `leftUsd`: list-price dollars left before the plan's first window stops; null when it was not said. */
  | { state: "on"; models: ServedModel[]; leftUsd: number | null };

export interface Decider {
  decide(model: string, state: string, questions: Record<string, Question>): Promise<Decision>;
  /** Which of these models a plan serves now. Free. */
  lane(models: string[]): Promise<Lane>;
}

export const listUsd = (tokensIn: number, usdPerMInput: number) => (tokensIn * usdPerMInput) / 1e6;

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : null);
const obj = (x: unknown): Record<string, unknown> | null => (x && typeof x === "object" && !Array.isArray(x) ? (x as Record<string, unknown>) : null);
const text = (x: unknown): string | null => (typeof x === "string" && x ? x : null);

/** bloomwinnow's refusal codes (§15.24) as ours. An unknown 4xx is `bad`: never resent, and shown in its own words. */
export function codeOf(status: number, code: string): DecideCode {
  switch (code) {
    case "content_refused":
      return "refused";
    case "too_large":
      return "too_large";
    case "allowance_out":
      return "allowance";
    case "rate_limited":
    case "overloaded":
      return "rate";
    case "not_switched_on":
    case "unauthenticated":
    case "key_not_allowed":
    case "model_not_served":
      return "off";
    case "bad_request":
    case "paid_not_available":
      return "bad";
    case "key_unavailable":
      return "key";
    case "unavailable":
    case "timeout":
      return "transient";
  }
  if (status === 429) return "rate";
  // A path the server does not have yet is the lane being off, as an unknown key is.
  if (status === 401 || status === 403 || status === 404) return "off";
  if (status === 413) return "too_large";
  if (status >= 400 && status < 500) return "bad";
  return "transient";
}

/**
 * One answer, read strictly against its question: a probability missing, out of range, or of
 * another type is an unreadable answer, not a low grade.
 */
export function readAnswer(q: Question, raw: unknown): Answer | null {
  const a = obj(raw);
  if (!a) return null;
  if (a.type !== q.type) return null;
  if (q.type === "noul") {
    const p = num(a.noul);
    return p === null || p < 0 || p > 1 ? null : { type: "noul", p };
  }
  const probs = obj(a.probabilities);
  const confidence = num(a.confidence) ?? 0;
  if (q.type === "choice") {
    const choice = text(a.choice);
    return choice === null || !Object.hasOwn(q.options, choice) ? null : { type: "choice", choice, confidence };
  }
  const list = probs ? q.levels.map((_, i) => num(probs[String(i)])) : null;
  if (!list || list.some((p) => p === null || p < 0 || p > 1)) return null;
  const sum = (list as number[]).reduce((x, y) => x + y, 0);
  if (sum < 0.9 || sum > 1.1) return null;
  return { type: "score", probabilities: (list as number[]).map((p) => p / sum), confidence };
}

export function bwDecider(o: { fetch: Fetch; key: () => string; base?: string; timeoutMs?: number }): Decider {
  const base = o.base ?? BW_BASE;
  const call = async (method: "GET" | "POST", path: string, timeoutMs: number, body?: unknown): Promise<Record<string, unknown>> => {
    const key = o.key();
    if (!key) throw new DecideError("off", "no bloomwinnow API key is set");
    let res: Awaited<ReturnType<Fetch>>;
    try {
      res = await o.fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      throw new DecideError("transient", `bloomwinnow could not be reached: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
    }
    let j: Record<string, unknown> | null = null;
    try {
      j = obj(JSON.parse(await res.text()));
    } catch {
      j = null;
    }
    if (res.status < 200 || res.status >= 300) {
      const err = obj(j?.error);
      throw new DecideError(codeOf(res.status, text(err?.code) ?? ""), (text(err?.message) ?? `HTTP ${res.status}`).slice(0, 300), num(err?.retryAfterMs), text(err?.resetsAt));
    }
    if (!j) throw new DecideError("transient", "bloomwinnow answered with something that is not JSON");
    return j;
  };
  return {
    async decide(model, state, questions) {
      const wire = Object.fromEntries(
        Object.entries(questions).map(([k, q]) => [
          k,
          {
            type: q.type,
            instructions: q.instructions,
            ...(q.type === "score" ? { criteria: q.levels } : q.type === "choice" ? { criteria: q.options } : {}),
          },
        ])
      );
      const j = await call("POST", "/decide", o.timeoutMs ?? 58_000, { models: [model], state, questions: wire, spend: { allowPaid: false } });
      const got = obj(j.answers) ?? {};
      const answers: Record<string, Answer> = {};
      for (const [k, q] of Object.entries(questions)) {
        const a = readAnswer(q, got[k]);
        if (!a) throw new DecideError("transient", `the answer to "${k}" could not be read`);
        answers[k] = a;
      }
      return { answers, model: text(j.served) ?? text(j.model) ?? model, tokensIn: num(obj(j.usage)?.inputTokens), costUsd: num(j.costUsd) ?? 0, listUsd: num(j.listUsd) };
    },
    async lane(models) {
      let j: Record<string, unknown>;
      try {
        j = await call("GET", `/decide?models=${encodeURIComponent(models.join(","))}`, 10_000);
      } catch (e) {
        if (e instanceof DecideError) return { state: "off", why: e.message };
        throw e;
      }
      const served = (Array.isArray(j.models) ? j.models.map(obj) : []).flatMap((m): ServedModel[] => {
        const price = num(m?.inputUsdPerMTok);
        // A model without a price cannot be held to a ceiling, so it is not used.
        return m?.served === true && typeof m.model === "string" && models.includes(m.model) && price !== null ? [{ model: m.model, usdPerMInput: price, plan: text(m.plan) ?? "" }] : [];
      });
      if (j.on !== true) return { state: "off", why: "bloomwinnow's decision asks are switched off" };
      const al = obj(j.allowance);
      if (al?.out === true) {
        // The meter that is out: of those at or over the stop, the one that resets last holds everything.
        const stop = num(al.stopsAtPercent) ?? 100;
        const resets = Object.values(obj(al.meters) ?? {})
          .map(obj)
          .filter((m) => (num(m?.percent) ?? 0) >= stop)
          .map((m) => text(m?.resetsAt))
          .filter((x): x is string => x !== null && Number.isFinite(Date.parse(x)))
          .sort((a, b) => Date.parse(b) - Date.parse(a));
        return { state: "out", plan: text(al.plan) ?? "", resetsAt: resets[0] ?? null, models: served };
      }
      if (typeof j.use !== "string" || served.length === 0) return { state: "off", why: "no plan serves these models now" };
      return { state: "on", models: served, leftUsd: num(al?.leftUsd) };
    },
  };
}
