// Synthetic corpora for reading at scale (PLAN, "Step 6a"), deterministic from a seed.
//
// - **Words:** Zipf's law (exponent 1.0) over a vocabulary ranked with the commonest English function
//   words first, then a word list (on macOS /usr/share/dict/words, 235,976 words, shuffled by the
//   seed); a test passes its own small vocabulary. So the distinct terms grow with the text as
//   Heaps' law says real text does, and a few hundred words are most of the tokens.
// - **Lengths:** log-normal in words, with the mean and spread given (fda.gov's HTML pages: mean about
//   700 words, from S5a's 4.3 KB a page; paulgraham.com's essays: about 3,000).
// - **What exact search must get right:** sentences with capitals and punctuation; recurring phrases
//   ("machine learning", "food safety", …); punctuated terms (covid-19, gpt-4, fda's); accented
//   words (café, naïve); and a share of documents in Chinese, Japanese and Thai, whose words have no
//   spaces between them.
// - **URLs:** sections and subsections drawn Zipf-wise, so URL prefixes make selections of every size.
import { readFileSync, existsSync } from "node:fs";

export const FUNCTION_WORDS = "the of and to a in is that it for was on with as by be at this are from or have an not which but they were his had their one all we there been has more when who will would can if no other its about so what up out into than them only some time two could these may first then do any like my now over such our also new because most very after just where those how through much well even many back years way people should".split(" ");
export const PHRASES = ["machine learning", "food safety", "drug approval", "clinical trial", "adverse event", "start up", "venture capital", "open source", "public health", "medical device"];
export const PUNCTUATED = ["covid-19", "gpt-4", "fda's", "e-mail", "u.s.", "h1n1", "3.5mg", "x-ray"];
export const ACCENTED = ["café", "naïve", "résumé", "Zürich", "São"];
const HAN = [..."的一是不了人我在有他这中大来上国个到说们为子和你地出道也时年得就那要下以生会自着去之过家学对可她里后小么心多天而能好都然没日于起还发成事只作当想看文无开手十用主行方又如前所本见经头面公同三已老从动两长知民样现分将外但身些与高意进把法此实回二理美点月明其种声全工己话儿者向情部正名定女问力机给等几很业最间新什打便位因重被走电四第门相次东政海口使教西再平真听世气信北少关并内加化由却代军产入先山五太水万市眼体别处总才场师书比住员九笑性通目华报立马命张活难神数件安表原车白应路期叫死常提感金何更反合放做系计或司利受光王果亲界及今京务制解各任至清物台象记边共风战干接它许八特觉望直服毛林题建南度统色字请交爱让认算论百吃义科怎元社术结六功指思非流每青管夫连远资队跟带花快条院变联言权往展该领传近留红治决周保达办运武半候七必城父强步完革深区即求品士转量空甚众技轻程告江语英基派满式李息写呢识极令黄德收脸钱党倒未持取设始版双历越史商千片容研像找友孩站广改议形委早房音火际则首单据导影失拿网香似斯专石若兵弟谁校读志飞观争究包组造落视济喜离虽坏兴切杀村破跑罗苦钟够推呀须声".replace(/\s/g, "")];
const KANA = [..."あいうえおかきくけこさしすせそたちつてとなにぬねのはひふへほまみむめもやゆよらりるれろわをんアイウエオカキクケコサシスセソタチツテト"];
const THAI = ["ภาษา", "ไทย", "ความ", "รู้", "การ", "ศึกษา", "ข้อมูล", "ระบบ", "ประเทศ", "สุขภาพ"];

/** A seeded generator (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A ranked vocabulary: function words, then the word list shuffled by the seed. */
export function vocabulary(seed = 1, size = 200_000, list = "/usr/share/dict/words") {
  const words = existsSync(list) ? readFileSync(list, "utf8").split("\n").map((w) => w.trim().toLowerCase()).filter((w) => /^[a-z]+$/.test(w)) : [];
  const seen = new Set(FUNCTION_WORDS);
  const rest = [...new Set(words)].filter((w) => !seen.has(w));
  const r = rng(seed);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [...FUNCTION_WORDS, ...rest].slice(0, size);
}

/** Zipf sampling over ranks 1..n by its cumulative weights. */
export function zipf(n, s = 1.0) {
  const cum = new Float64Array(n);
  let t = 0;
  for (let i = 0; i < n; i++) cum[i] = t += 1 / Math.pow(i + 1, s);
  return (u) => {
    const x = u * t;
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (cum[m] < x) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
}

/** A normal deviate from two uniforms. */
const gauss = (r) => Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());

/**
 * `n` documents from `from`: { url, title, text, capturedAt, words }.
 * `meanWords` and `sigma` shape the log-normal length; `cjk` is the share in space-free scripts.
 */
export function* genDocs({ n, from = 0, seed = 7, vocab, meanWords = 700, sigma = 0.9, cjk = 0.01, host = "www.synth.gov", sections = 200 }) {
  const pick = zipf(vocab.length, 1.0);
  const section = zipf(sections, 1.1);
  const mu = Math.log(meanWords) - (sigma * sigma) / 2;
  const hanPick = zipf(HAN.length, 1.0);
  for (let i = from; i < from + n; i++) {
    const r = rng(seed * 1_000_003 + i);
    const len = Math.max(20, Math.min(20_000, Math.round(Math.exp(mu + sigma * gauss(r)))));
    const word = () => {
      const u = r();
      if (u < 0.004) return PHRASES[Math.floor(r() * PHRASES.length)];
      if (u < 0.006) return PUNCTUATED[Math.floor(r() * PUNCTUATED.length)];
      if (u < 0.007) return ACCENTED[Math.floor(r() * ACCENTED.length)];
      return vocab[pick(r())];
    };
    let text;
    if (r() < cjk) {
      const kind = r();
      const out = [];
      for (let k = 0; k < len; k++) {
        if (kind < 0.6) out.push(HAN[hanPick(r())] + (r() < 0.5 ? HAN[hanPick(r())] : ""));
        else if (kind < 0.85) out.push(r() < 0.5 ? HAN[hanPick(r())] : KANA[Math.floor(r() * KANA.length)]);
        else out.push(THAI[Math.floor(r() * THAI.length)]);
        if (r() < 0.06) out.push(kind < 0.85 ? "。" : " ");
      }
      text = out.join("");
    } else {
      const sentences = [];
      let k = 0;
      while (k < len) {
        const sl = 6 + Math.floor(r() * 18);
        const ws = [];
        for (let j = 0; j < sl && k < len; j++, k++) ws.push(word());
        ws[0] = ws[0].charAt(0).toUpperCase() + ws[0].slice(1);
        sentences.push(ws.join(r() < 0.1 ? ", " : " ") + (r() < 0.1 ? "?" : "."));
      }
      text = sentences.join(" ");
    }
    const s = section(r());
    const sub = Math.floor(r() * 50);
    const title = Array.from({ length: 4 + Math.floor(r() * 6) }, word).join(" ");
    yield {
      url: `https://${host}/s${s}/t${sub}/doc-${i}`,
      title: title.charAt(0).toUpperCase() + title.slice(1),
      text,
      capturedAt: `20${20 + Math.floor(r() * 6)}-0${1 + Math.floor(r() * 9)}-15T00:00:00Z`,
      words: len,
    };
  }
}
