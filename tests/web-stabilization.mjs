import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { inspectWbWorkbook, WB_FBO_STOCK, WB_FBS_ORDERS, FBO_HEADERS, ORDER_HEADERS } from '../src/web-edition/wb-reports.js';
import { createJob, BridgeError, collectBatch, inspectScanner, inspectPoint, limitedSnapshot, RATE_LIMIT_PAUSE_MS, scannerOrigin } from '../extension/scanner-bridge/engine.js';
import { validateFbsInventory } from '../src/data-library/validate-fbs-inventory.js';
import { makeReconciliation, evening, emptyCellCandidate } from '../src/web-edition/operations.js';
import { compareRunRows, createRunLibraryLifecycle } from '../src/web-edition/run-storage.js';
import { inspectProductCatalog } from '../src/product-catalog/catalog.js';
import { cell, stockWorkbook } from './fbs-stock-fixture.mjs';
import { workbook, headings, product } from './product-catalog-fixture.mjs';
import { makeFbo, fboRow, orderRow, bridgeInventory, TEST_BARCODE, TEST_WAREHOUSE } from './web-edition-fixture.mjs';

const status = result => result.report.validation_status;
const inspectFbo = rows => inspectWbWorkbook(makeFbo([FBO_HEADERS, ...rows]), WB_FBO_STOCK);
const checked = snapshot => validateFbsInventory(new TextEncoder().encode(JSON.stringify(snapshot))).validation_status;

function blankFbo() {
  const row = fboRow();
  for (let i = 9; i < row.length; i++) row[i] = null;
  row[8] = null;
  return row;
}

test('FBO separates a blank control with all regions blank from an observed zero', () => {
  const explicit = fboRow();
  explicit[5] = '0000000000222';
  for (let i = 9; i < explicit.length; i++) explicit[i] = cell('n', 0);
  const known = fboRow();
  known[5] = '0000000000333';
  const parsed = inspectFbo([blankFbo(), explicit, known]);
  assert.equal(status(parsed), 'ACCEPTED');
  const [blank, zero, controlled] = parsed.snapshot.rows;
  assert.equal(blank.control_quality, 'CONTROL_BLANK_ALL_REGIONS');
  assert.equal(blank.control_qty, null);
  assert.equal(blank.stock_quality, 'INFERRED_SPARSE_ZERO');
  assert.equal(blank.rf_qty, '0');
  assert.equal(blank.tracked_qty, '3');
  assert.equal(blank.transit_return, null);
  assert.equal(blank.regions.every(value => value === null), true);
  assert.equal(blank.all_warehouses_qty, null);
  assert.equal(blank.fbo_total_qty, null);
  assert.equal(zero.all_warehouses_qty, 0);
  assert.equal(zero.fbo_total_qty, '5');
  assert.equal(controlled.all_warehouses_qty, 20);
  assert.equal(controlled.fbo_total_qty, '25');
  assert.equal(parsed.snapshot.summary.fbo_total, null);
  assert.equal(zero.control_quality, 'CONTROL_MATCHED');
  assert.equal(zero.stock_quality, 'OBSERVED');
  assert.equal(zero.conditional, false);
  assert.equal(controlled.rf_qty, '9');
  assert.deepEqual(parsed.snapshot.summary.transit_return, { observed: '4', blanks: 1 });
  assert.equal(parsed.snapshot.summary.blank_control_rows, 1);
});

test('FBO J blank with explicit region zero or positive stays observable but uncertified', () => {
  for (const value of [0, 2]) {
    const row = blankFbo();
    row[10] = cell('n', value);
    const parsed = inspectFbo([row]);
    assert.equal(status(parsed), 'ACCEPTED');
    assert.equal(parsed.snapshot.rows[0].regions[0], value);
    assert.equal(parsed.snapshot.rows[0].control_quality, 'CONTROL_UNKNOWN');
    assert.equal(parsed.snapshot.rows[0].rf_qty, null);
    assert.equal(parsed.snapshot.summary.conditional_tracked, null);
  }
  for (const wrong of [cell('inlineStr', '  '), cell('str', '0'), cell('n', -1), cell('n', '0.5'), cell('e', '#REF!'), cell('n', 0, 'A1')]) {
    const row = blankFbo();
    row[10] = wrong;
    assert.notEqual(status(inspectFbo([row])), 'ACCEPTED');
  }
  const mismatch = fboRow();
  mismatch[9] = cell('n', 0);
  assert.equal(status(inspectFbo([mismatch])), 'QUARANTINE');
});

