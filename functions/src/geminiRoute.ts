import { HttpsError } from "firebase-functions/v2/https";
import { bare, shaped, type PlanAsk } from "./plans.js";
import { costOf, gemini, requestBody, type GeminiResult, type GeminiUsage } from "./gemini.js";

export type GeminiAccess = string | { bloomwinnow: string; key: string } | { free: (prompt: string) => Promise<string> } | { plan: PlanAsk };

export async function geminiVia(model: string, prompt: string, generationConfig: Record<string, unknown>, access: GeminiAccess): Promise<GeminiResult> {
  if (typeof access === "string") return gemini(model, prompt, generationConfig, access);
  if ("free" in access) return { text: await access.free(prompt), costDollars: 0 };
  if ("plan" in access) return { text: bare(await access.plan(shaped(prompt, generationConfig)), generationConfig), costDollars: 0 };
  const res = await fetch(`${access.bloomwinnow}/google/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${access.key}` },
    body: JSON.stringify(requestBody(model, prompt, generationConfig)),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    // bloomwinnow's own refusal (a cap, a key without permission) is final whatever its status, so 403 to a caller that retries 429 and 5xx.
    const refused = res.headers.get("x-bw-refused");
    if (refused) throw new HttpsError("unavailable", `Gemini 403: bloomwinnow refused the call (${refused.slice(0, 40)}): ${detail.slice(0, 200)}`);
    // Switched off, the lane answers a bare "Not Found"; Google's own 404, for a model, is JSON.
    if (res.status === 404 && !detail.trimStart().startsWith("{")) throw new HttpsError("unavailable", "Gemini 404: bloomwinnow's paid calls are switched off");
    throw new HttpsError("unavailable", `Gemini ${res.status}: ${detail.slice(0, 300)}`);
  }
  const data = (await res.json()) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: GeminiUsage };
  const u = data.usageMetadata ?? {};
  return { text: data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? "", costDollars: costOf(model, u), usage: u };
}
