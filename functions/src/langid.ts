/**
 * A small language guess for short strings — a video title, a channel name.
 *
 * This exists for one question: does a caption track's declared language match the language the
 * video itself is written in? YouTube's speech recognition renders speech it cannot place as
 * English word-salad, so a Swahili broadcast arrives with an honestly-labelled English caption
 * track. The track's own metadata cannot separate those from real English videos; the title can.
 *
 * It is deliberately small. Titles are a handful of words, so anything heavier would be
 * pretending to a precision the input cannot support. Non-Latin scripts are decided by script,
 * which is reliable; Latin-script languages are decided by function words, which is not always,
 * and `unknown` is returned rather than a guess when nothing scores.
 */

/** Scripts that identify a language family outright. */
const SCRIPT_LANGS: { re: RegExp; lang: string }[] = [
  { re: /[぀-ゟ゠-ヿ]/, lang: "ja" },
  { re: /[가-힯]/, lang: "ko" },
  { re: /[一-鿿]/, lang: "zh" },
  { re: /[Ѐ-ӿ]/, lang: "ru" },
  { re: /[؀-ۿ]/, lang: "ar" },
  { re: /[֐-׿]/, lang: "he" },
  { re: /[฀-๿]/, lang: "th" },
  { re: /[ऀ-ॿ]/, lang: "hi" },
  { re: /[Ͱ-Ͽ]/, lang: "el" },
  { re: /[ሀ-፿]/, lang: "am" },
];

/**
 * Function words, which are what short text has instead of vocabulary. Chosen to separate the
 * languages this actually meets: English against the East African languages whose broadcasts
 * surface with English caption tracks, plus the major European ones.
 */
const MARKERS: Record<string, string[]> = {
  en: ["the", "and", "of", "to", "in", "for", "with", "how", "what", "why", "is", "are", "you", "your", "this", "that", "from", "best", "new", "was", "were", "will", "can", "does", "did", "about", "into", "over", "after", "before"],
  // Swahili and Kinyarwanda are first because they are what this actually meets: East African
  // broadcasts whose speech YouTube transcribes into English word-salad.
  sw: ["na", "ya", "wa", "kwa", "ni", "katika", "za", "la", "kwenye", "hii", "yake", "kuhusu", "wakati", "hadi", "kwamba", "kama", "lakini", "sasa", "tu", "kuu", "kidogo", "kuwa", "yeye", "wao", "sisi", "nini", "nani", "hapa", "pale", "sana", "zaidi", "baada", "kabla", "juu", "chini", "mbele", "ndani", "nje", "watu", "mtu", "siku", "mwaka", "habari", "rais", "serikali", "taifa", "dunia", "ibada", "kanisa", "mungu", "bwana", "wetu", "yetu", "hiyo", "hizo", "huyu", "ambao", "ili", "bila", "pia", "tena", "leo", "jana", "kesho", "mkuu", "ndugu", "mzee"],
  rw: ["mu", "ku", "na", "cyane", "kandi", "abantu", "iyo", "ariko", "bya", "ibyo", "kuri", "yo", "ni", "cyangwa", "nka", "kuva", "ubu", "none", "byose", "buri", "hari", "nta", "ibi", "uyu", "aba", "ubwo", "ngo", "we", "bo", "yego", "imana", "umuntu", "igihe", "umwaka", "amakuru", "perezida", "guverinoma", "rwanda", "kwanjye", "kubera"],
  lg: ["mu", "era", "ne", "okuva", "abantu", "ku", "nga", "bye", "eby", "ate", "naye", "wano", "buli", "kati", "nnyo", "okuba", "bwe", "ekyo", "abo", "katonda", "omuntu"],
  ha: ["da", "ya", "na", "wannan", "kuma", "amma", "cikin", "shi", "ita", "mutane", "yana", "take", "sun", "wani", "wata", "sosai", "allah", "gwamnati"],
  yo: ["ati", "ni", "ti", "won", "awon", "fun", "lati", "pe", "bi", "sugbon", "yii", "naa", "eyi", "oro", "ijoba", "olorun"],
  so: ["iyo", "waa", "oo", "ka", "ku", "uu", "ay", "waxa", "waxaa", "sida", "laakiin", "dadka", "maanta", "dowlada", "soomaaliya"],
  tl: ["ang", "mga", "sa", "ng", "para", "kay", "nang", "ito", "iyan", "hindi", "kung", "mula", "tayo", "kami", "sila", "namin", "natin"],
  id: ["dan", "yang", "di", "untuk", "dengan", "dari", "ini", "itu", "pada", "adalah", "tidak", "akan", "sudah", "juga", "karena", "atau", "kita", "mereka", "orang", "hari"],
  vi: ["cua", "trong", "cho", "voi", "khong", "duoc", "nguoi", "nhung", "mot", "nay", "khi", "den", "rat", "cung", "hay", "viet"],
  am: ["ena", "yale", "new", "alle", "ende", "bicha", "yihe", "wede", "gize", "sew"],
  es: ["el", "la", "los", "las", "de", "que", "y", "en", "para", "con", "por", "una", "como"],
  fr: ["le", "la", "les", "des", "de", "et", "en", "pour", "avec", "dans", "une", "du", "comment"],
  de: ["der", "die", "das", "und", "von", "mit", "auf", "ist", "ein", "eine", "im", "wie"],
  it: ["il", "lo", "la", "di", "che", "e", "per", "con", "una", "del", "nel", "come"],
  pt: ["o", "a", "os", "as", "de", "que", "e", "em", "para", "com", "uma", "do", "como"],
  nl: ["de", "het", "een", "en", "van", "met", "voor", "op", "is", "dat", "hoe"],
  tr: ["ve", "bir", "bu", "icin", "ile", "de", "da", "olarak", "nasil"],
};

