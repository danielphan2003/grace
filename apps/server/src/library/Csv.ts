const trimField = (value: string): string => {
  if (value.length === 0) return value;
  const first = value.charCodeAt(0);
  const last = value.charCodeAt(value.length - 1);
  if (first > 0x20 && first < 0x7f && last > 0x20 && last < 0x7f) return value;
  return value.trim();
};

const findDelimiter = (source: string, from: number): number => {
  let best = source.length;
  const comma = source.indexOf(",", from);
  if (comma !== -1 && comma < best) best = comma;
  const cr = source.indexOf("\r", from);
  if (cr !== -1 && cr < best) best = cr;
  const lf = source.indexOf("\n", from);
  if (lf !== -1 && lf < best) best = lf;
  return best;
};

export function csvRows(content: string, invalid: () => Error, maxRows = Infinity) {
  const rows: string[][] = [];
  const source = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const length = source.length;
  let row: string[] = [];
  let rowHasContent = false;
  let index = 0;

  while (true) {
    let field: string;
    if (index < length && source.charCodeAt(index) === 34) {
      field = "";
      let position = index;
      do {
        let segmentStart = position + 1;
        while (true) {
          const quote = source.indexOf('"', segmentStart);
          if (quote === -1) throw invalid();
          if (source.charCodeAt(quote + 1) === 34) {
            field += source.slice(segmentStart, quote) + '"';
            segmentStart = quote + 2;
          } else {
            field += source.slice(segmentStart, quote);
            position = quote + 1;
            break;
          }
        }
      } while (field.length === 0 && position < length && source.charCodeAt(position) === 34);
      const delimiter = findDelimiter(source, position);
      if (delimiter > position) {
        field += source.slice(position, delimiter);
      }
      index = delimiter;
    } else {
      const delimiter = findDelimiter(source, index);
      field = source.slice(index, delimiter);
      index = delimiter;
    }

    const trimmed = trimField(field);
    if (index >= length) {
      row.push(trimmed);
      if (trimmed.length > 0) rowHasContent = true;
      if (rowHasContent) {
        rows.push(row);
        if (rows.length > maxRows) throw invalid();
      }
      break;
    }

    row.push(trimmed);
    if (trimmed.length > 0) rowHasContent = true;
    const code = source.charCodeAt(index);
    if (code === 44) {
      index += 1;
    } else {
      if (rowHasContent) {
        rows.push(row);
        if (rows.length > maxRows) throw invalid();
      }
      row = [];
      rowHasContent = false;
      index += 1;
    }
  }
  return rows;
}
