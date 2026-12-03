import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { workbook } from './product-catalog-fixture.mjs';

export const scannerHeaders = ['Баркод', 'Количество'];
export const wbHeaders = [...scannerHeaders, 'Предмет', 'Бренд', 'Наименование', 'Размер', 'Артикул продавца'];
export const cell = (type, value, formula) => ({ type, value: String(value), formula });

export function scannerRow(index = 1, qty = 3) {
  return [cell('n', 8800000000000 + index), cell('n', qty)];
}

export function wbRow(index = 1, qty = 4) {
  return [cell('inlineStr', String(index).padStart(13, '0')), cell('n', qty),
    'Синтетический предмет', 'Учебный бренд', 'Образец', '42 / рост 164', `STOCK-TEST-${index}`];
}

export function stockWorkbook(rows, options = {}) {
  const bytes = workbook([{ name: 'Учебный лист', rows }, ...(options.sheets ?? [])]);
  if (!options.dimension && !options.merge) return bytes;
  const entries = unzipSync(bytes);
  const name = 'xl/worksheets/sheet1.xml';
  const xml = strFromU8(entries[name])
    .replace('<sheetData>', options.dimension ? `<dimension ref="${options.dimension}"/><sheetData>` : '<sheetData>')
    .replace('</worksheet>', options.merge ? '<mergeCells count="1"><mergeCell ref="A2:B2"/></mergeCells></worksheet>' : '</worksheet>');
  entries[name] = strToU8(xml);
  return zipSync(entries);
}