test('orders use actual worksheet name and reject malformed scan cell evidence', () => {
  for (const missing of [null, cell('str', '-')]) {
    const row = orderRow();
    row[20] = missing;
    const parsed = inspectWbWorkbook(workbook([{ name: 'Учебные задания', rows: [ORDER_HEADERS, row] }]), WB_FBS_ORDERS);
    assert.equal(status(parsed), 'ACCEPTED');
    assert.equal(parsed.snapshot.rows[0].sheet, 'Учебные задания');
    assert.equal(parsed.snapshot.rows[0].scanned_at, null);
  }
  for (const value of [cell('n', 42), cell('b', 0), cell('inlineStr', ' '), cell('str', '02:30:01 31.02.2026'),
    cell('e', '#N/A'), cell('n', '0', 'A1')]) {
    const row = orderRow();
    row[20] = value;
    assert.notEqual(status(inspectWbWorkbook(stockWorkbook([ORDER_HEADERS, row]), WB_FBS_ORDERS)), 'ACCEPTED');
  }
});

function scannerFixture(source = bridgeInventory()) {
  let ms = Date.parse('2026-03-01T04:30:00Z');
  const times = [];
  const persisted = [];
  const transport = async (operation, qr) => {
    times.push(ms);
    return structuredClone(operation === 'boxes' ? source.boxes : operation === 'detail'
      ? source.details.find(item => item.qr_code === qr) : source.replenishment.find(item => item.qr_code === qr)?.data);
  };
  const hooks = { now: () => ms, sleep: async duration => { ms += duration; },
    save: async job => { persisted.push({ status: job.snapshot.status, phase: job.phase }); },
    validate: snapshot => checked(snapshot) === 'ACCEPTED' };
  return { source, transport, hooks, times, persisted };
}

test('failed or throwing final validation never persists, exports, or promotes completed', async () => {
  for (const validate of [() => false, () => { throw new Error('test'); }]) {
    const { transport, hooks, persisted } = scannerFixture();
    const job = createJob('STORAGE:1:', 'validate-failure', '2026-03-01T04:30:00Z');
    await collectBatch(job, transport, hooks);
    await collectBatch(job, transport, { ...hooks, validate });
    assert.equal(job.snapshot.status, 'partial');
    assert.equal(job.phase, 'recheck');
    assert.equal(job.snapshot.errors[0].code, 'VALIDATION_FAILED');
    assert.ok(persisted.every(state => state.status !== 'completed' && state.phase !== 'done'));
    assert.equal(checked(JSON.parse(JSON.stringify(job.snapshot))), 'PARTIAL');
  }
});

test('last recheck at batch limit survives pause/reload and only retries final boxes', async () => {
  const { transport, hooks } = scannerFixture();
  const job = createJob('STORAGE:1:', 'last-request', '2026-03-01T04:30:00Z');
  await collectBatch(job, transport, hooks);
  await collectBatch(job, transport, { ...hooks, limit: 6 });
  assert.equal(job.cursor, job.snapshot.selected_count);
  assert.equal(job.phase, 'recheck');
  assert.equal(job.snapshot.status, 'partial');
  const resumed = structuredClone(job);
  resumed.checkScopeOnResume = true;
  await collectBatch(resumed, transport, { ...hooks, limit: 1 });
  assert.equal(resumed.phase, 'done');
  assert.equal(resumed.snapshot.status, 'completed');
});

