/**
 * "The why": a letter grade and a reason for every hit.
 *
 * The engines rank by their own lights — link graphs, embeddings, keyword overlap — and the
 * fused rank averages those opinions without ever asking whether a page actually answers what
 * was asked. This reads the text and says so, in one letter and a dozen words.
 *
 * **It reorders and nothing else.** No hit is added, no hit is dropped, no hit is hidden by its
 * grade. An F still appears, still carries its reading time, still sits on the slider. That is
 * deliberate: a grader that could delete results would make its own mistakes unfalsifiable,
 * because the evidence against it would be exactly what it removed. Sorting is a claim the
 * reader can check by scrolling.
 *
 * Grading is cached per (rubric, language, query, url), so the second search for the same thing
 * costs nothing and "fetch 10 more" pays only for the ten.
 */
import { countWords, db, firstWords, resolvedUrl, sha1 } from "./common.js";
import { geminiVia, type GeminiAccess } from "./geminiRoute.js";
import { loadStoredPage } from "./text.js";
import { normalize } from "./query.js";

/**
 * Bumped when the rubric or the prompt changes in a way that would change a grade. It leads
 * the cache key, so a bump retires every stored grade lazily — the next search regrades what
 * it needs and nothing is rewritten in bulk.
 */
export const RUBRIC_VERSION = "4";

const GRADE_MODEL = "gemini-2.5-flash-lite";

/**
 * How much of each page the grader reads. Twelve hundred words is roughly the first three
 * screens: enough to tell an article that answers the question from one that merely mentions
 * it, and short enough that forty of them fit in one call. Reading the whole of forty pages
 * would cost about ten times as much to settle the same question.
 */
const BODY_WORDS = 1_200;

/** Candidates per binder, and the character budget that overrides it on long pages. */
const MAX_PER_BINDER = 40;
/** ~120k tokens, counted the cheap way: four characters to a token is close enough to pack by. */
const BINDER_CHAR_BUDGET = 120_000 * 4;

export type Grade = "A" | "B" | "C" | "D" | "F";

const GRADES: readonly string[] = ["A", "B", "C", "D", "F"];

/** Lower is better. Ungraded sorts below F rather than being imputed as one. */
export const GRADE_RANK: Record<string, number> = { A: 1, B: 2, C: 3, D: 4, F: 5 };
export const UNGRADED_RANK = 99;

export interface GradeCandidate {
  url: string;
  title: string;
  snippet?: string;
  /**
   * What the reader would see on the card. The grader was judging a title, a url and some prose
   * with no idea whether it was looking at a three-minute clip or a twelve-hour live stream —
   * so fourteen day-long news archives graded B for saying the searcher's name once.
   */
  kind?: string;
  durationSec?: number | null;
  words?: number | null;
  platform?: string;
  show?: string;
  channel?: string;
  /** The lines that actually matched, for captions and broadcasts. */
  captionHits?: { text: string }[];
}

export interface Verdict {
  grade: Grade;
  why: string;
}

export interface GradeRun {
  /** url → verdict. A url absent from this map was not graded; it is not an F. */
  grades: Record<string, Verdict>;
  /** The request as the grader restated it, in the reader's language. "" when nothing graded. */
  interpretation: string;
  /** Letters to counts, with "-" for ungraded. Every candidate appears in exactly one bucket. */
  distribution: Record<string, number>;
  costDollars: number;
  calls: number;
  ms: number;
}

/**
 * A grade belongs to a (rubric, language, query, url) and to nothing else. The query is
 * normalised so that capitalisation and accents do not buy a second grading of the same
 * question, and the language is in the key because the rationale is written in it.
 */
export function gradeKey(version: string, lang: string, query: string, url: string): string {
  return sha1(`${version}\n${lang}\n${normalize(query)}\n${resolvedUrl(url, "gradeKey")}`);
}

// ---------- the prompt ----------

/**
 * The rubric. Written to be about substance rather than surface: an engine already knows which
 * pages contain the words, and grading on that again would only launder the ranking we are
 * trying to improve.
 *
 * The permission to fail most of the list matters. A model asked to grade ten results will
 * spread them across the alphabet if nothing tells it not to, and a SERP where everything is a
 * B is a SERP the grade cannot reorder.
 */
