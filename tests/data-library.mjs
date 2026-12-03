import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFbsInventory } from '../src/data-library/validate-fbs-inventory.js';
import { inventory, unusualBarcode } from './data-library-fixture.mjs';

const encode = value => new TextEncoder().encode(JSON.stringify(value));
const validate = raw => validateFbsInventory(encode(raw));
const has = (result, code) => assert.ok(result.validation.diagnostics.some(issue => issue.code === code), code);

test('completed 1.2 export with a sparse empty cell, no exported_at and the special mix response', () => {
  const report = validate(inventory());
  assert.equal(report.validation_status, 'ACCEPTED');
  assert.equal(report.started_at, '2026-01-02T08:03:00.000Z');
  assert.equal(report.finished_at, '2026-01-02T08:19:00.000Z');
  assert.deepEqual(report.validation.stats, { boxes: 5, details: 4, items: 5, stored: 2, picked: 3, replenishment: 2 });
  assert.deepEqual(report.validation.diagnostics, []);
});

test('incomplete export with current errors and an unresolved last resume', () => {
  const raw = inventory();
  raw.status = 'interrupted';
  delete raw.finished_at;
  raw.errors.push({ message: 'synthetic failure' });
  raw.resume_runs.push({ missing_details: 1, missing_known_hints: 0 });
  const result = validate(raw);
  assert.equal(result.validation_status, 'PARTIAL');
  assert.equal(result.finished_at, null);
  has(result, 'EXPORT_INCOMPLETE');
  has(result, 'EXPORT_ERRORS');
  has(result, 'RESUME_GAPS');
});

test('malformed JSON, invalid UTF-8, unknown version or mode go to quarantine', () => {
  has(validateFbsInventory(new TextEncoder().encode('{"version":')), 'INVALID_JSON');
  has(validateFbsInventory(new Uint8Array([0xff])), 'INVALID_JSON');
  for (const [changes, code] of [
    [{ version: '2.0' }, 'UNSUPPORTED_VERSION'],
    [{ mode: 'UNKNOWN' }, 'UNKNOWN_MODE'],
    [{ status: 'UNKNOWN' }, 'UNKNOWN_EXPORT_STATUS'],
    [{ finished_at: '2026-02-30T00:00:00Z' }, 'INVALID_FINISHED_AT'],
    [{ details: null, selected_count: -1 }, 'INVALID_FIELD'],
  ]) {
    const result = validate({ ...inventory(), ...changes });
    assert.equal(result.validation_status, 'QUARANTINE');
    has(result, code);
  }
});

test('duplicate QR in either collection and item ID in one company are critical', () => {
  const raw = inventory();
  raw.boxes.push(structuredClone(raw.boxes[0]));
  raw.details.push(structuredClone(raw.details[0]));
  const result = validate(raw);
  assert.equal(result.validation_status, 'QUARANTINE');
  ['DUPLICATE_BOX_QR', 'DUPLICATE_DETAIL_QR', 'DUPLICATE_ITEM_ID'].forEach(code => has(result, code));
});

test('the same item ID is permitted in different companies', () => {
  const raw = inventory();
  raw.details[3].location.company_id = 2;
  raw.details[3].items[0].id = raw.details[0].items[0].id;
  assert.equal(validate(raw).validation_status, 'ACCEPTED');
});

test('remaining, item totals, QR, and location ID and zone reconcile with the source', () => {
  const raw = inventory();
  const detail = raw.details[0];
  detail.remaining = 0;
  detail.total_added = 3;
  detail.total_picked = 2;
  detail.location.id = 99;
  detail.location.zone = 'warehouse2';
  detail.location.qr_code = 'TEST:OTHER';
  const result = validate(raw);
  assert.equal(result.validation_status, 'QUARANTINE');
  [
    'BOX_REMAINING_MISMATCH', 'STORED_COUNT_MISMATCH', 'BOX_ADDED_MISMATCH', 'ITEM_COUNT_MISMATCH',
    'PICKED_COUNT_MISMATCH', 'LOCATION_MISMATCH', 'LOCATION_QR_MISMATCH',
  ].forEach(code => has(result, code));
  detail.qr_code = 'TEST:UNKNOWN';
  has(validate(raw), 'DETAIL_BOX_UNKNOWN');
});

test('missing coverage is partial, even if the exporter says completed', () => {
  const raw = inventory();
  raw.details.shift();
  raw.replenishment.shift();
  const result = validate(raw);
  assert.equal(result.validation_status, 'PARTIAL');
  ['SELECTED_COUNT_GAP', 'REQUIRED_DETAIL_MISSING', 'REPLENISHMENT_MISSING'].forEach(code => has(result, code));
});

