export function csvRows(content: string, invalid: () => Error, maxRows = Infinity) {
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
