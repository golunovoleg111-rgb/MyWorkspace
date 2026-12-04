import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { zipSync } from 'fflate';

const output = new URL('../dist-extension/scanner-bridge/', import.meta.url);
const extension = new URL('../extension/scanner-bridge/', import.meta.url);
const parts = ['bridge.css', 'bridge.html', 'bridge.js', 'checkpoint-store.js', 'channel.js', 'engine.js', 'manifest.json', 'open.js'];
await mkdir(output, { recursive: true });
const inputs = parts.map(name => [name, new URL(name, extension)]);
inputs.push(['validate-fbs-inventory.js', new URL('../src/data-library/validate-fbs-inventory.js', import.meta.url)]);
const archive = {};
for (const [name, source] of inputs) {
  await copyFile(source, new URL(name, output));
  archive['scanner-bridge/' + name] = await readFile(source);
}
await writeFile(new URL('../Scanner-Bridge.zip', output), zipSync(archive, {
  mtime: new Date('2025-01-01T00:00:00Z'),
}));
console.log('Load unpacked from dist-extension/scanner-bridge or use dist-extension/Scanner-Bridge.zip.');
