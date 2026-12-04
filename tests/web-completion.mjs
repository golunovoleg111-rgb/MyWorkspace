import assert from 'node:assert/strict';
import test from 'node:test';
import { CHANNEL_VERSION, RAW_CHUNK, localWorkspaceSender, validCommand } from '../extension/scanner-bridge/channel.js';
import { createGoogleReader } from '../src/web-edition/google-reader.js';
import { createBeltaneeSession } from '../src/unified/beltanee-sheet.js';
import { readXlsxWorkbook } from '../src/product-catalog/xlsx.js';
import { receiveScannerRaw } from '../src/unified/scanner-channel.js';
import { sha256 } from '../src/web-edition/run-storage.js';
import { emptyPlan, updatePlan } from '../src/unified/reservations.js';
import { replenishmentDecisions, pickWholeBoxes, previewDemand } from '../src/unified/warehouse-planning.js';
import { draftWorkbook, palletPrint } from '../src/unified/supply-documents.js';
import { bridgeInventory } from './web-edition-fixture.mjs';
import { ACCOUNT, BARCODE, SECOND, TARGET, RESERVE, centerFixture } from './completion-fixture.mjs';

const AS_OF = '2026-03-01T10:00:00Z';
const RESOURCE = 'synthetic1234';
const oauth = {
  hasGrantedAllScopes: () => true,
  initTokenClient: options => ({ requestAccessToken: () => options.callback({ access_token: 'mock', expires_in: 30 }) }),
};

test('expiry and 401 mark all snapshots stale, ACL failure clears data and 429 retains stale data', async () => {
  let clock = Date.parse(AS_OF);
  let response = 200;
  const reader = createGoogleReader({ now: () => clock, fetcher: async () => new Response(JSON.stringify(centerFixture()), { status: response }) });
  const session = createBeltaneeSession(() => new Date(clock));
  const connect = () => reader.connect(oauth, 'fixture.apps.googleusercontent.com', 'sheets');
  await connect();
  const first = await session.refresh(reader, RESOURCE, 'data-center');
  assert.equal(first.status, 'READ');
  clock += 31_000;
  assert.equal(session.current.status, 'STALE');
  assert.equal(session.current.failure, 'GOOGLE_SIGN_IN_REQUIRED');
  assert.equal(session.current.snapshot, first.snapshot);
  for (const [status, code, retained] of [
    [401, 'GOOGLE_SIGN_IN_REQUIRED', true],
    [429, 'GOOGLE_QUOTA', true],
    [403, 'GOOGLE_PERMISSION_OR_QUOTA', false],
  ]) {
    response = 200;
    await connect();
    assert.equal((await session.refresh(reader, RESOURCE, 'data-center')).status, 'READ');
    response = status;
    const rejected = await session.refresh(reader, RESOURCE, 'data-center');
    assert.equal(rejected.failure, code);
    assert.equal(Boolean(rejected.snapshot), retained);
    assert.equal(rejected.status, retained ? 'STALE' : 'UNAVAILABLE');
  }
  session.clear();
  assert.equal(session.current.snapshot, null);
  assert.equal(session.current.status, 'NOT_CONFIGURED');
});

test('Data Center keeps dates, zero, leading zeroes, flags, discrepancies and independent coverage', async () => {
  const fixture = centerFixture();
  const session = createBeltaneeSession();
  const read = payload => session.refresh({ readSheets: async () => payload }, RESOURCE, 'data-center');
  const first = await read(fixture);
  const model = first.snapshot.model;
  assert.equal(first.snapshot.observedAt, AS_OF);
  assert.notEqual(first.snapshot.readAt, AS_OF);
  assert.equal(model.boxes.rows[0].quantity, 0);
  assert.equal(model.history.rows[0].quantity, 0);
  assert.equal(model.assortment.rows[0].barcode, BARCODE);
  assert.equal(model.assortment.rows[0].packing, true);
  assert.equal(model.assortment.rows[0].new_order, false);

  const changed = centerFixture();
  changed.valueRanges[2].values[1][6] = '#REF!';
  changed.valueRanges[1].values[1][5] = '';
  const partial = await read(changed);
  assert.equal(partial.status, 'PARTIAL');
  assert.equal(partial.snapshot.model.boxes.retained, true);
  assert.equal(partial.snapshot.model.assortment.retained, true);
  assert.equal(partial.snapshot.datasets.assortment.rows[1][5], null);
  assert.equal(partial.snapshot.model.history.complete, true);

  const truncated = centerFixture();
  truncated.valueRanges[2].values.pop();
  assert.equal((await read(truncated)).snapshot.model.boxes.retained, true);
  let deliver;
  const late = session.refresh({ readSheets: () => new Promise(resolve => { deliver = resolve; }) }, RESOURCE, 'data-center');
  session.clear();
  deliver(fixture);
  assert.equal((await late).snapshot, null);
});

