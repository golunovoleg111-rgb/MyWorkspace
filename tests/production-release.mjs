import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoogleSession } from '../src/unified/google-session.js';
import { createBeltaneeSession } from '../src/unified/beltanee-sheet.js';
import { productionProfile } from '../src/unified/workspace-profile.js';
import { createGoogleReader } from '../src/web-edition/google-reader.js';
import { LOCAL_WORKSPACE, localWorkspaceSender, verifyWorkspaceUrl } from '../extension/scanner-bridge/channel.js';
import { receiveScannerRaw } from '../src/unified/scanner-channel.js';
import { sha256 } from '../src/web-edition/run-storage.js';
import { centerFixture } from './completion-fixture.mjs';
import { bridgeInventory } from './web-edition-fixture.mjs';

const workspace = new URL(LOCAL_WORKSPACE);
const config = { version: 1, workspace: workspace.href, client: 'fixture.apps.googleusercontent.com',
  resource: 'synthetic1234', profile: 'data-center', minutes: 5 };
const begin = Date.parse('2026-03-01T10:00:00Z');

test('private profile is versioned, bound to the trusted origin, and rejects credential fields', () => {
  assert.deepEqual(productionProfile(config, workspace), config);
  assert.throws(() => productionProfile({ ...config, version: 2 }, workspace), /версии 1/);
  assert.throws(() => productionProfile({ ...config, access_token: 'fixture' }, workspace), /версии 1/);
  assert.throws(() => productionProfile({ ...config, workspace: 'https://warehouse.invalid/MyWorkspace/' }, workspace), /другого/);
  assert.throws(() => verifyWorkspaceUrl('https://example.github.io/MyWorkspace/'), /выделенный/);
  assert.throws(() => verifyWorkspaceUrl('https://fbswb.tiovskiy.ru/MyWorkspace/'), /выделенный/);
  assert.equal(verifyWorkspaceUrl('https://warehouse.invalid/MyWorkspace/').origin, 'https://warehouse.invalid');
});

test('extension connection only accepts the configured document with a top-level browsing context', () => {
  const sender = { url: workspace.href + '#connections?bridge=fixture', origin: workspace.origin,
    frameId: 0, documentId: 'fixture', tab: { id: 2 } };
  assert.ok(localWorkspaceSender(sender));
  assert.equal(localWorkspaceSender({ ...sender, frameId: 1 }), false);
  assert.equal(localWorkspaceSender({ ...sender, documentId: undefined }), false);
  assert.equal(localWorkspaceSender({ ...sender, url: new URL('/sibling/', workspace).href }), false);
  assert.equal(localWorkspaceSender({ ...sender, url: workspace.href + '?unapproved' }), false);
});

function useSession() {
  let clock = begin;
  let visible = true;
  let response = () => new Response(JSON.stringify(centerFixture()));
  let reads = 0;
  let timer = 0;
  const timers = new Map();
  const statuses = [];
  const reader = createGoogleReader({
    fetcher: () => { reads++; return response(); },
    now: () => clock,
  });
  const session = createGoogleSession({
    initial: config, reader, snapshots: createBeltaneeSession(() => new Date(clock)), now: () => clock,
    identity: async () => ({ initTokenClient: options => ({
      requestAccessToken: () => options.callback({ access_token: 'synthetic-token', expires_in: 3600 }),
    }), hasGrantedAllScopes: () => true }),
    visible: () => visible,
    schedule: (callback, after) => { timers.set(++timer, { callback, at: clock + after }); return timer; },
    cancel: id => timers.delete(id),
    publish: () => statuses.push(session.current.status),
    save: () => {},
  });
  function advance(ms) {
    clock += ms;
    for (const [id, task] of timers) if (task.at <= clock) {
      timers.delete(id);
      task.callback();
    }
  }
  return { session, advance, get reads() { return reads; }, statuses, hide: () => { visible = false; },
    show: () => { visible = true; session.visible(); }, respond: next => { response = next; } };
}

test('global Google session polls on return, observes backoff, and publishes expiry for all screens', async () => {
  const flow = useSession();
  const { session, statuses } = flow;
  await session.prepare();
  await session.connect();
  assert.equal(flow.reads, 1);
  assert.equal(session.current.status, 'READ');
  flow.hide();
  flow.advance(300_000);
  assert.equal(flow.reads, 1);
  flow.respond(() => new Response('', { status: 429, headers: { 'Retry-After': '900' } }));
  flow.show();
  assert.equal(await session.refresh().then(result => result.failure), 'GOOGLE_QUOTA');
  assert.equal(session.current.status, 'STALE');
  assert.equal(session.current.nextAt, begin + 1_200_000);
  await session.refresh();
  assert.equal(flow.reads, 2);
  flow.advance(3_300_000);
  assert.equal(session.current.failure, 'GOOGLE_SIGN_IN_REQUIRED');
  assert.equal(statuses.at(-1), 'STALE');
  assert.ok(session.current.snapshot);
});

test('Google 401 reports sign-in, ACL failure clears data and a superseded request cannot publish', async () => {
  const { session, respond } = useSession();
  await session.prepare();
  await session.connect();
  respond(() => new Response('', { status: 401 }));
  await session.refresh();
  assert.equal(session.current.status, 'STALE');
  assert.equal(session.current.failure, 'GOOGLE_SIGN_IN_REQUIRED');
  respond(() => new Response('', { status: 403 }));
  await session.connect();
  assert.equal(session.current.snapshot, null);
  assert.equal(session.current.failure, 'GOOGLE_PERMISSION_OR_QUOTA');
  let deliver;
  respond(() => new Promise(resolve => { deliver = resolve; }));
  const connect = session.connect();
  while (!deliver) await Promise.resolve();
  session.configure({ ...config, resource: 'synthetic-other' });
  deliver(new Response(JSON.stringify(centerFixture())));
  await connect;
  assert.equal(session.current.snapshot, null);
  assert.equal(session.current.nextAt, null);
});

