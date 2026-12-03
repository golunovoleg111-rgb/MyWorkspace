import { zipSync, unzipSync, strFromU8, strToU8 } from 'fflate';
import { workbook, product, headings } from './product-catalog-fixture.mjs';
import { cell, scannerHeaders, wbHeaders, wbRow, stockWorkbook } from './fbs-stock-fixture.mjs';
import { FBO_HEADERS, ORDER_HEADERS } from '../src/web-edition/wb-reports.js';
import { inventory } from './data-library-fixture.mjs';

export const TEST_BARCODE = '0000000000001';
export const TEST_WAREHOUSE = 'Учебный склад';
export const PRIVATE_CANARY = 'PII_CANARY_DO_NOT_COPY';

export function orderRow(index = 1) {
  const values = Array(26).fill(null);
  values[0] = cell('n', 71000 + index);
  values[3] = '10:00:00 01.01.2026';
  values[6] = '42 / рост 164';
  values[11] = '99001';
  values[12] = 'TEST-1';
  values[13] = TEST_WAREHOUSE;
  values[16] = 'Новое';
  values[18] = PRIVATE_CANARY;
  values[19] = PRIVATE_CANARY;
  values[20] = '-';
  return values;
}

export function fboRow() {
  return ['Учебный бренд', 'Учебный предмет', 'TEST-1', '99001', '1', TEST_BARCODE,
    '42 / рост 164', ...[3, 2, 20, 1, 2, 0, 3, 0, 2, 1, 0, 5, 6, 0, 0].map(value => cell('n', value))];
}

export function makeFbo(rows = [FBO_HEADERS, fboRow()], merge = 'A1:A1') {
  const parts = unzipSync(stockWorkbook(rows, { dimension: 'A1' }));
  const key = 'xl/worksheets/sheet1.xml';
  const ranges = [merge].flat().map(ref => `<mergeCell ref="${ref}"/>`).join('');
  parts[key] = strToU8(strFromU8(parts[key]).replace('</worksheet>', `<mergeCells>${ranges}</mergeCells></worksheet>`));
  return zipSync(parts);
}

export function inputBooks(base = 1, orderRows = [orderRow()]) {
  const stock = value => [cell('inlineStr', TEST_BARCODE), cell('n', value)];
  const wbStock = wbRow(1, 6);
  wbStock[6] = 'TEST-1';
  const sparse = fboRow();
  sparse[5] = '0000000000222';
  for (let i = 9; i < sparse.length; i++) sparse[i] = null;
  return {
    office: stockWorkbook([scannerHeaders, stock(base)]),
    warehouse2: stockWorkbook([scannerHeaders, stock(0)]),
    wb: stockWorkbook([wbHeaders, wbStock]),
    orders: stockWorkbook([ORDER_HEADERS, ...orderRows], { dimension: 'A1' }),
    fbo: makeFbo([FBO_HEADERS, fboRow(), sparse]),
    catalog: workbook([{ name: 'Учебный каталог', rows: [headings, product()] }]),
  };
}

export function bridgeInventory() {
  const text = JSON.stringify(inventory()).replaceAll('TEST:', 'STORAGE:1:');
  return JSON.parse(text);
}
