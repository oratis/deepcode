/** @type {import('@oratis/deepcode/plugin').Plugin} */
export default {
  tools: {
    async csv_summary({ file, separator = ',' }, { read }) {
      if (typeof separator !== 'string' || separator.length !== 1)
        throw new Error('"separator" has to be one character');
      const [header, ...rows] = parse(await read(file), separator);
      if (!header) return `${file} is empty.`;
      const columns = header.map((name, index) => {
        const values = rows.map((row) => row[index] ?? '').filter((value) => value !== '');
        const numbers = values.map(Number);
        const range =
          values.length > 0 && numbers.every(Number.isFinite)
            ? `, ${numbers.reduce((a, b) => Math.min(a, b))} to ${numbers.reduce((a, b) => Math.max(a, b))}`
            : '';
        return `- ${name}: ${values.length} filled in, ${new Set(values).size} different${range}`;
      });
      return [`${file} has ${rows.length} rows and ${header.length} columns.`, ...columns].join(
        '\n',
      );
    },
  },
};

/** Rows of values. A value in quotes can have separators, new lines and "" in it. */
function parse(text, separator) {
  const rows = [];
  let row = [];
  let value = '';
  let quoted = false;
  const endOfRow = () => {
    row.push(value);
    if (row.length > 1 || value !== '') rows.push(row);
    row = [];
    value = '';
  };
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (quoted) {
      if (character !== '"') value += character;
      else if (text[i + 1] === '"') value += text[i++];
      else quoted = false;
    } else if (character === '"' && value === '') quoted = true;
    else if (character === separator) {
      row.push(value);
      value = '';
    } else if (character === '\n') endOfRow();
    else if (character !== '\r') value += character;
  }
  endOfRow();
  return rows;
}
