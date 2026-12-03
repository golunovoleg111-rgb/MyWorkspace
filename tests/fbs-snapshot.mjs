import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeFbsSnapshot } from '../src/fbs-snapshot/snapshot.js';
import { orderFbsReports, selectFbsReport } from '../src/fbs-snapshot/report-selection.js';
import { inventory } from './data-library-fixture.mjs';

const encode = value => new TextEncoder().encode(JSON.stringify(value));
const entry = { report_id: 'test', source_type: 'FBS_INVENTORY', sha256: 'synthetic-hash' };

test('normalizes three zones, keeps mix separate, and aggregates each stock balance once', () => {
  const raw = inventory();
  raw.replenishment[0].data.reserves[0].qty = 100;
  const { snapshot, metrics } = analyzeFbsSnapshot(entry, encode(raw));
  assert.deepEqual(snapshot.zones.map(zone => [zone.id, zone.cell_count, zone.remaining]), [
    ['office', 3, 1], ['warehouse2', 1, 0], ['reserve', 1, 1],
  ]);
  assert.equal(snapshot.source_hash, entry.sha256);
  assert.equal(snapshot.report_id, entry.report_id);
  assert.equal(snapshot.source_type, 'FBS_INVENTORY');
  assert.equal(snapshot.validation_status, 'ACCEPTED');
  assert.equal(snapshot.normalized_schema_version, 1);
  assert.deepEqual(snapshot.cells.map(cell => [cell.state, cell.is_mix]), [
    ['FILLED', false], ['EMPTY_WITH_HISTORY', false], ['EMPTY_NO_RECORDED_HISTORY', false],
    ['EMPTY_WITH_HISTORY', true], ['FILLED', false],
  ]);
  const sparse = snapshot.cells[2];
  assert.equal(sparse.has_detail, false);
  assert.equal(sparse.remaining, 0);
  assert.equal(sparse.total_picked, null);
  assert.equal(sparse.stored_count, null);
  assert.equal(sparse.picked_count, null);
  assert.deepEqual(metrics, {
    cells: 5, working_cells: 4, reserve_cells: 1, filled_cells: 2, empty_with_history: 2,
    no_recorded_history: 1, office_remaining: 1, warehouse2_remaining: 0,
    working_remaining: 1, reserve_remaining: 1, total_remaining: 2,
    item_records: 5, stored: 2, picked: 3, filled_working_cells: 1, working_fill_percent: 25,
  });
});

test('a valid reserve-only snapshot has no working denominator and unknown absent zone balances', () => {
  const raw = inventory();
  raw.boxes = raw.boxes.slice(-1);
  raw.details = raw.details.slice(-1);
  raw.replenishment = [];
  raw.selected_count = 1;
  const { snapshot, metrics } = analyzeFbsSnapshot(entry, encode(raw));
  assert.equal(metrics.working_cells, 0);
  assert.equal(metrics.working_fill_percent, null);
  assert.equal(metrics.working_remaining, null);
  assert.equal(metrics.total_remaining, null);
  assert.equal(metrics.reserve_remaining, 1);
  assert.ok(snapshot.warnings.some(issue => issue.code === 'ZONE_NOT_REPRESENTED'));
});

test('revalidation blocks partial and quarantine despite a stored ACCEPTED badge', () => {
  const legacy = { ...entry, validation_status: 'ACCEPTED' };
  const empty = { ...inventory(), boxes: [], details: [], replenishment: [], selected_count: 0 };
  const partial = analyzeFbsSnapshot(legacy, encode(empty));
  const quarantine = analyzeFbsSnapshot(legacy, new Uint8Array([0xff]));
  assert.equal(partial.report.validation_status, 'PARTIAL');
  assert.equal(quarantine.report.validation_status, 'QUARANTINE');
  for (const result of [partial, quarantine]) {
    assert.equal(result.snapshot, null);
    assert.equal(result.metrics, null);
  }
  assert.equal(legacy.validation_status, 'ACCEPTED');
});

test('normalization leaves the original bytes intact and carries technical diagnostics', () => {
  const raw = inventory();
  raw.previous_errors = [{ message: 'synthetic' }];
  const bytes = new TextEncoder().encode('\uFEFF' + JSON.stringify(raw, null, 2) + '\r\n');
  const copy = bytes.slice();
  const { snapshot } = analyzeFbsSnapshot(entry, bytes);
  assert.deepEqual(bytes, copy);
  assert.equal(snapshot.warnings[0].code, 'PREVIOUS_ERRORS');
});

test('default selection follows finished_at and skips a newer stale acceptance; explicit history remains selectable', async () => {
  function report(report_id, finished_at, imported_at) {
    return { ...entry, report_id, finished_at, imported_at, validation_status: 'ACCEPTED' };
  }
  const recent = report('recent', '2026-04-04T11:00:00+03:00', '2026-04-01T11:00:00Z');
  const older = report('older', '2026-04-04T09:00:00+02:00', '2026-04-06T11:00:00Z');
  const stale = report('stale', '2026-04-05T07:00:00Z', '2026-04-06T10:00:00Z');
  const foreign = { ...recent, report_id: 'foreign', source_type: 'OTHER' };
  const raw = new Map([
    [recent.report_id, { ...inventory(), finished_at: recent.finished_at }],
    [older.report_id, { ...inventory(), finished_at: older.finished_at }],
    [stale.report_id, { ...inventory(), finished_at: stale.finished_at, boxes: [], details: [], replenishment: [], selected_count: 0 }],
  ]);
  const readOrder = [];
  const read = async value => {
    readOrder.push(value.report_id);
    return new Blob([encode(raw.get(value.report_id))]);
  };
  const ordered = orderFbsReports([older, recent, stale, foreign]);
  assert.deepEqual(ordered.map(value => value.report_id), ['stale', 'recent', 'older']);
  const selected = await selectFbsReport(ordered, read);
  assert.deepEqual(readOrder, ['stale', 'recent']);
  assert.equal(selected.snapshot.report_id, recent.report_id);
  assert.equal((await selectFbsReport(ordered, read, older.report_id)).snapshot.report_id, older.report_id);
  assert.equal((await selectFbsReport(ordered, read, stale.report_id)).report.validation_status, 'PARTIAL');
  assert.equal(await selectFbsReport([], read), null);
  assert.equal((await selectFbsReport([stale], read)).metrics, null);
});