function acceptedInventory() {
  const initial = bridgeInventory();
  const rewrite = value => String(value).replace('STORAGE:1:', 'STORAGE:TEST:');
  assert.notEqual(rewrite(initial.boxes[0].qr_code), initial.boxes[0].qr_code);
  return initial;
}

test('local Bridge refuses Pages, sibling path, frames and invalid protocol commands', () => {
  const sender = { url: 'http://127.0.0.1:4173/MyWorkspace/#connections', origin: 'http://127.0.0.1:4173', tab: { id: 5 }, frameId: 0, documentId: 'test-document' };
  assert.equal(localWorkspaceSender(sender), true);
  for (const patch of [
    { url: 'http://127.0.0.1:4173/MyWorkspace/child' }, { url: 'http://127.0.0.1:4173/MyWorkspace/?x=1' },
    { url: 'http://127.0.0.1:5173/MyWorkspace/' }, { origin: 'https://test.github.io' },
    { frameId: 1 }, { documentId: '' },
  ]) assert.equal(localWorkspaceSender({ ...sender, ...patch }), false);
  assert.equal(validCommand({ version: CHANNEL_VERSION, id: 1, action: 'FULL' }), true);
  assert.equal(validCommand({ version: CHANNEL_VERSION, id: 0, action: 'FULL' }), false);
  assert.equal(validCommand({ version: 999, id: 1, action: 'FULL' }), false);
  assert.equal(validCommand({ version: CHANNEL_VERSION, id: 1, action: 'FETCH' }), false);
});

test('Bridge rejects damaged transfer and wrong organization before the sole registry import', async () => {
  const snapshot = acceptedInventory();
  const bytes = new TextEncoder().encode(JSON.stringify({ ...snapshot, synthetic_padding: 'x'.repeat(RAW_CHUNK) }));
  const digest = await sha256(bytes);
  const registry = { calls: 0, async importFile(file) { this.calls++; return { length: file.size }; } };
  const manifest = { id: crypto.randomUUID(), size: bytes.length, sha256: digest, limited: false, scope: 'STORAGE:1:' };
  const client = (patch, damage = false) => ({
    async send(action, arg) {
      if (action === 'RAW_INFO') return { ...manifest, ...patch };
      if (action === 'RAW_DONE') return { released: true };
      const part = [...bytes.slice(arg.offset, arg.offset + RAW_CHUNK)];
      if (damage) part[0] = 0;
      return { bytes: part, offset: arg.offset };
    },
  });
  assert.equal((await receiveScannerRaw(client({}), registry, false)).length, bytes.length);
  assert.equal(registry.calls, 1);
  await assert.rejects(() => receiveScannerRaw(client({ scope: 'STORAGE:OTHER:' }), registry, false), /organiz|организац/);
  await assert.rejects(() => receiveScannerRaw(client({}, true), registry, false), /Контрольная сумма/);
  assert.equal(registry.calls, 1);
});

