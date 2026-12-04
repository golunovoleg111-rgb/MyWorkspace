import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { createJob } from '../extension/scanner-bridge/engine.js';
import { bridgeInventory } from './web-edition-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const source = await readFile(new URL('../extension/scanner-bridge/checkpoint-store.js', import.meta.url), 'utf8');
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';

try {
  const page = await browser.newPage();
  await page.goto(url);
  const old = createJob('STORAGE:1:', 'legacy-checkpoint', '2026-03-01T04:30:00Z');
  const inventory = bridgeInventory();
  old.snapshot.boxes = inventory.boxes;
  old.snapshot.details = inventory.details.slice(0, 1);
  await page.evaluate(async legacy => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('MyWorkspace.ScannerBridge', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('state');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('state', 'readwrite');
      tx.objectStore('state').put(legacy, 'job');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }, old);

  async function check(argumentsList) {
    return page.evaluate(async ({ source, ...fixtures }) => {
      const location = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      try {
        const { createCheckpointStore } = await import(location);
        const store = createCheckpointStore(indexedDB, IDBKeyRange);
        const job = await store.readJob();
        if (fixtures.append) {
          job.snapshot.details.push(fixtures.append);
          await store.saveJob(job);
          job.snapshot.details.pop();
          let rejected = false;
          try { await store.saveJob(job); } catch { rejected = true; }
          if (!rejected) throw new Error('Checkpoint data loss was permitted.');
        }
        if (fixtures.completed) {
          const finished = { ...job, origin: 'https://scanner.invalid', phase: 'done',
            snapshot: { ...job.snapshot, status: 'completed', finished_at: '2026-03-01T04:35:00Z' } };
          await store.saveJob(finished);
          const partial = { ...job, id: 'later-partial', origin: finished.origin, phase: 'details',
            snapshot: { ...job.snapshot, status: 'partial' } };
          await store.saveJob(partial);
          return {
            queued: await store.readCompleted(job.scope, finished.origin),
            other: (await store.readCompleted('STORAGE:2:', finished.origin)) ?? null,
          };
        }
        if (fixtures.reset) await store.saveJob(null, { origin: 'https://scanner.invalid', scope: job.scope });
        return (await store.readJob()) ?? null;
      } finally { URL.revokeObjectURL(location); }
    }, { source, ...argumentsList });
  }

  const saved = await check({ append: inventory.details[1] });
  assert.equal(saved.snapshot.details.length, 2);
  assert.deepEqual(saved.snapshot.boxes, old.snapshot.boxes);
  await page.reload();
  const resumed = await check({});
  assert.deepEqual(resumed, saved);
  const { queued, other } = await check({ completed: true });
  assert.equal(queued.id, 'legacy-checkpoint');
  assert.equal(queued.snapshot.status, 'completed');
  assert.equal(queued.snapshot.details.length, 2);
  assert.equal(other, null);
  assert.equal(await check({ reset: true }), null);
  console.log('Scanner checkpoint IndexedDB: legacy migration, append, rollback, reload, reset passed.');
} finally { await browser.close(); }
