import test from 'node:test';
import assert from 'node:assert/strict';
import { groups, linkTo, resolveRoute } from '../src/unified/routes.js';

test('all 31 screens resolve to a unique canonical route', () => {
  const routes = groups.flatMap(group => group[3]);
  assert.equal(groups.length, 9);
  assert.equal(routes.length, 31);
  assert.equal(new Set(routes.map(([id]) => id)).size, 31);
  for (const [id, title] of routes) {
    assert.equal(resolveRoute('#' + id).id, id);
    assert.equal(resolveRoute('#' + id).title, title);
  }
});

test('legacy links and escaped identifiers resolve without changing their meaning', () => {
  assert.equal(resolveRoute('#calculator').id, 'calculator');
  assert.equal(resolveRoute('#control').id, 'evening');
  assert.equal(resolveRoute('#apps').id, 'assembly');
  assert.equal(resolveRoute('#constructor').id, 'home');
  assert.equal(resolveRoute('#supplies', { supplies: 'supply-boxes' }).id, 'supply-boxes');
  const hash = linkTo('product', { sku: '001 + # & ?', report: 'a/b' });
  assert.equal(resolveRoute(hash).params.get('sku'), '001 + # & ?');
  assert.equal(resolveRoute(hash).params.get('report'), 'a/b');
});

test('converter preserves opaque marking bytes, order, and duplicates', async () => {
  const { mergeMarkingCsv, MAX_CSV_BYTES } = await import('../src/unified/marking-csv.js');
  const first = Buffer.from('\uFEFF\r\n000123; "x"\x1d \n0042\r');
  const second = Buffer.concat([Buffer.from('0042\r\n009'), Uint8Array.of(255, 29)]);
  const result = mergeMarkingCsv([first, second]);
  assert.equal(result.duplicates, 1);
  assert.equal(result.rows, 4);
  assert.deepEqual(Buffer.from(result.bytes), Buffer.concat([
    Buffer.from('000123; "x"\x1d \r\n0042\r\n0042\r\n009'), Uint8Array.of(255, 29, 13, 10),
  ]));
  assert.throws(() => mergeMarkingCsv([Uint8Array.of(255, 254)]), /UTF-16/);
  assert.throws(() => mergeMarkingCsv([Buffer.from('\r\n')]), /не содержит строк/);
  assert.throws(() => mergeMarkingCsv([new Uint8Array(MAX_CSV_BYTES + 1)]), /100 МБ/);
});

test('Google profile atomically refreshes 1417 synthetic rows and preserves last read on failure', async () => {
  const { beltaneeRanges, createBeltaneeSession } = await import('../src/unified/beltanee-sheet.js');
  const timestamp = new Date('2026-03-01T10:00:00Z');
  const resource = 'synthetic1234';
  const session = createBeltaneeSession(() => timestamp);
  const values = [[0, '#N/A']];
  const payload = {
    spreadsheetId: resource,
    valueRanges: beltaneeRanges.map(([name, range]) => ({
      range,
      majorDimension: 'ROWS',
      values: name === 'catalog' ? [['Баркод'], ...Array.from({ length: 1417 }, (_, index) => [String(index).padStart(13, '0')])] : values,
    })),
  };
  const reader = { readSheets: async () => payload };
  const result = await session.refresh(reader, resource);
  assert.equal(result.status, 'PARTIAL');
  assert.equal(result.snapshot.readAt, timestamp.toISOString());
  assert.equal(result.snapshot.observedAt, null);
  assert.equal(result.snapshot.datasets.catalog.rows.length, 1418);
  assert.equal(result.snapshot.datasets.catalog.rows.at(-1)[0], '0000000001416');
  assert.deepEqual(result.snapshot.datasets.overview.rows[0].slice(0, 2), [0, null]);
  assert.equal(result.snapshot.datasets.overview.faults[0].code, '#N/A');
  assert.match(result.snapshot.fingerprint, /^[0-9a-f]{64}$/);
  const failed = await session.refresh({ readSheets: async () => { throw new Error('GOOGLE_QUOTA'); } }, resource);
  assert.equal(failed.status, 'STALE');
  assert.equal(failed.snapshot, result.snapshot);
  let deliver;
  const late = session.refresh({ readSheets: () => new Promise(resolve => { deliver = resolve; }) }, resource);
  session.clear();
  deliver(payload);
  assert.equal((await late).snapshot, null);
});

test('picking groups exact D:G values, keeps configured route and separates recognized brands', async () => {
  const { groupPickingSheet } = await import('../src/unified/picking-sheet.js');
  const { workbook } = await import('./product-catalog-fixture.mjs');
  const headers = ['', '', 'Бренд', 'Наименование', 'Размер', 'Цвет', 'Артикул продавца'];
  const item = (brand, sku, color = 'Синий') => ['', '', brand, 'Синтетическое изделие', '00', color, sku];
  const book = rows => workbook([{ name: 'Сборка', rows }]);
  const result = groupPickingSheet(book([
    ['Количество товаров: 4'], headers, item('Beltanee', 'TEST-2'),
    item('beltane man', 'TEST-1_size'), item('Beltanee', 'TEST-2'),
    item('Beltanee', 'TEST-2', 'серый'),
  ]), ['TEST-1']);
  assert.equal(result.total, 4);
  assert.equal(result.canSplit, true);
  assert.deepEqual(result.rows.map(row => [row.fields[3], row.quantity]), [['TEST-1_size', 1], ['TEST-2', 2], ['TEST-2', 1]]);
  assert.equal(result.brands.find(brand => brand.name === 'Beltanee').total, 3);
  assert.throws(() => groupPickingSheet(book([['Количество товаров: 2'], headers, item('Beltanee', 'TEST-1')])), /Заявленное количество/);
  assert.throws(() => groupPickingSheet(book([['New'], item('Beltanee', 'TEST-1')])), /колонками D:G/);
});