export const RUBRIC = `A — answers the request directly and substantially. Reading this is what the searcher came for.
B — genuinely useful on the request, but partial: one aspect of it, or the right subject at the wrong depth.
C — related and worth knowing about, but does not answer what was asked.
D — same broad topic, no bearing on the request.
F — not about this at all. Shares words with the request and nothing else.`;

export function gradePrompt(
  query: string,
  lang: string,
  ids: string[],
  binder: string
): string {
  return `You are grading search results for a searcher who asked: ${query}

First, restate what this searcher wants in one sentence. Then grade EVERY candidate below.

${RUBRIC}

Grade on substance, not on word overlap. A page that repeats the searcher's words and tells them
nothing is an F; a page that never uses their words but answers the question is an A. Do not grade
on length, on how well written it is, or on how authoritative the site looks — only on whether it
bears on what was asked.

Grade what the searcher gets for the time they would spend. They do not get the matched moments
alone — they get the whole thing, start to finish. A twelve-hour news stream in which the subject
comes up for two minutes is not a good answer to a question about that subject, however accurate
those two minutes are; the searcher would spend twelve hours for two minutes of it. Grade that D.
A recording is an A only when the thing asked about is what the recording is FOR — a speech by
that person, a hearing about them — not merely something it covers along with a day of other
news. A page whose visible text is a login wall, teaser, navigation shell or bare profile cannot
grade above C whatever its title says.

Most results are usually D or F. That is the normal shape of a search and not a sign you are being
harsh. Do not spread grades across the alphabet to make the list look balanced.

Write the rationale BEFORE the grade for each candidate, and let the rationale decide the grade
rather than the other way round. At most 12 words: what in this text bears on the request, or what
is missing. Not "relevant to the query" — say what it actually contains.

Write "searcher_wants" and every rationale in this language: ${lang}. Not the candidates' language.

Return one JSON object and nothing else:

{"searcher_wants": "<one sentence>", "verdicts": [{"candidate_id": "<id>", "rationale": "<at most 12 words>", "grade": "A"|"B"|"C"|"D"|"F"}]}

Exactly one verdict per candidate_id in this manifest, and no others. Never invent an id.

Manifest: ${ids.join(", ")}

${binder}`;
}

// ---------- parsing ----------

export interface ParsedVerdict {
  id: string;
  grade: string;
  why: string;
}

export interface ParsedReply {
  searcherWants: string;
  verdicts: ParsedVerdict[];
  /** True when the JSON was malformed and the verdicts were recovered by pattern. */
  salvaged: boolean;
}

function tryParse(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(s);
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function readVerdicts(obj: Record<string, unknown>): ParsedVerdict[] | null {
  const raw = obj.verdicts;
  if (!Array.isArray(raw)) return null;
  const out: ParsedVerdict[] = [];
  for (const v of raw) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const id = typeof o.candidate_id === "string" ? o.candidate_id.trim().toUpperCase() : "";
    const grade = typeof o.grade === "string" ? o.grade.trim().toUpperCase() : "";
    if (!id || !grade) continue;
    out.push({ id, grade, why: typeof o.rationale === "string" ? o.rationale.trim() : "" });
  }
  return out;
}

/**
 * Three attempts, cheapest first: parse it, find the JSON object inside whatever else was said,
 * then pull the verdicts out of broken JSON by pattern.
 *
 * The salvage exists because the failure mode is specific and recurrent: an unescaped quote
 * inside a rationale ruins the whole object, and with it thirty-nine perfectly good verdicts.
 * The signal we need survives that — a candidate id followed by a single letter, always in that
 * order — so it can be read back out. The rationale is best-effort and may end at the stray
 * quote; the grade is what does the sorting.
 */