test('automatic Scanner transfer binds to the job and rejects incomplete, wrong-scope and corrupted bytes', async () => {
  const jobId = 'synthetic-job';
  async function fetchSnapshot(snapshot, { scope = 'STORAGE:1:', corrupt = false } = {}) {
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    const hash = corrupt ? 'f'.repeat(64) : await sha256(bytes);
    const client = {
      async send(action, args) {
        if (action === 'RAW_INFO') {
          assert.equal(args.jobId, jobId);
          return { id: crypto.randomUUID(), size: bytes.length, sha256: hash, limited: false, scope };
        }
        if (action === 'RAW_CHUNK') return { offset: 0, bytes: [...bytes] };
        return { released: true };
      },
    };
    return receiveScannerRaw(client, { async importFile(file) { return sha256(await file.arrayBuffer()); } }, false, jobId);
  }
  const original = bridgeInventory();
  assert.equal(await fetchSnapshot(original), await sha256(new TextEncoder().encode(JSON.stringify(original))));
  await assert.rejects(() => fetchSnapshot({ ...original, status: 'partial' }), /полноте/);
  await assert.rejects(() => fetchSnapshot(original, { scope: 'STORAGE:999:' }), /организации/);
  await assert.rejects(() => fetchSnapshot(original, { corrupt: true }), /сумма/);
});

test('cell opportunity ranking uses confirmed assignments, neighboring sizes and common reserved quantities', async () => {
  const { cellOpportunities, parseScannerAddress } = await import('../src/unified/cell-opportunities.js');
  const barcode48 = '0000000000048';
  const barcode50 = '0000000000050';
  const barcode58 = '0000000000058';
  const product = (barcode, size, withdrawal = false) => ({ article: 'SYNTHETIC-COLOR', barcode, size, withdrawal });
  const dataset = rows => ({ complete: true, rows });
  const entry = (qr_code, label, remaining = 0, is_mix = 0) => ({ qr_code, label, zone: 'office', remaining, is_mix, total_added: remaining });
  const reserve = (box_id, barcode) => ({ box_id, zone: 'reserve', kind: 'MONO', address: 'Synthetic reserve', barcode, quantity: 5 });
  const scanner = { boxes: [entry('S1', 'П-Р4-А-Я1-П2', 1), entry('S2', 'П-Р4-А-Я1-П3'),
    entry('S3', 'П-Р4-А-Я1-П4'), entry('S4', 'Л-Р6-Б-Я1-П1'), entry('S5', 'П-Р4-А-Я1-П1', 0, 1)],
  details: [{ qr_code: 'S1', items: [{ barcode: barcode50, status: 'stored' }] }] };
  const model = { account: 'fixture', assignments: dataset([]),
    assortment: dataset([product(barcode58, '58'), product(barcode48, '48'), product(barcode50, '50'), product('0000000000090', '90', true)]),
    boxes: dataset([reserve('R-48', barcode48), reserve('R-58', barcode58), reserve('R-90', '0000000000090')]) };
  assert.equal(parseScannerAddress('BOX-48'), null);
  const two = cellOpportunities(model, scanner, [{ kind: 'FBS', account: 'fixture', source: 'R-48', barcode: barcode48, quantity: 3 }]);
  assert.deepEqual(two.map(row => [row.barcode, row.address, row.neighbor, row.reason, row.sources[0].available]), [
    [barcode48, 'П-Р4-А-Я1-П3', 'П-Р4-А-Я1-П2', 'NEIGHBOR', 2],
    [barcode58, 'П-Р4-А-Я1-П4', 'П-Р4-А-Я1-П2', 'NEIGHBOR', 5],
  ]);
  model.assignments.rows.push({ qr: 'S4', box_id: 'P4', barcode: barcode48, verified: true, capacity: 3 });
  model.boxes.rows.push({ box_id: 'P4', zone: 'office', kind: 'MONO', address: 'Л-Р6-Б-Я1-П1', barcode: barcode48, quantity: 0 });
  assert.equal(cellOpportunities(model, scanner, [])[0].reason, 'ASSIGNMENT');
  assert.equal(cellOpportunities(model, scanner, [
    { kind: 'FBS', account: 'fixture', source: 'R-48', barcode: barcode48, quantity: 5, target: 'P4' },
  ]).some(row => row.barcode === barcode48), false);
});

test('Scanner schedule picks the next Moscow cycle across midnight, regardless of host timezone', async () => {
  const { nextScannerCycle } = await import('../extension/scanner-bridge/monitor.js');
  const cycle = at => Object.fromEntries(Object.entries(nextScannerCycle(Date.parse(at)))
    .map(([key, value]) => [key, new Date(value).toISOString()]));
  assert.deepEqual(cycle('2026-03-01T22:00:00Z'), {
    startAt: '2026-03-02T06:45:00.000Z', expectedAt: '2026-03-02T07:30:00.000Z',
  });
  assert.deepEqual(cycle('2026-03-02T07:00:00Z'), {
    startAt: '2026-03-02T14:45:00.000Z', expectedAt: '2026-03-02T15:30:00.000Z',
  });
});
