import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { workbook } from './product-catalog-fixture.mjs';
import { groups } from '../src/unified/routes.js';
import { inputBooks, bridgeInventory } from './web-edition-fixture.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const screenshots = process.env.MW_SCREENSHOTS;
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  const external = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (new URL(route.request().url()).origin === new URL(url).origin) return route.continue();
    external.push(route.request().url());
    return route.abort();
  });
  await page.goto(url + '#library');
  await page.getByLabel('Тип импорта').selectOption('PRODUCT_CATALOG');
  await page.locator('[data-library-file]').setInputFiles({
    name: 'catalog-synthetic.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(inputBooks().catalog),
  });
  await page.getByRole('button', { name: 'catalog-synthetic.xlsx', exact: true }).waitFor();
  await page.getByLabel('Тип импорта').selectOption('FBS_INVENTORY');
  await page.locator('[data-library-file]').setInputFiles({
    name: 'scanner-synthetic.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bridgeInventory())),
  });
  await page.getByRole('button', { name: 'scanner-synthetic.json', exact: true }).waitFor();

  for (const [id] of groups.flatMap(group => group[3])) {
    await page.goto(url + '#' + id);
    await page.locator('#' + id + ' h1').waitFor();
    assert.equal(await page.locator('#workspace-nav a[aria-current="page"]').count(), 1);
  }
  await page.goto(url + '#products');
  const firstProduct = page.locator('#products tbody a').first();
  const sku = await firstProduct.textContent();
  await firstProduct.click();
  await page.waitForURL(/#product\?sku=/);
  await page.waitForFunction(expected => {
    const row = document.querySelector('#product tbody tr');
    return row?.cells.length === 5 && row.cells[3].textContent === expected;
  }, sku);
  await page.getByRole('button', { name: 'Поиск', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Поисковый запрос' }).fill(sku);
  await page.getByRole('button', { name: 'Найти', exact: true }).click();
  await page.getByRole('dialog').getByRole('link').first().waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').count(), 0);

  await page.goto(url + '#converter');
  await page.getByLabel('Сборочный XLS / XLSX').setInputFiles({
    name: 'picking-synthetic.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: Buffer.from(workbook([{ name: 'Сборка', rows: [
      ['', '', 'Бренд', 'Наименование', 'Размер', 'Цвет', 'Артикул продавца'],
      ['', '', 'Beltanee', 'Синтетическое изделие', '00', 'Синий', 'TEST-1'],
      ['', '', 'BeltaneMan', 'Синтетическое изделие', '00', 'Синий', 'TEST-2'],
    ] }])),
  });
  await page.getByRole('button', { name: 'Подготовить лист A4' }).click();
  await page.getByLabel('Разбивка сборочного листа').selectOption('BeltaneMan');
  await page.locator('.unified-picking-print').getByText('TEST-2', { exact: true }).waitFor();
  assert.equal(await page.locator('.unified-picking-print tbody tr').count(), 1);
  const clicking = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать PDF A4' }).click();
  const printed = await clicking;
  const direct = (await import('node:fs/promises')).readFile(await printed.path());
  assert.equal((await direct).subarray(0, 5).toString(), '%PDF-');
  const pdf = await page.pdf({ preferCSSPageSize: true });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  assert.match(pdf.toString('latin1'), /\/Count 1\b/);

  const save = async name => {
    if (!screenshots) return;
    await mkdir(screenshots, { recursive: true });
    await page.screenshot({ path: join(screenshots, 'MW-DEV-007_' + name + '.png') });
  };
  for (const [route, name] of [
    ['home', 'HOME'], ['analytics', 'ANALYTICS'], ['product', 'PRODUCT'],
    ['decisions', 'DECISIONS'], ['settings', 'SETTINGS'], ['control', 'EVENING'], ['supply-demand', 'SUPPLY'], ['calculator', 'CALCULATOR'], ['library', 'DATA'],
  ]) {
    await page.goto(url + '#' + route);
    await page.locator('#' + route + ' h1').waitFor();
    if (route === 'home') await page.getByText('Складской снимок ·', { exact: false }).waitFor();
    if (route === 'analytics') await page.locator('[data-analytics-dashboard] dl').first().waitFor();
    if (route === 'product') await page.locator('#product tbody tr').first().waitFor();
    await save(name);
  }
  await page.goto(url + '#home');
  await page.getByRole('button', { name: 'Тёмная тема' }).click();
  await page.getByRole('button', { name: 'Свернуть меню' }).click();
  await page.reload();
  assert.equal(await page.locator('html').getAttribute('data-theme'), 'dark');
  assert.equal(await page.locator('html').getAttribute('data-sidebar'), 'compact');
  await save('DARK');
  for (const [width, height] of [[1920, 1080], [1440, 900], [1366, 768], [390, 844]]) {
    await page.setViewportSize({ width, height });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    if (width === 1920 || width === 1366) await save('DARK_' + width);
  }
  await page.getByRole('button', { name: 'Разделы' }).click();
  await page.getByRole('navigation', { name: 'Основная навигация' }).getByRole('link', { name: 'Товары' }).click();
  await page.locator('#products h1').waitFor();
  assert.equal(await page.getByRole('button', { name: 'Разделы' }).getAttribute('aria-expanded'), 'false');
  await save('MOBILE');
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('Unified workspace: 31 routes, source-backed SKU/search, keyboard dialog, themes and four viewports passed.');
} finally {
  await browser.close();
}
