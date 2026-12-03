import { createResultsWorkbook } from '../stock-calculator-xlsx.js';
import { readXlsxWorkbook } from '../product-catalog/xlsx.js';
import { text, integerLexeme, present } from '../product-catalog/xlsx-values.js';
import { sha256 } from './run-storage.js';

function outputSheet(bytes) {
  const sheets = readXlsxWorkbook(bytes);
  const [sheet] = sheets;
  if (sheets.length !== 1 || sheet.name !== 'Остатки' || !sheet.visible || sheet.merged
    || text(sheet.rows.get(1)?.get('A')) !== 'Баркод' || text(sheet.rows.get(1)?.get('B')) !== 'Количество'
    || [...sheet.rows.values()].some(row => [...row].some(([col, cell]) => !['A', 'B'].includes(col) && present(cell)))) {
    throw new Error('Ожидается шаблон Остатки с колонками Баркод и Количество.');
  }
  return sheet;
}

export async function inspectOutputTemplate(bytes) {
  outputSheet(bytes);
  return sha256(bytes);
}

export function buildApprovedOutput(calculation) {
  if (!calculation.ready || !calculation.rows.length) throw new Error('Файл WB заблокирован.');
  const seen = new Set();
  const valid = calculation.rows.map(row => {
    if (!/^\d{13}$/.test(row.barcode) || seen.has(row.barcode)
      || typeof row.signed !== 'bigint' || row.signed < 0n || row.signed > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('Невозможно безопасно представить строку в XLSX.');
    }
    seen.add(row.barcode);
    return { barcode: row.barcode, quantity: Number(row.signed) };
  });
  const bytes = createResultsWorkbook(valid);
  const sheet = outputSheet(bytes);
  if (sheet.rows.size !== valid.length + 1 || valid.some(({ barcode, quantity }, index) => {
    const row = sheet.rows.get(index + 2);
    return text(row?.get('A')) !== barcode || row?.get('B')?.formula || row?.get('B')?.type !== 'n'
      || integerLexeme(row.get('B').value, 16) !== String(quantity);
  })) throw new Error('Контрольное чтение сгенерированного XLSX не совпало.');
  return bytes;
}
