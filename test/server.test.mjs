import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server.mjs';
import { SCHEMA_VERSION, openDb } from '../src/db.mjs';
import { DEFAULT_EXAMPLES_DIR } from '../src/profile.mjs';

let server;
let port;
let emptyData;

before(async () => {
  emptyData = mkdtempSync(join(tmpdir(), 'job-copilot-server-'));
  server = createApp({ db: openDb(':memory:'), profileOptions: { dataDir: emptyData, examplesDir: DEFAULT_EXAMPLES_DIR } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(emptyData, { recursive: true, force: true });
});

// Raw request so paths like /../ reach the server unchanged.
function get(path, { method = 'GET', host = `127.0.0.1:${port}` } = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('the home page is served with safety headers', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^text\/html/);
  assert.match(res.headers['content-security-policy'], /default-src 'self'/);
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.body, /<title>Job Copilot<\/title>/);
});

test('the script and stylesheet are served with the right types', async () => {
  assert.match((await get('/app.js')).headers['content-type'], /^text\/javascript/);
  assert.match((await get('/styles.css')).headers['content-type'], /^text\/css/);
});

test('health reports the schema version', async () => {
  const res = await get('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.body), { ok: true, schemaVersion: SCHEMA_VERSION });
});

test('the profile endpoint returns the example profile when data/ is empty', async () => {
  const res = await get('/api/profile');
  assert.equal(res.status, 200);
  const profile = JSON.parse(res.body);
  assert.equal(profile.source, 'example');
  assert.match(profile.resume, /Jordan Avery/);
  assert.deepEqual(profile.preferences.tracks, ['ai', 'wordpress']);
});

test('localhost is accepted as a host name', async () => {
  assert.equal((await get('/api/health', { host: `localhost:${port}` })).status, 200);
});

test('requests for another host name are refused', async () => {
  const res = await get('/api/profile', { host: `evil.example:${port}` });
  assert.equal(res.status, 403);
  assert.doesNotMatch(res.body, /Jordan/);
});

test('files outside public/ cannot be read', async () => {
  for (const path of ['/../package.json', '/%2e%2e/package.json', '/..%2fserver.mjs', '/%2e%2e%5cserver.mjs']) {
    const res = await get(path);
    assert.equal(res.status, 404, path);
    assert.doesNotMatch(res.body, /job-copilot|createApp/, path);
  }
});

test('unknown files, unknown types and bad encodings get clean errors', async () => {
  assert.equal((await get('/missing.js')).status, 404);
  assert.equal((await get('/index.txt')).status, 404);
  assert.equal((await get('/api/nothing')).status, 404);
  assert.equal((await get('/%E0%A4%A')).status, 400);
  assert.equal((await get('/a%00.js')).status, 400);
});

test('only GET and HEAD are allowed', async () => {
  const res = await get('/api/profile', { method: 'POST' });
  assert.equal(res.status, 405);
  assert.equal(res.headers.allow, 'GET, HEAD');
  const head = await get('/', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
});
