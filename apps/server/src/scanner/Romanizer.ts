// @effect-diagnostics nodeBuiltinImport:off -- invokes optional local mecab binary for contextual Japanese Kanji romanization.
// Fallback lyric romanizer for Korean (Revised Romanization),
// Japanese Kana/Kanji (Hepburn + optional MeCab IPADIC), and Chinese Hanzi (ICU Mandarin Pinyin).
import * as NodeChildProcess from "node:child_process";

const HANGUL_RE = /[\uac00-\ud7a3]/u;
const KANA_RE = /[\u3040-\u30ff]/u;
const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/u;

// Hangul Jamo tables for Revised Romanization of Korean.
// Lead (choseong): ㄱ ㄲ ㄴ ㄷ ㄸ ㄹ ㅁ ㅂ ㅃ ㅅ ㅆ ㅇ ㅈ ㅉ ㅊ ㅋ ㅌ ㅍ ㅎ
const LEAD_ROMAN = [
  "g",
  "kk",
  "n",
  "d",
  "tt",
  "r",
  "m",
  "b",
  "pp",
  "s",
  "ss",
  "",
  "j",
  "jj",
  "ch",
  "k",
  "t",
  "p",
  "h",
] as const;

// Vowel (jungseong): ㅏ ㅐ ㅑ ㅒ ㅓ ㅔ ㅕ ㅖ ㅗ ㅘ ㅙ ㅚ ㅛ ㅜ ㅝ ㅞ ㅟ ㅠ ㅡ ㅢ ㅣ
const VOWEL_ROMAN = [
  "a",
  "ae",
  "ya",
  "yae",
  "eo",
  "e",
  "yeo",
  "ye",
  "o",
  "wa",
  "wae",
  "oe",
  "yo",
  "u",
  "wo",
  "we",
  "wi",
  "yu",
  "eu",
  "ui",
  "i",
] as const;

// Neutralized tail (jongseong):
// '' ㄱ ㄲ ㄳ ㄴ ㄵ ㄶ ㄷ ㄹ ㄺ ㄻ ㄼ ㄽ ㄾ ㄿ ㅀ ㅁ ㅂ ㅄ ㅅ ㅆ ㅇ ㅈ ㅊ ㅋ ㅌ ㅍ ㅎ
const TAIL_ROMAN = [
  "",
  "k",
  "k",
  "k",
  "n",
  "n",
  "n",
  "t",
  "l",
  "k",
  "m",
  "l",
  "l",
  "l",
  "p",
  "l",
  "m",
  "p",
  "p",
  "t",
  "t",
  "ng",
  "t",
  "t",
  "k",
  "t",
  "p",
  "t",
] as const;

// Single jongseong -> corresponding choseong index when carried over into ㅇ (liaison).
const LIAISON_SINGLE = new Map<number, number>([
  [1, 0],
  [2, 1],
  [4, 2],
  [7, 3],
  [8, 5],
  [16, 6],
  [17, 7],
  [19, 9],
  [20, 10],
  [22, 12],
  [23, 14],
  [24, 15],
  [25, 16],
  [26, 17],
]);

// Compound jongseong -> [remaining coda jongseong, carried choseong] before ㅇ.
const LIAISON_COMPOUND = new Map<number, readonly [number, number]>([
  [3, [1, 9]],
  [5, [4, 12]],
  [6, [4, 11]],
  [9, [8, 0]],
  [10, [8, 6]],
  [11, [8, 7]],
  [12, [8, 9]],
  [13, [8, 16]],
  [14, [8, 17]],
  [15, [8, 11]],
  [18, [17, 9]],
]);

const ASPIRATE_FROM_H = new Map<number, number>([
  [0, 15],
  [3, 16],
  [7, 17],
  [12, 14],
]);

const isKStopTail = (t: number): boolean => t === 1 || t === 2 || t === 3 || t === 9 || t === 24;
const isTStopTail = (t: number): boolean =>
  t === 7 || t === 19 || t === 20 || t === 22 || t === 23 || t === 25 || t === 27;
const isPStopTail = (t: number): boolean => t === 14 || t === 17 || t === 18 || t === 26;

interface HangulSyllable {
  lead: number;
  readonly vowel: number;
  tail: number;
  leadOverride?: string;
  tailOverride?: string;
}

