const STROKE_FOLD_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  ł: "l",
  ø: "o",
  ı: "i",
  ß: "ss",
};

const foldSearchTextSlow = (input: string): string =>
  input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[đłøıß]/gu, (char) => STROKE_FOLD_MAP[char] ?? char)
    .replace(/[\u2018\u2019\u02bc\u2032]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();

export const foldSearchText = (input: string): string => {
  let output = "";
  let pendingSpace = false;
  let started = false;
  for (let index = 0; index < input.length; index += 1) {
    const raw = input.charCodeAt(index);
    if (raw >= 128) return foldSearchTextSlow(input);
    const code = raw >= 65 && raw <= 90 ? raw + 32 : raw;
    if (code === 32 || (code >= 9 && code <= 13)) {
      if (started) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      output += " ";
      pendingSpace = false;
    }
    output += String.fromCharCode(code);
    started = true;
  }
  return output;
};

export const buildFtsPrefixQuery = (query: string): string => {
  const folded = foldSearchText(query);
  if (folded.length === 0) return "";
  const tokens = folded
    .split(/\s+/u)
    .map((token) => token.replaceAll('"', ""))
    .filter((token) => /[\p{L}\p{N}]/u.test(token));
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token}"*`).join(" AND ");
};

export const stripSongPunctuation = (folded: string): string =>
  folded.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

export const normalizeSongText = (text: string) => stripSongPunctuation(foldSearchText(text));
