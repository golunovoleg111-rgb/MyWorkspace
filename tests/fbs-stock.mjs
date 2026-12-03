import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createReportRegistry } from '../src/data-library/report-registry.js';
import { FBS_ZONE_STOCK, WB_FBS_STOCK, inspectStockReport } from '../src/fbs-stock/stock-report.js';
import { scannerHeaders, wbHeaders, cell, scannerRow, wbRow, stockWorkbook } from './fbs-stock-fixture.mjs';

const scanner = (rows, entry = { zone: 'office' }) => inspectStockReport(stockWorkbook(rows), FBS_ZONE_STOCK, entry);
const wb = (rows, options) => inspectStockReport(stockWorkbook(rows, options), WB_FBS_STOCK);
const status = result => result.report.validation_status;
const has = (result, code) => assert.ok(result.report.validation.diagnostics.some(issue => issue.code === code), code);

test('Scanner numeric barcodes, reordered headers, zero, separator, scope and provenance', () => {
  const rows = [
    [...scannerHeaders].reverse(), scannerRow(1, 0).reverse(), null,
    [cell('s', ' 12 '), cell('n', '8.800000000002E+12')],
    [cell('inlineStr', '2'), cell('str', '0000000000003')],
  ];
  const result = scanner(rows, { zone: 'warehouse2', sha256: 'synthetic', report_id: 'test-report' });
  assert.equal(status(result), 'ACCEPTED');
  assert.equal(result.report.schema_version, 1);
  assert.equal(result.report.validation.stats.total_qty, 14);
  assert.equal(result.report.validation.stats.zero_rows, 1);
  assert.equal(result.report.zone_assignment, 'user_confirmed');
  assert.equal(result.snapshot.source_hash, 'synthetic');
  assert.equal(result.snapshot.report_id, 'test-report');
  assert.deepEqual(result.snapshot.scope, { zone: 'warehouse2', zone_assignment: 'user_confirmed' });
  assert.deepEqual(result.snapshot.rows.map(row => [row.barcode, row.qty, row.row]), [
    ['8800000000001', 0, 2], ['8800000000002', 12, 4], ['0000000000003', 2, 5],
  ]);
  assert.equal(result.snapshot.rows[1].coordinates.barcode, 'B4');
  assert.equal(result.snapshot.rows[1].cell_types.qty, 's');
  assert.equal(result.snapshot.rows[1].kind, 'ACCOUNTING_WORKING');
});

test('WB reads all actual rows beyond incorrect dimension A1 and marks unknown scope and date', () => {
  const rows = wbHeaders.map((_, i) => i).reverse();
  const reorder = row => rows.map(i => row[i]);
  const result = wb([reorder(wbHeaders), reorder(wbRow(1, 0)), null, reorder(wbRow(2, 7))], { dimension: 'A1' });
  assert.equal(status(result), 'ACCEPTED');
  assert.equal(result.report.validation.stats.total_qty, 7);
  assert.equal(result.report.validation.stats.zero_rows, 1);
  assert.equal(result.report.scope, null);
  assert.equal(result.snapshot.scope, null);
  assert.equal(result.snapshot.kind, 'WB_REPORTED_FBS');
  assert.equal(result.snapshot.rows[0].barcode, '0000000000001');
  assert.equal(result.snapshot.rows[1].reported_qty, 7);
  assert.equal(result.snapshot.rows[1].seller_article, 'STOCK-TEST-2');
  assert.equal(result.snapshot.rows[1].size_raw, '42 / рост 164');
  assert.deepEqual([result.report.started_at, result.report.finished_at, result.report.as_of, result.snapshot.as_of], [null, null, null, null]);
  assert.equal(Object.hasOwn(result.report, 'account_id'), false);
});

test('missing WB descriptions are null with warnings; explicit zero differs from missing qty', () => {
  const row = wbRow(1, 0).slice(0, 2);
  const received = wb([wbHeaders, row]);
  assert.equal(status(received), 'ACCEPTED');
  assert.equal(received.snapshot.rows[0].reported_qty, 0);
  assert.equal(received.snapshot.rows[0].subject, null);
  assert.equal(received.report.validation.warning_count, 5);
  has(received, 'MISSING_WB_METADATA');
  row[1] = null;
  const missing = wb([wbHeaders, row]);
  assert.equal(status(missing), 'PARTIAL');
  assert.equal(missing.report.validation.stats.unknown_qty_rows, 1);
  assert.equal(missing.report.validation.stats.zero_rows, 0);
  assert.equal(missing.report.validation.stats.total_qty, null);
  assert.equal(missing.snapshot, null);
});