const romanizeHangulRun = (run: string): string => {
  const syllables: Array<HangulSyllable> = [];
  for (const ch of run) {
    const code = ch.charCodeAt(0) - 0xac00;
    const lead = Math.floor(code / 588);
    const vowel = Math.floor((code % 588) / 28);
    const tail = code % 28;
    syllables.push({ lead, vowel, tail });
  }

  for (let i = 0; i < syllables.length - 1; i += 1) {
    const curr = syllables[i]!;
    const next = syllables[i + 1]!;
    if (curr.tail === 0) continue;

    // 1. Liaison into silent initial ㅇ (11)
    if (next.lead === 11) {
      if (curr.tail === 21) {
        // ㅇ coda stays "ng"
        continue;
      }
      if (curr.tail === 27) {
        // ㅎ drops before vowel (e.g. 좋아 -> joa)
        curr.tail = 0;
        continue;
      }
      if (curr.tail === 7 && next.vowel === 20) {
        // ㄷ + 이 -> 지
        curr.tail = 0;
        next.lead = 12;
        continue;
      }
      if (curr.tail === 25 && next.vowel === 20) {
        // ㅌ + 이 -> 치 (e.g. 같이 -> gachi)
        curr.tail = 0;
        next.lead = 14;
        continue;
      }
      const single = LIAISON_SINGLE.get(curr.tail);
      if (single !== undefined) {
        curr.tail = 0;
        next.lead = single;
        continue;
      }
      const compound = LIAISON_COMPOUND.get(curr.tail);
      if (compound !== undefined) {
        const [remTail, carryLead] = compound;
        curr.tail = remTail;
        if (remTail === 8 && carryLead === 16 && next.vowel === 20) {
          next.lead = 14; // ㄾ + 이 -> ㄹ + 치
        } else {
          next.lead = carryLead;
        }
        continue;
      }
    }

    // 2. Aspiration with ㅎ (coda ㅎ/ㄶ/ㅀ before ㄱ/ㄷ/ㅂ/ㅈ)
    if (curr.tail === 27 || curr.tail === 6 || curr.tail === 15) {
      const aspirated = ASPIRATE_FROM_H.get(next.lead);
      if (aspirated !== undefined) {
        curr.tail = curr.tail === 6 ? 4 : curr.tail === 15 ? 8 : 0;
        next.lead = aspirated;
        continue;
      }
    }

    // 3. Aspiration before initial ㅎ (18)
    if (next.lead === 18) {
      if (curr.tail === 1 || curr.tail === 2 || curr.tail === 24) {
        curr.tail = 0;
        next.lead = 15; // ㅋ
        continue;
      }
      if (curr.tail === 22 || curr.tail === 23) {
        curr.tail = 0;
        next.lead = 14; // ㅊ
        continue;
      }
      if (curr.tail === 7 || curr.tail === 19 || curr.tail === 20 || curr.tail === 25) {
        curr.tail = 0;
        next.lead = 16; // ㅌ
        continue;
      }
      if (curr.tail === 17 || curr.tail === 26) {
        curr.tail = 0;
        next.lead = 17; // ㅍ
        continue;
      }
    }

    // 4. Liquid assimilation (ㄴ+ㄹ, ㄹ+ㄴ, ㄹ+ㄹ -> l-l)
    if (
      (curr.tail === 4 && next.lead === 5) ||
      ((curr.tail === 8 || curr.tail === 15) && (next.lead === 2 || next.lead === 5))
    ) {
      curr.tailOverride = "l";
      next.leadOverride = "l";
      continue;
    }

    // 5. Nasalization before ㄴ (2) or ㅁ (6)
    if (next.lead === 2 || next.lead === 6) {
      if (isKStopTail(curr.tail)) {
        curr.tailOverride = "ng";
        continue;
      }
      if (isTStopTail(curr.tail)) {
        curr.tailOverride = "n";
        continue;
      }
      if (isPStopTail(curr.tail)) {
        curr.tailOverride = "m";
        continue;
      }
    }

    // 6. Nasal/obstruent + ㄹ (5) -> ㄹ becomes n
    if (next.lead === 5) {
      if (curr.tail === 16 || curr.tail === 21) {
        next.lead = 2;
        continue;
      }
      if (isKStopTail(curr.tail)) {
        curr.tailOverride = "ng";
        next.lead = 2;
        continue;
      }
      if (isPStopTail(curr.tail)) {
        curr.tailOverride = "m";
        next.lead = 2;
        continue;
      }
    }
  }

  let out = "";
  for (const s of syllables) {
    const leadStr = s.leadOverride ?? LEAD_ROMAN[s.lead] ?? "";
    const vowelStr = VOWEL_ROMAN[s.vowel] ?? "";
    const tailStr = s.tailOverride ?? TAIL_ROMAN[s.tail] ?? "";
    out += leadStr + vowelStr + tailStr;
  }
  return out;
};

const romanizeHangulText = (text: string): string =>
  text.replace(/[\uac00-\ud7a3]+/gu, (match) => romanizeHangulRun(match));