test('PRECHECK makes one boxes request, POINT checks the chosen QR and LIMITED stays partial', async () => {
  const { source, transport, times } = scannerFixture();
  const precheck = await inspectScanner(async () => ({ boxes: await transport('boxes') }), 'STORAGE:1:');
  assert.equal(precheck.envelope, 'boxes');
  assert.equal(times.length, 1);
  assert.equal(precheck.boxes.length, source.boxes.length);
  assert.deepEqual(precheck.zones, ['office', 'reserve', 'warehouse2']);
  const now = () => '2026-03-01T04:30:00Z';
  await assert.rejects(inspectPoint(transport, precheck, 'STORAGE:1:', 'STORAGE:other:01', true, now), /POINT_NOT_IN_SCOPE/);
  assert.equal(times.length, 1);
  const point = await inspectPoint(transport, precheck, 'STORAGE:1:', source.replenishment[0].qr_code, true, now);
  assert.equal(times.length, 3);
  assert.equal(point.details.length, 1);
  assert.equal(point.replenishment.length, 1);
  assert.equal(checked(limitedSnapshot(precheck, point, now(), 'POINT_LIMITED')), 'PARTIAL');
  assert.equal(checked(limitedSnapshot(precheck, {}, now())), 'PARTIAL');
  await assert.rejects(inspectScanner(async () => ({ rows: [] }), 'STORAGE:1:'), /BOXES_ENVELOPE_UNVERIFIED/);
  await assert.rejects(inspectScanner(transport, 'STORAGE:foreign:'), /ACCOUNT_MISMATCH/);
});

test('429 without valid Retry-After defaults to a five-minute manual pause', async () => {
  const { hooks } = scannerFixture();
  const job = createJob('STORAGE:1:', 'cooldown', '2026-03-01T04:30:00Z');
  await collectBatch(job, async () => { throw new BridgeError('HTTP_429', { retryAfter: 0 }); }, hooks);
  assert.equal(job.retry_not_before - hooks.now(), RATE_LIMIT_PAUSE_MS);
  assert.equal(job.requests, 1);
});

const B = '0000000000002';
const C = '0000000000003';
const time = '2026-05-01T17:00:00+03:00';
const core = {
  office: { scope: { zone: 'office' }, rows: [{ barcode: TEST_BARCODE, qty: 3, row: 2 }] },
  warehouse2: { scope: { zone: 'warehouse2' }, rows: [{ barcode: B, qty: 1, row: 2 }] },
  catalog: inspectProductCatalog(workbook([{ name: 'Synthetic', rows: [headings, product(), product(2), product(3)] }])).catalog,
  wb: { rows: [{ barcode: TEST_BARCODE, reported_qty: 5, seller_article: 'CONFLICT', size_raw: '42 / рост 164' }] },
};
const pool = { coverage: true, missingMeansZero: true, sameAccount: true, disjoint: true, cutoffStable: true,
  observed: { office: time, warehouse2: time }, maxSkewMinutes: 10 };

test('disjoint pool needs explicit scope, coverage, cutoffs and zero semantics including catalog-only keys', () => {
  const get = (options = {}) => makeReconciliation(core, options).rows;
  assert.deepEqual(get().map(row => row.work), [null, null, null]);
  for (const key of ['coverage', 'missingMeansZero', 'sameAccount', 'disjoint', 'cutoffStable']) {
    assert.deepEqual(get({ pool: { ...pool, [key]: false } }).map(row => row.work), [null, null, null], key);
  }
  assert.deepEqual(get({ pool }).map(row => row.work), [3n, 1n, 0n]);
  assert.equal(get({ pool })[2].workQuality, 'INFERRED_COMPLETE_COVERAGE');
  assert.equal(get({ pool })[0].issues.includes('WB_FBS_IDENTITY_CONFLICT'), true);
  assert.deepEqual(get({ pool: { ...pool, observed: { ...pool.observed, office: '2026-05-01T17:00:00' } } })
    .map(row => row.work), [null, null, null]);
});

