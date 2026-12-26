// Which title the card shows, and whether it says where it came from.
//
// The trigger: a marginalia hit rendering as "Deploy Qwen3.5-4B Easy Build – Българска Федерация
// Бадминтон". The last three words are the part that says whose site it is, and they were
// unreadable to the reader the app was written for.
import { strict as assert } from "node:assert";
import { isJunkTitle, languageName, sameLanguage, titleView, wordLikeCount } from "../src/title.ts";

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

const BG = "Deploy Qwen3.5-4B Easy Build – Българска Федерация Бадминтон";
const EN = "Deploy Qwen3.5-4B Easy Build – Bulgarian Badminton Federation";

t("the reader sees their own language, and is told where it came from", () => {
  const v = titleView(BG, { title: BG, titleLang: "bg", titleTranslated: EN }, "en-US");
  assert.equal(v.text, EN);
  assert.equal(v.note, "from Bulgarian");
  // The published title stays reachable: it is the citation form and the link's hover text.
  assert.equal(v.original, BG);
});

t("the model name survives translation", () => {
  // The whole reason the instruction singles out product and model names: "Qwen3.5-4B" is the
  // search, and a translated version of it would be a different string.
  const v = titleView(BG, { title: BG, titleLang: "bg", titleTranslated: EN }, "en-US");
  assert.ok(v.text.includes("Qwen3.5-4B"));
});

t("an untranslated title gets no parenthetical", () => {
  // A model asked to translate English into English returns it unchanged, and "(from English)"
  // on an English title is noise pretending to be information.
  const v = titleView("A History of the Semicolon", { title: "A History of the Semicolon", titleLang: "en", titleTranslated: "A History of the Semicolon" }, "en-US");
  assert.equal(v.text, "A History of the Semicolon");
  assert.equal(v.note, "");
});

t("no summary means no translation and no claim", () => {
  // Enrichment off, or a hit that never got a summary: the raw title stands. We do not buy a
  // call just to translate a title.
  assert.deepEqual(titleView("Raw title", null, "en-US"), { text: "Raw title", original: "Raw title", note: "", hover: "" });
  assert.deepEqual(titleView("Raw title", undefined, "en-US"), { text: "Raw title", original: "Raw title", note: "", hover: "" });
  assert.equal(titleView("Raw title", { title: "Raw title", titleLang: "bg" }, "en-US").note, "");
});

t('"und" claims nothing, but still shows the translation', () => {
  // The model's "I could not tell". "(from Undetermined)" would be worse than silence.
  const v = titleView("原文", { title: "原文", titleLang: "und", titleTranslated: "Original text" }, "en-US");
  assert.equal(v.text, "Original text");
  assert.equal(v.note, "");
});

t("the language name is written in the reader's language", () => {
  assert.equal(languageName("bg", "en-US"), "Bulgarian");
  assert.equal(languageName("ja", "en"), "Japanese");
  // A Spanish reader is not told "Bulgarian".
  assert.equal(languageName("bg", "es"), "búlgaro");
});

t("an unnameable or malformed tag falls back to the tag, and never throws", () => {
  // Intl.DisplayNames throws on a malformed tag rather than returning undefined.
  assert.equal(languageName("qqq", "en"), "qqq");
  assert.equal(languageName("not a tag", "en"), "not a tag");
  assert.equal(languageName("bg", "not a locale"), "bg");
  assert.equal(languageName("", "en"), "");
  assert.equal(languageName("UND", "en"), "");
});

t("whitespace-only differences do not count as a translation", () => {
  const v = titleView("  Same Title  ", { title: "Same Title", titleLang: "en", titleTranslated: "Same Title" }, "en-US");
  assert.equal(v.note, "");
  assert.equal(v.text, "  Same Title  ");
});

t("a title the model merely tidied is not reported as a translation", () => {
  // The live case that caught this. Marginalia's raw title carried the site name the CMS had
  // appended; the model read the work's own title off the page and dropped it. The strings
  // differ, but nothing was translated — and the card was about to say "(from English)".
  const raw = "Deploy Qwen3.5-4B Easy Build – Българска Федерация Бадминтон";
  const clean = "Deploy Qwen3.5-4B Easy Build";
  const v = titleView(raw, { title: clean, titleLang: "en", titleTranslated: clean }, "en-US");
  assert.equal(v.text, clean, "the reader should still get the tidier title");
  assert.equal(v.note, "", "nothing was translated, so nothing may be claimed");
});

