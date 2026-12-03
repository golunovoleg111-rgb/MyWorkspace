import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { inventory } from './data-library-fixture.mjs';
import { stockWorkbook, scannerHeaders, wbHeaders, scannerRow, wbRow } from './fbs-stock-fixture.mjs';
import { workbook } from './product-catalog-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function download(page) {
  const event = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать оригинал' }).click();
  const file = await event;
  return { name: file.suggestedFilename(), bytes: await readFile(await file.path()) };
}

async function screenshot(locator, filename) {
  if (screenshots) await locator.screenshot({ path: join(screenshots, filename) });
}

function upload(page, name, bytes, mimeType = XLSX) {
  return page.locator('[data-library-file]').setInputFiles({ name, mimeType, buffer: Buffer.from(bytes) });
}

try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  context.on('page', tab => {
    tab.on('pageerror', error => errors.push(error.message));
    tab.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  });
  const page = await context.newPage();
  const second = await context.newPage();
  const source = page.getByLabel('Тип импорта');
  const zone = page.getByLabel('Рабочая зона');
  const feedback = page.locator('[data-library-feedback]');
  const alert = page.locator('[data-library-error]');
  const reports = page.locator('[data-library-list] tbody tr');
  const card = page.locator('[data-library-report]');
  const preview = card.locator('.library-catalog-preview');
  await Promise.all([page.goto(url + '#library'), second.goto(url + '#library')]);

  await source.selectOption('FBS_ZONE_STOCK');
  await page.getByRole('button', { name: 'Импортировать файл' }).click();
  await alert.filter({ hasText: 'Перед импортом выберите рабочую зону' }).waitFor();
  await zone.selectOption('office');

  const scanner = Buffer.from(stockWorkbook([scannerHeaders, ...Array.from({ length: 600 }, (_, i) => scannerRow(i+1, i%3))]));
  const scannerName = 'Учебный Scanner.xlsx';
  await upload(page, scannerName, scanner);
  await preview.getByText('Показано 25 из 600', { exact: false }).waitFor();
  assert.match(await card.textContent(), /Учётный остаток зоны600/);
  assert.match(await card.textContent(), /Рабочая зонаОфис/);
  assert.match(await card.textContent(), /Подтверждена пользователем/);
  assert.match(await card.textContent(), /Дата исходных данных неизвестна/);
  await preview.getByRole('searchbox').fill('8800000000600');
  await preview.getByText('Показано 1 из 1', { exact: false }).waitFor();
  await screenshot(card, 'MW-DEV-005_SCANNER.png');

  await upload(page, scannerName, scanner);
  await feedback.filter({ hasText: 'уже импортирован' }).waitFor();
  assert.equal(await reports.count(), 1);
  await zone.selectOption('warehouse2');
  await upload(page, scannerName, scanner);
  await alert.filter({ hasText: 'Конфликт назначения зоны' }).waitFor();
  assert.match(await alert.textContent(), /Офис.*Склад №2/);
  assert.equal(await reports.count(), 1);
  await screenshot(page, 'MW-DEV-005_ZONE_CONFLICT.png');

  // Concurrent imports of another original in two distinct zones.
  const secondType = second.getByLabel('Тип импорта');
  const secondZone = second.getByLabel('Рабочая зона');
  await secondType.selectOption('FBS_ZONE_STOCK');
  await secondZone.selectOption('office');
  const race = stockWorkbook([scannerHeaders, scannerRow(701, 5)]);
  await Promise.all([upload(page, 'Учебная гонка.xlsx', race), upload(second, 'Учебная гонка.xlsx', race)]);
  await Promise.all([page, second].map(tab => tab.getByRole('button', { name: 'Импортировать файл' }).waitFor()));
  const outcomes = await Promise.all([page, second].map(async tab => {
    const locator = tab.locator('[data-library-error]:visible, [data-library-feedback]:visible').filter({
      hasText: /Конфликт назначения зоны|Оригинал сохранён и проверен/,
    });
    await locator.waitFor();
    return locator.textContent();
  }));
  assert.equal(outcomes.filter(text => text.includes('Конфликт назначения зоны')).length, 1);
  assert.equal(outcomes.filter(text => text.includes('Оригинал сохранён')).length, 1);

  await page.reload();
  await page.getByRole('button', { name: scannerName }).click();
  assert.equal(await reports.count(), 2);
  assert.match(await card.textContent(), /Рабочая зонаОфис/);
  assert.deepEqual(await download(page), { name: scannerName, bytes: scanner });

  const wb = Buffer.from(stockWorkbook([wbHeaders, ...Array.from({ length: 1200 }, (_, i) => wbRow(i+1, i%4))], { dimension: 'A1' }));
  const wbName = 'Учебный остаток WB FBS.xlsx';
  await source.selectOption('WB_FBS_STOCK');
  assert.equal(await zone.isVisible(), false);
  await upload(page, wbName, wb);
  await preview.getByText('Показано 25 из 1200', { exact: false }).waitFor();
  assert.match(await card.textContent(), /Склад продавца и кабинет не подтверждены/);
  assert.match((await card.textContent()).replace(/\s/g, ''), /ЗаявленныйостатокWBFBS1800/);
  assert.match(await card.textContent(), /Строки с явным нулём300/);
  await preview.getByRole('searchbox').fill('STOCK-TEST-1200');
  await preview.getByText('Показано 1 из 1', { exact: false }).waitFor();
  assert.match(await preview.locator('tbody').textContent(), /0000000001200/);
  await preview.getByRole('searchbox').fill('42 / рост 164');
  await preview.getByText('Показано 25 из 1200', { exact: false }).waitFor();
  await preview.getByRole('searchbox').fill('STOCK-TEST-1200');
  await screenshot(card, 'MW-DEV-005_WB.png');

  const incompleteName = 'Учебный неполный отчёт.xlsx';
  await upload(page, incompleteName, stockWorkbook([wbHeaders, [null, wbRow(2, 9)[1]]]));
  await page.getByRole('button', { name: incompleteName }).waitFor();
  assert.match(await card.textContent(), /PARTIAL/);
  assert.match(await card.textContent(), /Неидентифицированные единицы9/);
  assert.equal(await card.getByText('Заявленный остаток WB FBS', { exact: true }).count(), 0);
  assert.equal(await preview.count(), 0);

  await page.reload();
  await page.getByRole('button', { name: wbName }).click();
  assert.deepEqual(await download(page), { name: wbName, bytes: wb });
  await source.selectOption('PRODUCT_CATALOG');
  await upload(page, 'Учебная номенклатура.xlsx', workbook());
  await card.getByRole('heading', { name: 'Номенклатура', exact: true }).waitFor();
  await source.selectOption('FBS_INVENTORY');
  await upload(page, 'Учебный снимок.json', JSON.stringify(inventory()), 'application/json');
  await page.getByRole('button', { name: 'Учебный снимок.json' }).waitFor();

  const nav = page.getByRole('navigation');
  await nav.getByRole('link', { name: 'Beltanee Analytics' }).click();
  await page.getByText('Последняя валидная выгрузка в библиотеке.', { exact: false }).waitFor();
  assert.equal(await page.getByLabel('Отчёт FBS Scanner').locator('option').count(), 1);
  await nav.getByRole('link', { name: 'Калькулятор остатков' }).click();
  await page.getByRole('heading', { name: 'Калькулятор остатков' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('FBS stock browser checks passed: 600 Scanner / 1200 WB rows, conflict and race, search, reload and original bytes.');
} finally {
  await browser.close();
}