test('FBS candidates match the latest history, exact hint, physical address and available units', async () => {
  const session = createBeltaneeSession();
  const { snapshot } = await session.refresh({ readSheets: async () => centerFixture() }, RESOURCE, 'data-center');
  const data = {
    boxes: [{ qr_code: TARGET, zone: 'office', remaining: 0, total_added: 1, is_mix: 0 }],
    details: [
      { qr_code: TARGET, recount_active: false, items: [{ barcode: BARCODE, status: 'picked',
        added_at: '2026-03-01T08:00:00Z', removed_at: '2026-03-01T09:00:00Z' }] },
      { qr_code: RESERVE, recount_active: false, items: Array.from({ length: 5 }, () => ({ barcode: BARCODE, status: 'stored' })) },
    ],
    replenishment: [{ qr_code: TARGET, data: { barcode: BARCODE, reserves: [{ qr_code: RESERVE, qty: 3 }] } }],
  };
  const observed = { comparable: true, source: 'synthetic-fbs' };
  const run = value => replenishmentDecisions(snapshot.model, value, observed)[0];
  const a = run(data);
  assert.equal(a.scenario, 'A');
  assert.deepEqual(a.blockers, []);
  assert.equal(a.candidates[0].source, 'BOX-RESERVE');
  assert.equal(a.candidates[0].limit, 3);
  assert.equal(run({ ...data, replenishment: [] }).scenario, 'B');
  const c = run({ ...data, boxes: [{ ...data.boxes[0], total_added: 0 }] });
  assert.equal(c.scenario, 'C');
  assert.ok(c.blockers.includes('WB_CONNECTION_NOT_VERIFIED'));
});

test('synthetic source → whole-box plan → freeze → deterministic document → reconcile', async () => {
  const session = createBeltaneeSession();
  const { snapshot } = await session.refresh({ readSheets: async () => centerFixture() }, RESOURCE, 'data-center');
  const result = previewDemand({ currentOrders: 14, previousOrders: 7, currentBuyouts: 7, previousBuyouts: 7, available: 9 },
    { days: 14, currentWeight: 0.7, maximum: 100 });
  assert.ok(Math.abs(result.dailyDemand - 1.7 * (2 / 3)) < 1e-12);
  assert.deepEqual({ ...result, dailyDemand: undefined }, { buyout: 2 / 3, dailyDemand: undefined, target: 16, need: 7 });
  const picked = pickWholeBoxes(snapshot.model.boxes.rows, { [BARCODE]: result.need },
    { boxLimit: 2, quantityLimit: 10, allowMix: true });
  assert.equal(picked.selected.length, 2);
  assert.equal(picked.units, 10);
  assert.equal(picked.selected[1].lines.find(line => line.barcode === SECOND).excess, 3);
  const lines = picked.selected.flatMap(box => box.lines.map(line => ({
    kind: 'FBO', account: ACCOUNT, source: box.boxId, address: box.address, boxKind: box.kind,
    barcode: line.barcode, quantity: line.quantity, available: line.quantity, excess: line.excess, pallet: box.pallet, boxCode: box.boxCode,
  })));
  const event = (name, data) => ({ event: name, id: 'TEST', actor: 'fixture', at: AS_OF, ...data });
  const draft = updatePlan(emptyPlan(), event('DRAFT', { lines, source: snapshot.fingerprint }));
  assert.throws(() => draftWorkbook(draft.records[0]), /замороженный/);
  assert.throws(() => updatePlan(draft, event('FREEZE', { check: 'changed', revision: 1, note: 'confirmed' })), /SOURCE_RECHECK/);
  const frozen = updatePlan(draft, event('FREEZE', { check: snapshot.fingerprint, revision: 1, note: 'confirmed' }));
  assert.equal(draft.records[0].status, 'DRAFT');
  assert.deepEqual(draftWorkbook(frozen.records[0]), draftWorkbook(frozen.records[0]));
  const [book] = readXlsxWorkbook(draftWorkbook(frozen.records[0]));
  assert.equal(book.name, 'NOT_FOR_WB');
  assert.equal(book.rows.get(3).get('D').value, BARCODE);
  assert.equal([...book.rows.values()].slice(2).reduce((sum, row) => sum + Number(row.get('E').value), 0), picked.units);
  const template = readXlsxWorkbook(draftWorkbook(frozen.records[0], 'template'))[0];
  assert.equal(template.rows.get(3).get('B').value, '7');
  const codes = readXlsxWorkbook(draftWorkbook(frozen.records[0], 'shk'))[0];
  assert.equal(codes.rows.get(3).get('C').value, 'TEST-CODE-1');
  assert.match(palletPrint(frozen.records[0]), /PALLET-1/);
  const verified = updatePlan(frozen, event('VERIFY', { revision: 2, note: 'observed packing', observed: 9 }));
  assert.equal(verified.records[0].verification.difference, -1);
  assert.throws(() => updatePlan(verified, event('RELEASE', { revision: 3, note: 'cancel' })), /RELEASE_REASON/);
  const parallel = updatePlan(frozen, event('DRAFT', { id: 'SECOND', lines, source: snapshot.fingerprint }));
  assert.throws(() => updatePlan(parallel, event('FREEZE', {
    id: 'SECOND', check: snapshot.fingerprint, revision: 1, note: 'confirmed',
  })), /ALREADY_RESERVED/);
  const released = updatePlan(parallel, event('RELEASE', { revision: 2, note: 'verified cancellation' }));
  assert.equal(updatePlan(released, event('FREEZE', {
    id: 'SECOND', check: snapshot.fingerprint, revision: 1, note: 'confirmed',
  })).records[1].status, 'FROZEN');
});

