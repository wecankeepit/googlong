/**
 * Free AI for a visitor who brought no Gemini key: one call that grades one search, through bloomwinnow's free models.
 *
 * The client is the prompt box's own (`functions-wikiware/wikiware/free.js`, copied beside the build by scripts/free-models.mjs). The
 * gateway knows this site's server by `FREE_MODELS_KEY`, which is made from the box's sealing words and doesn't give them away; it
 * opens nothing but the site's daily allowance of free runs. That allowance is the box's too, so the grader takes only a part of it.
 */
import { createRequire } from "node:module";
import { wholeDb } from "./common.js";

/** Free gradings a day, for everybody. The gateway gives this site 200 runs a day; the rest is the prompt box's. */
export const FREE_GRADINGS = 140;
/** How long a grading may take, all models tried. */
const PATIENCE_MS = 80_000;
export const FREE_USED_UP = "Today's free AI is used up, so these results are not graded. It starts again at midnight UTC; a Gemini key of your own has no such limit.";

interface Free {
  member(o: { store: { load(): Promise<string | null>; save(token: string): Promise<void> }; fetch: typeof fetch }): () => Promise<string>;
  asker(o: { signIn: () => Promise<string>; first: string; deadline: number; log: (o: unknown) => void; fetch: typeof fetch }): (prompt: string, read: (text: string) => string) => Promise<{ text: string }>;
  QUICK: string;
}
let free: Free | null = null;
let signIn: (() => Promise<string>) | null = null;

export const freeModelsReady = (): boolean => !!process.env.FREE_MODELS_KEY;

/** Asks the free models, best and quickest first. `read` throws on an answer that is no use, and the next model is asked. */
export async function askFree(prompt: string, read: (text: string) => string): Promise<string> {
  free ??= createRequire(import.meta.url)("./free/free.js") as Free;
  const withKey: typeof fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    if (headers.has("X-Site-Key")) headers.set("X-Site-Key", process.env.FREE_MODELS_KEY ?? "");
    return fetch(url, { ...init, headers });
  };
  const kept = wholeDb.collection("limits").doc("free-account");
  signIn ??= free.member({
    store: { load: async () => ((await kept.get()).data()?.token as string) ?? null, save: async (token) => void (await kept.set({ token })) },
    fetch: withKey,
  });
  const ask = free.asker({ signIn, first: free.QUICK, deadline: Date.now() + PATIENCE_MS, log: () => {}, fetch: withKey });
  return (await ask(prompt, read)).text;
}
