import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const address = '127.0.0.1';
const port = 4173;
const base = '/MyWorkspace/';
const directory = fileURLToPath(new URL('../dist/', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const policies = [
  "default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "object-src 'none'", "form-action 'self'",
  "script-src 'self' https://accounts.google.com https://apis.google.com https://www.gstatic.com",
  "style-src 'self' 'unsafe-inline' https://accounts.google.com",
  "img-src 'self' data: blob: https://accounts.google.com https://ssl.gstatic.com https://www.gstatic.com",
  "font-src 'self' data:", "worker-src 'self' blob:",
  "connect-src 'self' https://accounts.google.com https://www.googleapis.com https://sheets.googleapis.com",
  "frame-src 'self' blob: https://accounts.google.com https://docs.google.com https://drive.google.com",
].join('; ');
const files = new Map([[base, 'index.html']]);
await stat(join(directory, 'index.html'));
for (const item of await readdir(join(directory, 'assets'), { withFileTypes: true })) {
  if (item.isFile() && /^[\w.-]+\.(?:js|css|svg|png|ico)$/.test(item.name)) {
    files.set(base + 'assets/' + item.name, 'assets/' + item.name);
  }
}
const server = createServer((request, response) => {
  response.setHeader('Content-Security-Policy', policies);
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  if (request.headers.host !== address + ':' + port || !['GET', 'HEAD'].includes(request.method)) {
    response.writeHead(403).end();
    return;
  }
  const file = files.get(request.url);
  if (!file) { response.writeHead(404).end(); return; }
  response.setHeader('Content-Type', types[file.slice(file.lastIndexOf('.'))]);
  response.setHeader('Cache-Control', file === 'index.html' ? 'no-store' : 'private, max-age=3600');
  if (request.method === 'HEAD') { response.end(); return; }
  const stream = createReadStream(join(directory, file));
  stream.on('error', () => { if (!response.headersSent) response.writeHead(500); response.end(); });
  stream.pipe(response);
});
server.on('error', error => { console.error('Локальный запуск не удался: ' + error.message); process.exitCode = 1; });
server.listen(port, address, () => { console.log(`Откройте http://${address}:${port}${base}\nДля остановки нажмите Ctrl+C.`); });
