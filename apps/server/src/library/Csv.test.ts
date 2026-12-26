import { describe, expect, it } from "../testing/effectTest.ts";
import { csvRows } from "./Csv.ts";

function referenceCsvRows(content: string, invalid: () => Error, maxRows = Infinity) {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const source = content.replace(/^\uFEFF/u, "");
  for (let i = 0; i <= source.length; i++) {
    const c = source[i];
    if (quoted) {
      if (c === '"' && source[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"' && !field) quoted = true;
    else if (c === "," || c === "\r" || c === "\n" || c === undefined) {
      row.push(field.trim());
      field = "";
      if (c !== ",") {
        if (row.some(Boolean)) {
          rows.push(row);
          if (rows.length > maxRows) throw invalid();
        }
        row = [];
      }
    } else field += c;
  }
  if (quoted) throw invalid();
  return rows;
}

const invalid = () => new Error("invalid csv");

const edgeCases = [
  "",
  ",",
  ",,",
  "\n",
  "\r\n",
  "\r",
  "a",
  "a,",
  ",a",
  "a,b\nc,d",
  "a,b\r\nc,d\r\n",
  "\uFEFFa,b\nc,d",
  " a , b \n c , d ",
  '" a "," b "',
  '"a,b","c""d"',
  '"a\nb","c\r\nd"',
  '"",""',
  '""',
  '""""',
  '"""x"""',
  '""x"y"',
  '"a"b"c',
  'a"b,c',
  ' "a",b',
  '"a""b""c",d',
  'a,"b,c",d',
  "a,,b\n,,\n,,c",
  "\u00a0a\u00a0,\u00a0b\u00a0",
  "a\u000bb,c\u000c",
  "\uFEFF",
  "a,b\n\n\nc,d\n",
];

describe("Csv", () => {
  it("matches the reference parser on edge cases", () => {
    for (const input of edgeCases) {
      expect(csvRows(input, invalid)).toEqual(referenceCsvRows(input, invalid));
    }
  });

  it("throws invalid on unclosed quotes and row limits like the reference parser", () => {
    const malformed = ['"broken', 'a,"broken', '"a""b', 'a,b\n"c,d'];
    for (const input of malformed) {
      expect(() => referenceCsvRows(input, invalid)).toThrow("invalid csv");
      expect(() => csvRows(input, invalid)).toThrow("invalid csv");
    }
    const rows = "a,b\nc,d\ne,f\n";
    expect(csvRows(rows, invalid, 3)).toEqual(referenceCsvRows(rows, invalid, 3));
    expect(() => csvRows(rows, invalid, 2)).toThrow("invalid csv");
    expect(() => referenceCsvRows(rows, invalid, 2)).toThrow("invalid csv");
    expect(csvRows("a,b\n\n\n", invalid, 1)).toEqual([["a", "b"]]);
  });

  it("matches the reference parser byte-for-byte on 50k Shazam rows", () => {
    const lines = ['"artist","title","status","date","longitude","latitude"'];
    for (let i = 0; i < 49_999; i += 1) {
      const artist = i % 7 === 0 ? `Artist, ${i % 97}` : `Artist ${i % 211}`;
      const title = i % 11 === 0 ? `Title ""quoted"" ${i}` : `Title ${i}`;
      const latitude = i % 5 === 0 ? "" : `${(i % 180) - 90}`;
      lines.push(`"${artist}","${title}","MATCH","2025-01-02T00:15:00Z","10.123456","${latitude}"`);
    }
    const content = lines.join("\r\n");
    const parsed = csvRows(content, invalid, 50_000);
    const reference = referenceCsvRows(content, invalid, 50_000);
    expect(parsed.length).toBe(50_000);
    expect(parsed).toEqual(reference);
  });

  it("matches the reference parser byte-for-byte on Unix LF inputs with BOM, empty lines, and no trailing newline", () => {
    const lines = [
      '"artist","title","status","date","longitude","latitude"',
      "",
      '"Artist, One","Title ""Two""","MATCH","2025-01-02T00:15:00Z","10.123456",""',
      'plain,field with spaces,"quoted, comma",last',
      "",
      '"Last Artist","No Trailing Newline","MATCH","2025-01-02T00:15:00Z","1.0","2.0"',
    ];
    const content = `\uFEFF${lines.join("\n")}`;
    expect(csvRows(content, invalid)).toEqual(referenceCsvRows(content, invalid));
    expect(csvRows(content, invalid)).toEqual([
      ["artist", "title", "status", "date", "longitude", "latitude"],
      ["Artist, One", 'Title "Two"', "MATCH", "2025-01-02T00:15:00Z", "10.123456", ""],
      ["plain", "field with spaces", "quoted, comma", "last"],
      ["Last Artist", "No Trailing Newline", "MATCH", "2025-01-02T00:15:00Z", "1.0", "2.0"],
    ]);

    const largeLines = ['"artist","title","status"'];
    for (let i = 0; i < 19_999; i += 1) {
      largeLines.push(`"Artist ${i % 100}","Title, ${i}","OK"`);
    }
    const largeLf = largeLines.join("\n");
    const parsed = csvRows(largeLf, invalid, 20_000);
    expect(parsed.length).toBe(20_000);
    expect(parsed[0]).toEqual(["artist", "title", "status"]);
    expect(parsed[19_999]).toEqual(["Artist 98", "Title, 19998", "OK"]);
  });
});