test('past errors and gaps in superseded runs remain historical', () => {
  const raw = inventory();
  raw.previous_errors.push({ message: 'synthetic retry' });
  raw.resume_runs.unshift({ missing_details: 2, missing_known_hints: 1 });
  const result = validate(raw);
  assert.equal(result.validation_status, 'ACCEPTED');
  has(result, 'PREVIOUS_ERRORS');
});

test('literal unusual barcodes are allowed and never rewritten', () => {
  const raw = inventory();
  raw.details[0].items[1].barcode = '';
  const bytes = encode(raw);
  const before = bytes.slice();
  assert.equal(validateFbsInventory(bytes).validation_status, 'ACCEPTED');
  assert.deepEqual(bytes, before);
  assert.equal(JSON.parse(new TextDecoder().decode(bytes)).details[0].items[0].barcode, unusualBarcode);
  raw.details[0].items[0].barcode = 42;
  has(validate(raw), 'INVALID_FIELD');
});

test('quantity fields use nonnegative safe integers', () => {
  for (const quantity of [-1, 1.25, 2 ** 53, '1']) {
    const raw = inventory();
    raw.replenishment[0].data.reserves[0].qty = quantity;
    const result = validate(raw);
    assert.equal(result.validation_status, 'QUARANTINE');
    has(result, 'INVALID_FIELD');
  }
});

test('completed empty export is partial until an empty warehouse can be confirmed', () => {
  const raw = { ...inventory(), boxes: [], details: [], replenishment: [], selected_count: 0 };
  const result = validate(raw);
  assert.equal(result.validation_status, 'PARTIAL');
  has(result, 'EMPTY_EXPORT_UNCONFIRMED');
});

test('stored with a removal date and picked without one are critical', () => {
  const raw = inventory();
  const [stored, picked] = raw.details[0].items;
  stored.removed_at = picked.removed_at;
  picked.removed_at = null;
  const result = validate(raw);
  assert.equal(result.validation_status, 'QUARANTINE');
  assert.equal(result.validation.diagnostics.find(issue => issue.code === 'ITEM_REMOVAL_STATUS_CONFLICT').count, 2);
});

test('calendar errors and proven reverse ordering in item dates are critical', () => {
  const raw = inventory();
  const picked = raw.details[0].items[1];
  picked.added_at = '2026-01-01T10:00:00+02:00';
  picked.removed_at = '2026-01-01T09:00:00+03:00';
  has(validate(raw), 'ITEM_DATES_REVERSED');
  picked.removed_at = '2026-01-01T07:59:59.99999Z';
  has(validate(raw), 'ITEM_DATES_REVERSED');
  picked.removed_at = '2026-01-01T08:00:00Z';
  assert.equal(validate(raw).validation_status, 'ACCEPTED');
  picked.added_at = '2026-01-01 10:00:00';
  picked.removed_at = '2026-01-01 09:59:59';
  has(validate(raw), 'ITEM_DATES_REVERSED');
  picked.removed_at = '2026-02-30 12:00:00';
  has(validate(raw), 'INVALID_ITEM_DATE');
});

test('unconfirmed date formats and mixed timezone bases produce warnings', () => {
  const raw = inventory();
  const picked = raw.details[0].items[1];
  picked.removed_at = '2026-01-01T01:00:00Z';
  let result = validate(raw);
  assert.equal(result.validation_status, 'ACCEPTED');
  has(result, 'ITEM_DATE_OFFSET_UNKNOWN');
  picked.removed_at = '01/02/2026 10:00';
  result = validate(raw);
  assert.equal(result.validation_status, 'ACCEPTED');
  has(result, 'UNKNOWN_ITEM_DATE_FORMAT');
});

test('replenishment requires an existing reserve QR and a corresponding detail', () => {
  const raw = inventory();
  const reserve = raw.replenishment[0].data.reserves[0];
  reserve.qr_code = 'TEST:UNKNOWN';
  let result = validate(raw);
  assert.equal(result.validation_status, 'QUARANTINE');
  has(result, 'UNKNOWN_RESERVE_QR');
  reserve.qr_code = raw.boxes[0].qr_code;
  result = validate(raw);
  assert.equal(result.validation_status, 'QUARANTINE');
  has(result, 'RESERVE_ZONE_MISMATCH');
  reserve.qr_code = raw.boxes[4].qr_code;
  raw.details.pop();
  result = validate(raw);
  assert.equal(result.validation_status, 'PARTIAL');
  has(result, 'RESERVE_DETAIL_MISSING');
});