export function parseReply(text: string): ParsedReply | null {
  const direct = tryParse(text);
  if (direct) {
    const v = readVerdicts(direct);
    if (v) return { searcherWants: wantsOf(direct), verdicts: v, salvaged: false };
  }

  // A fenced block, or prose around the object. Scan balanced brace spans and try each.
  const cleaned = text.replace(/```(?:json)?/gi, "");
  let depth = 0;
  let start = -1;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0 && start >= 0) {
        const obj = tryParse(cleaned.slice(start, i + 1));
        const v = obj ? readVerdicts(obj) : null;
        if (obj && v) return { searcherWants: wantsOf(obj), verdicts: v, salvaged: false };
        start = -1;
      }
    }
  }

  return salvage(text);
}

function wantsOf(obj: Record<string, unknown>): string {
  const w = obj.searcher_wants ?? obj.searcherWants;
  return typeof w === "string" ? w.trim() : "";
}

function salvage(text: string): ParsedReply | null {
  const verdicts: ParsedVerdict[] = [];
  const chunks = text.split(/"candidate_id"\s*:\s*/);
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const id = chunk.match(/^"?\s*(C\d+)/i);
    if (!id) continue;
    const grade = chunk.match(/"grade"\s*:\s*"([A-Fa-f])"/);
    if (!grade) continue;
    const why = chunk.match(/"rationale"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    verdicts.push({
      id: id[1].toUpperCase(),
      grade: grade[1].toUpperCase(),
      why: why ? why[1].trim() : "",
    });
  }
  if (verdicts.length === 0) return null;
  const wants = text.match(/"searcher_wants"\s*:\s*"((?:[^"\\]|\\.)*)"/);
  return { searcherWants: wants ? wants[1].trim() : "", verdicts, salvaged: true };
}

// ---------- binders ----------

export interface Entry {
  id: string;
  /**
   * The key a verdict is filed under. A url for the SERP grader; noragsearch passes the corpus
   * document id instead, since one url can be captured twice in a crawl.
   */
  url: string;
  body: string;
}

/**
 * Pack entries into calls. Two limits are written; **only one of them can currently bite.**
 *
 * The candidate count is the live one: a verdict list forty long is already at the edge of what
 * comes back complete. The character budget is a **backstop for inputs we have not seen**, and
 * saying so is the point of this paragraph — it read as a live alternative for as long as it has
 * existed, which is a limit claiming to be a decision it never gets to make.
 *
 * The arithmetic, because it is nobody's written decision: `BINDER_CHAR_BUDGET / MAX_PER_BINDER`
 * puts the crossover at **12,000 characters per entry**, and `BODY_WORDS = 1_200` is what holds
 * every body below it. Measured 2026-09-13 over 400 cached pages with that cap applied: p50
 * **6,513** chars, p90 8,045, p99 9,096, **max 11,422** — 0 of 400 reach the crossover, and even
 * the largest still allows 42 per binder against a cap of 40.
 *
 * **That margin is 5%**, which is why this is a backstop rather than dead code: a modest rise in
 * `BODY_WORDS`, or a language whose words run longer, wakes it. The first symptom would be a
 * change in binder count, and binder membership moves the top grade group 19-49% — so
 * `test/round2.test.mjs` asserts one binder at the largest body size we actually produce.
 *
 * A single entry larger than the budget still gets its own binder rather than being dropped:
 * a hit that cannot be graded should sort as ungraded, not vanish.
 */
/**
 * A deterministic shuffle, seeded by a string.
 *
 * Seeded rather than random so a search shards the same way every time it is graded: an unseeded
 * shuffle would make a re-grade a different experiment, and the whole point of the grade cache is
 * that the same search gets the same answer.
 *
 * mulberry32 over an FNV-1a hash of the seed. Neither needs to be good — this decorrelates shard
 * membership from arrival order, it does not protect anything.
 */
/**
 * Candidate labels, assigned in the order given.
 *
 * **The order given must already be the shuffled one.** The label is an ordinal printed as a
 * header on every candidate the model reads, so if ids are assigned over the fused ranking then
 * `C001` *is* the top-ranked hit and `C145` the last — the retrieval rank handed over on every
 * line, whatever else we withhold.
 *
 * Shuffling the shards without moving this is worse than not shuffling: unshuffled, a binder reads
 * `C001 C002 C003 …`, a uniform run that carries rank only implicitly. Shuffled after labelling, it
 * reads `C003 C112 C047` — the same information, now conspicuous. The order of these two steps is
 * the whole fix, which is why they live in one function.
 */
export function labelled<T>(itemsInGradingOrder: T[]): { id: string; item: T }[] {
  return itemsInGradingOrder.map((item, i) => ({
    id: `C${String(i + 1).padStart(3, "0")}`,
    item,
  }));
}

export function seededShuffle<T>(items: T[], seed: string): T[] {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let a = h >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function packBinders(entries: Entry[]): Entry[][] {
  const binders: Entry[][] = [];
  let current: Entry[] = [];
  let chars = 0;
  for (const e of entries) {
    const size = e.body.length;
    if (current.length > 0 && (current.length >= MAX_PER_BINDER || chars + size > BINDER_CHAR_BUDGET)) {
      binders.push(current);
      current = [];
      chars = 0;
    }
    current.push(e);
    chars += size;
  }
  if (current.length > 0) binders.push(current);
  return binders;
}

/**
 * Matched caption lines, with the near-duplicates removed.
 *
 * Filmot and GDELT return a window around every hit, so one moment on screen arrives as four or
 * five overlapping fragments — "Trump earlier tonight I called Donald", then the same line three
 * words longer. Handing all twelve to the grader makes one mention look like twelve, which is
 * the opposite of what showing the lines is for.
 */
export function dedupeLines(lines: string[]): string[] {
  const kept: string[] = [];
  // Longest first, so a fragment is dropped in favour of the fuller line that contains it.
  for (const line of [...lines].sort((a, b) => b.length - a.length)) {
    const norm = line.toLowerCase().replace(/\s+/g, " ").trim();
    if (!norm) continue;
    if (kept.some((k) => k.toLowerCase().replace(/\s+/g, " ").includes(norm))) continue;
    kept.push(line.trim());
  }
  return kept;
}

/**
 * Whether a page's visible text is a login wall or a navigation shell rather than content.
 *
 * A Facebook profile graded A on the strength of its title while its entire stored text was
 * "Log in / Forgotten account?" and image markup. The model would not call that a wall, so the
 * body says so instead.
 *
 * Deliberately narrow, and it needs BOTH signals: a real article that happens to contain the
 * words "sign in" is thousands of words of prose, while a wall is a couple of hundred words of
 * chrome. Either signal alone would demote real pages.
 */
/**
 * Login-wall language, in the languages this actually meets.
 *
 * An English-only list here was a bias with teeth: the detector was added because a Facebook
 * profile graded A on its title, and every non-English site with the same wall went on doing
 * exactly that.
 *
 * **The boundary trap.** JavaScript's `\b` is defined against `[A-Za-z0-9_]`, so `\bвойти\b`
 * can never match — the boundary it is looking for does not exist beside Cyrillic. The same is
 * true of a Latin marker with a diacritic at its edge: `\bşifremi\b` fails for the same reason.
 * So the boundary is applied only to markers that are pure ASCII, and everything else is matched
 * by containment. Built from the list rather than hand-written, so the rule is visible and a new
 * marker cannot be added on the wrong side of it by accident.
 */
const WALL_PHRASES = [
  // English
  "log in", "login", "sign in", "signin", "create new account", "create an account",
  "forgotten account", "forgot password", "enable javascript", "subscribe to continue",
  "you must be logged in", "verify you are human",
  // Spanish, Portuguese, French, Italian, German, Dutch
  "iniciar sesión", "inicia sesión", "crear cuenta", "olvidaste tu contraseña",
  "iniciar sessão", "criar conta", "esqueceu a senha",
  "se connecter", "créer un compte", "mot de passe oublié",
  "accedi al tuo account", "password dimenticata",
  "anmelden", "einloggen", "konto erstellen", "passwort vergessen",
  "inloggen", "wachtwoord vergeten",
  // Polish, Turkish, Vietnamese, Indonesian
  "zaloguj się", "zarejestruj się", "nie pamiętasz hasła",
  "giriş yap", "şifremi unuttum", "üye ol",
  "đăng nhập", "đăng ký", "quên mật khẩu",
  "masuk ke akun", "lupa kata sandi",
  // Non-Latin scripts, where the boundary would never match
  "войти", "зарегистрироваться", "забыли пароль",
  "登录", "登入", "注册", "忘记密码",
  "ログイン", "会員登録", "パスワードを忘れ",
  "로그인", "회원가입", "비밀번호",
  "تسجيل الدخول", "إنشاء حساب",
  "เข้าสู่ระบบ", "สมัครสมาชิก",
  "लॉग इन", "साइन इन",
];

const isAscii = (s: string) => /^[\x20-\x7e]+$/.test(s);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ASCII_WALL = new RegExp(
  `\\b(?:${WALL_PHRASES.filter(isAscii).map(escapeRe).join("|")})\\b`,
  "i"
);
const OTHER_WALL = new RegExp(
  `(?:${WALL_PHRASES.filter((x) => !isAscii(x)).map(escapeRe).join("|")})`,
  "i"
);

/**
 * Whether a page's visible text is a login wall or a navigation shell rather than content.
 *
 * A Facebook profile graded A on the strength of its title while its entire stored text was
 * "Log in / Forgotten account?" and image markup. The model would not call that a wall, so the
 * body says so instead.
 *
 * Deliberately narrow, and it needs BOTH signals: a real article that happens to contain the
 * words "sign in" — or "iniciar sesión" — is thousands of words of prose, while a wall is a
 * couple of hundred words of chrome. Either signal alone would demote real pages.
 */
export function looksLikeWall(text: string, words: number): boolean {
  if (words >= 250) return false;
  return ASCII_WALL.test(text) || OTHER_WALL.test(text);
}


/** Minutes, rounded, from a duration in seconds. */
function minutesOf(sec: number): number {
  return Math.max(1, Math.round(sec / 60));
}

/**
 * One line saying what this thing is, in the terms the card shows.
 *
 * Without it the grader saw a title, a url and some prose, and could not tell a three-minute
 * clip from a twelve-hour live stream. It graded fourteen day-long news archives B for saying
 * the searcher's name once, which is exactly the judgement it could not make: proportion.
 */
export function candidateHeader(c: GradeCandidate): string {
  const parts: string[] = [c.kind || "page"];
  const who = c.show ?? c.channel ?? c.platform;
  if (who) parts.push(who);
  if (typeof c.durationSec === "number" && c.durationSec > 0) {
    parts.push(`${minutesOf(c.durationSec).toLocaleString("en-US")} min long`);
  } else if (typeof c.words === "number" && c.words > 0) {
    parts.push(`${c.words.toLocaleString("en-US")} words`);
  } else {
    parts.push("length unknown");
  }
  return `[${parts.join(" · ")}]`;
}

/**
 * What the grader reads for one candidate: the header, the title and url, then the best text
 * available — the stored page, else the lines that actually matched, else the engine's snippet.
 *
 * Matched caption lines beat the snippet for captions and broadcasts because they are the only
 * evidence that exists for those: the snippet is a listing blurb, while the caption lines are
 * the moments the search actually hit. Grading the blurb is grading the wrong thing.
 */
export function bodyOf(c: GradeCandidate, text: string | null, bodyWords: number = BODY_WORDS): string {
  const head = `${candidateHeader(c)} ${c.title || "(untitled)"}\n${c.url}\n`;
  if (text) {
    // Words, not characters: a cut at 8,000 characters lands mid-sentence in English and
    // mid-paragraph in German, and the grader is reading for sense.
    //
    // Counted by segmentation, not by splitting on spaces. A whitespace split makes a whole
    // Chinese page one "word", which broke this twice over: the 1,200-word cut never fired, so
    // the entire page went into the binder, and `looksLikeWall` was handed a count of 1 — so
    // every CJK page passed the "under 250 words" test and any of them carrying 登录 in its
    // navigation would have been called a login wall.
    const wordCount = countWords(text);
    const cut = wordCount > bodyWords ? `${firstWords(text, bodyWords)} …` : text;
    const note = looksLikeWall(text, wordCount)
      ? "NOTE: the visible text of this page is a login wall or navigation shell, not content. " +
        "Whatever the title promises, a reader following this result sees only what is below.\n"
      : "";
    return `${head}${note}${cut}`;
  }
  const hits = dedupeLines((c.captionHits ?? []).map((h) => h.text).filter(Boolean)).slice(0, 12);
  if (hits.length > 0) {
    // The arithmetic is spelled out rather than left to be inferred from the header. Every one
    // of these lines contains the searcher's words — that is what "matched" means — so a list
    // of them reads as overwhelming evidence unless it is said plainly that this is the whole
    // of what matched, and that the rest of the recording did not.
    const mins = typeof c.durationSec === "number" && c.durationSec > 0 ? minutesOf(c.durationSec) : 0;
    const whole = mins > 0 ? `a ${mins.toLocaleString("en-US")}-minute recording` : "the whole recording";
    // The share, stated as a number rather than left to be judged from prose. A caption window
    // is a few seconds; fifteen is generous, and being generous is the point — if even the
    // generous estimate is a rounding error, saying so is the honest summary of the evidence.
    const share =
      mins > 0
        ? (() => {
            const pct = ((hits.length * 15) / (mins * 60)) * 100;
            return pct < 1
              ? ` At a generous fifteen seconds each, they account for well under 1% of it.`
              : ` At a generous fifteen seconds each, they account for roughly ${Math.round(pct)}% of it.`;
          })()
        : "";
    return (
      `${head}These are the ONLY moments in ${whole} that matched the search, and nothing else ` +
      `of it is available. Every line below contains the searcher's words by definition, so ` +
      `their presence is not evidence of anything.${share}\n${hits.map((t) => `- ${t}`).join("\n")}`
    );
  }
  return `${head}${c.snippet || "(no text; nothing but the title is available)"}`;
}