test('nonexact barcode or missing key preserves known unidentified quantity', () => {
  const rows = [scannerHeaders,
    [cell('n', '8800000000000.1'), cell('n', 4)],
    [cell('n', '8800000000000123'), cell('n', 7)],
    [cell('n', '123456789012'), cell('n', 5)],
    [null, cell('n', 0)], scannerRow(88, 10),
  ];
  const result = scanner(rows);
  assert.equal(status(result), 'PARTIAL');
  assert.equal(result.snapshot, null);
  assert.equal(result.report.validation.stats.unidentified_qty, 16);
  assert.equal(result.report.validation.stats.unique_barcodes, 1);
  assert.match(result.report.validation.diagnostics.find(issue => issue.code === 'INVALID_BARCODE').samples[0], /A2 · количество 4/);
  assert.equal(result.report.validation.stats.total_qty, null);
});

test('invalid quantities are unknown; key formulas quarantine cached values', () => {
  for (const qty of [null, '—', cell('n', '-1'), cell('n', '1.00000000000000001'),
    cell('e', '#REF!'), cell('n', '9007199254740992'), cell('str', '1.0'), cell('str', '1e2')]) {
    const result = scanner([scannerHeaders, [scannerRow()[0], qty]]);
    assert.equal(status(result), 'PARTIAL');
    assert.equal(result.report.validation.stats.unknown_qty_rows, 1);
    assert.equal(result.report.validation.stats.zero_rows, 0);
    has(result, 'UNKNOWN_QUANTITY');
  }
  for (const keyIndex of [0, 1]) {
    const row = scannerRow();
    row[keyIndex].formula = 'SUM(A1:A1)';
    const result = scanner([scannerHeaders, row]);
    assert.equal(status(result), 'QUARANTINE');
    has(result, 'KEY_FORMULA');
    assert.equal(result.report.validation.stats.total_qty, null);
  }
  const exact = scanner([scannerHeaders, scannerRow(1, '9007199254740991'), scannerRow(2, 1)]);
  assert.equal(status(exact), 'ACCEPTED');
  assert.equal(exact.snapshot.rows[0].qty, Number.MAX_SAFE_INTEGER);
  assert.equal(exact.report.validation.stats.total_qty, '9007199254740992');
});

test('profiles reject missing, duplicate, ambiguous, merged and extra populated columns', () => {
  const checks = [
    [scanner([['Баркод'], scannerRow()]), 'MISSING_HEADERS'],
    [wb([wbHeaders.slice(0, 6), wbRow()]), 'MISSING_HEADERS'],
    [scanner([[...scannerHeaders, 'Баркод'], scannerRow()]), 'DUPLICATE_HEADER'],
    [scanner([wbHeaders, wbRow()]), 'SCHEMA_DRIFT'],
    [wb([scannerHeaders, scannerRow()]), 'MISSING_HEADERS'],
    [wb([[...wbHeaders, 'Дополнительно'], wbRow()]), 'SCHEMA_DRIFT'],
    [scanner([scannerHeaders, [...scannerRow(), 'Лишняя колонка']]), 'SCHEMA_DRIFT'],
    [wb([wbHeaders, wbRow()], { sheets: [{ name: 'Другой', rows: [wbHeaders, wbRow()] }] }), 'MULTIPLE_STOCK_SHEETS'],
    [wb([wbHeaders, wbRow()], { merge: true }), 'MERGED_STOCK_CELLS'],
  ];
  for (const [result, code] of checks) {
    assert.equal(status(result), 'QUARANTINE');
    has(result, code);
  }
  assert.equal(status(scanner([scannerHeaders, [...scannerRow(), null]])), 'ACCEPTED');
});

test('empty data, repeated headings, and totals are diagnosed without creating stock', () => {
  const empty = scanner([scannerHeaders, [], null]);
  assert.equal(status(empty), 'PARTIAL');
  has(empty, 'EMPTY_STOCK_REPORT');
  const service = scanner([scannerHeaders, scannerRow(1, 3), scannerHeaders, ['Итого по складу:', cell('n', 3)]]);
  assert.equal(status(service), 'PARTIAL');
  has(service, 'REPEATED_HEADER');
  has(service, 'SERVICE_ROW');
  assert.equal(service.report.validation.stats.unidentified_qty, 0);
  assert.equal(service.report.validation.stats.unique_barcodes, 1);
  assert.equal(service.report.validation.stats.total_qty, null);
});