/**
 * Distinctive word shapes, for titles too short to contain function words. Bantu languages
 * carry their grammar in prefixes, so a title of four content words still shows what it is.
 *
 * Every prefix here is chosen to be rare in English and is guarded by a minimum length: the
 * obvious trap is a two-letter prefix like `gu` matching "guitar", in one of the very queries
 * that has to stay clean. `guh`/`gut`/`gus` do not.
 */
const SHAPES: Record<string, { prefixes: string[]; minLen: number }> = {
  // Every prefix here was tested against common English words first. Dropped for collisions
  // found that way: `aba` (abandoned), `imi` (imitation), `amaz` (amazing), `aliv` (alive),
  // `unif` (uniform), `wale` (Wales), `ibi` (Ibiza), `icy`. The Bantu forms they were meant to
  // catch are reached by longer prefixes or by the word lists instead.
  rw: { prefixes: ["guh", "gut", "gus", "guk", "gup", "kwa", "umu", "iby", "uku", "inzi", "ubw", "bya"], minLen: 5 },
  sw: { prefixes: ["alivy", "aliy", "anay", "amek", "atak", "unifa", "wana", "hawa", "kuwa", "ambay", "kufun", "walio", "mkris"], minLen: 5 },
  // No Luganda shapes: `omu`/`oku` match English titles naming Bantu places ("Omuramba River
  // Walk"), and Luganda is not a language that produces this failure often enough to pay for
  // that. Its word list stands on its own.
};

export interface LangGuess {
  lang: string;
  /** How many marker words matched, so a one-word coincidence can be told from a real signal. */
  score: number;
}

/** The language a short string appears to be written in, or "unknown". */
export function guessLang(text: string): LangGuess {
  const s = (text ?? "").trim();
  if (!s) return { lang: "unknown", score: 0 };
  // Script first: it is decisive where it applies, and no wordlist beats it.
  for (const { re, lang } of SCRIPT_LANGS) if (re.test(s)) return { lang, score: 99 };

  const words = s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
  if (words.length === 0) return { lang: "unknown", score: 0 };

  let best = { lang: "unknown", score: 0 };
  for (const [lang, markers] of Object.entries(MARKERS)) {
    let score = 0;
    for (const w of words) if (markers.includes(w)) score++;
    const shape = SHAPES[lang];
    if (shape) {
      for (const w of words) {
        if (w.length >= shape.minLen && shape.prefixes.some((p) => w.startsWith(p))) score++;
      }
    }
    if (score > best.score) best = { lang, score };
  }
  // One matched function word in a long title is noise; two, or one in a very short title, is
  // the most a title can honestly offer.
  if (best.score === 0) return { lang: "unknown", score: 0 };
  if (best.score === 1 && words.length > 6) return { lang: "unknown", score: 1 };
  return best;
}

/**
 * How many English function words a string carries. A single non-English marker is weak
 * evidence on its own — one shared word between Swahili and Portuguese was enough to mislabel
 * a title during the measurement — but a title with one foreign marker and *no* English at all
 * is a good deal safer to call foreign than one that reads half English.
 */
export function englishMarkers(text: string): number {
  const words = (text ?? "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .split(/[^\p{L}]+/u)
    .filter(Boolean);
  let n = 0;
  for (const w of words) if (MARKERS.en.includes(w)) n++;
  return n;
}

/** Script-based detections are decisive; this is the score `guessLang` gives them. */
export const SCRIPT_SCORE = 99;