// ---------- the run ----------

async function loadCached(
  lang: string,
  query: string,
  candidates: GradeCandidate[]
): Promise<Map<string, Verdict>> {
  const found = new Map<string, Verdict>();
  if (candidates.length === 0) return found;
  const refs = candidates.map((c) =>
    db.collection("grades").doc(gradeKey(RUBRIC_VERSION, lang, query, c.url))
  );
  const snaps = await db.getAll(...refs).catch(() => []);
  snaps.forEach((snap, i) => {
    if (!snap.exists) return;
    const d = snap.data() ?? {};
    if (typeof d.grade === "string" && GRADES.includes(d.grade)) {
      found.set(candidates[i].url, { grade: d.grade as Grade, why: String(d.why ?? "") });
    }
  });
  return found;
}

async function callBinder(
  binder: Entry[],
  byId: Map<string, string>,
  query: string,
  lang: string,
  apiKey: GeminiAccess,
  buildPrompt: PromptBuilder = gradePrompt,
  model: string = GRADE_MODEL
): Promise<BinderResult> {
  const ids = binder.map((e) => e.id);
  const prompt = buildPrompt(query, lang, ids, binder.map((e) => `# ${e.id}\n${e.body}`).join("\n\n"));
  const r = await geminiVia(
    model,
    prompt,
    { temperature: 0, responseMimeType: "application/json", maxOutputTokens: 16_384 },
    apiKey
  );
  const parsed = parseReply(r.text);
  const verdicts = new Map<string, Verdict>();
  const tokensIn = r.usage?.promptTokenCount ?? 0;
  const tokensOut = (r.usage?.candidatesTokenCount ?? 0) + (r.usage?.thoughtsTokenCount ?? 0);
  if (!parsed) {
    console.warn(`grade: unparseable reply for ${ids.length} candidates`);
    return { verdicts, wants: "", cost: r.costDollars, tokensIn, tokensOut };
  }
  if (parsed.salvaged) {
    console.info(`grade: salvaged ${parsed.verdicts.length} verdicts from malformed JSON`);
  }
  for (const v of parsed.verdicts) {
    const url = byId.get(v.id);
    // An id that was not in the manifest is an invention, and the only safe thing to do with
    // an invented grade is drop it: attaching it to a neighbouring result would be worse than
    // leaving that result ungraded.
    if (!url) continue;
    if (!GRADES.includes(v.grade)) continue;
    verdicts.set(url, { grade: v.grade as Grade, why: v.why.slice(0, 200) });
  }
  return { verdicts, wants: parsed.searcherWants.slice(0, 300), cost: r.costDollars, tokensIn, tokensOut };
}