test('identical duplicates are partial; quantity conflicts are quarantined with both coordinates', () => {
  const same = wb([wbHeaders, wbRow(1, 0), wbRow(1, 0)]);
  assert.equal(status(same), 'PARTIAL');
  has(same, 'DUPLICATE_BARCODE_CANDIDATE');
  assert.equal(same.report.validation.stats.unique_barcodes, 1);
  assert.equal(same.report.validation.stats.duplicate_rows, 1);
  const other = wbRow(1);
  other[1] = null;
  const conflict = wb([wbHeaders, other, wbRow(1, 0), wbRow(1, 3)]);
  assert.equal(status(conflict), 'QUARANTINE');
  has(conflict, 'STOCK_QUANTITY_CONFLICT');
  assert.match(conflict.report.validation.diagnostics.find(issue => issue.code === 'STOCK_QUANTITY_CONFLICT').samples[0], /A3.*A4/);
  assert.equal(conflict.report.validation.stats.total_qty, null);
  for (const zone of [null, 'reserve', 'Warehouse2', ['office']]) has(scanner([scannerHeaders, scannerRow()], { zone }), 'UNKNOWN_ZONE');
});

test('600 Scanner and 1200 WB observations calculate independent synthetic totals', () => {
  const scannerRows = Array.from({ length: 600 }, (_, i) => scannerRow(i + 1, i % 3));
  const wbRows = Array.from({ length: 1200 }, (_, i) => wbRow(i + 1, i % 4));
  const a = scanner([scannerHeaders, ...scannerRows]);
  const b = wb([wbHeaders, ...wbRows], { dimension: 'A1' });
  assert.equal(a.snapshot.rows.length, 600);
  assert.equal(a.report.validation.stats.total_qty, 600);
  assert.equal(b.snapshot.rows.length, 1200);
  assert.equal(b.report.validation.stats.total_qty, 1800);
  assert.equal(b.report.validation.stats.zero_rows, 300);
});

test('zone attribution compares the returned record; original and new versions remain independent', async () => {
  const reports = new Map();
  const originals = new Map();
  const registry = createReportRegistry({
    async save(report, blob) {
      const key = JSON.stringify([report.source_type, report.sha256]);
      if (reports.has(key)) return { report: reports.get(key), duplicate: true };
      reports.set(key, report);
      originals.set(report.original_ref, blob);
      return { report, duplicate: false };
    },
    async readOriginal(ref) { return originals.get(ref); },
    async listReports() { return [...reports.values()]; },
  });
  const bytes = stockWorkbook([scannerHeaders, scannerRow()]);
  const file = new File([bytes], 'Склад №2.xlsx');
  await assert.rejects(registry.importFile(file, FBS_ZONE_STOCK), /выберите рабочую зону/);
  const first = await registry.importFile(file, FBS_ZONE_STOCK, { zone: 'office' });
  assert.equal(first.report.zone, 'office');
  assert.equal(first.report.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.equal(first.report.validation_status, 'ACCEPTED');
  const repeated = await registry.importFile(file, FBS_ZONE_STOCK, { zone: 'office' });
  assert.equal(repeated.report.report_id, first.report.report_id);
  assert.equal(repeated.duplicate, true);
  await assert.rejects(registry.importFile(file, FBS_ZONE_STOCK, { zone: 'warehouse2' }), /Конфликт назначения зоны/);
  assert.equal((await registry.list()).length, 1);
  assert.equal(originals.size, 1);
  assert.deepEqual(new Uint8Array(await (await registry.getOriginal(first.report)).arrayBuffer()), bytes);
  const next = new File([stockWorkbook([scannerHeaders, scannerRow(1, 5)])], file.name);
  const second = await registry.importFile(next, FBS_ZONE_STOCK, { zone: 'office' });
  assert.notEqual(second.report.report_id, first.report.report_id);
  assert.equal(second.report.validation.stats.total_qty, 5);
  assert.equal(first.report.validation.stats.total_qty, 3);
  assert.equal((await registry.list()).length, 2);
});
