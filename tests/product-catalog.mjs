import assert from 'node:assert/strict';
import test from 'node:test';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import {
  inspectProductCatalog, matchCatalog, candidatesByBarcode, candidatesByChrtId,
  candidatesByNmSize, candidatesBySellerSize,
} from '../src/product-catalog/catalog.js';
import { createReportRegistry } from '../src/data-library/report-registry.js';
import { headings, product, workbook } from './product-catalog-fixture.mjs';

const inspect = (rows, extraSheets = []) => inspectProductCatalog(workbook([{ name: 'Пробный', rows }, ...extraSheets]));
const status = result => result.report.validation_status;
const has = (result, code) => assert.ok(result.report.validation.diagnostics.some(issue => issue.code === code), code);
const value = (type, value) => ({ type, value });

test('exact headings, shared/inline/str values, coordinates and lexical precision', () => {
  const productRow = product();
  productRow[2] = value('n', '9.99999999999999E+14');
  productRow[4] = value('str', ' 001234567890123456789 ');
  const raw = workbook([{ name: 'Пробный', rows: [headings, productRow] }]);
  const before = raw.slice();
  const result = inspectProductCatalog(raw, { report_id: 'report-test', sha256: 'hash-test' });
  assert.equal(status(result), 'ACCEPTED');
  assert.equal(result.catalog.report_id, 'report-test');
  assert.equal(result.catalog.sha256, 'hash-test');
  assert.equal(result.catalog.schema_version, 1);
  const [row] = result.catalog.rows;
  assert.equal(row.brand, 'Синтетический бренд');
  assert.equal(row.subject, 'Тестовое изделие');
  assert.equal(row.seller_article, 'TEST-1');
  assert.equal(row.chrt_id, '999999999999999');
  assert.equal(row.nm_id, '001234567890123456789');
  assert.equal(row.barcode, '0000000000001');
  assert.equal(row.size_raw, '42 / рост 164');
  assert.equal(row.composition, 'Тестовый состав');
  assert.equal(row.volume_l, 1.5);
  assert.equal(row.coordinates.barcode, 'G2');
  assert.equal(row.cell_types.subject, 's');
  assert.deepEqual(raw, before);
  for (const field of ['started_at', 'finished_at', 'as_of']) assert.equal(result.report[field], null);
});

test('column order is driven by headers and optional columns may be absent', () => {
  const order = [6, 3, 5, 0, 4, 1, 2];
  const row = product();
  const result = inspect([order.map(i => headings[i]), order.map(i => row[i])]);
  assert.equal(status(result), 'ACCEPTED');
  assert.equal(result.catalog.rows[0].coordinates.barcode, 'A2');
  assert.equal(result.catalog.rows[0].volume_l, null);
  assert.equal(result.catalog.rows[0].composition, null);
});

test('multiple matching sheets, missing headers, repeated headers and foreign files are quarantined', () => {
  const multiple = inspect([headings, product()], [{ name: 'Второй', rows: [headings, product()] }]);
  const missing = inspect([headings.slice(0, 6), product()]);
  const repeated = inspect([[...headings, headings[6]], product()]);
  const foreign = inspectProductCatalog(new TextEncoder().encode('{"version":"1.2"}'));
  for (const [result, code] of [
    [multiple, 'MULTIPLE_CATALOG_SHEETS'], [missing, 'MISSING_HEADERS'],
    [repeated, 'DUPLICATE_HEADER'], [foreign, 'INVALID_XLSX'],
  ]) {
    assert.equal(status(result), 'QUARANTINE');
    has(result, code);
  }
  assert.equal(status(inspect([headings, product()], [{ name: 'Примечание', rows: [['Тест']] }])), 'ACCEPTED');
});

test('empty catalogs and service rows stay partial; empty separators do not stop reading', () => {
  const empty = inspect([headings, null, []]);
  assert.equal(status(empty), 'PARTIAL');
  has(empty, 'EMPTY_CATALOG');
  const sparse = inspect([headings, product(), null, product(2)]);
  assert.equal(status(sparse), 'ACCEPTED');
  assert.deepEqual(sparse.catalog.rows.map(row => row.row), [2, 4]);
  const total = inspect([headings, product(), null, ['Итого']]);
  assert.equal(status(total), 'PARTIAL');
  assert.equal(total.report.validation.stats.incomplete_rows, 1);
  assert.equal(total.report.validation.stats.unique_chrt_ids, 1);
  assert.equal(total.catalog, null);
});