test('binary XLS yields the same picking groups as XLSX with barcode-like sizes intact', async () => {
  const { utils, write } = await import('@e965/xlsx');
  const { groupPickingSheet } = await import('../src/unified/picking-sheet.js');
  const { groupLegacyPickingSheet } = await import('../src/unified/picking-xls.js');
  const { workbook } = await import('./product-catalog-fixture.mjs');
  const rows = [
    ['Количество товаров: 3'],
    ['', '', 'Бренд', 'Наименование', 'Размер', 'Цвет', 'Артикул продавца'],
    ['', '', 'Beltanee', 'Учебное изделие', '00', 'Синий', 'TEST-2'],
    ['', '', 'BeltaneMan', 'Учебное изделие', '00', 'Синий', 'TEST-1'],
    ['', '', 'Beltanee', 'Учебное изделие', '00', 'Синий', 'TEST-2'],
  ];
  const book = utils.book_new();
  utils.book_append_sheet(book, utils.aoa_to_sheet(rows), 'Picking');
  const binary = new Uint8Array(write(book, { type: 'array', bookType: 'biff8' }));
  assert.deepEqual(groupLegacyPickingSheet(binary, ['TEST-1']),
    groupPickingSheet(workbook([{ name: 'Picking', rows }]), ['TEST-1']));
  assert.throws(() => groupLegacyPickingSheet(new Uint8Array([0, 3, 5]), []), /OLE2/);
});

test('two FBS targets cannot allocate the same five units twice', () => {
  const lane = {
    kind: 'FBS', account: ACCOUNT, source: 'BOX-SOURCE', address: 'Reserve 1',
    barcode: BARCODE, available: 5, limit: 5, quantity: 5,
  };
  const draft = (id, target, source) => ({ event: 'DRAFT', id, at: AS_OF, actor: 'fixture', source,
    lines: [{ ...lane, target, targetAddress: target + ' address' }] });
  const a = updatePlan(emptyPlan(), draft('one', 'A', 'snapshot1'));
  const b = updatePlan(a, draft('two', 'B', 'snapshot2'));
  const freeze = (id, check) => ({ event: 'FREEZE', id, check, at: AS_OF, actor: 'fixture', revision: 1, note: 'confirmed' });
  assert.throws(() => updatePlan(updatePlan(b, freeze('one', 'snapshot1')), freeze('two', 'snapshot2')), /RESERVE_ALREADY_ALLOCATED/);
});

test('picking enforces whole-box and quantity constraints at 1500 synthetic SKU', () => {
  const rows = Array.from({ length: 1500 }, (_, index) => ({
    box_id: 'BOX-' + index, kind: 'MONO', address: 'S-' + index, zone: 'reserve',
    barcode: String(index).padStart(13, '0'), quantity: 2,
  }));
  const demand = Object.fromEntries(rows.map(row => [row.barcode, 1]));
  const result = pickWholeBoxes(rows, demand, { boxLimit: 1600, quantityLimit: 2500 });
  assert.equal(result.selected.length, 1250);
  assert.equal(Object.keys(result.pending).length, 250);
  assert.equal(result.units, 2500);
});
