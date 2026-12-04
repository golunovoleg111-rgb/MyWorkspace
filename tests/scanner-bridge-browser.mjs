import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { bridgeInventory } from './web-edition-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const path = resolve('dist-extension/scanner-bridge');
const browser = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), 'mw-bridge-')), {
  channel: 'chromium',
  executablePath: process.env.MW_CHROMIUM,
  headless: process.env.MW_BRIDGE_HEADED !== '1',
  args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
  ignoreDefaultArgs: ['--disable-extensions'],
});
try {
  const worker = browser.serviceWorkers().find(entry => entry.url().startsWith('chrome-extension://'))
    ?? await browser.waitForEvent('serviceworker', { predicate: entry => entry.url().startsWith('chrome-extension://'), timeout: 8000 });
  const page = await browser.newPage();
  await page.goto(worker.url().replace(/open\.js$/, 'bridge.html'));
  await page.getByRole('heading', { name: 'Scanner Bridge' }).waitFor({ timeout: 5000 });
  await page.getByText('LIVE_PENDING', { exact: false }).waitFor();
  if (process.env.MW_PREVIEW_URL) {
    const tab = browser.waitForEvent('page');
    await page.getByRole('button', { name: 'Открыть MyWorkspace и подключить Scanner' }).click();
    const workspace = await tab;
    await page.getByText('Запрос от 127.0.0.1:4173/MyWorkspace/.', { exact: false }).waitFor();
    assert.equal(await workspace.getByRole('button', { name: 'Полный сбор', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Разорвать сопряжение' }).click();
    await workspace.getByText('Связь закрыта.', { exact: false }).waitFor();
    await workspace.close();
    const origin = 'https://fbswb.tiovskiy.ru';
    const inventory = { ...bridgeInventory(), finished_at: '2026-03-01T10:10:00Z' };
    await page.evaluate(async ({ origin, inventory }) => {
      const moduleUrl = chrome.runtime.getURL('checkpoint-store.js');
      const { createCheckpointStore } = await import(moduleUrl);
      const store = createCheckpointStore(indexedDB, IDBKeyRange);
      const scope = 'STORAGE:1:';
      await store.state('config', { origin, scope, envelope: 'array' });
      await store.saveJob({ id: 'synthetic-completed', scope, origin, phase: 'done', snapshot: inventory });
    }, { origin, inventory });
    await page.reload();
    await page.locator('#progress').filter({ hasText: 'Статус completed' }).waitFor();
    await page.getByLabel('Авторизованная вкладка').evaluate(select => select.append(new Option('Синтетический кабинет', '701')));
    for (const expected of ['Оригинал сохранён', 'Этот оригинал уже сохранён']) {
      const opening = browser.waitForEvent('page');
      await page.getByRole('button', { name: 'Открыть MyWorkspace и подключить Scanner' }).click();
      const receiver = await opening;
      await page.getByText('Запрос от 127.0.0.1:4173/MyWorkspace/.', { exact: false }).waitFor();
      await page.getByLabel('Разрешить автоматический приём завершённого снимка', { exact: false }).check();
      await page.getByRole('button', { name: 'Подтвердить сопряжение для выбранной организации' }).click();
      await receiver.getByRole('status').filter({ hasText: expected }).waitFor();
      await receiver.close();
    }

  }
  console.log('Scanner Bridge MV3: trusted initiation and confirmation, queued RAW delivery and deduplication.');
} finally { await browser.close(); }