test('working and Scanner readings are separate, with JSON-only and XLSX-only cases and cutoff evidence', () => {
  const source = bridgeInventory();
  source.details[0].items[0].barcode = B;
  const model = makeReconciliation({ ...core, scanner: source }, { pool });
  assert.equal(model.rows[0].zoneComparison.office.difference, 'XLSX_ONLY');
  assert.equal(model.rows[1].zoneComparison.office.difference, 'JSON_ONLY');
  assert.equal(model.rows[1].zoneComparison.warehouse2.difference, 'XLSX_ONLY');
  assert.equal(model.rows[1].zoneComparison.office.excelAt, time);
  assert.equal(model.rows[1].zoneComparison.office.jsonAt, source.finished_at);
  assert.ok(model.unknownCodes.size);
});

test('evening blocks replacement without exact target manifest and underflow; catalog date stands apart', () => {
  const wb = { rows: [{ barcode: TEST_BARCODE, reported_qty: 5, seller_article: 'TEST-1', size_raw: '42 / рост 164' }] };
  const inputs = { ...core, wb, orders: { rows: [] } };
  const confirmation = { ...pool, actor: 'Оператор', reason: 'Учебный контур', scope: 'SYNTHETIC',
    morning: true, sorting: true, noPending: true, catalog: true, zeros: true,
    sellerWarehouse: TEST_WAREHOUSE, approvedTemplate: true, templateHash: 'a'.repeat(64), maxAgeMinutes: 35,
    sourceScopes: Object.fromEntries(['office', 'warehouse2', 'orders', 'catalog', 'wb'].map(key => [key, 'SYNTHETIC'])),
    observed: { ...pool.observed, orders: time, wb: time, catalog: '2025-01-01T00:00:00Z' } };
  const now = Date.parse('2026-05-01T17:25:00+03:00');
  assert.equal(evening(inputs, { ...confirmation, mode: 'patch' }, now).ready, true);
  assert.ok(evening(inputs, { ...confirmation, mode: 'replace' }, now).checks.includes('REPLACE_TARGET_UNCONFIRMED'));
  const replacement = { ...confirmation, mode: 'replace', replaceCoverage: true,
    replaceHash: 'b'.repeat(64), replaceBarcodes: [TEST_BARCODE, B, C] };
  assert.equal(evening(inputs, replacement, now).rows.find(row => row.barcode === C).signed, 0n);
  assert.equal(evening(inputs, replacement, now).ready, true);
  assert.ok(evening(inputs, { ...replacement, replaceBarcodes: [TEST_BARCODE] }, now).checks.includes('REPLACE_TARGET_MISMATCH'));
  const demand = { rows: [{ ...inspectWbWorkbook(stockWorkbook([ORDER_HEADERS, orderRow()]), WB_FBS_ORDERS).snapshot.rows[0] }] };
  const missing = { ...inputs, office: { ...inputs.office, rows: [] }, orders: demand };
  const deficit = evening(missing, { ...confirmation, mode: 'patch' }, now);
  assert.equal(deficit.rows[0].signed, -1n);
  assert.ok(deficit.checks.includes('UNDERFLOW'));
  const cancelled = { rows: [{ ...demand.rows[0], status_raw: 'Отменён' }] };
  assert.ok(evening({ ...missing, orders: cancelled }, { ...confirmation, mode: 'patch' }, now).checks.includes('ORDER_EXCEPTIONS'));
});

test('empty-history candidate uses the last closed episode, refuses mixed/ambiguous evidence', () => {
  const box = { remaining: 0, total_added: 2, is_mix: 0 };
  const items = [{ barcode: B, status: 'picked', added_at: '2026-01-01 09:00:00', removed_at: '2026-01-01 10:00:00' },
    { barcode: C, status: 'picked', added_at: '2026-01-01 11:00:00', removed_at: '2026-01-01 12:00:00' }];
  const detail = { recount_active: false, items };
  assert.equal(emptyCellCandidate(box, detail).barcode, C);
  assert.equal(emptyCellCandidate({ ...box, is_mix: 1 }, detail).barcode, null);
  assert.equal(emptyCellCandidate(box, { ...detail, recount_active: true }).barcode, null);
  assert.equal(emptyCellCandidate(box, { ...detail, items: [items[0], { ...items[1], added_at: '2026-01-01 09:30:00' }] }).barcode, null);
});

