import assert from 'node:assert/strict';
import test from 'node:test';
import { BridgeError, collectBatch, createJob } from '../extension/scanner-bridge/engine.js';
import { validateFbsInventory } from '../src/data-library/validate-fbs-inventory.js';
import { inspectWbWorkbook, WB_FBO_STOCK, WB_FBS_ORDERS, FBO_HEADERS, ORDER_HEADERS, matchOrder } from '../src/web-edition/wb-reports.js';
import { inspectStockReport, FBS_ZONE_STOCK, WB_FBS_STOCK } from '../src/fbs-stock/stock-report.js';
import { inspectProductCatalog } from '../src/product-catalog/catalog.js';
import { buildApprovedOutput, inspectOutputTemplate } from '../src/web-edition/output.js';
import { createResultsWorkbook } from '../src/stock-calculator-xlsx.js';
import { createGoogleReader } from '../src/web-edition/google-reader.js';
import { exportSummary, verifySummary } from '../src/web-edition/run-storage.js';
import { makeReconciliation, evening } from '../src/web-edition/operations.js';
import { cell, stockWorkbook } from './fbs-stock-fixture.mjs';
import { bridgeInventory, makeFbo, fboRow, inputBooks, orderRow, TEST_WAREHOUSE, PRIVATE_CANARY, TEST_BARCODE } from './web-edition-fixture.mjs';

function bridgeHarness() {
  const source = bridgeInventory();
  let time = Date.parse('2026-03-01T04:30:00Z');
  const times = [];
  let checkpoint;
  const job = createJob('STORAGE:1:', 'synthetic-run', new Date(time).toISOString());
  const transport = async (operation, qr) => {
    times.push(time);
    const data = operation === 'boxes' ? source.boxes : operation === 'detail'
      ? source.details.find(item => item.qr_code === qr) : source.replenishment.find(item => item.qr_code === qr).data;
    return structuredClone(data);
  };
  const hooks = {
    now: () => time, sleep: async duration => { time += duration; },
    save: async value => { checkpoint = structuredClone(value); },
    validate: snapshot => checked(snapshot) === 'ACCEPTED',
  };
  return { source, job, hooks, transport, times, saved: () => checkpoint };
}

function checked(snapshot) {
  return validateFbsInventory(new TextEncoder().encode(JSON.stringify(snapshot))).validation_status;
}

test('bridge collects FULL from partial checkpoints with separate detail and hint, then validates complete', async () => {
  const { job, hooks, transport, times, saved } = bridgeHarness();
  await collectBatch(job, transport, { ...hooks, limit: 3 });
  assert.equal(job.snapshot.details.length, 2);
  assert.equal(job.snapshot.replenishment.length, 0);
  assert.equal(checked(job.snapshot), 'PARTIAL');
  const restarted = saved();
  restarted.checkScopeOnResume = true;
  for (let i = 0; i < 10 && restarted.phase !== 'done'; i++) {
    await collectBatch(restarted, transport, { ...hooks, limit: 3 });
  }
  assert.equal(restarted.snapshot.status, 'completed');
  assert.equal(checked(restarted.snapshot), 'ACCEPTED');
  assert.ok(times.slice(1).every((time, index) => time - times[index] >= 1000));
  assert.ok(restarted.snapshot.resume_runs.every(run => run.requests <= 3));
  assert.equal(new Set(restarted.snapshot.details.map(row => row.qr_code)).size, 4);
  assert.equal(checked({ ...restarted.snapshot, status: 'stopped' }), 'PARTIAL');
});

test('bridge rejects account mismatch and same-count content change during verification', async () => {
  const account = bridgeHarness();
  account.source.boxes[0].qr_code = 'STORAGE:other:1';
  await collectBatch(account.job, account.transport, account.hooks);
  assert.equal(account.job.snapshot.errors[0].code, 'ACCOUNT_MISMATCH');
  const changed = bridgeHarness();
  await collectBatch(changed.job, changed.transport, changed.hooks);
  assert.equal(changed.job.phase, 'recheck');
  changed.source.details[0].items[0].barcode = TEST_BARCODE;
  await collectBatch(changed.job, changed.transport, changed.hooks);
  assert.equal(changed.job.snapshot.status, 'partial');
  assert.equal(changed.job.snapshot.errors[0].code, 'DETAIL_CHANGED');
});

test('bridge pause, terminal HTTP failures and bounded transient retry', async () => {
  for (const code of ['HTTP_401', 'HTTP_403', 'HTTP_429', 'INVALID_JSON']) {
    const { job, hooks } = bridgeHarness();
    await collectBatch(job, async () => { throw new BridgeError(code); }, hooks);
    assert.equal(job.requests, 1);
    assert.equal(job.snapshot.status, 'partial');
    assert.equal(job.snapshot.errors[0].code, code);
  }
  const harness = bridgeHarness();
  let tries = 0;
  await collectBatch(harness.job, async (...request) => {
    if (++tries <= 2) throw new BridgeError('HTTP_503', { transient: true });
    return harness.transport(...request);
  }, { ...harness.hooks, limit: 3 });
  assert.equal(harness.job.requests, 3);
  assert.equal(harness.job.snapshot.errors.length, 0);
  await collectBatch(harness.job, harness.transport, { ...harness.hooks, stopped: () => true });
  assert.equal(harness.job.requests, 3);
});

