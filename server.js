// Local server: public/ static files + the same /api handler Vercel uses.
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { loadEnv, ROOT } from './lib/env.js';

loadEnv();
process.env.DEX_LICENSE_REQUIRED ||= '1'; // npm start checks the license key too (lib/license.js)
const { handleRequest, json } = await import('./lib/handler.js');
const { SECURITY_HEADERS } = await import('./lib/headers.js');

const PUBLIC = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 5180;
// Loopback only by default: this talks to the production database over plain http. HOST=0.0.0.0 to expose it.
const HOST = process.env.HOST || '127.0.0.1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};

async function sendFile(res, file, method) {
  const data = await fs.readFile(file);
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
    'Content-Length': data.length,
    'Cache-Control': 'no-cache',
    ...SECURITY_HEADERS,
  });
  res.end(method === 'HEAD' ? undefined : data);
}

async function serveStatic(req, res) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname);
  } catch {
    return json(res, 400, { error: 'bad_path' });
  }
  if (pathname.includes('\0')) return json(res, 400, { error: 'bad_path' });
  const file = path.normalize(path.join(PUBLIC, pathname));
  if (file !== PUBLIC && !file.startsWith(PUBLIC + path.sep)) return json(res, 403, { error: 'forbidden' });
  try {
    const st = await fs.stat(file);
    if (st.isFile()) return await sendFile(res, file, req.method);
    if (st.isDirectory()) {
      const idx = path.join(file, 'index.html');
      try {
        if ((await fs.stat(idx)).isFile()) return await sendFile(res, idx, req.method);
      } catch {}
    }
  } catch {}
  // SPA fallback for extension-less paths (hash router normally, but be forgiving).
  if (!path.extname(pathname)) {
    try {
      return await sendFile(res, path.join(PUBLIC, 'index.html'), req.method);
    } catch {}
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
  res.end('Not found');
}

const server = http.createServer(async (req, res) => {
  try {
    const p = (req.url || '/').split('?')[0];
    if (p === '/api' || p.startsWith('/api/')) return await handleRequest(req, res);
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(res, 405, { error: 'method_not_allowed' });
    return await serveStatic(req, res);
  } catch (e) {
    console.error('[server]', e?.stack || e);
    try {
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
      else res.end();
    } catch {}
  }
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e?.stack || e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e?.stack || e));

server.listen(PORT, HOST, () => console.log(`Channel Vault on http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`));
