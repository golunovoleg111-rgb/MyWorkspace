import assert from 'node:assert/strict';
import test from 'node:test';
import { createGoogleSession, googleConfig } from '../src/unified/google-session.js';
import { createBeltaneeSession } from '../src/unified/beltanee-sheet.js';
import { detectSourceFile } from '../src/data-library/source-detection.js';
import { selectSourceRevision } from '../src/data-library/source-selection.js';
import { makeSharedRecord, publishSharedRecord, readSharedRecord, verifySharedRecord } from '../src/unified/shared-library.js';
import { bridgeInventory, inputBooks } from './web-edition-fixture.mjs';
import { centerFixture } from './completion-fixture.mjs';
import { sha256 } from '../src/web-edition/run-storage.js';

const resource = 'synthetic1234';
const config = { client: 'fixture.apps.googleusercontent.com', resource, profile: 'data-center', minutes: 5 };
const now = Date.parse('2026-03-01T10:00:00Z');

test('one Google session polls a visible workspace, stops when hidden, dedupes refresh and discards expired work', async () => {
  let clock = now;
  let visible = true;
  let count = 0;
  let nextPayload;
  let confirmed = false;
  const timers = new Map();
  let timer = 0;
  const reader = {
    connect() { confirmed = true; },
    disconnect() { confirmed = false; },
    get status() { return confirmed && clock < this.expiresAt ? 'AUTHORIZED' : 'DISCONNECTED'; },
    expiresAt: now + 60 * 60_000,
    readSheets() { count++; return nextPayload ?? centerFixture(); },
  };
  const observations = createBeltaneeSession(() => new Date(clock));
  const service = createGoogleSession({
    initial: config, reader, snapshots: observations, identity: async () => ({}), now: () => clock, visible: () => visible,
    schedule: (callback, after) => { timers.set(++timer, { callback, at: clock + after }); return timer; },
    cancel: id => timers.delete(id),
  });
  assert.equal(googleConfig({ ...config, resource: `https://docs.google.com/spreadsheets/d/${resource}/edit` }).resource, resource);
  await service.prepare();
  await service.connect();
  assert.equal(count, 1);
  assert.equal(service.current.status, 'READ');
  clock += 300_000;
  visible = false;
  const tick = [...timers].find(([, task]) => task.at === clock);
  timers.delete(tick[0]);
  tick[1].callback();
  assert.equal(count, 1);
  visible = true;
  let deliver;
  nextPayload = new Promise(resolve => { deliver = resolve; });
  service.visible();
  const a = service.refresh();
  const b = service.refresh();
  assert.equal(a, b);
  assert.equal(count, 2);
  service.disconnect();
  deliver(centerFixture());
  await a;
  assert.equal(service.current.snapshot, null);
  assert.equal(service.current.nextAt, null);
});

test('file routing uses bytes and keeps WB orders distinct from warehouse stock', async () => {
  const books = inputBooks();
  for (const [file, type] of [
    [books.office, 'FBS_ZONE_STOCK'], [books.wb, 'WB_FBS_STOCK'], [books.fbo, 'WB_FBO_STOCK'],
    [books.orders, 'WB_FBS_ORDERS'], [books.catalog, 'PRODUCT_CATALOG'],
    [JSON.stringify(bridgeInventory()), 'FBS_INVENTORY'],
  ]) assert.equal(await detectSourceFile(new File([file], 'misleading.payload')), type);
  assert.equal(await detectSourceFile(new File(['broken'], 'scan.json')), null);
});

test('select by fact date and scope; a newer partial snapshot cannot move the last accepted revision', () => {
  const base = { source_type: 'FBS_ZONE_STOCK', zone: 'office', account: 'Test', validation_status: 'ACCEPTED', imported_at: '2026-03-01T10:00:00Z' };
  const valid = { ...base, as_of: '2026-03-01T09:00:00Z' };
  const partial = { ...base, as_of: '2026-03-01T10:00:00Z', validation_status: 'PARTIAL' };
  const laterImport = { ...base, imported_at: '2026-03-02T10:00:00Z' };
  const other = { ...valid, account: 'Other' };
  assert.deepEqual(selectSourceRevision([partial, valid, laterImport, other], { type: base.source_type, account: base.account, zone: base.zone }),
    { entry: valid, skipped: true, confidence: 'DATED' });
  assert.equal(selectSourceRevision([valid, other], { type: base.source_type }).confidence, 'AMBIGUOUS_SCOPE');
  assert.equal(selectSourceRevision([laterImport], { type: base.source_type }).entry, null);
});

