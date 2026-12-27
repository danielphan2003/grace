// @effect-diagnostics nodeBuiltinImport:off -- Optional local mecab binary for contextual Japanese Kanji readings.
/**
 * Multilingual lyric unitization, pre-romanization for Meta MMS forced alignment
 * (Latin/Vietnamese, Korean Revised Romanization with liaison, Japanese Kana/Kanji
 * via MeCab + Hepburn, Chinese Hanzi via ICU Mandarin Pinyin), word/syllable mapping,
 * and Enhanced LRC formatting.
 */
import * as NodeChildProcess from "node:child_process";

import { formatLrcTimestampMs, parseLyrics, splitUnitIntoSyllables } from "./lyrics.ts";

export type LyricScript = "ja" | "ko" | "zh" | "latin";

export interface SyncedLyricLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}

export interface AlignedLyricWord {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly offset?: number | undefined;
  readonly endOffset?: number | undefined;
  readonly confidence?: number | undefined;
}

export interface AlignedLyricLine {
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words: ReadonlyArray<AlignedLyricWord>;
  readonly fallback?: boolean | undefined;
  readonly cueEndMs?: number | undefined;
}

export interface RawAlignedWord {
  readonly word: string;
  readonly startSeconds: number;
  readonly endSeconds: number;
  readonly confidence?: number;
}

export interface PreparedAlignmentWord {
  readonly display: string;
  readonly romanized: string;
  /** Number of space-separated ASCII tokens emitted for this display unit. */
  readonly tokenCount: number;
  /** Character start offset in the trimmed line text. */
  readonly offset: number;
  /** Character end offset (exclusive) in the trimmed line text. */
  readonly end: number;
  /** True for single CJK character units (no inserted space between adjacent units). */
  readonly isCjk?: boolean;
  /** True for the start of a new word (false for interior Latin syllables). */
  readonly isWordStart?: boolean;
}

export interface PreparedAlignmentLine {
  readonly script: LyricScript;
  readonly language: string;
  readonly romanizedText: string;
  readonly words: ReadonlyArray<PreparedAlignmentWord>;
  readonly alignable: boolean;
}

const KANA_RE = /[\u3040-\u30ff]/u;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/u;
const HANGUL_SYLLABLE_RE = /[\uac00-\ud7a3]/u;
const HAN_RE = /[\u4e00-\u9fff\u3400-\u4dbf\u3005]/u;
const CJK_RE =
  /[\u3040-\u30ff\u4e00-\u9fff\u3400-\u4dbf\u3005\uac00-\ud7af\u1100-\u11ff\u3130-\u318f]/u;

export const detectLyricScript = (text: string): LyricScript => {
  if (KANA_RE.test(text)) return "ja";
  if (HANGUL_RE.test(text)) return "ko";
  if (HAN_RE.test(text)) return "zh";
  return "latin";
};

export const detectDocumentScript = (
  lines: ReadonlyArray<{ readonly text: string }>,
): LyricScript => detectLyricScript(lines.map((line) => line.text).join(""));

export const mmsLanguageCode = (script: LyricScript): string => {
  switch (script) {
    case "ja":
      return "jpn";
    case "ko":
      return "kor";
    case "zh":
      return "cmn";
    case "latin":
      return "eng";
  }
};

const SPECIAL_LATIN_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  Đ: "d",
  ð: "d",
  Ð: "d",
  þ: "th",
  Þ: "th",
  ß: "ss",
  ø: "o",
  Ø: "o",
  ł: "l",
  Ł: "l",
  æ: "ae",
  Æ: "ae",
  œ: "oe",
  Œ: "oe",
};