test('nonexact numeric IDs and nonstandard barcodes are rejected without correction', () => {
  for (const id of ['9999999999999999', '3.2', '-1', '123.00000000000001', '1e22']) {
    const row = product();
    row[2] = value('n', id);
    const result = inspect([headings, row]);
    assert.equal(status(result), 'PARTIAL');
    has(result, 'INVALID_REQUIRED_FIELD');
  }
  const short = product();
  short[6] = value('n', '123456789012');
  const result = inspect([headings, short]);
  assert.equal(status(result), 'PARTIAL');
  has(result, 'INVALID_BARCODE');
  assert.equal(matchCatalog(result.catalog, { barcode: '0123456789012' }).status, 'UNTRUSTED_CATALOG');
  const exact = product();
  exact[6] = value('n', '1234567890123');
  assert.equal(inspect([headings, exact]).catalog.rows[0].barcode, '1234567890123');
});

test('formulas in keys are critical; optional invalid metadata is unknown with a warning', () => {
  const row = product();
  row[6] = { ...row[6], formula: 'A2' };
  const formula = inspect([headings, row]);
  assert.equal(status(formula), 'QUARANTINE');
  has(formula, 'KEY_FORMULA');
  row[6] = product()[6];
  row[7] = value('n', '-0.3');
  row[8] = { ...row[8], formula: 'B2' };
  const accepted = inspect([headings, row]);
  assert.equal(status(accepted), 'ACCEPTED');
  has(accepted, 'INVALID_OPTIONAL_FIELD');
  assert.equal(accepted.catalog.rows[0].volume_l, null);
  assert.equal(accepted.catalog.rows[0].composition, null);
});

test('several barcodes for one SKU and repeated assignments preserve all unique relations', () => {
  const first = product();
  const second = product();
  second[6] = product(2)[6];
  const result = inspect([headings, first, second, first]);
  assert.equal(status(result), 'ACCEPTED');
  has(result, 'DUPLICATE_ASSIGNMENT');
  assert.equal(result.report.validation.stats.unique_chrt_ids, 1);
  assert.equal(result.report.validation.stats.unique_barcodes, 2);
  const catalog = result.catalog;
  const [sku] = candidatesByChrtId(catalog, '98001');
  assert.deepEqual(sku.barcodes, ['0000000000001', '0000000000002']);
  assert.deepEqual(candidatesByBarcode(catalog, '0000000000002'), [sku]);
  assert.equal(matchCatalog(catalog, { chrt_id: '98001' }).status, 'SKU_MATCHED_BARCODE_AMBIGUOUS');
  assert.deepEqual(matchCatalog(catalog, { chrt_id: '98001', barcode: ' 0000000000002 ' }), {
    status: 'UNIQUE', candidates: [sku], barcode: '0000000000002',
  });
});

test('barcode conflicts and conflicting chrt_id attributes quarantine even with a partially invalid row', () => {
  const differentSku = product(2);
  differentSku[6] = product()[6];
  differentSku[0] = null;
  const barcodeConflict = inspect([headings, product(), differentSku]);
  has(barcodeConflict, 'BARCODE_CONFLICT');
  assert.equal(status(barcodeConflict), 'QUARANTINE');
  const differentSize = product();
  differentSize[5] = value('str', '42 / рост 170');
  differentSize[6] = product(2)[6];
  const skuConflict = inspect([headings, product(), differentSize]);
  has(skuConflict, 'SKU_ATTRIBUTE_CONFLICT');
  assert.equal(status(skuConflict), 'QUARANTINE');
});