interface BinderResult {
  verdicts: Map<string, Verdict>;
  wants: string;
  cost: number;
  tokensIn: number;
  tokensOut: number;
}

/**
 * What a caller other than the SERP grader may change about a run, and nothing else: the prompt,
 * the parser, the salvage, the id check and the single retry stay the shared ones.
 *
 * Added for noragsearch (a domain's whole corpus, hundreds of binders), which needs the model to be
 * pluggable, the calls to go through its own concurrency limiter and 429 back-off, and a report per
 * binder for its progress stream. The SERP grader passes none of these and behaves as before.
 */
export interface GradeEntriesOpts {
  /** false: what came back ungraded stays so. */
  retry?: boolean;
  model?: string;
  /** Wraps every binder call: a limiter, a back-off, a deadline. Its throw is a failed binder. */
  schedule?: <T>(call: () => Promise<T>) => Promise<T>;
  /** After every binder, success or failure, in completion order. */
  onBinder?: (b: {
    ids: string[];
    graded: number;
    cost: number;
    tokensIn: number;
    tokensOut: number;
    ms: number;
    error?: string;
    retry: boolean;
  }) => void;
}

export type PromptBuilder = (query: string, lang: string, ids: string[], binder: string) => string;

/**
 * Pack, call, and retry whatever came back ungraded — **shared by both rounds, deliberately.**
 *
 * Round 2 could have had its own parser and its own loop, and an ad-hoc one written for a
 * measurement is exactly how eight of twenty candidates came back ungraded and produced a median
 * over holes. Two implementations of one reply shape diverge, and the failure they diverge into is
 * silent: a truncated verdict list means results vanish from the ordering with nothing reporting
 * it. So the salvage, the id check and the single retry live here and both rounds use them.
 *
 * One retry, and only one: a model that skipped a candidate twice is not going to be talked round
 * by a third identical request.
 */