test('manifest grants no host at install and external messaging is loopback-only', async () => {
  const manifest = JSON.parse(await readFile(new URL('../extension/scanner-bridge/manifest.json', import.meta.url), 'utf8'));
  assert.equal(manifest.host_permissions, undefined);
  assert.deepEqual(manifest.externally_connectable, { matches: ['http://127.0.0.1/*'] });
  assert.deepEqual(manifest.optional_host_permissions, ['https://fbswb.tiovskiy.ru/*']);
  assert.deepEqual(manifest.permissions, ['scripting', 'alarms']);
  assert.equal(scannerOrigin('https://scanner.example'), 'https://scanner.example');
  for (const unsafe of ['https://*', 'https://*.example', 'http://scanner.example', 'https://scanner.example/path',
    'https://scanner.example:444', 'https://user@scanner.example', 'https://scanner.example?x=1']) {
    assert.throws(() => scannerOrigin(unsafe), /INVALID_ORIGIN/);
  }
});

test('history comparison preserves unknown rows and blocks different scope, mode or source roles', () => {
  const prior = {
    confirmation: { scope: 'SYNTHETIC', sellerWarehouse: 'TEST' }, rules_version: 2, mode: 'READY',
    sources: { office: { type: 'FBS_ZONE_STOCK', zone: 'office', sha256: 'before' } },
    calculation: { rows: [{ barcode: B, signed: 0n }, { barcode: C, signed: 1n }] },
  };
  const later = { ...prior, sources: { office: { ...prior.sources.office, sha256: 'after' } },
    calculation: { rows: [{ barcode: B, signed: 2n }] } };
  assert.deepEqual(compareRunRows(prior, later), [
    { barcode: B, earlier: 0n, later: 2n, delta: 2n }, { barcode: C, earlier: 1n, later: null, delta: null },
  ]);
  assert.throws(() => compareRunRows(prior, { ...later, mode: 'DIAGNOSTIC' }), /одинаковые/);
  assert.throws(() => compareRunRows(prior, { ...later, sources: {} }), /зоны/);
});

test('local library deletion preserves referenced originals and a missing source cannot enter history', async () => {
  const list = new Map([['A', 'hash-a'], ['B', 'hash-b']]);
  const records = [];
  let queue = Promise.resolve();
  const lifecycle = createRunLibraryLifecycle({
    async list() { return [...list].map(([report_id, sha256]) => ({ report_id, sha256 })); },
    async remove(id) { return list.delete(id); },
  }, {
    async list() { return records; },
    async add(run) { records.push(run); },
  }, {
    request(_, task) { const result = queue.then(task); queue = result.catch(() => {}); return result; },
  });
  const first = { sources: { office: { report_id: 'A', sha256: 'hash-a' } } };
  await lifecycle.add(first);
  await assert.rejects(lifecycle.remove('A'), /используется/);
  await lifecycle.remove('B');
  await assert.rejects(lifecycle.add({ sources: { office: { report_id: 'B', sha256: 'hash-b' } } }), /удалён/);
  assert.equal(list.size, 1);
  assert.equal(records.length, 1);
});

test('Drive read does not fetch package media while permission pagination is unresolved', async () => {
  const { createGoogleReader } = await import('../src/web-edition/google-reader.js');
  const requested = [];
  const reader = createGoogleReader({ fetcher: async url => {
    requested.push(url);
    return Response.json({ nextPageToken: 'unknown', permissions: [{ type: 'user' }] });
  } });
  await reader.connect({
    hasGrantedAllScopes: () => true,
    initTokenClient({ callback }) {
      return { requestAccessToken: () => callback({ access_token: 'fixture-only', expires_in: 60 }) };
    },
  }, 'fixture.apps.googleusercontent.com', 'drive');
  await assert.rejects(reader.readPrivateBundle('synthetic-id'), /PRIVATE_ACL_UNVERIFIED/);
  assert.equal(requested.length, 1);
  assert.match(requested[0], /permissions\?/);
});