t("the reader's own language is never named as a source", () => {
  // "(from English)" for an English reader is noise even when a translation did occur.
  const v = titleView("Title", { title: "Titel", titleLang: "en-GB", titleTranslated: "Title" }, "en-US");
  assert.equal(v.note, "");
  // …but a genuinely different language still is.
  const w = titleView("Titel", { title: "Titel", titleLang: "de", titleTranslated: "Title" }, "en-US");
  assert.equal(w.note, "from German");
});

t("language tags match on their primary subtag", () => {
  assert.equal(sameLanguage("en", "en-US"), true);
  assert.equal(sameLanguage("en-GB", "en-US"), true);
  assert.equal(sameLanguage("de", "en-US"), false);
  assert.equal(sameLanguage("", "en"), false);
  assert.equal(sameLanguage("und", "en"), false);
});

t("the replaced title stays on hover even when nothing was translated", () => {
  // The gap found in the shipped page: the anchor carried no title attribute at all on the
  // bfbadminton row, because hover was gated on the parenthetical rather than on whether the
  // link text had actually changed. The Cyrillic original was then unreachable.
  const raw = "Deploy Qwen3.5-4B Easy Build – Българска Федерация Бадминтон";
  const clean = "Deploy Qwen3.5-4B Easy Build";
  const v = titleView(raw, { title: clean, titleLang: "en", titleTranslated: clean }, "en-US");
  assert.equal(v.text, clean);
  assert.equal(v.note, "");
  assert.equal(v.hover, raw, "the string the link no longer reads must stay reachable");
});

t("a translated title keeps its original on hover too", () => {
  const v = titleView(BG, { title: BG, titleLang: "bg", titleTranslated: EN }, "en-US");
  assert.equal(v.hover, BG);
});

t("an unchanged title gets no hover, rather than a tooltip repeating itself", () => {
  const same = "A History of the Semicolon";
  assert.equal(titleView(same, { title: same, titleLang: "en", titleTranslated: same }, "en-US").hover, "");
  assert.equal(titleView(same, null, "en-US").hover, "");
});

// ---- junk titles, in any script ----

t("a title with no spaces is not junk just for having no spaces", () => {
  // "does it contain a space" is a fact about English typography. Essentially every Chinese and
  // Japanese title failed it, and was replaced for a reason that had nothing to do with it.
  assert.equal(isJunkTitle("在对话里造应用、借记忆读需求", "https://x.example"), false);
  assert.equal(isJunkTitle("如果地軸傾斜90度？", "https://x.example"), false);
  assert.equal(isJunkTitle("ภาษาไทยเป็นภาษาราชการ", "https://x.example"), false);
});

t("the titles this was built to catch are still caught", () => {
  // The control: the rule exists because Exa returns filenames and raw URLs as titles.
  assert.equal(isJunkTitle("pone.0071004 1..10", "https://x.example"), true);
  assert.equal(isJunkTitle("report.pdf", "https://x.example"), true);
  assert.equal(isJunkTitle("index.html", "https://x.example"), true);
  assert.equal(isJunkTitle("somefile", "https://x.example"), true);
  assert.equal(isJunkTitle("https://x.example", "https://x.example"), true);
  assert.equal(isJunkTitle("abc", "https://x.example"), true);
});

t("ordinary English titles are untouched", () => {
  assert.equal(isJunkTitle("Exploring Children's Suffrage", "https://x.example"), false);
  assert.equal(isJunkTitle("A History of the Semicolon", "https://x.example"), false);
});

t("word-like pieces are counted by segmentation, not by spaces", () => {
  assert.ok(wordLikeCount("在对话里造应用") > 1, "Chinese counted as one word");
  assert.equal(wordLikeCount("hello world"), 2);
  assert.equal(wordLikeCount(""), 0);
  assert.equal(wordLikeCount("   "), 0);
});

console.log(failures ? `\n${failures} failing` : "\nall passing");
process.exit(failures ? 1 : 0);