// Hepburn Kana tables (keys normalized to Hiragana, plus Katakana-specific combos).
const KANA_DIGRAPHS: Readonly<Record<string, string>> = {
  きゃ: "kya",
  きゅ: "kyu",
  きょ: "kyo",
  しゃ: "sha",
  しゅ: "shu",
  しょ: "sho",
  しぇ: "she",
  ちゃ: "cha",
  ちゅ: "chu",
  ちょ: "cho",
  ちぇ: "che",
  にゃ: "nya",
  にゅ: "nyu",
  にょ: "nyo",
  ひゃ: "hya",
  ひゅ: "hyu",
  ひょ: "hyo",
  みゃ: "mya",
  みゅ: "myu",
  みょ: "myo",
  りゃ: "rya",
  りゅ: "ryu",
  りょ: "ryo",
  ぎゃ: "gya",
  ぎゅ: "gyu",
  ぎょ: "gyo",
  じゃ: "ja",
  じゅ: "ju",
  じょ: "jo",
  じぇ: "je",
  ぢゃ: "ja",
  ぢゅ: "ju",
  ぢょ: "jo",
  びゃ: "bya",
  びゅ: "byu",
  びょ: "byo",
  ぴゃ: "pya",
  ぴゅ: "pyu",
  ぴょ: "pyo",
  ふぁ: "fa",
  ふぃ: "fi",
  ふぇ: "fe",
  ふぉ: "fo",
  てぃ: "ti",
  でぃ: "di",
  とぅ: "tu",
  どぅ: "du",
  うぃ: "wi",
  うぇ: "we",
  うぉ: "wo",
  ゔぁ: "va",
  ゔぃ: "vi",
  ゔぇ: "ve",
  ゔぉ: "vo",
  つぁ: "tsa",
  つぃ: "tsi",
  つぇ: "tse",
  つぉ: "tso",
};

const KANA_SINGLES: Readonly<Record<string, string>> = {
  あ: "a",
  い: "i",
  う: "u",
  え: "e",
  お: "o",
  か: "ka",
  き: "ki",
  く: "ku",
  け: "ke",
  こ: "ko",
  さ: "sa",
  し: "shi",
  す: "su",
  せ: "se",
  そ: "so",
  た: "ta",
  ち: "chi",
  つ: "tsu",
  て: "te",
  と: "to",
  な: "na",
  に: "ni",
  ぬ: "nu",
  ね: "ne",
  の: "no",
  は: "ha",
  ひ: "hi",
  ふ: "fu",
  へ: "he",
  ほ: "ho",
  ま: "ma",
  み: "mi",
  む: "mu",
  め: "me",
  も: "mo",
  や: "ya",
  ゆ: "yu",
  よ: "yo",
  ら: "ra",
  り: "ri",
  る: "ru",
  れ: "re",
  ろ: "ro",
  わ: "wa",
  ゐ: "wi",
  ゑ: "we",
  を: "o",
  ん: "n",
  が: "ga",
  ぎ: "gi",
  ぐ: "gu",
  げ: "ge",
  ご: "go",
  ざ: "za",
  じ: "ji",
  ず: "zu",
  ぜ: "ze",
  ぞ: "zo",
  だ: "da",
  ぢ: "ji",
  づ: "zu",
  デ: "de",
  で: "de",
  ど: "do",
  ば: "ba",
  び: "bi",
  ぶ: "bu",
  べ: "be",
  ぼ: "bo",
  ぱ: "pa",
  ぴ: "pi",
  ぷ: "pu",
  ぺ: "pe",
  ぽ: "po",
  ゔ: "vu",
  ぁ: "a",
  ぃ: "i",
  ぅ: "u",
  ぇ: "e",
  ぉ: "o",
  ゃ: "ya",
  ゅ: "yu",
  ょ: "yo",
  ゎ: "wa",
};

const toHiraganaChar = (ch: string): string => {
  const code = ch.charCodeAt(0);
  if (code >= 0x30a1 && code <= 0x30f6) {
    return String.fromCharCode(code - 0x60);
  }
  return ch;
};

const romanizeKanaText = (text: string): string => {
  const chars = [...text];
  let out = "";
  let doubleNext = false;

  for (let i = 0; i < chars.length; i += 1) {
    const raw = chars[i]!;
    if (raw === "ー") {
      const lastVowel = /[aeiou]$/u.exec(out)?.[0];
      if (lastVowel) out += lastVowel;
      continue;
    }
    const hira = toHiraganaChar(raw);
    if (hira === "っ") {
      doubleNext = true;
      continue;
    }
    const nextHira = i + 1 < chars.length ? toHiraganaChar(chars[i + 1]!) : "";
    let rom = KANA_DIGRAPHS[hira + nextHira];
    if (rom !== undefined) {
      i += 1;
    } else {
      rom = KANA_SINGLES[hira];
    }

    if (rom === undefined) {
      doubleNext = false;
      out += raw;
      continue;
    }

    if (doubleNext) {
      const first = rom[0] ?? "";
      if (rom.startsWith("ch")) {
        out += "t";
      } else if (/^[bcdfghjklmnpqrstvwxyz]$/u.test(first)) {
        out += first;
      }
      doubleNext = false;
    }

    if (hira === "ん") {
      const look = i + 1 < chars.length ? toHiraganaChar(chars[i + 1]!) : "";
      const nextRom = KANA_SINGLES[look];
      if (nextRom !== undefined && /^[aeiouy]/u.test(nextRom)) {
        out += "n'";
        continue;
      }
    }

    out += rom;
  }

  return out;
};