export async function gradeEntries(
  entries: Entry[],
  byId: Map<string, string>,
  query: string,
  lang: string,
  apiKey: GeminiAccess,
  buildPrompt: PromptBuilder = gradePrompt,
  opts: GradeEntriesOpts = {}
): Promise<{ verdicts: Map<string, Verdict>; wants: string; cost: number; calls: number; tokensIn: number; tokensOut: number }> {
  const verdicts = new Map<string, Verdict>();
  let wants = "";
  let cost = 0;
  let calls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  const schedule = opts.schedule ?? (<T>(call: () => Promise<T>) => call());
  let retrying = false;

  const run = async (binders: Entry[][]) => {
    const results = await Promise.all(
      binders.map((b) => {
        const t0 = Date.now();
        const ids = b.map((e) => e.id);
        return schedule(() => callBinder(b, byId, query, lang, apiKey, buildPrompt, opts.model))
          .then((r) => {
            opts.onBinder?.({ ids, graded: r.verdicts.size, cost: r.cost, tokensIn: r.tokensIn, tokensOut: r.tokensOut, ms: Date.now() - t0, retry: retrying });
            return r;
          })
          .catch((e) => {
            const error = e instanceof Error ? e.message : String(e);
            console.warn("grade: binder failed", error);
            opts.onBinder?.({ ids, graded: 0, cost: 0, tokensIn: 0, tokensOut: 0, ms: Date.now() - t0, error, retry: retrying });
            return { verdicts: new Map<string, Verdict>(), wants: "", cost: 0, tokensIn: 0, tokensOut: 0 };
          });
      })
    );
    calls += binders.length;
    for (const r of results) {
      cost += r.cost;
      tokensIn += r.tokensIn;
      tokensOut += r.tokensOut;
      if (!wants && r.wants) wants = r.wants;
      for (const [url, v] of r.verdicts) verdicts.set(url, v);
    }
  };

  await run(packBinders(entries));
  const missed = entries.filter((e) => !verdicts.has(e.url));
  if (missed.length > 0 && opts.retry !== false) {
    console.info(`grade: retrying ${missed.length} ungraded candidates`);
    retrying = true;
    await run(packBinders(missed));
  }
  return { verdicts, wants, cost, calls, tokensIn, tokensOut };
}

