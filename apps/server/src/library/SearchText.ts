const STROKE_FOLD_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  ł: "l",
  ø: "o",
  ı: "i",
  ß: "ss",
};

export const foldSearchText = (input: string): string =>
  input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[đłøıß]/gu, (char) => STROKE_FOLD_MAP[char] ?? char)
    .replace(/[\u2018\u2019\u02bc\u2032]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();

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
