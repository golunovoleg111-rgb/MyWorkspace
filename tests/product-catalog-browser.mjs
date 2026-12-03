import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { product, workbook, headings } from './product-catalog-fixture.mjs';
import { inventory } from './data-library-fixture.mjs';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

try {
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(message.text());
  });
  const picker = page.locator('[data-library-file]');
  const source = page.getByLabel('Тип импорта');
  const feedback = page.locator('[data-library-feedback]');
  const reports = page.locator('[data-library-list] tbody tr');
  const card = page.locator('[data-library-report]');

  await page.goto(url + '#library');
  await page.getByText('Отчётов пока нет.', { exact: false }).waitFor();
  assert.match(await picker.getAttribute('accept'), /\.json/);
  const fbs = Buffer.from(JSON.stringify(inventory()));
  await picker.setInputFiles({ name: 'Учебный снимок.json', mimeType: 'application/json', buffer: fbs });
  await page.getByRole('button', { name: 'Учебный снимок.json' }).waitFor();
  assert.match(await card.textContent(), /ACCEPTED/);

  await source.selectOption('PRODUCT_CATALOG');
  assert.match(await picker.getAttribute('accept'), /\.xlsx/);
  const rows = [headings, ...Array.from({ length: 2000 }, (_, index) => product(index + 1))];
  const bytes = Buffer.from(workbook([{ name: 'Учебная номенклатура', rows }]));
  const file = { name: 'Синтетический каталог.xlsx', mimeType: XLSX, buffer: bytes };
  await picker.setInputFiles(file);
  const preview = page.locator('.library-catalog-preview');
  await preview.getByText(/Показано 25 из 2000/).waitFor();
  assert.equal(await reports.count(), 2);
  assert.match(await card.textContent(), /Дата исходных данных неизвестна/);
  assert.match(await card.textContent(), /PRODUCT_CATALOG/);
  assert.match(await card.textContent(), /ACCEPTED/);
  if (screenshots) {
    await page.screenshot({ path: join(screenshots, 'MW-DEV-004_LIBRARY.png') });
  }

  const search = preview.getByRole('searchbox');
  await search.fill('0000000002000');
  await preview.getByText(/Показано 1 из 1/).waitFor();
  assert.match(await preview.locator('tbody').textContent(), /TEST-2000/);
  await search.fill('TEST-1999');
  assert.match(await preview.locator('tbody').textContent(), /0000000001999/);
  await search.fill('42 / рост 164');
  await preview.getByText(/Показано 25 из 2000/).waitFor();
  await search.fill('omega-unknown');
  await preview.getByText('Совпадений нет.').waitFor();
  await search.fill('0000000002000');
  if (screenshots) await card.screenshot({ path: join(screenshots, 'MW-DEV-004_CATALOG.png') });

  await picker.setInputFiles(file);
  await feedback.getByText('Этот файл уже импортирован.', { exact: false }).waitFor();
  assert.equal(await reports.count(), 2);

  const corrupt = { ...file, name: 'Пустой каталог.xlsx', buffer: Buffer.from(workbook([{ name: 'Пустой', rows: [headings] }])) };
  await picker.setInputFiles(corrupt);
  await page.getByRole('button', { name: corrupt.name }).waitFor();
  assert.match(await card.textContent(), /PARTIAL/);
  assert.equal(await card.locator('.library-catalog-preview').count(), 0);

  await page.reload();
  await page.getByRole('button', { name: file.name }).click();
  await preview.getByText(/Показано 25 из 2000/).waitFor();
  assert.equal(await reports.count(), 3);
  const downloaded = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать оригинал' }).click();
  const download = await downloaded;
  assert.equal(download.suggestedFilename(), file.name);
  assert.deepEqual(await readFile(await download.path()), bytes);

  await page.getByRole('navigation').getByRole('link', { name: 'Beltanee Analytics' }).click();
  await page.getByText('Последняя валидная выгрузка в библиотеке.', { exact: false }).waitFor();
  const options = page.getByLabel('Отчёт FBS Scanner').locator('option');
  assert.equal(await options.count(), 1);
  assert.match(await options.textContent(), /Учебный снимок.json/);
  assert.deepEqual(errors, []);
  console.log('Product catalog browser checks passed: 2000 rows, search, one registry, reload and original bytes.');
} finally {
  await browser.close();
}
