import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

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
    const extensionId = new URL(worker.url()).hostname;
    const workspace = await browser.newPage();
    await workspace.goto(process.env.MW_PREVIEW_URL + '#connections');
    await workspace.getByLabel('ID установленного Scanner Bridge').fill(extensionId);
    await workspace.getByRole('button', { name: 'Запросить сопряжение' }).click();
    await page.getByText('Запрос от 127.0.0.1:4173/MyWorkspace/.', { exact: false }).waitFor();
    assert.equal(await workspace.getByRole('button', { name: 'Полный сбор', exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Разорвать сопряжение' }).click();
    await workspace.getByText('Связь закрыта.', { exact: false }).waitFor();
  }
  console.log('Scanner Bridge loads as an unpacked MV3 extension in Chromium.');
} finally { await browser.close(); }
