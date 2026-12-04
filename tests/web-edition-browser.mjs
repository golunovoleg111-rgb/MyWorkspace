import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inputBooks, bridgeInventory, TEST_WAREHOUSE, PRIVATE_CANARY } from './web-edition-fixture.mjs';
import { createResultsWorkbook } from '../src/stock-calculator-xlsx.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const screenshotPrefix = process.env.MW_SCREENSHOT_PREFIX ?? 'MW-DEV-006';
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const BOOKS = inputBooks();

try {
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  const externalRequests = [];
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(url).origin) return route.continue();
    externalRequests.push(route.request().url());
    return route.abort();
  });
  page.on('pageerror', error => errors.push(error.message));
  if (screenshots) await mkdir(screenshots, { recursive: true });
  await page.goto(url + '#library');
  const source = page.getByLabel('Тип импорта');
  const picker = page.locator('[data-library-file]');
  const names = {
    office: ['FBS_ZONE_STOCK', 'Остаток офиса'],
    warehouse2: ['FBS_ZONE_STOCK', 'Остаток склада №2'],
    catalog: ['PRODUCT_CATALOG', 'Каталог'],
    wb: ['WB_FBS_STOCK', 'Заявленные остатки WB FBS'],
    fbo: ['WB_FBO_STOCK', 'WB FBO'],
    orders: ['WB_FBS_ORDERS', 'Задания WB FBS'],
  };
  for (const [key, [type]] of Object.entries(names)) {
    await source.selectOption(type);
    if (type === 'FBS_ZONE_STOCK') await page.getByLabel('Рабочая зона').selectOption(key);
    await picker.setInputFiles({ name: `${key}.xlsx`, mimeType: XLSX, buffer: Buffer.from(BOOKS[key]) });
    await page.getByRole('button', { name: `${key}.xlsx`, exact: true }).waitFor();
    assert.match(await page.locator('[data-library-report]').textContent(), /ACCEPTED/);
  }
  await source.selectOption('FBS_INVENTORY');
  await picker.setInputFiles({
    name: 'scanner-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bridgeInventory())),
  });
  await page.getByRole('button', { name: 'scanner-synthetic.json', exact: true }).waitFor();
  await page.goto(url + '#analytics');
  await page.getByText('Расширенная сверка отчётов', { exact: true }).click();
  async function select(label, name, section = '#analytics') {
    const field = page.locator(section).getByLabel(label, { exact: true });
    const target = field.locator('option').filter({ hasText: name });
    await target.waitFor({ state: 'attached' });
    const value = await target.getAttribute('value');
    assert.ok(value, name);
    const selected = await field.selectOption(value);
    assert.deepEqual(selected, [value], name);
    return field;
  }
  for (const [name, [, label]] of Object.entries(names)) await select(label, `${name}.xlsx`);
  await select('Полный снимок Scanner JSON', 'scanner-synthetic.json');
  await page.getByRole('button', { name: 'Построить диагностический обзор' }).click();
  await page.getByText('Диагностика по выбранным наблюдениям.', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'Задания' }).click();
  assert.match(await page.locator('.web-data').innerText(), /UNIQUE/);
  assert.ok(!(await page.locator('body').innerText()).includes(PRIVATE_CANARY));
  await page.getByRole('button', { name: 'Остатки FBO' }).click();
  assert.match(await page.locator('.web-data').innerText(), /SEMANTICS_PENDING/);
  assert.match(await page.locator('.web-data').innerText(), /Условный итог FBO/);
  if (screenshots) await page.screenshot({ path: join(screenshots, `${screenshotPrefix}_ANALYTICS.png`), fullPage: true });

  await page.goto(url + '#control');
  const host = page.locator('#control');
  await host.getByText('Уточнить источники и отсечки', { exact: true }).click();
  await host.getByText('Дополнительные отчёты для сверки', { exact: true }).click();
  await host.getByText('Кабинет, шаблон и правила WB', { exact: true }).click();
  const utc = new Date(Date.now() + 180 * 60_000 - 3 * 60_000).toISOString().slice(0, 16);
  for (const [name, [, label]] of Object.entries(names)) {
    const field = await select(label, `${name}.xlsx`, '#control');
    if (name === 'fbo') continue;
    // Changing a selection clears old confirmations, so fill dates after all selections.
    assert.ok(await field.inputValue(), name);
  }
  for (const field of await host.getByLabel('Подтверждённый кабинет источника').all()) await field.fill('Учебный кабинет');
  for (const field of await host.getByLabel('Фактическая дата источника (МСК)').all()) await field.fill(utc);
  const recalc = host.getByRole('button', { name: 'Проверить вечерний расчёт' });
  await recalc.click();
  await host.getByText('НЕ ДЛЯ WB ·', { exact: false }).waitFor();
  assert.equal(await host.getByRole('button', { name: 'Подтвердить скачивание XLSX WB' }).count(), 0);

  await host.getByLabel('Кабинет выбранного набора').fill('Учебный кабинет');
  await host.getByLabel('Склад продавца в заданиях').fill(TEST_WAREHOUSE);
  await host.getByLabel('Допустимый разрыв, мин').fill('10');
  await host.getByLabel('Допустимый возраст, мин').fill('30');
  await host.getByLabel('Отметка оператора').fill('Учебный оператор');
  await host.getByLabel('Основание подтверждений').fill('Синтетическая проверка');
  await host.getByLabel('Режим WB', { exact: true }).selectOption('patch');
  await host.getByLabel('Актуальный XLSX-шаблон WB').setInputFiles({
    name: 'synthetic-template.xlsx', mimeType: XLSX, buffer: Buffer.from(createResultsWorkbook([])),
  });
  for (const box of await host.getByRole('checkbox').all()) await box.check();
  await recalc.click();
  await page.waitForFunction(() => /^(Готовность подтверждена|НЕ ДЛЯ WB)/.test(document.querySelector('#control .web-status').textContent));
  assert.match(await host.locator('.web-status').textContent(), /Готовность подтверждена оператором/);
  const run = page.waitForEvent('download');
  page.once('dialog', dialog => dialog.accept());
  await host.getByRole('button', { name: 'Подтвердить скачивание XLSX WB' }).click();
  const file = await run;
  assert.deepEqual(await readFile(await file.path()), Buffer.from(createResultsWorkbook([{ barcode: '0000000000001', quantity: 0 }])));
  await host.getByRole('button', { name: 'Сохранить запуск' }).click();
  await host.getByRole('button', { name: 'Скачать последний манифест' }).waitFor();
  await page.reload();
  await host.getByRole('button', { name: 'Скачать последний манифест' }).waitFor();
  for (const width of [1366, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const actual = await page.evaluate(() => document.documentElement.scrollWidth);
    const overflowing = actual === width ? [] : await page.evaluate(() => [...document.querySelectorAll('#control *')]
      .filter(el => el.getBoundingClientRect().right > document.documentElement.clientWidth && !el.closest('.analytics-table-wrap'))
      .map(el => [el.tagName, el.className, Math.round(el.getBoundingClientRect().right)]).slice(0, 20));
    assert.equal(actual, width, JSON.stringify(overflowing));
  }
  if (screenshots) await page.screenshot({ path: join(screenshots, `${screenshotPrefix}_MOBILE.png`), fullPage: true });
  await page.setViewportSize({ width: 1366, height: 900 });
  await page.goto(url + '#library');
  await page.getByRole('button', { name: 'office.xlsx', exact: true }).click();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Удалить локальный отчёт' }).click();
  await page.getByText('Отчёт используется в истории расчётов.', { exact: false }).waitFor();
  await page.getByRole('button', { name: 'fbo.xlsx', exact: true }).click();
  // Save-run records every selected source including FBO; this deletion is also blocked.
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Удалить локальный отчёт' }).click();
  await page.getByText('Отчёт используется в истории расчётов.', { exact: false }).waitFor();
  const anonReady = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать обезличенный реестр' }).click();
  const anon = JSON.parse(await readFile(await (await anonReady).path(), 'utf8'));
  assert.ok(anon.rows.length >= 7);
  assert.deepEqual(Object.keys(anon.rows[0]), ['type', 'zone', 'status', 'errors', 'warnings', 'incomplete']);
  assert.ok(!JSON.stringify(anon).includes('office.xlsx'));
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(errors, []);
  console.log('Web Edition browser: all seven sources, diagnostic gate, approved synthetic explicit zero, history reload and three viewport widths passed.');
} finally {
  await browser.close();
}