// Zero-dependency Mandarin pinyin lookup via ICU zh-CN-u-co-pinyin collation.
// Each pair is "<first-boundary-hanzi><pinyin>" sorted in ICU pinyin order.
const PINYIN_COLLATOR = new Intl.Collator("zh-CN-u-co-pinyin", { sensitivity: "base" });
const comparePinyin = PINYIN_COLLATOR.compare;
const PINYIN_ANCHORS: ReadonlyArray<readonly [string, string]> = (
  "阿a,哎ai,安an,肮ang,凹ao,丷ba,挀bai,扳ban,邦bang,勹bao,卑bei,奔ben,伻beng,屄bi,边bian,灬biao,憋bie,汃bin,冫bing,癶bo,峬bu," +
  "嚓ca,偲cai,参can,仓cang,撡cao,冊ce,嵾cen,曽ceng,叉cha,芆chai,辿chan,伥chang,抄chao,车che,抻chen,阷cheng,吃chi,充chong,抽chou,出chu,歘chua,揣chuai,巛chuan,刅chuang,吹chui,旾chun,逴chuo,呲ci,匆cong,凑cou,粗cu,汆cuan,崔cui,邨cun,搓cuo," +
  "咑da,呆dai,丹dan,当dang,刀dao,嘚de,扥den,灯deng,氐di,敁dian,刁diao,爹die,丁ding,丟diu,东dong,吺dou,厾du,耑duan,垖dui,吨dun,多duo," +
  "妸e,诶ei,奀en,鞥eng,儿er,发fa,帆fan,匚fang,飞fei,分fen,丰feng,覅fiao,仏fo,紑fou,夫fu," +
  "旮ga,侅gai,甘gan,冈gang,皋gao,戈ge,给gei,根gen,刯geng,工gong,勾gou,估gu,瓜gua,乖guai,关guan,欟guang,归gui,丨gun,呙guo," +
  "哈ha,咍hai,佄han,夯hang,茠hao,诃he,黒hei,拫hen,亨heng,叿hong,齁hou,乎hu,花hua,怀huai,欢huan,巟huang,灰hui,昏hun,吙huo," +
  "丌ji,加jia,戋jian,江jiang,艽jiao,阶jie,巾jin,坕jing,冂jiong,丩jiu,凥ju,姢juan,噘jue,军jun," +
  "咔ka,开kai,刊kan,忼kang,尻kao,匼ke,肎ken,劥keng,空kong,抠kou,扝ku,夸kua,蒯kuai,宽kuan,匡kuang,亏kui,坤kun,扩kuo," +
  "垃la,来lai,兰lan,啷lang,捞lao,仂le,勒lei,崚leng,哩li,俩lia,奁lian,良liang,撩liao,毟lie,拎lin,伶ling,溜liu,龙long,瞜lou,噜lu,驴lv,娈luan,掠lve,抡lun,啰luo,囖lo," +
  "呣m,妈ma,埋mai,嫚man,牤mang,猫mao,嚒me,呅mei,椚men,掹meng,咪mi,宀mian,喵miao,乜mie,民min,名ming,谬miu,摸mo,哞mou,毪mu," +
  "拏na,腉nai,囡nan,囔nang,孬nao,疒ne,娞nei,恁nen,能neng,嗯n,妮ni,拈nian,娘niang,鸟niao,捏nie,囜nin,宁ning,妞niu,农nong,羺nou,奴nu,女nv,奻nuan,疟nve,黁nun,郍nuo," +
  "喔o,讴ou,妑pa,拍pai,眅pan,乓pang,抛pao,呸pei,喷pen,匉peng,丕pi,囨pian,剽piao,氕pie,姘pin,乒ping,钋po,剖pou,仆pu," +
  "七qi,掐qia,千qian,呛qiang,悄qiao,苆qie,亲qin,靑qing,卭qiong,丘qiu,区qu,奍quan,缺que,夋qun," +
  "呥ran,穣rang,娆rao,惹re,人ren,扔reng,日ri,戎rong,厹rou,嶿ru,挼rua,堧ruan,婑rui,瞤run,捼ruo," +
  "仨sa,毢sai,三san,桒sang,掻sao,閪se,森sen,僧seng,杀sha,筛shai,山shan,伤shang,弰shao,奢she,申shen,升sheng,尸shi,収shou,书shu,刷shua,衰shuai,闩shuan,双shuang,脽shui,吮shun,说shuo,厶si,忪song,凁sou,苏su,狻suan,夊sui,孙sun,唆suo," +
  "他ta,囼tai,坍tan,汤tang,夲tao,忑te,熥teng,剔ti,天tian,旫tiao,帖tie,厅ting,囲tong,偷tou,凸tu,湍tuan,推tui,吞tun,乇tuo," +
  "屲wa,歪wai,弯wan,尣wang,危wei,昷wen,翁weng,挝wo,乌wu," +
  "夕xi,虲xia,仙xian,乡xiang,灱xiao,些xie,忄xin,噷hm,星xing,凶xiong,休xiu,吁xu,吅xuan,削xue,坃xun," +
  "丫ya,恹yan,央yang,幺yao,倻ye,一yi,囙yin,应ying,哟yo,佣yong,蒏you,込yu,囦yuan,曰yue,晕yun," +
  "帀za,災zai,兂zan,匨zang,傮zao,则ze,贼zei,怎zen,増zeng,扎zha,夈zhai,枬zhan,张zhang,佋zhao,蜇zhe,贞zhen,凧zheng,之zhi,中zhong,州zhou,朱zhu,抓zhua,跩zhuai,专zhuan,妆zhuang,隹zhui,宒zhun,拙zhuo,乲zi,宗zong,邹zou,租zu,钻zuan,厜zui,尊zun,昨zuo"
)
  .split(",")
  .map((entry) => [entry.slice(0, 1), entry.slice(1)] as const);