export const romanizeLatinToken = (token: string): string => {
  const len = token.length;
  // Fast ASCII path: avoid SPECIAL_LATIN_MAP loop, NFKD, and regex passes when all code units < 0x80.
  let out = "";
  let building = false;
  let pendingSpace = false;
  for (let i = 0; i < len; i += 1) {
    const code = token.charCodeAt(i);
    if (code >= 0x80) {
      let replaced = "";
      for (const ch of token) {
        replaced += SPECIAL_LATIN_MAP[ch] ?? ch;
      }
      return replaced
        .normalize("NFKD")
        .replace(/\p{M}/gu, "")
        .toLowerCase()
        .replace(/['’`]/gu, "'")
        .replace(/[^a-z0-9'\s]+/gu, " ")
        .replace(/\s+/gu, " ")
        .trim();
    }
    const isPlain =
      (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x27;
    if (isPlain) {
      if (building) {
        if (pendingSpace) {
          out += " ";
          pendingSpace = false;
        }
        out += token[i]!;
      }
      continue;
    }
    if (!building) {
      out = token.slice(0, i);
      building = true;
    }
    if (code >= 0x41 && code <= 0x5a) {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      out += String.fromCharCode(code + 32);
    } else if (code === 0x60) {
      if (pendingSpace && out.length > 0) out += " ";
      pendingSpace = false;
      out += "'";
    } else if (out.length > 0) {
      pendingSpace = true;
    }
  }
  return building ? out : token;
};

const latinAcousticToken = (token: string): string =>
  romanizeLatinToken(token)
    .replace(/[^a-z']+/gu, "")
    .replace(/^'+|'+$/gu, "");

const HANGUL_BASE = 0xac00;
const HANGUL_LAST = 0xd7a3;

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

export const isKStopTail = (t: number): boolean =>
  t === 1 || t === 2 || t === 3 || t === 9 || t === 24;
export const isTStopTail = (t: number): boolean =>
  t === 7 || t === 19 || t === 20 || t === 22 || t === 23 || t === 25 || t === 27;
export const isPStopTail = (t: number): boolean => t === 14 || t === 17 || t === 18 || t === 26;

interface HangulSyllable {
  lead: number;
  readonly vowel: number;
  tail: number;
  leadOverride?: string;
  tailOverride?: string;
}

const romanizeHangulRunPerChar = (run: string): ReadonlyArray<string> => {
  const syllables: Array<HangulSyllable> = [];
  for (const ch of run) {
    const code = ch.charCodeAt(0) - HANGUL_BASE;
    syllables.push({
      lead: Math.floor(code / 588),
      vowel: Math.floor((code % 588) / 28),
      tail: code % 28,
    });
  }

  for (let i = 0; i < syllables.length - 1; i += 1) {
    const curr = syllables[i]!;
    const next = syllables[i + 1]!;
    if (curr.tail === 0) continue;

    if (next.lead === 11) {
      if (curr.tail === 21) continue;
      if (curr.tail === 27) {
        curr.tail = 0;
        continue;
      }
      if (curr.tail === 7 && next.vowel === 20) {
        curr.tail = 0;
        next.lead = 12;
        continue;
      }
      if (curr.tail === 25 && next.vowel === 20) {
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
        next.lead = remTail === 8 && carryLead === 16 && next.vowel === 20 ? 14 : carryLead;
        continue;
      }
    }

    if (curr.tail === 27 || curr.tail === 6 || curr.tail === 15) {
      const aspirated = ASPIRATE_FROM_H.get(next.lead);
      if (aspirated !== undefined) {
        curr.tail = curr.tail === 6 ? 4 : curr.tail === 15 ? 8 : 0;
        next.lead = aspirated;
        continue;
      }
    }

    if (next.lead === 18) {
      if (curr.tail === 1 || curr.tail === 2 || curr.tail === 24) {
        curr.tail = 0;
        next.lead = 15;
        continue;
      }
      if (curr.tail === 22 || curr.tail === 23) {
        curr.tail = 0;
        next.lead = 14;
        continue;
      }
      if (curr.tail === 7 || curr.tail === 19 || curr.tail === 20 || curr.tail === 25) {
        curr.tail = 0;
        next.lead = 16;
        continue;
      }
      if (curr.tail === 17 || curr.tail === 26) {
        curr.tail = 0;
        next.lead = 17;
        continue;
      }
    }

    if (
      (curr.tail === 4 && next.lead === 5) ||
      ((curr.tail === 8 || curr.tail === 15) && (next.lead === 2 || next.lead === 5))
    ) {
      curr.tailOverride = "l";
      next.leadOverride = "l";
      continue;
    }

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

  return syllables.map(
    (s) =>
      (s.leadOverride ?? LEAD_ROMAN[s.lead] ?? "") +
      (VOWEL_ROMAN[s.vowel] ?? "") +
      (s.tailOverride ?? TAIL_ROMAN[s.tail] ?? ""),
  );
};

export const romanizeHangul = (text: string): string =>
  text.replace(/[\uac00-\ud7a3]+/gu, (match) => romanizeHangulRunPerChar(match).join(""));

const buildHangulCharReadings = (text: string): ReadonlyArray<string | undefined> => {
  const readings: Array<string | undefined> = Array.from({ length: text.length }, () => undefined);
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code >= HANGUL_BASE && code <= HANGUL_LAST) {
      let j = i + 1;
      while (j < text.length) {
        const c = text.charCodeAt(j);
        if (c < HANGUL_BASE || c > HANGUL_LAST) break;
        j += 1;
      }
      const perChar = romanizeHangulRunPerChar(text.slice(i, j));
      for (let k = 0; k < perChar.length; k += 1) {
        readings[i + k] = perChar[k];
      }
      i = j;
    } else {
      i += 1;
    }
  }
  return readings;
};

const KATAKANA_DIGRAPHS: Readonly<Record<string, string>> = {
  キャ: "kya",
  キュ: "kyu",
  キョ: "kyo",
  ギャ: "gya",
  ギュ: "gyu",
  ギョ: "gyo",
  シャ: "sha",
  シュ: "shu",
  ショ: "sho",
  シェ: "she",
  ジャ: "ja",
  ジュ: "ju",
  ジョ: "jo",
  ジェ: "je",
  チャ: "cha",
  チュ: "chu",
  チョ: "cho",
  チェ: "che",
  ニャ: "nya",
  ニュ: "nyu",
  ニョ: "nyo",
  ヒャ: "hya",
  ヒュ: "hyu",
  ヒョ: "hyo",
  ビャ: "bya",
  ビュ: "byu",
  ビョ: "byo",
  ピャ: "pya",
  ピュ: "pyu",
  ピョ: "pyo",
  ミャ: "mya",
  ミュ: "myu",
  ミョ: "myo",
  リャ: "rya",
  リュ: "ryu",
  リョ: "ryo",
  ティ: "ti",
  ディ: "di",
  トゥ: "tu",
  ドゥ: "du",
  ファ: "fa",
  フィ: "fi",
  フェ: "fe",
  フォ: "fo",
  ウィ: "wi",
  ウェ: "we",
  ウォ: "wo",
  ヴァ: "va",
  ヴィ: "vi",
  ヴ: "vu",
  ヴェ: "ve",
  ヴォ: "vo",
  ツァ: "tsa",
  ツィ: "tsi",
  ツェ: "tse",
  ツォ: "tso",
};

const KATAKANA_MONOGRAPHS: Readonly<Record<string, string>> = {
  ア: "a",
  イ: "i",
  ウ: "u",
  エ: "e",
  オ: "o",
  カ: "ka",
  キ: "ki",
  ク: "ku",
  ケ: "ke",
  コ: "ko",
  ガ: "ga",
  ギ: "gi",
  グ: "gu",
  ゲ: "ge",
  ゴ: "go",
  サ: "sa",
  シ: "shi",
  ス: "su",
  セ: "se",
  ソ: "so",
  ザ: "za",
  ジ: "ji",
  ズ: "zu",
  ゼ: "ze",
  ゾ: "zo",
  タ: "ta",
  チ: "chi",
  ツ: "tsu",
  テ: "te",
  ト: "to",
  ダ: "da",
  ヂ: "ji",
  ヅ: "zu",
  デ: "de",
  ド: "do",
  ナ: "na",
  ニ: "ni",
  ヌ: "nu",
  ネ: "ne",
  ノ: "no",
  ハ: "ha",
  ヒ: "hi",
  フ: "fu",
  ヘ: "he",
  ホ: "ho",
  バ: "ba",
  ビ: "bi",
  ブ: "bu",
  ベ: "be",
  ボ: "bo",
  パ: "pa",
  ピ: "pi",
  プ: "pu",
  ペ: "pe",
  ポ: "po",
  マ: "ma",
  ミ: "mi",
  ム: "mu",
  メ: "me",
  モ: "mo",
  ヤ: "ya",
  ユ: "yu",
  ヨ: "yo",
  ラ: "ra",
  リ: "ri",
  ル: "ru",
  レ: "re",
  ロ: "ro",
  ワ: "wa",
  ヰ: "wi",
  ヱ: "we",
  ヲ: "o",
  ン: "n",
  ァ: "a",
  ィ: "i",
  ゥ: "u",
  ェ: "e",
  ォ: "o",
  ャ: "ya",
  ュ: "yu",
  ョ: "yo",
  ヮ: "wa",
  ヴ: "vu",
};

const SMALL_KANA = new Set(["ャ", "ュ", "ョ", "ァ", "ィ", "ゥ", "ェ", "ォ", "ヮ"]);
const SILENT_KANA_MARKS = new Set(["っ", "ッ", "ー", "ゝ", "ゞ", "ヽ", "ヾ"]);

const toKatakana = (text: string): string => {
  let out = "";
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    out += code >= 0x3041 && code <= 0x3096 ? String.fromCodePoint(code + 0x60) : ch;
  }
  return out;
};

export const romanizeKana = (text: string): string => {
  const kata = toKatakana(text);
  let out = "";
  for (let i = 0; i < kata.length; i += 1) {
    const ch = kata[i]!;
    if (ch === "ッ") {
      const nextPair = kata.slice(i + 1, i + 3);
      const nextRomaji = KATAKANA_DIGRAPHS[nextPair] ?? KATAKANA_MONOGRAPHS[kata[i + 1] ?? ""];
      if (nextRomaji && /^[bcdfghjklmnpqrstvwxyz]/u.test(nextRomaji)) {
        out += nextRomaji[0];
      }
      continue;
    }
    if (ch === "ー") {
      const last = out[out.length - 1];
      if (last && "aeiou".includes(last)) out += last;
      continue;
    }
    const pair = kata.slice(i, i + 2);
    const digraph = KATAKANA_DIGRAPHS[pair];
    if (digraph !== undefined) {
      out += digraph;
      i += 1;
      continue;
    }
    const mono = KATAKANA_MONOGRAPHS[ch];
    if (mono !== undefined) {
      out += mono;
      continue;
    }
    out += ch;
  }
  return out;
};

const splitMoras = (kana: string): string[] => {
  const moras: string[] = [];
  for (const ch of kana) {
    if (moras.length > 0 && SMALL_KANA.has(ch)) {
      moras[moras.length - 1] += ch;
    } else {
      moras.push(ch);
    }
  }
  return moras;
};

const spreadMoras = (assigned: string[], start: number, end: number, kana: string): void => {
  const moras = splitMoras(kana);
  const count = end - start;
  for (let i = 0; i < count; i += 1) {
    const lo = Math.floor((i * moras.length) / count);
    const hi = Math.floor(((i + 1) * moras.length) / count);
    assigned[start + i] = moras.slice(lo, hi).join("");
  }
};

const SIMPLIFIED_TO_SHINJITAI: Readonly<Record<string, string>> = Object.fromEntries(
  "电電,话話,鸣鳴,别別,误誤,爱愛,夺奪,说説,听聴,梦夢,风風,云雲,时時,间間,门門,开開,关関,见見,长長,东東,车車,马馬,鸟鳥,鱼魚,龙龍,乐楽,气気,发発,头頭,脸顔,泪涙,伤傷,遗遺,记記,忆憶,离離,难難,谁誰,问問,语語,谢謝,欢歓,运運,动動,过過,还還,这這,为為,从従,众衆,边辺,远遠,连連,选選,达達,违違,经経,结結,给給,绝絶,统統,续続,维維,综綜,绿緑,线線,红紅,约約,纸紙,细細,终終,组組,织織,绘絵,网網,罗羅,罚罰,罢罷,义義,习習,飞飛,饭飯,饮飲,饰飾,饱飽,馆館,惊驚,验験,齐斉,齿歯,龄齢,无無,书書,决決,净浄,准準,减減,几幾,击撃,创創,则則,刚剛,剑剣,剧劇,务務,劳労,势勢,华華,单単,卖売,卫衛,历歴,压圧,变変,叹嘆,响響,唤喚,图図,圆円,圣聖,场場,坏壊,坚堅,报報,执執,处処,备備,复複,奋奮,奖奨,妇婦,实実,审審,导導,专専,寻尋,对対,尘塵,层層,岁歳,岛島,带帯,广広,庆慶,应応,张張,归帰,录録,彻徹,怀懐,态態,总総,恶悪,恼悩,悬懸,惯慣,愿願,戏戯,战戦,拥擁,择択,换換,损損,摇揺,晓暁,暂暫,极極,构構,树樹,样様,桥橋,检検,步歩,毁毀,每毎,毕畢,汉漢,沟溝,测測,济済,浑渾,浓濃,涂塗,涩渋,满満,滨浜,滩灘,灭滅,灵霊,灾災,灿燦,炼錬,烂爛,热熱,烧焼,烦煩,牵牽,犹猶,猎猟,现現,环環,畅暢,疗療,疯瘋,盐塩,监監,盖蓋,盘盤,确確,碎砕,种種,积積,稳穏,穷窮,竞競,笔筆,筑築,简簡,签簽,类類,粮糧,紧緊,纠糾,级級,纪紀,纯純,纲綱,纳納,纵縦,纷紛,纹紋,纺紡,纽紐,练練,绅紳,绊絆,绑縛,绕繞,络絡,丝糸,继継,绩績,绪緒,绮綺,绵綿,缓緩,编編,缘縁,缠纏,缩縮,缝縫,缴繳,职職,联連,聪聡,肃粛,胜勝,胶膠,脏臓,脑脳,腊臘,腻膩,腾騰,临臨,举挙,兴興,舍舎,舰艦,艺芸,节節,苍蒼,苏蘇,荣栄,药薬,获獲,莹蛍,营営,萧蕭,萨薩,叶葉,蓝藍,藏蔵,虽雖,蚀蝕,补補,制製,袭襲,观観,规規,视視,览覧,觉覚,计計,订訂,认認,讨討,让譲,训訓,议議,讯訊,讲講,讳諱,许許,论論,讼訟,讽諷,设設,访訪,证証,评評,诅詛,识識,诉訴,诊診,词詞,译訳,试試,诗詩,诚誠,诞誕,询詢,该該,详詳,请請,诸諸,诺諾,读読,课課,调調,谅諒,谈談,谊誼,谋謀,谓謂,谎嘘,谜謎,谣謡,谦謙,谨謹,谱譜,丰豊,贝貝,贞貞,负負,贡貢,财財,责責,贤賢,败敗,货貨,质質,贪貪,贫貧,购購,贮貯,贯貫,贱賤,贴貼,贵貴,贷貸,贸貿,费費,贺賀,贼賊,资資,赏賞,赐賜,赔賠,赖頼,赛賽,赞賛,赠贈,趋趨,跃躍,踪跡,轨軌,轩軒,转転,轮輪,软軟,轰轟,轻軽,载載,较較,辅輔,辆両,辈輩,辉輝,输輸,辽遼,迁遷,迈邁,进進,迟遅,适適,逊遜,递逓,逻邏,邮郵,邻隣,郁鬱,郑鄭,乡郷,醉酔,采採,释釈,针針,钉釘,钓釣,钟鐘,钢鋼,钥鍵,钦欽,钩鉤,钮鈕,钱銭,钻鑽,铁鉄,铃鈴,铅鉛,铜銅,铭銘,银銀,铸鋳,铺舗,链鎖,销消,锁鎖,锅鍋,锋鋒,错錯,锡錫,锦錦,键鍵,镇鎮,镜鏡,闪閃,闭閉,闯闖,闰閏,闲閑,闷悶,闹鬧,闻聞,阁閣,阅閲,阔闊,队隊,阳陽,阴陰,阵陣,阶階,际際,陆陸,陈陳,险険,隐隠,雏雛,杂雑,鸡鶏,雾霧,霸覇,韵韻,页頁,顶頂,顷頃,项項,顺順,须須,顽頑,顾顧,顿頓,颁頒,颂頌,预予,领領,颇頗,颈頸,频頻,颗顆,题題,额額,颜顔,颠顛,飘漂,饥飢,饲飼,饶饒,饺餃,饼餅,饿餓,驱駆,驳駁,驻駐,驼駝,驾駕,驿駅,骂罵,骄驕,骆駱,骇駭,骏駿,骑騎,骗騙,骚騒,骤驟,斗闘,鲁魯,鲜鮮,鲸鯨,鸭鴨,鸿鴻,鹅鵝,鹊鵲,鹏鵬,鹤鶴,鹰鷹,黑黒,默黙,龟亀"
    .split(",")
    .map((pair) => [pair[0]!, pair[1]!] as const),
);

const normalizeShinjitai = (text: string): string => {
  let out = "";
  for (const ch of text) {
    out += SIMPLIFIED_TO_SHINJITAI[ch] ?? ch;
  }
  return out;
};

const MECAB_EOS_MARKER = "\u001e";
let cachedMecabBin: string | null | undefined;

const resolveMecabBin = (): string | null => {
  // oxlint-disable-next-line grace/no-global-process-runtime -- Optional GRACE_MECAB_PATH override for desktop/server Japanese Kanji readings.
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

const parseMecabReadingsForLine = (
  normalizedText: string,
  mecabBlock: string,
): ReadonlyArray<string | undefined> => {
  const readings: Array<string | undefined> = Array.from(
    { length: normalizedText.length },
    () => undefined,
  );
  let cursor = 0;

  for (const row of mecabBlock.split("\n")) {
    if (row.length === 0) continue;
    const parts = row.split("\t");
    const surface = parts[0] ?? "";
    const kanaRaw = parts[1] ?? "";
    const pronRaw = parts[2] ?? "";
    const pos = parts[3] ?? "";
    if (surface.length === 0) continue;

    const position = normalizedText.indexOf(surface, cursor);
    if (position < 0) continue;
    cursor = position + surface.length;

    if (pos === "助詞" && surface === "は") {
      readings[position] = "ワ";
      continue;
    }
    if (pos === "助詞" && surface === "へ") {
      readings[position] = "エ";
      continue;
    }
    if (pos === "助詞" && surface === "を") {
      readings[position] = "オ";
      continue;
    }
    if ((surface === "は" || surface === "へ") && (pronRaw === "ワ" || pronRaw === "エ")) {
      readings[position] = pronRaw;
      continue;
    }

    if (
      !kanaRaw ||
      kanaRaw === "*" ||
      ![...surface].some((c) => KANA_RE.test(c) || HAN_RE.test(c))
    ) {
      continue;
    }

    const kana = toKatakana(kanaRaw).replaceAll("ッ", "").replaceAll("ー", "");
    const surf = toKatakana(surface).replaceAll("ッ", "\0").replaceAll("ー", "\0");

    const runs: Array<{ kind: "han" | "kana" | "other"; start: number; end: number }> = [];
    for (let i = 0; i < surf.length; i += 1) {
      const ch = surf[i]!;
      const kind = HAN_RE.test(ch) ? "han" : KANA_RE.test(ch) ? "kana" : "other";
      const prev = runs[runs.length - 1];
      if (prev && prev.kind === kind) {
        prev.end = i + 1;
      } else {
        runs.push({ kind, start: i, end: i + 1 });
      }
    }

    let readingCursor = 0;
    const assigned = Array.from({ length: surf.length }, () => "");
    let pending: { start: number; end: number } | undefined;

    for (const run of runs) {
      if (run.kind === "han") {
        pending = { start: run.start, end: run.end };
      } else if (run.kind === "kana") {
        const piece = surf.slice(run.start, run.end);
        let found = kana.indexOf(piece, readingCursor);
        if (found < 0) found = readingCursor;
        if (pending) {
          spreadMoras(assigned, pending.start, pending.end, kana.slice(readingCursor, found));
          pending = undefined;
        }
        for (let offset = run.start; offset < run.end; offset += 1) {
          assigned[offset] = surf[offset]!;
        }
        readingCursor = found + piece.length;
      }
    }
    if (pending) {
      spreadMoras(assigned, pending.start, pending.end, kana.slice(readingCursor));
    }

    // Small kana joins the preceding mora (cho, not chi-yo).
    for (let offset = 1; offset < assigned.length; offset += 1) {
      const cur = assigned[offset]!;
      const prev = assigned[offset - 1]!;
      if (cur.length > 0 && SMALL_KANA.has(cur[0]!) && prev.length > 0) {
        assigned[offset - 1] = prev + cur;
        assigned[offset] = "";
      }
    }

    for (let offset = 0; offset < assigned.length; offset += 1) {
      if (position + offset < readings.length) {
        readings[position + offset] = assigned[offset];
      }
    }
  }

  return readings;
};

const batchJapaneseReadings = (
  lines: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string | undefined>> => {
  if (lines.length === 0) return [];
  const mecabBin = resolveMecabBin();
  if (mecabBin === null) {
    return lines.map((line) => Array.from({ length: line.length }, () => undefined));
  }

  const normalized = lines.map((line) => normalizeShinjitai(line.replace(/[\r\n]+/gu, " ")));
  const res = NodeChildProcess.spawnSync(
    mecabBin,
    [
      "--node-format=%m\t%f[7]\t%f[8]\t%f[0]\n",
      "--unk-format=%m\t\t\tUNK\n",
      `--eos-format=${MECAB_EOS_MARKER}\n`,
    ],
    {
      input: `${normalized.join("\n")}\n`,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
    return lines.map((line) => Array.from({ length: line.length }, () => undefined));
  }

  const blocks = res.stdout.split(`${MECAB_EOS_MARKER}\n`);
  return normalized.map((normLine, idx) => parseMecabReadingsForLine(normLine, blocks[idx] ?? ""));
};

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
const pinyinCache = new Map<string, string>();

export const romanizeHanziChar = (ch: string): string => {
  const cached = pinyinCache.get(ch);
  if (cached !== undefined) return cached;
  const code = ch.charCodeAt(0);
  if (!((code >= 0x3400 && code <= 0x4dbf) || (code >= 0x4e00 && code <= 0x9fff))) {
    return "";
  }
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
  if (pinyinCache.size >= 32_768) pinyinCache.clear();
  pinyinCache.set(ch, ans);
  return ans;
};

export interface PrepareAlignmentOptions {
  readonly documentScript?: LyricScript;
  readonly splitLatinSyllables?: boolean;
  readonly japaneseCharReadings?: ReadonlyArray<string | undefined>;
  readonly romanizedTokens?: ReadonlyArray<{
    readonly display: string;
    readonly romanized: string;
  }>;
}

const buildLineUnits = (
  trimmed: string,
  script: LyricScript,
  options?: PrepareAlignmentOptions,
): ReadonlyArray<PreparedAlignmentWord> => {
  const words: PreparedAlignmentWord[] = [];
  const jaReadings = options?.japaneseCharReadings;
  const koReadings = HANGUL_SYLLABLE_RE.test(trimmed)
    ? buildHangulCharReadings(trimmed)
    : undefined;
  const splitSyllables = options?.splitLatinSyllables ?? false;

  let index = 0;
  while (index < trimmed.length) {
    const ch = trimmed[index]!;
    if (/\s/u.test(ch)) {
      index += 1;
      continue;
    }

    if (CJK_RE.test(ch)) {
      let rawRomaji = "";
      if (SILENT_KANA_MARKS.has(ch)) {
        rawRomaji = "";
      } else if (HANGUL_RE.test(ch)) {
        rawRomaji = koReadings?.[index] ?? "";
      } else if (jaReadings?.[index] !== undefined) {
        const kana = jaReadings[index]!;
        rawRomaji = kana.length > 0 ? romanizeKana(kana) : "";
      } else if (KANA_RE.test(ch)) {
        // Combine small trailing kana with its base mora if unannotated.
        const nextCh = trimmed[index + 1];
        if (nextCh && SMALL_KANA.has(toKatakana(nextCh))) {
          rawRomaji = romanizeKana(ch + nextCh);
        } else if (
          SMALL_KANA.has(toKatakana(ch)) &&
          index > 0 &&
          KANA_RE.test(trimmed[index - 1]!)
        ) {
          rawRomaji = "";
        } else {
          rawRomaji = romanizeKana(ch);
        }
      } else if (HAN_RE.test(ch)) {
        if (script === "ja") {
          // If MeCab missed a Kanji (e.g. mecab not installed), fall back to Pinyin only if non-ja;
          // in Japanese without a reading, leave empty so it inherits neighboring kana timing rather than bogus Mandarin.
          rawRomaji = "";
        } else {
          rawRomaji = romanizeHanziChar(ch);
        }
      }
      const clean = latinAcousticToken(rawRomaji);
      words.push({
        display: ch,
        romanized: clean,
        tokenCount: clean.length > 0 ? 1 : 0,
        offset: index,
        end: index + 1,
        isCjk: true,
        isWordStart: true,
      });
      index += 1;
      continue;
    }

    let end = index;
    while (end < trimmed.length && !/\s/u.test(trimmed[end]!) && !CJK_RE.test(trimmed[end]!)) {
      end += 1;
    }

    if (splitSyllables) {
      const spans = splitUnitIntoSyllables(trimmed, index, end);
      for (const span of spans) {
        const clean = latinAcousticToken(span.text);
        words.push({
          display: span.text,
          romanized: clean,
          tokenCount: clean.length > 0 ? 1 : 0,
          offset: span.offset,
          end: span.end,
          isCjk: false,
          isWordStart: span.isWordStart,
        });
      }
    } else {
      const raw = trimmed.slice(index, end);
      const clean = latinAcousticToken(raw);
      words.push({
        display: raw,
        romanized: clean,
        tokenCount: clean.length > 0 ? 1 : 0,
        offset: index,
        end,
        isCjk: false,
        isWordStart: true,
      });
    }
    index = end;
  }

  return words;
};

export const prepareAlignmentLine = (
  text: string,
  options?: PrepareAlignmentOptions,
): PreparedAlignmentLine => {
  const trimmed = text.trim();
  const script = options?.documentScript ?? detectLyricScript(trimmed);
  const language = mmsLanguageCode(script);

  if (trimmed.length === 0) {
    return { script, language, romanizedText: "", words: [], alignable: false };
  }

  if (options?.romanizedTokens !== undefined) {
    const words: PreparedAlignmentWord[] = [];
    let cursor = 0;
    for (const item of options.romanizedTokens) {
      const clean = romanizeLatinToken(item.romanized);
      const parts = clean.length > 0 ? clean.split(" ").filter(Boolean) : [];
      const found = trimmed.indexOf(item.display, cursor);
      const offset = found >= 0 ? found : cursor;
      const end = Math.min(trimmed.length, offset + item.display.length);
      cursor = end;
      words.push({
        display: item.display,
        romanized: parts.join(" "),
        tokenCount: parts.length,
        offset,
        end,
        isCjk: CJK_RE.test(item.display),
        isWordStart: true,
      });
    }
    const romanizedText = words
      .map((w) => w.romanized)
      .filter((w) => w.length > 0)
      .join(" ");
    return {
      script,
      language,
      romanizedText,
      words,
      alignable: romanizedText.length > 0,
    };
  }

  const jaReadings =
    options?.japaneseCharReadings ??
    (script === "ja" && HAN_RE.test(trimmed) ? batchJapaneseReadings([trimmed])[0] : undefined);

  const words = buildLineUnits(trimmed, script, {
    ...options,
    ...(jaReadings !== undefined ? { japaneseCharReadings: jaReadings } : {}),
  });

  const romanizedText = words
    .map((w) => w.romanized)
    .filter((w) => w.length > 0)
    .join(" ");

  return {
    script,
    language,
    romanizedText,
    words,
    alignable: romanizedText.length > 0,
  };
};

/**
 * Prepares all lines of a song in one shot, batching Japanese MeCab Kanji analysis
 * into a single subprocess invocation across the entire track.
 */
export const prepareAlignmentDocument = (
  lines: ReadonlyArray<{ readonly text: string }>,
  options?: { readonly splitLatinSyllables?: boolean },
): {
  readonly script: LyricScript;
  readonly language: string;
  readonly lines: ReadonlyArray<PreparedAlignmentLine>;
} => {
  const script = detectDocumentScript(lines);
  const language = mmsLanguageCode(script);
  const trimmedTexts = lines.map((line) => line.text.trim());
  const needsMecab = script === "ja" && trimmedTexts.some((t) => HAN_RE.test(t));
  const jaBatch = needsMecab ? batchJapaneseReadings(trimmedTexts) : undefined;

  const preparedLines = trimmedTexts.map((text, index) =>
    prepareAlignmentLine(text, {
      documentScript: script,
      ...(options?.splitLatinSyllables !== undefined
        ? { splitLatinSyllables: options.splitLatinSyllables }
        : {}),
      ...(jaBatch?.[index] !== undefined ? { japaneseCharReadings: jaBatch[index] } : {}),
    }),
  );

  return { script, language, lines: preparedLines };
};

export const mapAlignedWordsToLine = (
  line: SyncedLyricLine,
  prepared: PreparedAlignmentLine,
  aligned: ReadonlyArray<RawAlignedWord>,
  windowStartMs: number,
): AlignedLyricLine => {
  if (!prepared.alignable || aligned.length === 0) {
    return { startMs: line.startMs, endMs: line.endMs, text: line.text, words: [], fallback: true };
  }

  const rawTimed: Array<{
    readonly unit: PreparedAlignmentWord;
    startMs: number | undefined;
    endMs: number | undefined;
    confidence: number | undefined;
  }> = [];

  let cursor = 0;
  for (const unit of prepared.words) {
    if (unit.tokenCount === 0) {
      rawTimed.push({ unit, startMs: undefined, endMs: undefined, confidence: undefined });
      continue;
    }
    const slice = aligned.slice(cursor, cursor + unit.tokenCount);
    cursor += unit.tokenCount;
    if (slice.length === 0) {
      rawTimed.push({ unit, startMs: undefined, endMs: undefined, confidence: undefined });
      continue;
    }
    const first = slice[0]!;
    const last = slice[slice.length - 1]!;
    const confidences = slice
      .map((entry) => entry.confidence)
      .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
    const confidence =
      confidences.length > 0
        ? confidences.reduce((sum, value) => sum + value, 0) / confidences.length
        : undefined;
    rawTimed.push({
      unit,
      startMs: Math.round(windowStartMs + first.startSeconds * 1000),
      endMs: Math.round(windowStartMs + last.endSeconds * 1000),
      confidence,
    });
  }

  // Backfill silent/punctuation units from upcoming onset, then previous onset (matching alignment.py:_fill).
  let upcoming: number | undefined;
  for (let i = rawTimed.length - 1; i >= 0; i -= 1) {
    if (rawTimed[i]!.startMs === undefined) {
      rawTimed[i]!.startMs = upcoming;
      rawTimed[i]!.endMs = upcoming;
    } else {
      upcoming = rawTimed[i]!.startMs;
    }
  }
  let previous: number | undefined;
  for (const item of rawTimed) {
    if (item.startMs === undefined) {
      item.startMs = previous;
      item.endMs = previous;
    } else {
      previous = item.startMs;
    }
  }

  const words: AlignedLyricWord[] = [];
  let running = 0;
  for (const item of rawTimed) {
    if (item.startMs === undefined) continue;
    const startMs = Math.max(running, item.startMs);
    const endMs = Math.max(startMs, item.endMs ?? startMs);
    running = startMs;
    words.push({
      text: item.unit.display,
      startMs,
      endMs,
      offset: item.unit.offset,
      endOffset: item.unit.end,
      ...(item.confidence !== undefined ? { confidence: item.confidence } : {}),
    });
  }

  if (words.length === 0) {
    return { startMs: line.startMs, endMs: line.endMs, text: line.text, words: [], fallback: true };
  }

  return {
    startMs: words[0]!.startMs,
    endMs: Math.max(line.endMs, words[words.length - 1]!.endMs),
    text: line.text,
    words,
    fallback: false,
  };
};

export const formatLrcTimestamp = formatLrcTimestampMs;

export const parseLineSyncedLrc = (
  source: string,
  fallbackDurationMs?: number,
): ReadonlyArray<SyncedLyricLine> =>
  parseLyrics(source, "lrc", fallbackDurationMs).map(({ startMs, endMs, text }) => ({
    startMs,
    endMs,
    text,
  }));

export const formatEnhancedLrc = (lines: ReadonlyArray<AlignedLyricLine>): string => {
  const out: string[] = [];
  for (const line of lines) {
    const lineStamp = formatLrcTimestampMs(line.startMs, "[]");
    if (line.fallback || line.words.length === 0) {
      out.push(`${lineStamp}${line.text}`);
      continue;
    }
    const hasOffsets = line.words.every(
      (w) => typeof w.offset === "number" && typeof w.endOffset === "number",
    );
    if (hasOffsets) {
      const trimmed = line.text.trim();
      const pieces: string[] = [];
      const firstOffset = line.words[0]!.offset!;
      if (firstOffset > 0) pieces.push(trimmed.slice(0, firstOffset));
      for (let i = 0; i < line.words.length; i += 1) {
        const w = line.words[i]!;
        const stop = i + 1 < line.words.length ? line.words[i + 1]!.offset! : trimmed.length;
        pieces.push(`${formatLrcTimestampMs(w.startMs, "<>")}${trimmed.slice(w.offset!, stop)}`);
      }
      if (line.cueEndMs !== undefined) {
        pieces.push(formatLrcTimestampMs(line.cueEndMs, "<>"));
      }
      out.push(`${lineStamp}${pieces.join("")}`);
    } else {
      const body = line.words
        .map((word) => `${formatLrcTimestampMs(word.startMs, "<>")}${word.text}`)
        .join(" ");
      out.push(`${lineStamp}${body}`);
    }
  }
  return out.join("\n");
};
