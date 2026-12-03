import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { inventory } from './data-library-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const executablePath = process.env.MW_CHROMIUM;
const browser = await chromium.launch({ executablePath });
const errors = [];

async function waitFor(check) {
  const deadline = Date.now() + 10_000;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the library view');
}

async function library(page) {
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  await page.goto(url + '#library');
  await page.getByRole('button', { name: 'Импортировать файл' }).waitFor();
  await waitFor(() => page.getByRole('button', { name: 'Импортировать файл' }).isEnabled());
}

function importFile(page, name, buffer) {
  return page.locator('[data-library-file]').setInputFiles({ name, mimeType: 'application/json', buffer });
}

async function waitForFeedback(page, expected) {
  const status = page.locator('[data-library-feedback]');
  await waitFor(async () => (await status.textContent()).includes(expected));
}

function rows(page) {
  return page.locator('.library-table tbody tr');
}

async function download(page) {
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать оригинал' }).click();
  const file = await event;
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

async function screenshot(page, filename, locator) {
  if (!screenshots) return;
  await mkdir(screenshots, { recursive: true });
  const path = join(screenshots, filename);
  if (locator) await locator.screenshot({ path });
  else await page.screenshot({ path, fullPage: true });
}

try {
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const page = await context.newPage();
  const concurrent = await context.newPage();
  await Promise.all([library(page), library(concurrent)]);
  assert.match(await page.locator('.library-empty').textContent(), /Отчётов пока нет/);
  await screenshot(page, 'MW-DEV-002_LIBRARY.png');

  const name = 'Синтетика — склад.json';
  const original = Buffer.from('\uFEFF' + JSON.stringify(inventory(), null, 2) + '\r\n');
  await Promise.all([importFile(page, name, original), importFile(concurrent, name, original)]);
  await Promise.all([page, concurrent].map(tab => waitFor(async () => await rows(tab).count() === 1)));
  const concurrentMessages = await Promise.all([page, concurrent].map(tab => tab.locator('[data-library-feedback]').textContent()));
  assert.equal(concurrentMessages.filter(message => message.includes('уже импортирован')).length, 1);
  assert.equal(concurrentMessages.filter(message => message.includes('Оригинал сохранён')).length, 1);
  const card = page.locator('[data-library-report]');
  assert.match(await card.textContent(), /ACCEPTED/);
  assert.ok((await card.textContent()).includes(createHash('sha256').update(original).digest('hex')));
  const acceptedDownload = await download(page);
  assert.equal(acceptedDownload.name, name);
  assert.deepEqual(acceptedDownload.bytes, original);
  await screenshot(page, 'MW-DEV-002_IMPORTED_REPORT.png');

  const partial = inventory();
  partial.details.shift();
  partial.replenishment.shift();
  partial.errors.push({ message: 'synthetic detail timeout' });
  await importFile(page, name, Buffer.from(JSON.stringify(partial)));
  await waitForFeedback(page, 'Оригинал сохранён');
  assert.equal(await rows(page).count(), 2);
  assert.match(await card.textContent(), /PARTIAL/);
  assert.match(await card.textContent(), /Отсутствует ответ о пополнении/);
  await screenshot(page, 'MW-DEV-002_VALIDATION.png', card);

  const corrupt = Buffer.from('{"version":"1.2",');
  await importFile(page, 'Синтетика — повреждённый.json', corrupt);
  await waitForFeedback(page, 'Оригинал сохранён');
  assert.match(await card.textContent(), /QUARANTINE/);
  assert.deepEqual((await download(page)).bytes, corrupt);

  await page.getByRole('searchbox').fill('склад');
  assert.equal(await rows(page).count(), 2);
  await page.getByLabel('Статус проверки', { exact: true }).selectOption('PARTIAL');
  assert.equal(await rows(page).count(), 1);
  await page.getByRole('searchbox').fill('');
  await page.getByLabel('Статус проверки', { exact: true }).selectOption('');

  const large = inventory();
  const itemCount = 61_000;
  const sample = large.details[0].items[0];
  large.details[0].items = Array.from({ length: itemCount }, (_, index) => ({
    ...sample, id: 1000 + index,
    product_name: 'Тестовое изделие — синтетическая строка замера размера файла',
  }));
  large.details[0].total_added = large.details[0].remaining = itemCount;
  large.details[0].total_picked = 0;
  large.boxes[0].total_added = large.boxes[0].remaining = itemCount;
  const bigFile = Buffer.from(JSON.stringify(large));
  assert.ok(bigFile.length >= 15 * 1024 * 1024);
  await importFile(page, 'Синтетика — большой файл.json', bigFile);
  await waitForFeedback(page, 'Оригинал сохранён');
  assert.match(await card.textContent(), /ACCEPTED/);

  await page.reload();
  await waitFor(async () => await rows(page).count() === 4);
  await page.getByRole('button', { name: 'Синтетика — большой файл.json' }).click();
  assert.deepEqual((await download(page)).bytes, bigFile);
  await page.getByLabel('Статус проверки', { exact: true }).selectOption('ACCEPTED');
  await page.getByRole('button', { name, exact: true }).click();
  assert.deepEqual((await download(page)).bytes, original);
  await page.getByLabel('Статус проверки', { exact: true }).selectOption('');

  await page.evaluate(() => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'raw_reports') throw new DOMException('Synthetic quota failure', 'QuotaExceededError');
      return add.apply(this, args);
    };
  });
  await importFile(page, 'Синтетика — квота.json', Buffer.from(JSON.stringify({ ...inventory(), note: 'quota' })));
  await page.getByRole('alert').filter({ hasText: 'Недостаточно места' }).waitFor();
  assert.equal(await rows(page).count(), 4);
  assert.equal(await page.locator('[data-library-feedback]').isVisible(), false);
  const originalsCount = await page.evaluate(() => new Promise((resolve, reject) => {
    const open = indexedDB.open('MyWorkspace.DataLibrary');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const connection = open.result;
      const tx = connection.transaction('raw_originals');
      const count = tx.objectStore('raw_originals').count();
      tx.oncomplete = () => { connection.close(); resolve(count.result); };
      tx.onabort = () => { connection.close(); reject(tx.error); };
    };
  }));
  assert.equal(originalsCount, 4);

  await page.getByRole('navigation').getByRole('link', { name: 'Калькулятор остатков' }).click();
  await page.getByRole('heading', { name: 'Калькулятор остатков' }).waitFor();
  await page.getByRole('navigation').getByRole('link', { name: 'Библиотека' }).click();
  assert.equal(await rows(page).count(), 4);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
  console.log(`Library browser checks passed. Large synthetic original: ${bigFile.byteLength} bytes.`);
} finally {
  await browser.close();
}