/**
 * Grade every candidate that is not already graded, and report what happened.
 *
 * Nothing here decides what is shown; it decides what order it is shown in. A candidate that
 * comes back ungraded — unparseable reply, a model that skipped it twice — keeps its place at
 * the bottom of the grade order and its full reading time, and the client shows it a dash.
 */
/**
 * Knobs that exist for measurement, and are kept rather than deleted after it.
 *
 * The question they answer — does a hit's grade depend on which binder it landed in — recurs, and
 * a measurement you cannot repeat is one you will re-argue instead. `ignoreCache` matters more
 * than it looks: the per-hit cache is keyed by (rubric, language, query, url) and knows nothing
 * about binder composition, so a naive re-grade returns the stored verdicts and shows **zero
 * difference for entirely the wrong reason** — a check agreeing with the thing it checks.
 */
export interface GradeOpts {
  /** Re-grade from the model even where a stored verdict exists. Measurement only. */
  ignoreCache?: boolean;
  /**
   * Do not write the verdicts back to the per-hit cache. **Measurement only, and it exists because
   * its absence cost something**: a four-arm experiment run with `ignoreCache` wrote each arm over
   * the last, so the shared cache ended up holding the final arm's verdicts — 42 and 65 of them
   * differing from what the SERP had stored. Legitimate verdicts from the shipped configuration,
   * but chosen by whichever seed the experiment happened to run last. An experiment should not be
   * able to decide production state as a side effect of running.
   */
  noWrite?: boolean;
  /**
   * Decorrelate binder membership from arrival order, seeded by this string. **Shipping default
   * for `search`**, seeded by the search key; `null` or absent keeps the fused rank order and is
   * kept for measurement, not because anything runs that way.
   */
  shuffle?: string | null;
  /** One call, whatever comes of it, over shorter texts: for free models, which are counted by the call and take less at once. */
  brief?: boolean;
  /** Every result, but no second pass for what the first left out: for the subscriptions, whose answers take a minute or more. */
  once?: boolean;
}
/** Words of each page the brief grading reads. Forty of them stay well inside what every free model takes. */
const BRIEF_WORDS = 200;

