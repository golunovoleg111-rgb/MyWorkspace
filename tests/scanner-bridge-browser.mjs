import { createRequire } from 'node:module';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const { chromium } = createRequire(import.meta.url)('playwright');
const path = resolve('dist-extension/scanner-bridge');
const browser = await chromium.launchPersistentContext(await mkdtemp(join(tmpdir(), 'mw-bridge-')), {
  executablePath: process.env.MW_CHROMIUM,
  args: ['--disable-extensions-except=' + path, '--load-extension=' + path],
  ignoreDefaultArgs: ['--disable-extensions'],
});
try {
  const worker = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker', { timeout: 5000 });
  const page = await browser.newPage();
  await page.goto(worker.url().replace(/open\.js$/, 'bridge.html'));
  await page.getByRole('heading', { name: 'Scanner Bridge' }).waitFor({ timeout: 5000 });
  await page.getByText('LIVE_PENDING', { exact: false }).waitFor();
  console.log('Scanner Bridge loads as an unpacked MV3 extension in Chromium.');
} finally { await browser.close(); }