test('FBO profile preserves transit and sparse regional observations separately', () => {
  const raw = fboRow();
  raw[10] = null;
  raw[9] = cell('n', 19);
  raw[8] = null;
  const result = inspectWbWorkbook(makeFbo([FBO_HEADERS, raw]), WB_FBO_STOCK);
  assert.equal(result.report.validation_status, 'ACCEPTED');
  const [row] = result.snapshot.rows;
  assert.equal(row.rf_qty, '8');
  assert.equal(row.transit_customer, 3);
  assert.equal(row.transit_return, null);
  assert.equal(row.tracked_qty, '11');
  assert.equal(row.excluded_qty, '11');
  assert.ok(row.conditional);
  assert.equal(row.regions[0], null);
  assert.equal(row.provenance['Баркод'].address, 'F2');
  const disproven = fboRow();
  disproven[9] = cell('n', 99);
  assert.equal(inspectWbWorkbook(makeFbo([FBO_HEADERS, disproven]), WB_FBO_STOCK).report.validation_status, 'QUARANTINE');
  assert.equal(inspectWbWorkbook(makeFbo(undefined, 'A1:A2'), WB_FBO_STOCK).report.validation_status, 'QUARANTINE');
  assert.equal(inspectWbWorkbook(makeFbo([[...FBO_HEADERS.slice(0, -1), 'Новый регион'], fboRow()]), WB_FBO_STOCK).report.validation_status, 'QUARANTINE');
});

test('orders keep civil dates and allowlisted fields, deduplicate task IDs and prevent PII from leaking', () => {
  const rows = Array.from({ length: 55 }, (_, i) => orderRow(i + 1));
  const result = inspectWbWorkbook(stockWorkbook([ORDER_HEADERS, ...rows, rows[0]], { dimension: 'A1' }), WB_FBS_ORDERS);
  assert.equal(result.report.validation_status, 'ACCEPTED');
  assert.equal(result.snapshot.rows.length, 55);
  assert.equal(result.snapshot.rows[0].created_at, '2026-01-01T10:00:00');
  assert.equal(result.snapshot.rows[0].scanned_at, null);
  assert.ok(!JSON.stringify(result).includes(PRIVATE_CANARY));
  const catalog = inspectProductCatalog(inputBooks().catalog).catalog;
  assert.deepEqual(matchOrder(result.snapshot.rows[0], catalog), { status: 'UNIQUE', barcode: TEST_BARCODE });
  assert.equal(matchOrder({ ...result.snapshot.rows[0], barcode_raw: '0000000000002' }, catalog).status, 'CONFLICT');
  assert.equal(inspectWbWorkbook(stockWorkbook([ORDER_HEADERS]), WB_FBS_ORDERS).snapshot.rows.length, 0);
  const conflict = orderRow(1);
  conflict[16] = 'Отменено';
  assert.equal(inspectWbWorkbook(stockWorkbook([ORDER_HEADERS, rows[0], conflict]), WB_FBS_ORDERS).report.validation_status, 'QUARANTINE');
  conflict[3] = '10:00:00 30.02.2026';
  assert.equal(inspectWbWorkbook(stockWorkbook([ORDER_HEADERS, conflict]), WB_FBS_ORDERS).report.validation_status, 'PARTIAL');
});

function models(base = 1, orderRows = [orderRow()]) {
  const books = inputBooks(base, orderRows);
  return {
    office: inspectStockReport(books.office, FBS_ZONE_STOCK, { zone: 'office' }).snapshot,
    warehouse2: inspectStockReport(books.warehouse2, FBS_ZONE_STOCK, { zone: 'warehouse2' }).snapshot,
    wb: inspectStockReport(books.wb, WB_FBS_STOCK).snapshot,
    catalog: inspectProductCatalog(books.catalog).catalog,
    orders: inspectWbWorkbook(books.orders, WB_FBS_ORDERS).snapshot,
  };
}

function attestation() {
  const sources = ['office', 'warehouse2', 'orders', 'catalog', 'wb'];
  return {
    morning: true, sorting: true, coverage: true, disjoint: true, sameAccount: true, missingMeansZero: true, noPending: true, cutoffStable: true, catalog: true, zeros: true,
    scope: 'УЧЕБНЫЙ', sellerWarehouse: TEST_WAREHOUSE, actor: 'Оператор', reason: 'Учебная проверка',
    mode: 'patch', approvedTemplate: true, templateHash: 'a'.repeat(64),
    maxAgeMinutes: 45, maxSkewMinutes: 20,
    sourceScopes: Object.fromEntries(sources.map(key => [key, 'УЧЕБНЫЙ'])),
    observed: Object.fromEntries(sources.map(key => [key, '2026-01-01T10:00:00Z'])),
  };
}

