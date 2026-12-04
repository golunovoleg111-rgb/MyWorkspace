export const MAX_CSV_BYTES = 100_000_000;

export function mergeMarkingCsv(files) {
  const sources = [...files];
  if (!sources.length) throw new Error('Выберите CSV-файлы.');
  if (sources.reduce((sum, bytes) => sum + bytes.byteLength, 0) > MAX_CSV_BYTES) {
    throw new Error('Общий размер CSV превышает 100 МБ.');
  }

  const rows = [];
  const buckets = new Map();
  let duplicates = 0;
  let length = 0;

  function record(row) {
    let hash = 2166136261;
    for (const byte of row) hash = Math.imul(hash ^ byte, 16777619);
    const matches = buckets.get(hash) ?? [];
    if (matches.some(other => other.length === row.length && row.every((byte, index) => byte === other[index]))) duplicates++;
    else {
      matches.push(row);
      buckets.set(hash, matches);
    }
    rows.push(row);
    length += row.byteLength + 2;
  }

  for (const bytes of sources) {
    if (bytes.includes(0) || (bytes[0] === 255 && bytes[1] === 254) || (bytes[0] === 254 && bytes[1] === 255)) {
      throw new Error('Файл содержит нулевые байты или BOM UTF-16. Нужен однобайтовый CSV или UTF-8.');
    }
    let start = bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191 ? 3 : 0;
    const before = rows.length;
    for (let index = start; index < bytes.length; index++) {
      if (bytes[index] !== 10 && bytes[index] !== 13) continue;
      if (index > start) record(bytes.subarray(start, index));
      if (bytes[index] === 13 && bytes[index + 1] === 10) index++;
      start = index + 1;
    }
    if (start < bytes.length) record(bytes.subarray(start));
    if (rows.length === before) throw new Error('Один из файлов не содержит строк с кодами.');
  }

  const output = new Uint8Array(length);
  let offset = 0;
  for (const row of rows) {
    output.set(row, offset);
    offset += row.length;
    output[offset++] = 13;
    output[offset++] = 10;
  }
  return { bytes: output, rows: rows.length, duplicates };
}
