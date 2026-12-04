import { dataCenterRanges, fields } from '../src/unified/data-center.js';

export const BARCODE = '0000000000001';
export const SECOND = '0000000000002';
export const ACCOUNT = '1';
export const TARGET = 'STORAGE:1:TARGET';
export const RESERVE = 'STORAGE:1:RESERVE';

export function centerFixture(asOf = '2026-03-01T10:00:00Z', resource = 'synthetic1234', options = {}) {
  const values = {
    assortment: [
      [ACCOUNT, 'TEST-A', BARCODE, 'TEST-1', '00', 'TRUE', 'FALSE', 'TRUE', 'FALSE'],
      [ACCOUNT, 'TEST-A', SECOND, 'TEST-1', '01', 'FALSE', 'FALSE', 'FALSE', 'TRUE'],
    ],
    boxes: [
      [ACCOUNT, 'BOX-TARGET', 'Офис A1', 'office', 'MONO', BARCODE, '0', null, null],
      [ACCOUNT, 'BOX-RESERVE', 'Резерв B2', 'reserve', 'MONO', BARCODE, '5', 'Учебная отметка', 'синий', 'PALLET-1', 'TEST-CODE-1'],
      [ACCOUNT, 'BOX-MIX', 'Резерв B3', 'reserve', 'MIX', BARCODE, '2', null, null, 'PALLET-1', 'TEST-CODE-2'],
      [ACCOUNT, 'BOX-MIX', 'Резерв B3', 'reserve', 'MIX', SECOND, '3', null, null, 'PALLET-1', 'TEST-CODE-2'],
    ],
    assignments: [
      [ACCOUNT, TARGET, 'BOX-TARGET', BARCODE, '4', 'TRUE'],
      [ACCOUNT, RESERVE, 'BOX-RESERVE', BARCODE, '10', 'TRUE'],
    ],
    history: [[ACCOUNT, asOf, 'synthetic-count', '0']],
    ...options,
  };
  values.coverage ??= Object.entries(values).map(([name, rows]) => [name, ACCOUNT, asOf, String(rows.length), 'TRUE']);
  return {
    spreadsheetId: resource,
    valueRanges: dataCenterRanges.map(([name, range]) => ({
      range,
      majorDimension: 'ROWS',
      values: [fields[name], ...values[name]],
    })),
  };
}
