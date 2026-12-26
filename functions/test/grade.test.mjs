// The grader's two failure surfaces: what the model is asked, and what comes back.
//
// The prompt is tested because a prompt IS the behaviour of this function — nothing else in the
// suite would notice an instruction being edited away, and the difference between "most results
// are usually D or F" and its absence is the difference between a grade that reorders a SERP
// and one that calls everything a B.
//
// The parser is tested because its whole reason for existing is malformed input, which by
// definition never shows up in a happy-path check.
import { strict as assert } from "node:assert";
import {
  GRADE_RANK,
  RUBRIC,
  RUBRIC_VERSION,
  UNGRADED_RANK,
  gradeKey,
  gradePrompt,
  bodyOf,
  candidateHeader,
  dedupeLines,
  looksLikeWall,
  packBinders,
  parseReply,
} from "../lib/grade.js";

let failures = 0;
function t(name, fn) {
  try {
    fn();
    console.log(`ok   ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL ${name}\n     ${e.message}`);
  }
}

// ---- the prompt ----

const P = gradePrompt("semicolon history", "de", ["C001", "C002"], "# C001\nbody");
// Line wrapping in the prompt source is not part of the instruction, so sentence-level
// assertions run against a copy with whitespace collapsed. Otherwise re-wrapping a paragraph
// breaks a test that has nothing to do with wrapping.
const FLAT = P.replace(/\s+/g, " ");

