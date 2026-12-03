import { cp, mkdir } from 'node:fs/promises';
const output = new URL('../dist-extension/scanner-bridge/', import.meta.url);
await mkdir(output, { recursive: true });
await cp(new URL('../extension/scanner-bridge/', import.meta.url), output, { recursive: true });
await cp(new URL('../src/data-library/validate-fbs-inventory.js', import.meta.url), new URL('validate-fbs-inventory.js', output));
console.log('Load unpacked from dist-extension/scanner-bridge.');
