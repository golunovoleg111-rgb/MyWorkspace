import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inventory } from './data-library-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const errors = [];

async function save(page, name) {
  if (screenshots) await page.screenshot({ path: join(screenshots, name), fullPage: true });
}

function upload(page, name, bytes) {
  return page.locator('[data-library-file]').setInputFiles({
    name, mimeType: 'application/json', buffer: bytes,
  });
}

function source(finished, extra = false) {
  const raw = { ...inventory(), finished_at: finished };
  if (extra) {
    raw.details[0].items.push({ ...raw.details[0].items[0], id: 901 });
    raw.details[0].total_added++;
    raw.details[0].remaining++;
    raw.boxes[0].total_added++;
    raw.boxes[0].remaining++;
  }
  return raw;
}

try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const nav = page.getByRole('navigation');
  const analytics = nav.getByRole('link', { name: 'Beltanee Analytics' });
  const library = nav.getByRole('link', { name: 'Библиотека' });
  const dashboard = page.locator('[data-analytics-dashboard]');
  const picker = page.getByLabel('Отчёт FBS Scanner');

  await page.goto(url + '#analytics');
  await page.getByRole('heading', { name: 'Отчётов пока нет' }).waitFor();
  assert.equal(await dashboard.locator('dl').count(), 0);
  await save(page, 'MW-DEV-003_EMPTY.png');
  await page.getByRole('link', { name: 'Перейти в библиотеку' }).click();
  await page.getByRole('heading', { name: 'Библиотека', exact: true }).waitFor();
  const imported = page.locator('[data-library-list] tbody tr');
  const feedback = page.locator('[data-library-feedback]');
  const recent = Buffer.from('\uFEFF' + JSON.stringify(source('2026-01-04T08:20:00Z', true), null, 2) + '\r\n');
  const older = Buffer.from(JSON.stringify(source('2026-01-03T08:20:00Z')));
  const partial = { ...source('2026-01-05T08:20:00Z'), boxes: [], details: [], replenishment: [], selected_count: 0 };
  for (const [name, bytes, count] of [
    ['Синтетика — новая.json', recent, 1],
    ['Синтетика — историческая.json', older, 2],
    ['Синтетика — неполная.json', Buffer.from(JSON.stringify(partial)), 3],
    ['Синтетика — карантин.json', Buffer.from('{"version":'), 4],
  ]) {
    await upload(page, name, bytes);
    await imported.nth(count - 1).waitFor();
    assert.match(await feedback.textContent(), /сохранён/);
  }

  // Seed the previous validator's persisted badge without changing the saved original.
  await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('MyWorkspace.DataLibrary');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const connection = open.result;
      const tx = connection.transaction('raw_reports', 'readwrite');
      const records = tx.objectStore('raw_reports');
      const query = records.getAll();
      query.onsuccess = () => {
        const staleRecord = query.result.find(report => report.file_name.includes('неполная'));
        records.put({ ...staleRecord, validation_status: 'ACCEPTED' });
      };
      tx.oncomplete = () => { connection.close(); resolve(); };
      tx.onabort = () => { connection.close(); reject(tx.error); };
    };
  }));

  await analytics.click();
  await page.getByText('Последняя валидная выгрузка в библиотеке.', { exact: false }).waitFor();
  assert.match(await page.locator('.analytics-filename').textContent(), /новая/);
  assert.match(await dashboard.locator('.analytics-highlights dd').first().textContent(), /2/);
  assert.equal(await page.locator('.analytics-progress').getAttribute('value'), '25');
  await save(page, 'MW-DEV-003_ANALYTICS.png');

  const choose = async word => {
    const option = picker.locator('option').filter({ hasText: word });
    await picker.selectOption(await option.getAttribute('value'));
  };
  await choose('историческая');
  await page.getByText('Исторический снимок.', { exact: false }).waitFor();
  assert.match(await dashboard.locator('.analytics-highlights dd').first().textContent(), /1/);
  await save(page, 'MW-DEV-003_HISTORICAL.png');

  await choose('неполная');
  await page.getByText('Пустая выгрузка не подтверждает, что склад пуст.').waitFor();
  assert.equal(await page.locator('.analytics-badge').textContent(), 'PARTIAL');
  assert.equal(await dashboard.locator('dl').count(), 0);
  await save(page, 'MW-DEV-003_PARTIAL.png');

  await choose('карантин');
  await page.getByText('В выгрузке обнаружены критические ошибки.', { exact: false }).waitFor();
  assert.equal(await page.locator('.analytics-badge').textContent(), 'QUARANTINE');
  assert.equal(await dashboard.locator('dl').count(), 0);

  await nav.getByRole('link', { name: 'Калькулятор остатков' }).click();
  await page.getByRole('heading', { name: 'Калькулятор остатков' }).waitFor();
  await library.click();
  await page.getByRole('button', { name: 'Синтетика — новая.json' }).click();
  const downloadEvent = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать оригинал' }).click();
  const download = await downloadEvent;
  assert.deepEqual(await readFile(await download.path()), recent);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url + '#analytics');
  await page.reload();
  await page.getByText('Последняя валидная выгрузка в библиотеке.', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  console.log('FBS snapshot browser checks passed.');
} finally {
  await browser.close();
}
