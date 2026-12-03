import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { collectBatch, createJob } from '../extension/scanner-bridge/engine.js';
import { validateFbsInventory } from '../src/data-library/validate-fbs-inventory.js';
import { inspectProductCatalog } from '../src/product-catalog/catalog.js';
import { inspectWbWorkbook, WB_FBO_STOCK, FBO_HEADERS } from '../src/web-edition/wb-reports.js';
import { headings, product, workbook } from './product-catalog-fixture.mjs';
import { makeFbo, fboRow } from './web-edition-fixture.mjs';

const start = performance.now();
let clock = Date.parse('2026-03-01T04:30:00Z');
const started = clock;
const boxes = [];
const details = new Map();
let sample = process.memoryUsage().rss;
let itemId = 0;
for (let index = 0; index < 1350; index++) {
  const id = index + 10_000;
  const count = index < 1163 ? 18 : 17;
  const qr_code = 'STORAGE:9:synthetic-' + id;
  const zone = index % 7 === 0 ? 'reserve' : index % 2 ? 'office' : 'warehouse2';
  const base = { qr_code, label: 'Synthetic ' + id, status: 'active' };
  const box = { ...base, id, zone, is_mix: 0, total_added: count, remaining: count, product: null };
  boxes.push(box);
  const items = Array.from({ length: count }, () => ({
    id: ++itemId, barcode: String(id).padStart(13, '0'), article: 'SYNTH', product_name: 'Synthetic',
    status: 'stored', added_at: '2026-02-02 10:00:00', removed_at: null, removed_reason: null,
  }));
  details.set(qr_code, {
    ...base, total_added: count, remaining: count, total_picked: 0, items, recount_active: false,
    location: { id, company_id: 9, qr_code, zone },
  });
}
assert.equal(itemId, 24113);
let checkpoints = 0;
const job = createJob('STORAGE:9:', 'synthetic-scale', new Date(clock).toISOString());
const transport = async (type, qr) => structuredClone(type === 'boxes' ? boxes : details.get(qr));
const hooks = {
  save: async () => { if (++checkpoints % 100 === 0) sample = Math.max(sample, process.memoryUsage().rss); },
  now: () => clock, sleep: async elapsed => { clock += elapsed; },
  validate: value => validateFbsInventory(new TextEncoder().encode(JSON.stringify(value))).validation_status === 'ACCEPTED',
};
while (job.phase !== 'done') {
  await collectBatch(job, transport, hooks);
  assert.deepEqual(job.snapshot.errors, []);
}
const scannerTime = Math.round(performance.now() - start);
const bytes = Buffer.byteLength(JSON.stringify(job.snapshot));
const catalogStart = performance.now();
const catalog = inspectProductCatalog(workbook([{ name: 'Synthetic', rows: [headings, ...Array.from({ length: 2000 }, (_, i) => product(i + 1))] }]));
assert.equal(catalog.catalog.rows.length, 2000);
const catalogTime = Math.round(performance.now() - catalogStart);
const fboStart = performance.now();
const rows = Array.from({ length: 1614 }, (_, i) => {
  const row = fboRow();
  row[5] = String(i + 50_000).padStart(13, '0');
  if (i % 3 === 0) for (let j = 9; j < row.length; j++) row[j] = null;
  return row;
});
const fbo = inspectWbWorkbook(makeFbo([FBO_HEADERS, ...rows], Array.from({ length: 22 }, (_, i) => {
  const col = String.fromCharCode(65 + i);
  return `${col}1:${col}1`;
})), WB_FBO_STOCK);
assert.equal(fbo.snapshot.rows.length, 1614);
console.log(JSON.stringify({
  scanner: { boxes: boxes.length, items: itemId, batches: job.snapshot.resume_runs.length, requests: job.requests,
    checkpointCalls: checkpoints, exportedBytes: bytes, mockWallMs: scannerTime, virtualElapsedMs: clock - started,
    peakSampledRssMiB: Math.round(sample / 1048576) },
  catalogRows: 2000, catalogFixtureAndParseMs: catalogTime,
  fboRows: fbo.snapshot.rows.length, fboFixtureAndParseMs: Math.round(performance.now() - fboStart),
}, null, 2));