const instant = Date.parse('2026-01-01T10:15:00Z');

test('evening valid zero round-trips; negative, stale, mixed scope or missing file block upload', async () => {
  const good = models();
  const confirmation = attestation();
  const template = await inspectOutputTemplate(createResultsWorkbook([]));
  assert.match(template, /^[a-f0-9]{64}$/);
  const ready = evening(good, { ...confirmation, templateHash: template }, instant);
  assert.equal(ready.ready, true, ready.checks.join(','));
  assert.equal(ready.rows[0].signed, 0n);
  assert.ok(buildApprovedOutput(ready).length > 100);
  const deficit = evening(models(0), confirmation, instant);
  assert.equal(deficit.rows[0].signed, -1n);
  assert.ok(deficit.checks.includes('UNDERFLOW'));
  assert.throws(() => buildApprovedOutput(deficit), /заблокирован/);
  const stale = evening(good, confirmation, instant + 3_600_000);
  assert.ok(stale.checks.includes('CUTOFF_UNCONFIRMED_OR_STALE'));
  const mixed = evening(good, { ...confirmation, sourceScopes: { ...confirmation.sourceScopes, wb: 'ДРУГОЙ' } }, instant);
  assert.equal(mixed.rows[0].work, null);
  assert.equal(evening({ ...good, orders: null }, confirmation, instant).ready, false);
  assert.equal(evening(models(1, []), confirmation, instant).rows[0].demand, 0n);
  assert.ok(evening(good, { ...confirmation, morning: false }, instant).checks.includes('CONFIRM_MORNING'));
  assert.deepEqual(evening(good, confirmation, instant), evening(good, confirmation, instant));
});

test('JSON reserve evidence is unique by location and remains independent from Excel', () => {
  const source = bridgeInventory();
  const reserve = source.details.find(item => item.location.zone === 'reserve');
  reserve.items[0].barcode = TEST_BARCODE;
  source.replenishment[0].data.barcode = TEST_BARCODE;
  source.replenishment[1].data = structuredClone(source.replenishment[0].data);
  const model = makeReconciliation({ ...models(), scanner: source }, { pool: attestation() });
  assert.equal(model.uniqueCandidateReserve, 1n);
  assert.equal(model.candidates.length, 2);
  assert.equal(model.rows[0].work, 1n);
  assert.equal(model.rows[0].wb, 6n);
});

test('Google provider denies public ACL, terminates expired sessions, and verifies anonymous packages', async () => {
  let now = 0;
  let scopes = '';
  let hit = 0;
  const oauth = {
    initTokenClient({ scope, callback }) {
      scopes = scope;
      return { requestAccessToken: () => callback({ access_token: 'synthetic-token', expires_in: 1 }) };
    },
    hasGrantedAllScopes: (_, scope) => scope === scopes,
  };
  const reader = createGoogleReader({ now: () => now, fetcher: async () => {
    hit++;
    return Response.json({ permissions: [{ type: 'anyone' }] });
  } });
  await reader.connect(oauth, 'fixture.apps.googleusercontent.com', 'drive');
  await assert.rejects(reader.readPrivateBundle('synthetic-id'), /ACL_UNVERIFIED/);
  assert.equal(hit, 1);
  now = 2000;
  await assert.rejects(reader.readPrivateBundle('synthetic-id'), /SIGN_IN_REQUIRED/);
  const bundle = await exportSummary({ sources: 2, matched: 3, diagnosticRows: 4, underflowRows: 0 });
  assert.equal((await verifySummary(bundle)).matched, 3);
  await assert.rejects(verifySummary({ ...bundle, payload: { ...bundle.payload, matched: 4 } }), /контрольная сумма/);
  await assert.rejects(exportSummary({ ...bundle.payload, private: PRIVATE_CANARY }), /неподдерживаемые поля/);
});

test('Google read-only flow surfaces permission, quota, missing resource and network failures', async () => {
  const oauth = {
    initTokenClient({ callback }) {
      return { requestAccessToken: () => callback({ access_token: 'fixture-token', expires_in: 60 }) };
    },
    hasGrantedAllScopes: () => true,
  };
  for (const [status, error] of [[401, /SIGN_IN_REQUIRED/], [403, /PERMISSION_OR_QUOTA/], [404, /NOT_FOUND/], [429, /GOOGLE_QUOTA/]]) {
    const reader = createGoogleReader({ fetcher: async (_, options) => {
      assert.equal(options.method, 'GET');
      return new Response(null, { status });
    } });
    await reader.connect(oauth, 'fixture.apps.googleusercontent.com', 'sheets');
    await assert.rejects(reader.readSheet('synthetic-doc', 'A1:B5'), error);
    if (status === 401) assert.equal(reader.status, 'DISCONNECTED');
  }
  const offline = createGoogleReader({ fetcher: async () => { throw new Error('offline'); } });
  await offline.connect(oauth, 'fixture.apps.googleusercontent.com', 'sheets');
  await assert.rejects(offline.readSheet('synthetic-doc', 'A1:B5'), /offline/);
});