test('fallbacks are ambiguous without a corroborating key; incompatible keys return CONFLICT', () => {
  const first = product();
  const sameFallback = product(2);
  sameFallback[3] = first[3];
  sameFallback[4] = first[4];
  const differentHeight = product(3);
  differentHeight[3] = first[3];
  differentHeight[4] = first[4];
  differentHeight[5] = value('str', '42 / рост 170');
  const { catalog, report } = inspect([headings, first, sameFallback, differentHeight]);
  assert.equal(report.validation_status, 'ACCEPTED');
  assert.equal(candidatesByNmSize(catalog, '99001', '42 / рост 164').length, 2);
  assert.equal(candidatesBySellerSize(catalog, 'TEST-1', '42 / рост 164').length, 2);
  assert.equal(matchCatalog(catalog, { nm_id: '99001', size_raw: '42 / рост 164' }).status, 'AMBIGUOUS');
  assert.equal(matchCatalog(catalog, { nm_id: '99001', size_raw: '42 / рост 170' }).barcode, '0000000000003');
  assert.equal(matchCatalog(catalog, { nm_id: '99001', size_raw: '42 / рост 164', chrt_id: '98002' }).barcode, '0000000000002');
  assert.equal(matchCatalog(catalog, { chrt_id: '98002', barcode: '0000000000001' }).status, 'CONFLICT');
  assert.equal(matchCatalog(catalog, { chrt_id: '98001', size_raw: '42 / рост 170' }).status, 'CONFLICT');
  assert.equal(matchCatalog(catalog, { seller_article: 'test-1', size_raw: '42 / рост 170' }).status, 'NOT_FOUND');
  assert.equal(matchCatalog(catalog, { barcode: '0000000009999' }).status, 'NOT_FOUND');
});

test('compound keys keep separators in the article and size distinct', () => {
  const first = product();
  const second = product(2);
  first[3] = value('str', 'a|b');
  first[5] = value('str', 'c');
  second[3] = value('str', 'a');
  second[5] = value('str', 'b|c');
  const { catalog } = inspect([headings, first, second]);
  assert.equal(matchCatalog(catalog, { seller_article: 'a|b', size_raw: 'c' }).barcode, '0000000000001');
  assert.equal(matchCatalog(catalog, { seller_article: 'a', size_raw: 'b|c' }).barcode, '0000000000002');
});

test('compressed bounds and prohibited XML declarations produce explicit diagnostics', () => {
  const parts = unzipSync(workbook());
  const sheet = 'xl/worksheets/sheet1.xml';
  parts[sheet] = strToU8('<!DOCTYPE worksheet SYSTEM "https://example.invalid/x">' + strFromU8(parts[sheet]));
  const declaration = inspectProductCatalog(zipSync(parts));
  has(declaration, 'INVALID_XLSX');
  assert.match(declaration.report.validation.diagnostics[0].message, /XML/);
  const limited = inspectProductCatalog(new Uint8Array(16 * 1024 * 1024 + 1));
  assert.match(limited.report.validation.diagnostics[0].message, /16 МиБ/);
  const truncated = inspectProductCatalog(workbook().slice(0, -17));
  has(truncated, 'INVALID_XLSX');
});

test('2000 synthetic rows and separate registry dispatch preserve the same bytes across source types', async () => {
  const rows = [headings, ...Array.from({ length: 2000 }, (_, index) => product(index + 1))];
  const bytes = workbook([{ name: 'Синтетика', rows }]);
  const result = inspectProductCatalog(bytes);
  assert.equal(status(result), 'ACCEPTED');
  assert.equal(result.report.validation.stats.rows, 2000);
  assert.equal(result.report.validation.stats.unique_chrt_ids, 2000);

  const storage = {
    reports: new Map(),
    originals: new Map(),
    async save(report, blob) {
      const key = JSON.stringify([report.source_type, report.sha256]);
      if (this.reports.has(key)) return { report: this.reports.get(key), duplicate: true };
      this.reports.set(key, report);
      this.originals.set(report.original_ref, blob);
      return { report, duplicate: false };
    },
    async readOriginal(id) { return this.originals.get(id); },
    async listReports() { return [...this.reports.values()]; },
  };
  const registry = createReportRegistry(storage);
  const file = new File([bytes], 'catalog.xlsx');
  const first = await registry.importFile(file, 'PRODUCT_CATALOG');
  const copy = await registry.importFile(file, 'PRODUCT_CATALOG');
  const fbs = await registry.importFile(file);
  assert.equal(first.report.validation_status, 'ACCEPTED');
  assert.equal(copy.duplicate, true);
  assert.equal(copy.report.report_id, first.report.report_id);
  assert.equal(fbs.report.source_type, 'FBS_INVENTORY');
  assert.equal(fbs.report.validation_status, 'QUARANTINE');
  assert.equal(fbs.report.sha256, first.report.sha256);
  assert.equal((await registry.list()).length, 2);
  assert.deepEqual(new Uint8Array(await (await registry.getOriginal(first.report)).arrayBuffer()), bytes);
});