t("prompt: asks for substance rather than word overlap", () => {
  assert.match(P, /Grade on substance, not on word overlap/);
  assert.match(P, /repeats the searcher's words and tells them\nnothing is an F/);
});

t("prompt: permits a mostly-failing list", () => {
  // Without this the model spreads grades to look balanced, and a SERP that is all B cannot
  // be reordered by its grades at all.
  assert.match(P, /Most results are usually D or F/);
  assert.match(P, /Do not spread grades across the alphabet/);
});

t("prompt: rationale is written before the grade, and is short", () => {
  assert.match(P, /Write the rationale BEFORE the grade/);
  assert.match(P, /at most 12 words/i);
});

t("prompt: forbids inventing ids and names the manifest", () => {
  assert.match(P, /Never invent an id/);
  assert.match(P, /Manifest: C001, C002/);
});

t("prompt: carries the reader's language, not the pages'", () => {
  assert.match(P, /Write "searcher_wants" and every rationale in this language: de/);
  assert.match(P, /Not the candidates' language/);
});

t("prompt: excludes the things a grade must not be about", () => {
  // Length is the app's own axis and is sorted separately; grading on it too would count it
  // twice and bury a short exact answer under a long tangent.
  assert.match(P, /Do not grade\non length/);
});

t("rubric: five letters, each said in terms of the request", () => {
  for (const g of ["A", "B", "C", "D", "F"]) {
    assert.ok(new RegExp(`^${g} — `, "m").test(RUBRIC), `no rubric line for ${g}`);
  }
  assert.ok(P.includes(RUBRIC), "prompt does not carry the rubric");
});

// ---- the cache key ----

t("key: every input changes it, and nothing else does", () => {
  const base = gradeKey("1", "en", "semicolon history", "https://x.example/a");
  assert.equal(base, gradeKey("1", "en", "semicolon history", "https://x.example/a"));
  assert.notEqual(base, gradeKey("2", "en", "semicolon history", "https://x.example/a"));
  assert.notEqual(base, gradeKey("1", "de", "semicolon history", "https://x.example/a"));
  assert.notEqual(base, gradeKey("1", "en", "semicolon usage", "https://x.example/a"));
  assert.notEqual(base, gradeKey("1", "en", "semicolon history", "https://x.example/b"));
});

t("key: the same question asked differently is the same question", () => {
  // Capitalisation and accents are not a new query, and paying twice for them would be paying
  // for nothing.
  assert.equal(
    gradeKey("1", "en", "Semicolon History", "https://x.example/a"),
    gradeKey("1", "en", "semicolon history", "https://x.example/a")
  );
});

t("key: the rubric version leads it, so a bump retires every grade", () => {
  assert.notEqual(
    gradeKey(RUBRIC_VERSION, "en", "q", "https://x.example/a"),
    gradeKey(`${RUBRIC_VERSION}x`, "en", "q", "https://x.example/a")
  );
});

// ---- parsing ----

const good = JSON.stringify({
  searcher_wants: "The history of the semicolon.",
  verdicts: [
    { candidate_id: "C001", rationale: "traces the 1590s shift", grade: "A" },
    { candidate_id: "C002", rationale: "about colons in music", grade: "F" },
  ],
});

t("parse: clean JSON", () => {
  const r = parseReply(good);
  assert.equal(r.salvaged, false);
  assert.equal(r.searcherWants, "The history of the semicolon.");
  assert.deepEqual(r.verdicts.map((v) => [v.id, v.grade]), [["C001", "A"], ["C002", "F"]]);
});

t("parse: a fenced block, and prose either side of it", () => {
  const r = parseReply("Sure! Here you go:\n```json\n" + good + "\n```\nHope that helps.");
  assert.equal(r.salvaged, false);
  assert.equal(r.verdicts.length, 2);
});

t("parse: an unescaped quote inside a rationale does not cost the other verdicts", () => {
  // The actual observed failure mode, and the whole reason salvage exists: one bad rationale
  // invalidates the object, and with it thirty-nine good verdicts.
  const broken = `{"searcher_wants": "What the semicolon is for.", "verdicts": [
    {"candidate_id": "C001", "rationale": "calls it the "hinge" of prose", "grade": "A"},
    {"candidate_id": "C002", "rationale": "unrelated recipe blog", "grade": "F"}
  ]}`;
  assert.throws(() => JSON.parse(broken), "the fixture is not actually malformed");
  const r = parseReply(broken);
  assert.equal(r.salvaged, true);
  assert.deepEqual(r.verdicts.map((v) => [v.id, v.grade]), [["C001", "A"], ["C002", "F"]]);
  assert.equal(r.searcherWants, "What the semicolon is for.");
});

t("parse: salvage keeps the rationale it can read", () => {
  const broken = `{"verdicts": [{"candidate_id": "C007", "rationale": "traces the 1590s shift", "grade": "B"`;
  const r = parseReply(broken);
  assert.equal(r.verdicts[0].why, "traces the 1590s shift");
});

t("parse: a verdict with no grade is not a verdict", () => {
  const r = parseReply(
    JSON.stringify({ verdicts: [{ candidate_id: "C001", rationale: "hmm" }, { candidate_id: "C002", grade: "C" }] })
  );
  assert.deepEqual(r.verdicts.map((v) => v.id), ["C002"]);
});

t("parse: nothing recoverable returns null rather than an empty verdict list", () => {
  // An empty list and a failure are different: one says "graded nothing", the other says
  // "could not read the reply", and only the second should be retried.
  assert.equal(parseReply("I'm sorry, I can't help with that."), null);
  assert.equal(parseReply(""), null);
});

t("parse: lowercase ids and grades are normalised", () => {
  const r = parseReply(JSON.stringify({ verdicts: [{ candidate_id: "c012", grade: "b", rationale: "x" }] }));
  assert.deepEqual([r.verdicts[0].id, r.verdicts[0].grade], ["C012", "B"]);
});

// ---- binders ----

const entry = (id, chars) => ({ id, url: `https://x.example/${id}`, body: "w".repeat(chars) });

t("binders: forty candidates to a call", () => {
  const b = packBinders(Array.from({ length: 95 }, (_, i) => entry(`C${i}`, 10)));
  assert.deepEqual(b.map((x) => x.length), [40, 40, 15]);
});

t("binders: the character budget cuts in before the count when pages are long", () => {
  const b = packBinders(Array.from({ length: 6 }, (_, i) => entry(`C${i}`, 200_000)));
  assert.ok(b.length > 1, "six very long pages went into one call");
  assert.ok(b.every((x) => x.length < 40));
});

t("binders: one oversized page gets its own call rather than being dropped", () => {
  // A hit that cannot be graded should sort as ungraded, not disappear from the list.
  const b = packBinders([entry("C1", 10), entry("C2", 900_000), entry("C3", 10)]);
  assert.equal(b.flat().length, 3);
});

t("binders: nothing in, nothing out — and no empty call", () => {
  assert.deepEqual(packBinders([]), []);
});

// ---- ranks ----

t("ranks: A beats F, and ungraded sorts below F", () => {
  assert.ok(GRADE_RANK.A < GRADE_RANK.B);
  assert.ok(GRADE_RANK.D < GRADE_RANK.F);
  assert.ok(GRADE_RANK.F < UNGRADED_RANK);
});

// ---- what the grader is shown about each candidate ----

t("header: each kind says what it is and how long it is", () => {
  // Without this line the grader could not tell a three-minute clip from a twelve-hour live
  // stream, and graded fourteen day-long news archives B for saying the searcher's name once.
  assert.equal(
    candidateHeader({ kind: "video", platform: "YouTube", durationSec: 42_900 }),
    "[video · YouTube · 715 min long]"
  );
  assert.equal(
    candidateHeader({ kind: "broadcast", channel: "FOX News", durationSec: 3_600 }),
    "[broadcast · FOX News · 60 min long]"
  );
  assert.equal(
    candidateHeader({ kind: "podcast", show: "Fresh Air", durationSec: 3_120 }),
    "[podcast · Fresh Air · 52 min long]"
  );
  assert.equal(candidateHeader({ kind: "page", words: 1_240 }), "[page · 1,240 words]");
  assert.equal(candidateHeader({ kind: "book", words: 111_600 }), "[book · 111,600 words]");
  assert.equal(candidateHeader({ kind: "film", words: 9_000 }), "[film · 9,000 words]");
  assert.equal(candidateHeader({ kind: "paper", words: 8_000 }), "[paper · 8,000 words]");
});

t("header: an unknown length says so rather than implying a short one", () => {
  // Silence would read as "no length worth mentioning", which is how a twelve-hour stream got
  // treated as an ordinary page in the first place.
  assert.equal(candidateHeader({ kind: "page" }), "[page · length unknown]");
  assert.equal(candidateHeader({ kind: "video", durationSec: 0, words: 0 }), "[video · length unknown]");
  assert.equal(candidateHeader({}), "[page · length unknown]");
});

t("header: a duration wins over a word count, since it is the real length", () => {
  assert.equal(
    candidateHeader({ kind: "video", durationSec: 600, words: 50_000 }),
    "[video · 10 min long]"
  );
});

t("body: matched caption lines are shown instead of the listing blurb", () => {
  // For a caption or broadcast hit the snippet is a channel blurb; the matched lines are the
  // only evidence of what was actually said. Grading the blurb grades the wrong thing.
  const body = bodyOf(
    {
      url: "https://youtube.com/watch?v=x",
      title: "LIVE: ABC News Live",
      kind: "video",
      durationSec: 42_900,
      snippet: "Watch ABC News Live for breaking news and analysis.",
      captionHits: [{ text: "defeating Donald Trump in the primary" }, { text: "back to you" }],
    },
    null
  );
  assert.match(body, /\[video · 715 min long\]/);
  assert.match(body, /defeating Donald Trump in the primary/);
  assert.match(body, /These are the ONLY moments in a 715-minute recording that matched/);
  assert.match(body, /their presence is not evidence of anything/);
  assert.doesNotMatch(body, /breaking news and analysis/);
});

t("body: at most twelve matched lines", () => {
  const hits = Array.from({ length: 30 }, (_, i) => ({ text: `line ${i}` }));
  const body = bodyOf({ url: "u", title: "t", kind: "video", captionHits: hits }, null);
  assert.equal(body.split("\n- ").length - 1, 12);
});

t("body: the stored page text still wins when there is one", () => {
  const body = bodyOf(
    { url: "u", title: "t", kind: "page", snippet: "blurb", captionHits: [{ text: "line" }] },
    "the actual page text"
  );
  assert.match(body, /the actual page text/);
  assert.doesNotMatch(body, /blurb/);
});

t("body: with neither text nor lines, the snippet is used and says what it is", () => {
  assert.match(bodyOf({ url: "u", title: "t", snippet: "a blurb" }, null), /a blurb/);
  assert.match(bodyOf({ url: "u", title: "t" }, null), /nothing but the title is available/);
});

t("prompt: proportion inside a long recording", () => {
  assert.match(FLAT, /would spend twelve hours for two minutes of it. Grade that D/);
});

t("prompt: a wall or a shell cannot grade well on its title", () => {
  // A Facebook login wall graded A because its title said "President Donald J. Trump".
  assert.match(FLAT, /login wall, teaser, navigation shell or bare profile cannot grade above C/);
});

// ---- caption lines ----

t("lines: overlapping fragments of one moment collapse to one", () => {
  // Filmot returns a window around every hit, so one moment on screen arrives as several
  // overlapping fragments. Twelve of those make a single mention look like twelve — the
  // opposite of what showing the lines is for.
  const out = dedupeLines([
    "Trump earlier tonight I called Donald",
    "Trump earlier tonight I called Donald Trump to tell him that I congratulate",
    "president Donald Trump as for Trump he",
    "president Donald Trump as for Trump he",
  ]);
  assert.equal(out.length, 2);
  assert.ok(out.includes("Trump earlier tonight I called Donald Trump to tell him that I congratulate"));
});

t("lines: genuinely different moments all survive", () => {
  // The dedupe must not quietly shrink real coverage into one line.
  const out = dedupeLines(["the Iowa caucuses", "a speech in New Hampshire", "the indictment"]);
  assert.equal(out.length, 3);
});

t("lines: blank and whitespace-only fragments are dropped", () => {
  assert.deepEqual(dedupeLines(["", "   ", "a real line"]), ["a real line"]);
  assert.deepEqual(dedupeLines([]), []);
});

// ---- login walls ----

t("wall: a Facebook profile with nothing but a login prompt is flagged", () => {
  // It graded A on the strength of its title while its whole visible text was this.
  const text = "President Donald J. Trump | Facebook\nFacebook\nLog in\nForgotten account?";
  assert.equal(looksLikeWall(text, 12), true);
});

t("wall: a real article is not flagged just for containing the words", () => {
  // The control that matters. A long piece about a paywall, or any page with a sign-in link in
  // its chrome, must not be demoted — either signal alone would do exactly that.
  const article = `${"word ".repeat(3_000)} readers must log in to continue reading elsewhere`;
  assert.equal(looksLikeWall(article, 3_006), false);
  // Short, but no wall language: a stub or an abstract is thin, not a wall.
  assert.equal(looksLikeWall("A brief note on the Iowa caucuses and their history.", 10), false);
});

t("wall: a short page whose subject IS logging in is the acceptable false positive", () => {
  // Stated rather than hidden: a 200-word how-to about signing in trips this. The cost is one
  // grade capped at C on a page about authentication, which is a trade worth making against
  // profiles and paywalls grading A on their titles.
  assert.equal(looksLikeWall("How to sign in to your account in three steps.", 40), true);
});

t("body: the wall note is attached to the text the grader reads", () => {
  const body = bodyOf(
    { url: "https://www.facebook.com/POTUS/", title: "President Donald J. Trump (@POTUS)", kind: "page" },
    "President Donald J. Trump | Facebook Log in Forgotten account?"
  );
  assert.match(body, /login wall or navigation shell, not content/);
});

t("body: an ordinary page carries no such note", () => {
  const body = bodyOf({ url: "u", title: "t", kind: "page" }, "word ".repeat(2_000));
  assert.doesNotMatch(body, /login wall/);
});

t("prompt: a handful of moments in a long recording is named as a D", () => {
  // Tied to the app's own axis: the searcher spends the whole length, not the matched moments.
  assert.match(FLAT, /Grade what the searcher gets for the time they would spend/);
  assert.match(FLAT, /they get the whole thing, start to finish/);
  assert.match(FLAT, /is what the recording is FOR/);
});

// ---- walls in other languages ----

t("wall: detected in every language the list covers, not only English", () => {
  // The detector exists because a profile graded A on its title. That bug stayed live for every
  // non-English site until this list did.
  const cases = [
    ["Iniciar sesión para continuar. Crear cuenta.", 8, "Spanish"],
    ["Войти или зарегистрироваться", 4, "Russian"],
    ["请登录后查看完整内容 注册", 6, "Chinese"],
    ["ログインして続ける 会員登録", 4, "Japanese"],
    ["로그인 회원가입", 3, "Korean"],
    ["şifremi unuttum giriş yap", 4, "Turkish"],
    ["เข้าสู่ระบบเพื่ออ่านต่อ", 3, "Thai"],
    ["تسجيل الدخول للمتابعة", 3, "Arabic"],
  ];
  for (const [text, words, lang] of cases) assert.equal(looksLikeWall(text, words), true, lang);
});

t("wall: the word-boundary trap is avoided for non-ASCII markers", () => {
  // JavaScript's \b is defined against [A-Za-z0-9_], so \bвойти\b can never match and neither
  // can \bşifremi\b — the boundary they look for does not exist beside those letters. Markers
  // are wrapped in \b only when they are pure ASCII.
  assert.equal(looksLikeWall("войти", 1), true);
  assert.equal(looksLikeWall("şifremi unuttum", 2), true);
});

t("wall: a long article in another language is not flagged", () => {
  // The control that matters: both signals are still required, so prose is safe whatever the
  // language. A single marker in a 3,000-word piece is a sign-in link in the chrome.
  assert.equal(looksLikeWall(`${"palabra ".repeat(3_000)} para continuar debes iniciar sesión`, 3_006), false);
  assert.equal(looksLikeWall(`${"字 ".repeat(3_000)} 请登录`, 3_002), false);
});

t("wall: short text in another language with no wall language is not flagged", () => {
  assert.equal(looksLikeWall("Un breve resumen sobre la historia del punto y coma.", 10), false);
  assert.equal(looksLikeWall("在对话里造应用、借记忆读需求", 8), false);
});

t("wall: English words that merely contain a marker do not trip it", () => {
  assert.equal(looksLikeWall("The logging industry and signage in rural areas", 8), false);
});

t("body: a CJK page is counted by segmentation, so the cut and the wall test both work", () => {
  // One broken count broke two things: the 1,200-word cut never fired, so an entire Chinese page
  // went into the binder, and looksLikeWall was handed a count of 1 — so every CJK page passed
  // the "under 250 words" test and any carrying 登录 in its navigation read as a login wall.
  const zh = "在对话里造应用、借记忆读需求：Macaron AI如何用记忆重新定义AI陪伴？请登录。".repeat(150);
  assert.ok(zh.split(/\s+/).length < 250, "fixture must look short to a whitespace split");
  const body = bodyOf({ url: "u", title: "t", kind: "page" }, zh);
  assert.doesNotMatch(body, /login wall/, "a long Chinese page was called a wall");
  assert.ok(body.length < zh.length, "the body was not truncated at all");
  assert.match(body, /…$/, "a truncated body should say it was cut");
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