const PINYIN_ANCHOR_CHARS = PINYIN_ANCHORS.map(([ch]) => ch);
const PINYIN_ANCHOR_VALUES = PINYIN_ANCHORS.map(([, pinyin]) => pinyin);
const PINYIN_CACHE_LIMIT = 32_768;
const pinyinCache = new Map<string, string>();

const isHanziChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff);
};

const isAsciiWordChar = (ch: string): boolean => {
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a)
  );
};

export const charToPinyin = (ch: string): string => {
  const cached = pinyinCache.get(ch);
  if (cached !== undefined) return cached;
  if (!isHanziChar(ch)) return "";
  let lo = 0;
  let hi = PINYIN_ANCHOR_CHARS.length - 1;
  let ans = "";
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (comparePinyin(PINYIN_ANCHOR_CHARS[mid]!, ch) <= 0) {
      ans = PINYIN_ANCHOR_VALUES[mid]!;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (pinyinCache.size >= PINYIN_CACHE_LIMIT) pinyinCache.clear();
  pinyinCache.set(ch, ans);
  return ans;
};

const romanizeHanziText = (text: string): string => {
  let out = "";
  let prevWasHanzi = false;
  let prevWasWord = false;
  let endsWithSpace = false;
  for (const ch of text) {
    if (isHanziChar(ch)) {
      const py = charToPinyin(ch);
      if (py.length > 0) {
        if ((prevWasHanzi || prevWasWord) && !endsWithSpace) {
          out += " ";
        }
        out += py;
        endsWithSpace = false;
        prevWasHanzi = true;
        prevWasWord = false;
        continue;
      }
    }
    const isWord = isAsciiWordChar(ch);
    if (prevWasHanzi && isWord && !endsWithSpace) {
      out += " ";
    }
    out += ch;
    endsWithSpace = ch === " ";
    prevWasHanzi = false;
    prevWasWord = isWord;
  }
  return out.replace(/\s+/gu, " ").trim();
};

// Common Simplified Chinese -> Japanese Shinjitai mappings so crowd-sourced CJK
// Japanese lyrics (e.g. 电话 -> 電話, 鸣 -> 鳴, 爱 -> 愛) still tokenize cleanly in IPADIC.
const SIMPLIFIED_TO_SHINJITAI: Readonly<Record<string, string>> = Object.fromEntries(
  "电電,话話,鸣鳴,别別,误誤,爱愛,夺奪,说説,听聴,梦夢,风風,云雲,时時,间間,门門,开開,关関,见見,长長,东東,车車,马馬,鸟鳥,鱼魚,龙龍,乐楽,气気,发発,头頭,脸顔,泪涙,伤傷,遗遺,记記,忆憶,离離,难難,谁誰,问問,语語,谢謝,欢歓,运運,动動,过過,还還,这這,为為,从従,众衆,边辺,远遠,连連,选選,达達,违違,经経,结結,给給,绝絶,统統,续続,维維,综綜,绿緑,线線,红紅,约約,纸紙,细細,终終,组組,织織,绘絵,网網,罗羅,罚罰,罢罷,义義,习習,飞飛,饭飯,饮飲,饰飾,饱飽,馆館,惊驚,验験,齐斉,齿歯,龄齢,无無,书書,决決,净浄,准準,减減,几幾,击撃,创創,则則,刚剛,剑剣,剧劇,务務,劳労,势勢,华華,单単,卖売,卫衛,历歴,压圧,变変,叹嘆,响響,唤喚,图図,圆円,圣聖,场場,坏壊,坚堅,报報,执執,处処,备備,复複,奋奮,奖奨,妇婦,实実,审審,导導,专専,寻尋,对対,尘塵,层層,岁歳,岛島,带帯,广広,庆慶,应応,张張,归帰,录録,彻徹,怀懐,态態,总総,恶悪,恼悩,悬懸,惯慣,愿願,戏戯,战戦,拥擁,择択,换換,损損,摇揺,晓暁,暂暫,极極,构構,树樹,样様,桥橋,检検,步歩,毁毀,每毎,毕畢,汉漢,沟溝,测測,济済,浑渾,浓濃,涂塗,涩渋,满満,滨浜,滩灘,灭滅,灵霊,灾災,灿燦,炼錬,烂爛,热熱,烧焼,烦煩,牵牽,犹猶,猎猟,现現,环環,畅暢,疗療,疯瘋,盐塩,监監,盖蓋,盘盤,确確,碎砕,种種,积積,稳穏,穷窮,竞競,笔筆,筑築,简簡,签簽,类類,粮糧,紧緊,纠糾,级級,纪紀,纯純,纲綱,纳納,纵縦,纷紛,纹紋,纺紡,纽紐,练練,绅紳,绊絆,绑縛,绕繞,络絡,丝糸,继継,绩績,绪緒,绮綺,绵綿,缓緩,编編,缘縁,缠纏,缩縮,缝縫,缴繳,职職,联連,聪聡,肃粛,胜勝,胶膠,脏臓,脑脳,腊臘,腻膩,腾騰,临臨,举挙,兴興,舍舎,舰艦,艺芸,节節,苍蒼,苏蘇,荣栄,药薬,获獲,莹蛍,营営,萧蕭,萨薩,叶葉,蓝藍,藏蔵,虽雖,蚀蝕,补補,制製,袭襲,观観,规規,视視,览覧,觉覚,计計,订訂,认認,讨討,让譲,训訓,议議,讯訊,讲講,讳諱,许許,论論,讼訟,讽諷,设設,访訪,证証,评評,诅詛,识識,诉訴,诊診,词詞,译訳,试試,诗詩,诚誠,诞誕,询詢,该該,详詳,请請,诸諸,诺諾,读読,课課,调調,谅諒,谈談,谊誼,谋謀,谓謂,谎嘘,谜謎,谣謡,谦謙,谨謹,谱譜,丰豊,贝貝,贞貞,负負,贡貢,财財,责責,贤賢,败敗,货貨,质質,贪貪,贫貧,购購,贮貯,贯貫,贱賤,贴貼,贵貴,贷貸,贸貿,费費,贺賀,贼賊,资資,赏賞,赐賜,赔賠,赖頼,赛賽,赞賛,赠贈,趋趨,跃躍,踪跡,轨軌,轩軒,转転,轮輪,软軟,轰轟,轻軽,载載,较較,辅輔,辆両,辈輩,辉輝,输輸,辽遼,迁遷,迈邁,进進,迟遅,适適,逊遜,递逓,逻邏,邮郵,邻隣,郁鬱,郑鄭,乡郷,醉酔,采採,释釈,针針,钉釘,钓釣,钟鐘,钢鋼,钥鍵,钦欽,钩鉤,钮鈕,钱銭,钻鑽,铁鉄,铃鈴,铅鉛,铜銅,铭銘,银銀,铸鋳,铺舗,链鎖,销消,锁鎖,锅鍋,锋鋒,错錯,锡錫,锦錦,键鍵,镇鎮,镜鏡,闪閃,闭閉,闯闖,闰閏,闲閑,闷悶,闹鬧,闻聞,阁閣,阅閲,阔闊,队隊,阳陽,阴陰,阵陣,阶階,际際,陆陸,陈陳,险険,隐隠,雏雛,杂雑,鸡鶏,雾霧,霸覇,韵韻,页頁,顶頂,顷頃,项項,顺順,须須,顽頑,顾顧,顿頓,颁頒,颂頌,预予,领領,颇頗,颈頸,频頻,颗顆,题題,额額,颜顔,颠顛,飘漂,饥飢,饲飼,饶饒,饺餃,饼餅,饿餓,驱駆,驳駁,驻駐,驼駝,驾駕,驿駅,骂罵,骄驕,骆駱,骇駭,骏駿,骑騎,骗騙,骚騒,骤驟,斗闘,鲁魯,鲜鮮,鲸鯨,鸭鴨,鸿鴻,鹅鵝,鹊鵲,鹏鵬,鹤鶴,鹰鷹,黑黒,默黙,龟亀"
    .split(",")
    .map((pair) => [pair[0]!, pair[1]!] as const),
);

const normalizeSimplifiedKanjiForJapanese = (text: string): string => {
  let out = "";
  for (const ch of text) {
    out += SIMPLIFIED_TO_SHINJITAI[ch] ?? ch;
  }
  return out;
};

const MECAB_EOS_MARKER = "\u001e";
let cachedMecabBin: string | null | undefined;

const resolveMecabBin = (): string | null => {
  const override = process.env.GRACE_MECAB_PATH?.trim();
  if (override && override.length > 0) return override;
  if (cachedMecabBin !== undefined) return cachedMecabBin;
  const probe = NodeChildProcess.spawnSync("mecab", ["--version"], {
    encoding: "utf8",
    timeout: 2_000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  cachedMecabBin = !probe.error && probe.status === 0 ? "mecab" : null;
  return cachedMecabBin;
};

export const isJapaneseKanjiRomanizerAvailable = (): boolean => resolveMecabBin() !== null;

const CLOSING_PUNCT_RE = /^[,.;:!?)\]】」』’”'"、。！？・…]+$/u;
const OPENING_PUNCT_RE = /^[([【「『‘“']+$/u;
const APOSTROPHE_LIKE_RE = /^['’]/u;

const shouldJoinPreviousJapaneseToken = (
  pos: string,
  subpos: string,
  surface: string,
  prevPos: string,
  prevSubpos: string,
): boolean => {
  if (CLOSING_PUNCT_RE.test(surface) || APOSTROPHE_LIKE_RE.test(surface)) return true;
  if (pos === "助動詞") return true;
  if (pos === "助詞" && subpos === "接続助詞") return true;
  if (pos === "動詞" && (subpos === "非自立" || subpos === "接尾")) return true;
  if (pos === "形容詞" && (subpos === "非自立" || subpos === "接尾")) return true;
  if (pos === "名詞" && subpos === "接尾" && (prevPos === "名詞" || prevPos === "接頭詞")) {
    return true;
  }
  if (prevPos === "接頭詞") return true;
  if (prevPos === "動詞" && prevSubpos === "自立" && surface === "て") return true;
  return false;
};

const assembleMecabSentence = (rawSentence: string): string | undefined => {
  const rows = rawSentence.split("\n");
  const chunks: Array<string> = [];
  let currentKana = "";
  let prevPos = "";
  let prevSubpos = "";
  let prevEndedOpenPunct = false;

  const flushKana = (): void => {
    if (currentKana.length === 0) return;
    const romanized = romanizeKanaText(currentKana)
      .replaceAll("　", " ")
      .replaceAll("、", ",")
      .replaceAll("。", ".")
      .replaceAll("！", "!")
      .replaceAll("？", "?")
      .trim();
    if (romanized.length > 0) {
      chunks.push(romanized);
    }
    currentKana = "";
  };

  for (const row of rows) {
    if (row.length === 0) continue;
    const parts = row.split("\t");
    const surface = parts[0] ?? "";
    if (surface.length === 0) continue;
    const reading = parts[1] ?? "";
    const pos = parts[2] ?? "";
    const subpos = parts[3] ?? "";

    let rawPiece: string;
    if (pos === "助詞" && surface === "は") {
      rawPiece = "wa";
    } else if (pos === "助詞" && surface === "へ") {
      rawPiece = "e";
    } else if (pos === "助詞" && surface === "を") {
      rawPiece = "o";
    } else if (reading.length > 0 && reading !== "*" && KANA_RE.test(reading)) {
      rawPiece = reading;
    } else {
      rawPiece = surface;
    }

    const cleanedRaw = rawPiece.replaceAll("　", " ").trim();
    if (cleanedRaw.length === 0) continue;

    const joinPrev =
      (chunks.length === 0 && currentKana.length === 0) ||
      prevEndedOpenPunct ||
      shouldJoinPreviousJapaneseToken(pos, subpos, surface, prevPos, prevSubpos);

    if (!joinPrev) {
      flushKana();
    }
    currentKana += cleanedRaw;
    prevPos = pos;
    prevSubpos = subpos;
    prevEndedOpenPunct = OPENING_PUNCT_RE.test(surface);
  }
  flushKana();

  const normalized = chunks.join(" ").replace(/\s+/gu, " ").trim();
  if (normalized.length === 0 || HAN_RE.test(normalized)) return undefined;
  return normalized;
};

const romanizeJapaneseBatch = (lines: ReadonlyArray<string>): ReadonlyArray<string | undefined> => {
  if (lines.length === 0) return [];
  const mecabBin = resolveMecabBin();
  if (mecabBin === null) return lines.map(() => undefined);

  const sanitized = lines.map((line) =>
    normalizeSimplifiedKanjiForJapanese(line.replace(/[\r\n]+/gu, " ").trim()),
  );
  const res = NodeChildProcess.spawnSync(
    mecabBin,
    [
      "--node-format=%m\t%f[7]\t%f[0]\t%f[1]\n",
      "--unk-format=%m\t\tUNK\t\n",
      `--eos-format=${MECAB_EOS_MARKER}\n`,
    ],
    {
      input: `${sanitized.join("\n")}\n`,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
    return lines.map(() => undefined);
  }

  const blocks = res.stdout.split(`${MECAB_EOS_MARKER}\n`);
  return lines.map((_, index) => {
    const block = blocks[index];
    if (block === undefined) return undefined;
    return assembleMecabSentence(block);
  });
};

export interface RomanizeDocumentOptions {
  readonly language?: string;
}

export const isJapaneseLyricDocument = (
  lines: ReadonlyArray<string>,
  language?: string,
): boolean => {
  if (language !== undefined && /^ja(?:$|-|_)/iu.test(language.trim())) return true;
  let kanaLines = 0;
  let hanOnlyLines = 0;
  for (const line of lines) {
    if (KANA_RE.test(line)) {
      kanaLines += 1;
    } else if (HAN_RE.test(line) && !HANGUL_RE.test(line)) {
      hanOnlyLines += 1;
    }
  }
  return kanaLines >= 3 && kanaLines > hanOnlyLines;
};

/**
 * Generates deterministic fallback romanizations for a batch of lyric lines,
 * batching Japanese lines through MeCab IPADIC in a single process invocation
 * when available so Kanji readings and particle pronunciation (wa/e/o) are preserved.
 */
export const romanizeLyricLines = (
  lines: ReadonlyArray<string>,
  options?: RomanizeDocumentOptions,
): ReadonlyArray<string | undefined> => {
  if (lines.length === 0) return [];
  const japaneseDoc = isJapaneseLyricDocument(lines, options?.language);
  const out: Array<string | undefined> = Array.from({ length: lines.length }, () => undefined);
  const japaneseIndices: Array<number> = [];
  const japaneseInputs: Array<string> = [];
  const canUseMecab = isJapaneseKanjiRomanizerAvailable();

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) continue;

    if (HANGUL_RE.test(trimmed)) {
      const normalized = romanizeHangulText(trimmed).replace(/\s+/gu, " ").trim();
      if (normalized.length > 0 && normalized.toLowerCase() !== trimmed.toLowerCase()) {
        out[i] = normalized;
      }
      continue;
    }

    const hasKana = KANA_RE.test(trimmed);
    const hasHan = HAN_RE.test(trimmed);

    if (hasKana || (japaneseDoc && hasHan)) {
      if (canUseMecab && (hasHan || japaneseDoc)) {
        japaneseIndices.push(i);
        japaneseInputs.push(trimmed);
      } else if (hasKana && !hasHan) {
        const normalized = romanizeKanaText(trimmed).replace(/\s+/gu, " ").trim();
        if (normalized.length > 0 && normalized.toLowerCase() !== trimmed.toLowerCase()) {
          out[i] = normalized;
        }
      }
      continue;
    }

    if (hasHan) {
      const normalized = romanizeHanziText(trimmed).replace(/\s+/gu, " ").trim();
      if (normalized.length > 0 && normalized.toLowerCase() !== trimmed.toLowerCase()) {
        out[i] = normalized;
      }
    }
  }

  if (japaneseInputs.length > 0) {
    const batchResults = romanizeJapaneseBatch(japaneseInputs);
    for (let j = 0; j < japaneseIndices.length; j += 1) {
      const idx = japaneseIndices[j]!;
      const trimmed = japaneseInputs[j]!;
      let candidate = batchResults[j];
      if (candidate === undefined && KANA_RE.test(trimmed) && !HAN_RE.test(trimmed)) {
        candidate = romanizeKanaText(trimmed).replace(/\s+/gu, " ").trim();
      }
      if (
        candidate !== undefined &&
        candidate.length > 0 &&
        candidate.toLowerCase() !== trimmed.toLowerCase()
      ) {
        out[idx] = candidate;
      }
    }
  }

  return out;
};

/**
 * Generates deterministic fallback romanization for a single lyric line missing
 * explicit transliteration. Uses MeCab IPADIC for Japanese Kanji lines when available.
 */
export const romanizeLyricLine = (
  text: string,
  options?: RomanizeDocumentOptions,
): string | undefined => romanizeLyricLines([text], options)[0];