test('shared publication survives a failed upload acknowledgment, validates original bytes and excludes customer orders', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(bridgeInventory()));
  const entry = { source_type: 'FBS_INVENTORY', validation_status: 'ACCEPTED', sha256: await sha256(bytes), finished_at: '2026-03-01T10:00:00Z' };
  const original = new File([bytes], 'snapshot.json');
  const envelope = await makeSharedRecord(entry, original);
  await assert.rejects(() => makeSharedRecord({ ...entry, source_type: 'WB_FBS_ORDERS' }, original), /New/);
  const files = new Map();
  const pendingMap = new Map();
  const allowed = new Set(['publisher', 'reader']);
  let upload = 0;
  const folder = 'testdrivefolder';
  const remote = user => ({
    async listLibrary() { return [...files.values()].filter(item => item.appProperties.mwState === 'committed'); },
    async newLibraryId() { return 'synthetic-file'; },
    async libraryFile(id) {
      if (!files.has(id)) throw new Error('GOOGLE_NOT_FOUND');
      return files.get(id);
    },
    async stageLibraryFile(parent, id, operation, json) {
      upload++;
      files.set(id, { id, parents: [parent], envelope: JSON.parse(json), appProperties: { mwState: 'staging', mwOperation: operation } });
      throw new Error('network interruption');
    },
    async readPrivateBundle(id) {
      if (!allowed.has(user)) throw new Error('GOOGLE_PERMISSION_OR_QUOTA');
      return files.get(id).envelope;
    },
    async commitLibraryFile(_parent, id) {
      assert.equal(user, 'publisher');
      const file = files.get(id);
      file.appProperties.mwState = 'committed';
      return file;
    },
  });
  const pending = { read: key => pendingMap.get(key), save: (key, value) => pendingMap.set(key, value), remove: key => pendingMap.delete(key) };
  await assert.rejects(() => publishSharedRecord(remote('publisher'), folder, envelope, pending), /network/);
  assert.equal((await remote('publisher').listLibrary()).length, 0);
  assert.equal(pendingMap.size, 1);
  assert.equal((await publishSharedRecord(remote('publisher'), folder, envelope, pending)).duplicate, false);
  assert.equal((await publishSharedRecord(remote('publisher'), folder, envelope, pending)).duplicate, true);
  assert.equal(upload, 1);
  assert.equal(pendingMap.size, 0);
  assert.equal((await remote('reader').listLibrary()).length, 1);
  const registry = { async importFile(file) { return sha256(await file.arrayBuffer()); } };
  assert.equal(await readSharedRecord(remote('reader'), registry, folder, 'synthetic-file'), entry.sha256);
  await assert.rejects(() => readSharedRecord(remote('other'), registry, folder, 'synthetic-file'), /PERMISSION/);
  await assert.rejects(() => verifySharedRecord({ ...envelope, sha256: 'a'.repeat(64) }, envelope.operation), /сумма/);
});

test('automatic Scanner transfer passes the approved job ID and refuses a partial snapshot', async () => {
  const { receiveScannerRaw } = await import('../src/unified/scanner-channel.js');
  const jobId = 'synthetic-job';
  async function fetchSnapshot(snapshot) {
    const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
    const hash = await sha256(bytes);
    const client = {
      async send(action, args) {
        if (action === 'RAW_INFO') {
          assert.equal(args.jobId, jobId);
          return { id: crypto.randomUUID(), size: bytes.length, sha256: hash, limited: false, scope: 'STORAGE:1:' };
        }
        if (action === 'RAW_CHUNK') return { offset: 0, bytes: [...bytes] };
        return { released: true };
      },
    };
    return receiveScannerRaw(client, { importFile(file) { return file.name; } }, false, jobId);
  }
  assert.match(await fetchSnapshot(bridgeInventory()), /^scanner-/);
  await assert.rejects(() => fetchSnapshot({ ...bridgeInventory(), status: 'partial' }), /полноте/);
});
