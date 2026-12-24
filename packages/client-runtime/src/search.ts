const STROKE_FOLD_MAP: Readonly<Record<string, string>> = {
  đ: "d",
  ł: "l",
  ø: "o",
  ı: "i",
  ß: "ss",
};

const NON_ASCII_OR_QUOTE_RE = /[^\x20-\x7e]/u;
const MULTI_SPACE_RE = /\s{2,}/u;

export const foldSearchText = (input: string): string => {
  if (!NON_ASCII_OR_QUOTE_RE.test(input)) {
    const trimmed = input.trim();
    if (trimmed.length === 0) return "";
    const lower = trimmed.toLowerCase();
    return MULTI_SPACE_RE.test(lower) ? lower.replace(/\s+/gu, " ") : lower;
  }
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[đłøıß]/gu, (char) => STROKE_FOLD_MAP[char] ?? char)
    .replace(/[\u2018\u2019\u02bc\u2032]/gu, "'")
    .replace(/[\u201c\u201d]/gu, '"')
    .replace(/\s+/gu, " ")
    .trim();
};

export const buildFtsPrefixQuery = (query: string): string => {
  const folded = foldSearchText(query);
  if (folded.length === 0) return "";
  const tokens = folded
    .split(/\s+/u)
    .map((token) => token.replaceAll('"', "").trim())
    .filter((token) => token.length > 0 && /[\p{L}\p{N}]/u.test(token));
  if (tokens.length === 0) return "";
  return tokens.map((token) => `"${token}"*`).join(" AND ");
};
