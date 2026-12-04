import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { zipSync } from 'fflate';
import { verifyWorkspaceUrl, WORKSPACE_URL } from '../extension/scanner-bridge/channel.js';

const output = new URL('../dist-extension/scanner-bridge/', import.meta.url);
const extension = new URL('../extension/scanner-bridge/', import.meta.url);
const parts = ['bridge.css', 'bridge.html', 'bridge.js', 'checkpoint-store.js', 'channel.js', 'engine.js', 'manifest.json', 'monitor.js', 'open.js'];
await mkdir(output, { recursive: true });
const inputs = parts.map(name => [name, new URL(name, extension)]);
inputs.push(['validate-fbs-inventory.js', new URL('../src/data-library/validate-fbs-inventory.js', import.meta.url)]);
const workspace = verifyWorkspaceUrl(process.env.VITE_MW_WORKSPACE_URL || WORKSPACE_URL);
const archive = {};
for (const [name, source] of inputs) {
  let bytes = await readFile(source);
  if (name === 'channel.js') {
    bytes = Buffer.from(bytes.toString().replace('WORKSPACE_URL = LOCAL_WORKSPACE', 'WORKSPACE_URL = ' + JSON.stringify(workspace.href)));
  }
  if (name === 'manifest.json') {
    const manifest = JSON.parse(bytes);
    manifest.externally_connectable.matches = [workspace.protocol + '//' + workspace.hostname + '/*'];
    bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  }
  await writeFile(new URL(name, output), bytes);
  archive['scanner-bridge/' + name] = bytes;
}
await writeFile(new URL('../Scanner-Bridge.zip', output), zipSync(archive, {
  mtime: new Date('2025-01-01T00:00:00Z'),
}));
console.log('Load unpacked from dist-extension/scanner-bridge or use dist-extension/Scanner-Bridge.zip.');
