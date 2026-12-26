/**
 * One way to call Gemini, and one table of the models it may call.
 *
 * This began inside `enrich.ts`, where it was the only caller. The grader needs the same call
 * and the same prices, and a second copy of a price table is a copy that goes stale silently —
 * the cost figures the usage page reports would drift from what is actually being spent without
 * anything failing.
 *
 * **The table is also the allowlist.** A model that is not in it is refused before any request
 * is sent. It used to fall back to a price of zero, and that is how the node2bio narrator, on
 * `gemini-2.5-flash`, reported every one of its calls as free: a missing row is not an error
 * anywhere, it is a smaller number on the usage page.
 */
import { HttpsError } from "firebase-functions/v2/https";

/** $ per 1M tokens, and the first moment (ms since epoch, UTC) from which that price applies. */
interface Price {
  from: number;
  input: number;
  output: number;
}

interface ModelSpec {
  /** Ascending by `from`. The last row whose `from` has passed is the price. */
  prices: Price[];
  /**
   * The thinking setting this model accepts, decided here and nowhere else.
   *
   * The two generations do not take the same knob. 2.5 takes `thinkingBudget: 0`, which turns
   * thinking off. 3.5 flash-lite refuses it with HTTP 400 `INVALID_ARGUMENT` and takes
   * `thinkingLevel: "minimal"`, which bought 0 thinking tokens over 359 hits
   * (docs/grader-comparison.md). Sending the 2.5 knob to every model is what would have broken
   * the narrator the day Google reroutes `gemini-2.5-flash` to 3.5 flash-lite.
   */
  thinking: Record<string, unknown>;
}

const ALWAYS = 0;
/** 2027-01-01T00:00:00Z. Google's price page: 3.8 flash doubles "starting January 1, 2027". */
const JAN_1_2027 = Date.UTC(2027, 0, 1);

/**
 * Gemini API paid-tier list prices, text input, read from aistudio.google.com/docs/pricing on
 * 2026-11-17. Output prices include thinking tokens.
 *
 * **Not here on purpose: `gemini-2.5-flash`.** Google retires it on 1 December 2026 (the earliest
 * date; aistudio.google.com/docs/deprecations) and from then routes requests for it to
 * `gemini-3.5-flash-lite`, billed at that model's rates. A name that a vendor's router resolves is
 * a model nobody chose, so it is refused here rather than priced: callers name the model they
 * mean.
 */
export const MODELS: Record<string, ModelSpec> = {
  "gemini-2.5-flash-lite": {
    prices: [{ from: ALWAYS, input: 0.1, output: 0.4 }],
    thinking: { thinkingBudget: 0 },
  },
  "gemini-3.5-flash-lite": {
    prices: [{ from: ALWAYS, input: 0.3, output: 2.5 }],
    thinking: { thinkingLevel: "minimal" },
  },
  /**
   * For the domain agent's pilot (docs/domain-agent-pilot.md). **Shuts down 7 May 2027**, replaced
   * by `gemini-3.5-flash-lite` (aistudio.google.com/docs/deprecations, read 2026-11-17). Price read
   * from the pricing page the same day. It accepts both thinking knobs (probed live 2026-11-17);
   * it gets the 3.x one so the generation decides the knob, not the model's tolerance.
   */
  "gemini-3.1-flash-lite": {
    prices: [{ from: ALWAYS, input: 0.25, output: 1.5 }],
    thinking: { thinkingLevel: "minimal" },
  },
  "gemini-3.8-flash": {
    prices: [
      { from: ALWAYS, input: 0.75, output: 3.75 },
      { from: JAN_1_2027, input: 1.5, output: 7.5 },
    ],
    // What enrich.ts has always sent it; measured again 2026-11-17 with a live call.
    thinking: { thinkingBudget: 0 },
  },
};

function spec(model: string): ModelSpec {
  const s = MODELS[model];
  if (!s) {
    throw new HttpsError(
      "internal",
      `Gemini model "${model}" is not in gemini.ts MODELS; add its price and thinking setting first`
    );
  }
  return s;
}

/** The price in force at `at`. Exported for the test and for estimates made before a call. */
export function priceOf(model: string, at: number = Date.now()): { input: number; output: number } {
  const rows = spec(model).prices;
  let p = rows[0];
  for (const r of rows) if (r.from <= at) p = r;
  return { input: p.input, output: p.output };
}

/** The thinking config sent with every call to this model. Exported for the test. */
export function thinkingConfigOf(model: string): Record<string, unknown> {
  return { ...spec(model).thinking };
}