export async function gradeAll(
  query: string,
  lang: string,
  candidates: GradeCandidate[],
  apiKey: GeminiAccess,
  opts: GradeOpts = {}
): Promise<GradeRun> {
  const t0 = Date.now();
  const grades: Record<string, Verdict> = {};
  const cached = opts.ignoreCache ? new Map() : await loadCached(lang, query, candidates);
  for (const [url, v] of cached) grades[url] = v;

  const todo = candidates.filter((c) => !cached.has(c.url));
  let cost = 0;
  let calls = 0;
  let interpretation = "";

  if (todo.length > 0) {
    // Ids are assigned across the whole run, not per binder, so a salvaged id maps to one
    // candidate no matter which call it came back in — and over the shuffled order, so the
    // ordinal carries no retrieval rank.
    // **Shuffle, then label, then pack — in that order.** Each step depends on the one before:
    // labelling over the fused ranking would print the retrieval rank on every line, and packing
    // over it would make shard membership a function of rank.
    const ordered = opts.shuffle ? seededShuffle(todo, opts.shuffle) : todo;
    const entries: Entry[] = [];
    const byId = new Map<string, string>();
    for (const { id, item: c } of labelled(ordered)) {
      const stored = await loadStoredPage(c.url).catch(() => null);
      entries.push({ id, url: c.url, body: opts.brief ? bodyOf(c, stored?.text ?? null, BRIEF_WORDS) : bodyOf(c, stored?.text ?? null) });
      byId.set(id, c.url);
    }

    const run = await gradeEntries(opts.brief ? packBinders(entries)[0] : entries, byId, query, lang, apiKey, gradePrompt, { retry: !opts.brief && !opts.once });
    calls += run.calls;
    cost += run.cost;
    interpretation = run.wants;
    for (const [url, v] of run.verdicts) grades[url] = v;

    const writes = opts.noWrite ? [] : todo.filter((c) => grades[c.url]);
    if (writes.length > 0) {
      const batch = db.batch();
      for (const c of writes) {
        batch.set(db.collection("grades").doc(gradeKey(RUBRIC_VERSION, lang, query, c.url)), {
          ...grades[c.url],
          url: c.url,
          gradedAt: Date.now(),
        });
      }
      await batch.commit().catch((e) => console.warn("grade cache write failed", e));
    }
  }

  const distribution: Record<string, number> = { A: 0, B: 0, C: 0, D: 0, F: 0, "-": 0 };
  for (const c of candidates) distribution[grades[c.url]?.grade ?? "-"]++;

  return { grades, interpretation, distribution, costDollars: cost, calls, ms: Date.now() - t0 };
}
