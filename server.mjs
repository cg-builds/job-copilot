// Starts the local web app at http://127.0.0.1:8090 (npm start). Never listens on other interfaces.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, schemaVersion } from './src/db.mjs';
import { loadProfile } from './src/profile.mjs';

export const HOST = '127.0.0.1';
export const PORT = 8090;
const PUBLIC_DIR = join(fileURLToPath(new URL('.', import.meta.url)), 'public');

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

// Requests whose Host header names anything else are refused, which blocks DNS rebinding.
const ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

const BASE_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

export function createApp({ db, profileOptions = {}, publicDir = PUBLIC_DIR }) {
  const ctx = { db, profileOptions, publicDir };
  return createServer(async (req, res) => {
    try {
      await handle(req, res, ctx);
    } catch (err) {
      console.error(err);
      if (res.headersSent) res.end();
      else sendJson(res, 500, { error: 'Something went wrong on the server. Details are in the terminal.' });
    }
  });
}

async function handle(req, res, ctx) {
  if (!ALLOWED_HOSTNAMES.has(hostnameOf(req.headers.host))) {
    return sendJson(res, 403, { error: `This app only answers on ${HOST}.` });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.setHeader('Allow', 'GET, HEAD');
    return sendJson(res, 405, { error: 'Method not allowed.' });
  }

  const { pathname } = new URL(req.url, `http://${HOST}`);
  if (pathname === '/api/health') return sendJson(res, 200, { ok: true, schemaVersion: schemaVersion(ctx.db) });
  if (pathname === '/api/profile') return sendJson(res, 200, loadProfile(ctx.profileOptions));
  if (pathname.startsWith('/api/')) return sendJson(res, 404, { error: 'Not found.' });
  return serveStatic(res, pathname, ctx.publicDir);
}

function hostnameOf(host = '') {
  const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host);
  return match ? match[1].toLowerCase() : '';
}

async function serveStatic(res, pathname, publicDir) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendText(res, 400, 'Bad request');
  }
  if (decoded.includes('\0')) return sendText(res, 400, 'Bad request');

  const file = resolve(publicDir, '.' + (decoded.endsWith('/') ? decoded + 'index.html' : decoded));
  const rel = relative(publicDir, file);
  const type = TYPES[extname(file).toLowerCase()];
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || !type) {
    return sendText(res, 404, 'Not found');
  }

  let body;
  try {
    body = await readFile(file);
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'EISDIR') return sendText(res, 404, 'Not found');
    throw err;
  }
  send(res, 200, type, body);
}

function send(res, status, type, body) {
  res.writeHead(status, { ...BASE_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(res.req.method === 'HEAD' ? undefined : body);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));
}

function sendText(res, status, text) {
  send(res, status, 'text/plain; charset=utf-8', text);
}

if (import.meta.main) {
  let db;
  try {
    db = openDb();
  } catch (err) {
    console.error(`Could not open the database: ${err.message}`);
    process.exit(1);
  }
  const server = createApp({ db });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${PORT} is already in use. Close the other program using it (maybe another copy of Job Copilot) and try again.`);
    } else {
      console.error(err);
    }
    process.exit(1);
  });
  server.listen(PORT, HOST, () => console.log(`Job Copilot is running at http://${HOST}:${PORT} (press Ctrl+C to stop)`));
}