/** The request body, built in one place so the test sees exactly what is sent. */
export function requestBody(
  model: string,
  prompt: string,
  generationConfig: Record<string, unknown>
): Record<string, unknown> {
  return {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { thinkingConfig: thinkingConfigOf(model), ...generationConfig },
  };
}

export interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
}

export interface GeminiResult {
  text: string;
  costDollars: number;
  /**
   * As the API reported it. Kept so a caller measuring throughput counts tokens, not guesses.
   * Optional because callers that wrap a result (enrich.ts) pass on only the text and the cost.
   */
  usage?: GeminiUsage;
}

export function costOf(model: string, u: GeminiUsage, at: number = Date.now()): number {
  const price = priceOf(model, at);
  return (
    ((u.promptTokenCount ?? 0) * price.input +
      ((u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0)) * price.output) /
    1e6
  );
}

export async function gemini(
  model: string,
  prompt: string,
  generationConfig: Record<string, unknown>,
  apiKey: string
): Promise<GeminiResult> {
  const body = requestBody(model, prompt, generationConfig);
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new HttpsError("unavailable", `Gemini ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
    usageMetadata?: GeminiUsage;
  };
  const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "";
  const u = data.usageMetadata ?? {};
  return { text, costDollars: costOf(model, u), usage: u };
}

// ---------- function calling ----------

/**
 * One part of a turn, as the API sends it. Kept loose on purpose: a model turn must be sent back
 * **verbatim** in the history — Gemini 3 attaches a `thoughtSignature` to its function calls and
 * an `id` to each call, and a history that drops either is a different conversation from the one
 * the model had (and the API may refuse it).
 */
export interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args?: Record<string, unknown>; id?: string };
  functionResponse?: { name: string; response: Record<string, unknown>; id?: string };
  thoughtSignature?: string;
  thought?: boolean;
  [k: string]: unknown;
}

export interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

export interface FunctionDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface GeminiTurn {
  /** The model's parts exactly as returned, for appending to the history unchanged. */
  content: GeminiContent;
  calls: { name: string; args: Record<string, unknown>; id?: string }[];
  text: string;
  finishReason: string;
  usage: GeminiUsage;
  costDollars: number;
  ms: number;
}

/** The function-calling request body: same model table, same thinking setting as `requestBody`. */
export function turnRequestBody(
  model: string,
  contents: GeminiContent[],
  opts: {
    system?: string;
    tools?: FunctionDeclaration[];
    /** "AUTO" lets the model answer in text; "ANY" forces a call (optionally to `allowed` only). */
    mode?: "AUTO" | "ANY" | "NONE";
    allowed?: string[];
    generationConfig?: Record<string, unknown>;
  }
): Record<string, unknown> {
  return {
    ...(opts.system ? { systemInstruction: { parts: [{ text: opts.system }] } } : {}),
    contents,
    ...(opts.tools?.length ? { tools: [{ functionDeclarations: opts.tools }] } : {}),
    ...(opts.tools?.length
      ? {
          toolConfig: {
            functionCallingConfig: {
              mode: opts.mode ?? "AUTO",
              ...(opts.allowed?.length && opts.mode === "ANY" ? { allowedFunctionNames: opts.allowed } : {}),
            },
          },
        }
      : {}),
    generationConfig: { thinkingConfig: thinkingConfigOf(model), ...(opts.generationConfig ?? {}) },
  };
}

/**
 * One model turn with tools. The only other door into Gemini besides `gemini()`, and it goes
 * through the same allowlist and price table. `signal` lets a caller enforce a wall-clock cap.
 */
export async function geminiTurn(
  model: string,
  contents: GeminiContent[],
  opts: Parameters<typeof turnRequestBody>[2],
  apiKey: string,
  signal?: AbortSignal
): Promise<GeminiTurn> {
  const body = turnRequestBody(model, contents, opts);
  const t0 = Date.now();
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal,
    }
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new HttpsError("unavailable", `Gemini ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
    usageMetadata?: GeminiUsage;
  };
  const cand = data.candidates?.[0];
  const parts = cand?.content?.parts ?? [];
  const u = data.usageMetadata ?? {};
  return {
    content: { role: "model", parts },
    calls: parts
      .filter((p) => p.functionCall)
      .map((p) => ({ name: p.functionCall!.name, args: p.functionCall!.args ?? {}, id: p.functionCall!.id })),
    text: parts
      .filter((p) => typeof p.text === "string" && !p.thought)
      .map((p) => p.text)
      .join("")
      .trim(),
    finishReason: cand?.finishReason ?? "",
    usage: u,
    costDollars: costOf(model, u),
    ms: Date.now() - t0,
  };
}
