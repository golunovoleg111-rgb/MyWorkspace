import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { bridgeInventory } from './web-edition-fixture.mjs';
import { centerFixture, BARCODE } from './completion-fixture.mjs';
import { readXlsxWorkbook } from '../src/product-catalog/xlsx.js';

const { chromium } = createRequire(import.meta.url)('playwright');
const url = process.env.MW_PREVIEW_URL ?? 'http://127.0.0.1:4173/MyWorkspace/';
const images = process.env.MW_SCREENSHOTS;
const browser = await chromium.launch({ executablePath: process.env.MW_CHROMIUM });
const instant = new Date();
instant.setSeconds(instant.getSeconds() - 15);
const source = centerFixture(instant.toISOString());
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
  const errors = [];
  const external = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.addInitScript(() => {
    window.google = { accounts: { oauth2: {
      hasGrantedAllScopes: () => true,
      initTokenClient: options => ({
        requestAccessToken: () => options.callback({ access_token: 'synthetic-only', expires_in: 420 }),
      }),
      revoke: (_, callback) => callback(),
    } } };
  });
  let googleReads = 0;
  await page.route('**/*', route => {
    const target = new URL(route.request().url());
    if (target.origin === new URL(url).origin) return route.continue();
    if (target.origin === 'https://sheets.googleapis.com') { googleReads++; return route.fulfill({ json: source }); }
    external.push(target.origin);
    return route.abort();
  });
  async function save(name) {
    if (!images) return;
    await mkdir(images, { recursive: true });
    await page.screenshot({ path: join(images, `MW-DEV-007_${name}.png`) });
  }
  await page.goto(url + '#library');
  const original = 'scanner-first-run.json';
  await page.locator('[data-library-file]').setInputFiles({
    name: original, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(bridgeInventory())),
  });
  const prepared = page.getByLabel('Тип выбранного файла');
  await prepared.waitFor();
  assert.equal(await prepared.inputValue(), 'FBS_INVENTORY');
  await page.getByRole('button', { name: 'Проверить и сохранить' }).click();
  await page.getByRole('button', { name: original, exact: true }).waitFor();
  await page.goto(url + '#decisions');
  await page.getByRole('heading', { name: 'Проверка ячеек A/B/C' }).waitFor();
  assert.equal(await page.getByLabel('Остаток офиса', { exact: true }).count(), 0);
  await page.goto(url + '#connections');
  const profile = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Google Sheets · профиль Beltanee', exact: true }) }).last();
  assert.equal(await profile.getByLabel('OAuth Client ID').isVisible(), false);
  await profile.getByRole('button', { name: 'Войти через Google' }).click();
  await profile.getByLabel('OAuth Client ID').fill('fixture.apps.googleusercontent.com');
  await profile.getByLabel('Ссылка или ID закрытой таблицы').fill(source.spreadsheetId);
  await profile.getByLabel('Схема источника').selectOption('data-center');
  await profile.getByRole('button', { name: 'Сохранить параметры' }).click();
  await profile.getByRole('button', { name: 'Войти через Google' }).click();
  await profile.getByRole('status').filter({ hasText: 'Обновлено' }).waitFor();
  assert.equal(googleReads, 1);
  await save('CONNECTIONS');
  await page.goto(url + '#home');
  await page.getByRole('link', { name: 'Ожидают упаковки' }).click();
  await page.locator('#assortment tbody').getByText(BARCODE, { exact: true }).waitFor();
  assert.equal(await page.locator('#assortment tbody tr').count(), 1);
  await page.locator('#assortment tbody').getByRole('link', { name: 'TEST-1' }).click();
  await page.getByRole('heading', { name: 'Физическое размещение' }).waitFor();

  await page.goto(url + '#supply-boxes');
  const picker = page.locator('#supply-boxes');
  await picker.getByLabel('Баркод и количество', { exact: false }).fill(BARCODE + ',7');
  await picker.getByLabel('Разрешить целые MIX-короба', { exact: false }).check();
  await picker.getByRole('button', { name: 'Проверить подбор' }).click();
  await picker.getByText('BOX-MIX', { exact: false }).waitFor();
  const draft = picker.getByRole('button', { name: 'Сохранить черновик FBO' });
  await draft.click();
  await picker.getByText('Черновик FBO сохранён.', { exact: false }).waitFor();
  await draft.click();
  await save('SUPPLY_SELECTION');
  await page.goto(url + '#work-plan');
  const plan = page.locator('#work-plan');
  await plan.getByRole('heading', { name: 'FBO · DRAFT' }).last().waitFor();
  const confirmation = plan.getByLabel('Основание подтверждения или снятия');
  await confirmation.first().fill('Синтетическая проверка');
  await plan.getByRole('button', { name: 'Заморозить после проверки' }).first().click();
  await plan.getByRole('heading', { name: 'FBO · FROZEN' }).waitFor();
  await confirmation.last().fill('Повторная попытка');
  await plan.getByRole('button', { name: 'Заморозить после проверки' }).click();
  await plan.getByRole('status').filter({ hasText: 'PHYSICAL_BOX_ALREADY_RESERVED' }).waitFor();
  await page.goto(url + '#supply-documents');
  const exported = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать сборочный XLSX · NOT_FOR_WB' }).click();
  const file = await exported;
  const [book] = readXlsxWorkbook(await readFile(await file.path()));
  assert.equal(book.name, 'NOT_FOR_WB');
  assert.equal([...book.rows.values()].slice(2).reduce((sum, row) => sum + Number(row.get('E').value), 0), 10);
  await save('FROZEN_DOCUMENTS');
  await page.goto(url + '#supply-tracking');
  const tracking = page.locator('#supply-tracking');
  await tracking.getByLabel('Подтверждённое количество изделий').fill('9');
  await tracking.getByLabel('Документ или основание сверки').fill('Синтетическая запись');
  await tracking.getByRole('button', { name: 'Зафиксировать факт исполнения' }).click();
  await tracking.getByText('План: 10 · факт: 9 · разница: -1.').waitFor();
  await save('TRACKING');
  await page.goto(url + '#trends');
  await page.locator('#trends').getByText('READ · Снимок', { exact: false }).waitFor();
  await save('TRENDS');
  const poll = page.waitForResponse(response => response.url().includes('values:batchGet'));
  await page.clock.fastForward(300_000);
  await poll;
  assert.equal(googleReads, 2);
  await page.clock.fastForward(121_000);
  await page.locator('#trends').getByText('STALE · Снимок', { exact: false }).waitFor();
  await page.getByRole('link', { name: 'Войти в Google' }).click();
  await profile.getByRole('status').filter({ hasText: 'Войдите в Google для чтения' }).waitFor();
  await profile.getByRole('button', { name: 'Отключить', exact: true }).click();
  await page.goto(url + '#trends');
  await page.getByRole('heading', { name: 'Снимок Google недоступен' }).waitFor();
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('Completion: Google expiry/logout, flag navigation, FBO draft/freeze/conflict, and NOT_FOR_WB workbook reconciliation passed.');
} finally { await browser.close(); }
