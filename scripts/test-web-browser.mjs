import { spawn } from 'node:child_process';
import { once } from 'node:events';

const origin = 'http://127.0.0.1:4173';
const server = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', '4173', '--strictPort'], { stdio: 'inherit' });
try {
  const url = origin + '/MyWorkspace/';
  for (let attempt = 0; ; attempt++) {
    if (server.exitCode !== null) throw new Error('Production preview failed to start.');
    if (await fetch(url).then(response => response.ok).catch(() => false)) break;
    if (attempt === 39) throw new Error('Production preview startup timed out.');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  const suites = ['checkpoint-storage', 'data-library', 'fbs-snapshot', 'product-catalog', 'fbs-stock', 'web-edition', 'unified', 'completion'];
  if (process.env.MW_TEST_MV3 === '1') suites.push('scanner-bridge');
  for (const suite of suites) {
    const child = spawn(process.execPath, [`tests/${suite}-browser.mjs`], {
      stdio: 'inherit', env: { ...process.env, MW_PREVIEW_URL: url },
    });
    const [exit, signal] = await once(child, 'exit');
    if (exit !== 0) throw new Error(`${suite} browser suite failed (${signal ?? exit}).`);
  }
} finally { server.kill(); }
