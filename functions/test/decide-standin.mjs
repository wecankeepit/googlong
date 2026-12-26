// bloomwinnow's decision ask (run-contract §15.24) as a fake `fetch`: strict about the request, so a
// field it would refuse fails here first. `judge` says what the "model" thinks of a state.
const LIST = { "jev-1.16": { price: 0.021, context: 64_000, question: 32_000 }, "gemini-decision-2": { price: 0.1, context: 262_144, question: 262_144 } };
const FIELDS = new Set(["model", "models", "state", "questions", "spend", "requestId"]);
const tokens = (s) => Math.ceil(s.length / 4);

export function standin(o = {}) {
  const st = { posts: [], gets: 0, inFlight: 0, peak: 0, keys: new Set() };
  const json = (status, body) => ({ status, text: async () => JSON.stringify(body), headers: { get: () => null } });
  const refuse = (status, code, more = {}) => json(status, { error: { code, message: `stand-in: ${code}`, ...more } });
  const fetch = async (url, init) => {
    const u = new URL(url);
    if (u.origin !== "https://bloomwinnow.web.app") throw new Error(`a call went to ${u.host}`);
    if (u.pathname !== "/v1/decide") return json(404, { error: { code: "not_found", message: "no such path" } });
    if (o.off) return refuse(503, "not_switched_on");
    if (init.headers.Authorization !== "Bearer bw_test") return refuse(401, "unauthenticated");
    if (init.method === "GET") {
      st.gets++;
      const models = u.searchParams.get("models").split(",");
      const listed = models.filter((m) => LIST[m] && !(o.unlisted ?? []).includes(m));
      return json(200, {
        on: true, use: o.out ? null : listed[0] ?? null,
        models: models.map((m) => (listed.includes(m) ? { model: m, served: true, plan: "opencode", inputUsdPerMTok: LIST[m].price, contextTokens: LIST[m].context } : { model: m, served: false })),
        allowance: { plan: "opencode", out: !!o.out, stopsAtPercent: 97, monthlyUsd: 10, ...(o.left !== undefined ? { leftUsd: o.left } : {}), meters: { rolling: { percent: 3, resetsAt: "2026-12-25T06:00:00.000Z" }, weekly: { percent: o.out ? 99 : 40, resetsAt: "2026-12-28T00:00:00.000Z" }, monthly: { percent: 49, resetsAt: "2027-01-10T00:00:00.000Z" } } },
        readAt: "2026-12-25T05:00:00.000Z",
      });
    }
    st.inFlight++;
    st.peak = Math.max(st.peak, st.inFlight);
    try {
      if (o.latency) await new Promise((r) => setTimeout(r, o.latency));
      const b = JSON.parse(init.body);
      const bad = (m) => refuse(400, "bad_request", { message: m });
      for (const k of Object.keys(b)) if (!FIELDS.has(k)) return bad(`unknown field ${k}`);
      if (!Array.isArray(b.models) || b.models.length < 1 || b.models.length > 5) return bad("models");
      if (typeof b.state !== "string" || !b.state || b.state.length > 400_000) return bad("state");
      if (b.spend?.allowPaid) return refuse(400, "paid_not_available");
      const qs = Object.entries(b.questions ?? {});
      if (qs.length < 1 || qs.length > 20) return bad("questions");
      for (const [id, q] of qs) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) return bad("question id");
        for (const k of Object.keys(q)) if (!["type", "instructions", "criteria"].includes(k)) return bad(`unknown field ${k}`);
        if (typeof q.instructions !== "string" || !q.instructions || q.instructions.length > 20_000) return bad("instructions");
        if (q.type === "score" && !(Array.isArray(q.criteria) && q.criteria.length >= 2 && q.criteria.length <= 10)) return bad("score criteria");
        if (q.type === "choice") {
          const n = q.criteria && !Array.isArray(q.criteria) ? Object.keys(q.criteria).length : 0;
          if (n < 2 || n > 255 || Object.values(q.criteria).some((v) => typeof v !== "string" || !v)) return bad("choice criteria");
        }
      }
      const model = b.models[0];
      const nth = st.posts.push({ model, state: b.state, questions: b.questions });
      const special = o.answer?.({ model, state: b.state, questions: b.questions, nth });
      if (special) return special.code ? refuse(special.status, special.code, special.more) : json(200, special);
      const lim = LIST[model];
      const inTok = tokens(b.state) + qs.reduce((n, [, q]) => n + tokens(JSON.stringify(q)), 0);
      if (new Set(b.models).size !== b.models.length || b.models.some((m) => m !== m.toLowerCase())) return bad("models");
      if (inTok > lim.context || qs.some(([, q]) => tokens(b.state) + tokens(JSON.stringify(q)) > lim.question)) return refuse(413, "too_large");
      const v = o.judge(b.state, model, b.questions);
      if (v === "refuse") return refuse(422, "content_refused");
      const answers = {};
      for (const [id, q] of qs) {
        if (q.type === "score") {
          const p = v.grade ?? [1, 0, 0, 0, 0];
          answers[id] = { type: "score", score: p.reduce((n, x, i) => n + x * i, 0), probabilities: Object.fromEntries(p.map((x, i) => [String(i), x])), confidence: 0.5 };
        } else if (q.type === "noul") answers[id] = { type: "noul", noul: v[id] ?? 0, confidence: null };
        else answers[id] = { type: "choice", choice: v[id] ?? "none", probabilities: {}, confidence: 0.8 };
      }
      return json(200, { model, served: `${model}.0`, plan: "opencode", paid: false, answers, usage: { inputTokens: inTok, outputTokens: 20 }, costUsd: 0, listUsd: (inTok * lim.price) / 1e6, passedOver: [], ms: 5 });
    } finally {
      st.inFlight--;
    }
  };
  return { fetch, st };
}
