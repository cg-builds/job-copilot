import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
  FetchError,
  USER_AGENT,
  checkUrl,
  decodeEntities,
  describeLink,
  fetchPosting,
  htmlToText,
  httpGet,
  isPublicAddress,
  jobPostingFromJsonLd,
  safeLookup,
} from '../src/fetch-posting.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/links/${name}`, import.meta.url), 'utf8');

const GH_URL = 'https://job-boards.greenhouse.io/brightwaterfictional/jobs/4012345';
const GH_API = 'https://boards-api.greenhouse.io/v1/boards/brightwaterfictional/jobs/4012345?pay_transparency=true';
const LEVER_ID = '0f1e2d3c-4b5a-4968-8776-655443322110';
const LEVER_URL = `https://jobs.lever.co/harborlanefictional/${LEVER_ID}`;
const LEVER_API = `https://api.lever.co/v0/postings/harborlanefictional/${LEVER_ID}`;

// A stand-in for httpGet: answers each URL from a table, records the calls.
function fakeGet(table) {
  const fn = async (url, options = {}) => {
    fn.calls.push({ url, accept: options.accept });
    const entry = table[url];
    const reply = Array.isArray(entry) ? entry[Math.min(fn.calls.filter((c) => c.url === url).length, entry.length) - 1] : entry;
    if (!reply) return { status: 404, headers: { 'content-type': 'text/html' }, body: 'Not found', url };
    return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, url, ...reply };
  };
  fn.calls = [];
  return fn;
}

const json = (body) => ({ headers: { 'content-type': 'application/json' }, body });

test('Greenhouse and Lever links map to their documented single-job endpoints', () => {
  assert.equal(describeLink(GH_URL).apiUrl, GH_API);
  assert.deepEqual(describeLink('https://boards.greenhouse.io/acme/jobs/127817'), {
    source: 'greenhouse',
    externalId: 'acme/127817',
    url: 'https://boards.greenhouse.io/acme/jobs/127817',
    apiUrl: 'https://boards-api.greenhouse.io/v1/boards/acme/jobs/127817?pay_transparency=true',
  });
  assert.equal(describeLink(`${LEVER_URL}/apply`).apiUrl, LEVER_API);
  assert.equal(describeLink(`https://jobs.eu.lever.co/acme/${LEVER_ID}`).apiUrl, `https://api.eu.lever.co/v0/postings/acme/${LEVER_ID}`);
  assert.equal(describeLink(LEVER_URL).externalId, `harborlanefictional/${LEVER_ID}`);
});

test('other links, including company pages with gh_jid, are fetched as plain pages', () => {
  const link = describeLink('https://careers.example.com/jobs?gh_jid=55555#apply');
  assert.equal(link.source, 'link');
  assert.equal(link.apiUrl, null);
  assert.equal(link.externalId, 'https://careers.example.com/jobs?gh_jid=55555');
  assert.equal(describeLink('https://jobs.lever.co/acme').source, 'link');
  assert.equal(describeLink('https://boards.greenhouse.io/acme').source, 'link');
});

test('only http and https links without credentials are accepted', () => {
  for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'ftp://example.com/job', 'not a url', 'http://user:pw@example.com/job']) {
    assert.throws(() => checkUrl(url), { name: 'FetchError', kind: 'bad_url' }, url);
  }
  assert.equal(checkUrl(' https://example.com/job#top ').href, 'https://example.com/job');
});

test('links to this computer or a private network are refused before any request', () => {
  for (const url of [
    'http://localhost:8090/api/jobs',
    'http://app.localhost/',
    'http://127.0.0.1/',
    'http://2130706433/',
    'http://0x7f.1/',
    'http://0.0.0.0/',
    'http://10.0.0.5/',
    'http://172.16.4.4/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://100.64.0.1/',
    'http://[::1]/',
    'http://[::ffff:127.0.0.1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
  ]) {
    assert.throws(() => checkUrl(url), { kind: 'blocked_address' }, url);
  }
});

test('sites that forbid automated access are refused', () => {
  for (const url of ['https://www.linkedin.com/jobs/view/1', 'https://uk.indeed.com/viewjob?jk=1', 'https://www.glassdoor.co.uk/job/1', 'https://lnkd.in/abc']) {
    assert.throws(() => checkUrl(url), { kind: 'forbidden_site', message: /paste it instead/ }, url);
  }
  assert.equal(checkUrl('https://notindeed.com/job').hostname, 'notindeed.com');
});

test('public and private addresses are told apart, including IPv4 inside IPv6', () => {
  for (const ip of ['8.8.8.8', '151.101.1.69', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPublicAddress(ip), true, ip);
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.31.255.255', '192.168.0.1', '169.254.169.254', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:10.0.0.1', '64:ff9b::a00:1', 'fc00::1', 'fe80::1', 'fe80::1%eth0', 'nonsense']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
});

test('the DNS check refuses a host name that resolves to a private address', async () => {
  const lookup = (address) => (host, options, cb) => cb(null, [{ address, family: 4 }]);
  const check = (fn, options) => new Promise((resolve) => safeLookup(undefined, fn)('jobs.example', options, (...args) => resolve(args)));

  const [err] = await check(lookup('10.0.0.8'), {});
  assert.ok(err instanceof FetchError);
  assert.equal(err.kind, 'blocked_address');

  assert.deepEqual(await check(lookup('93.184.215.14'), {}), [null, '93.184.215.14', 4]);
  assert.deepEqual(await check(lookup('93.184.215.14'), { all: true }), [null, [{ address: '93.184.215.14', family: 4 }]]);
});

test('a Greenhouse job becomes clean text with its pay range', async () => {
  const get = fakeGet({ [GH_API]: json(fixture('greenhouse-job.json')) });
  const p = await fetchPosting(GH_URL, { get });
  assert.deepEqual(get.calls, [{ url: GH_API, accept: 'application/json' }]);
  assert.equal(p.source, 'greenhouse');
  assert.equal(p.externalId, 'brightwaterfictional/4012345');
  assert.equal(p.title, 'Applied AI Engineer');
  assert.equal(p.company, 'Brightwater Analytics');
  assert.equal(p.location, 'Remote (US)');
  assert.match(p.text, /^Applied AI Engineer\nBrightwater Analytics\nLocation: Remote \(US\)/);
  assert.match(p.text, /\n\nRequirements\n\n- 3\+ years of professional software development\n- Python or Node\.js/);
  assert.match(p.text, /model output & track quality/);
  assert.match(p.text, /US base salary: 125,000 to 150,000 USD/);
  assert.doesNotMatch(p.text, /&lt;|&amp;|<p>|<li>/);
});

test('double encoded Greenhouse content is decoded too', async () => {
  const job = { title: 'Engineer', location: { name: 'Remote' }, content: '&amp;lt;p&amp;gt;Build things &amp;amp;amp; ship them&amp;lt;/p&amp;gt;' };
  const get = fakeGet({ [GH_API]: json(JSON.stringify(job)) });
  const p = await fetchPosting(GH_URL, { get });
  assert.match(p.text, /Build things & ship them/);
  assert.doesNotMatch(p.text, /<p>|&lt;/);
});

test('a Greenhouse link the API does not know falls back to fetching the page', async () => {
  const get = fakeGet({ [GH_URL]: { body: fixture('generic-posting.html') } });
  const p = await fetchPosting(GH_URL, { get });
  assert.deepEqual(get.calls.map((c) => c.url), [GH_API, GH_URL]);
  assert.equal(p.source, 'link');
  assert.equal(p.externalId, GH_URL);
});

test('a Lever posting becomes clean text with location, workplace and salary', async () => {
  const get = fakeGet({ [LEVER_API]: json(fixture('lever-posting.json')) });
  const p = await fetchPosting(`${LEVER_URL}/apply`, { get });
  assert.equal(p.source, 'lever');
  assert.equal(p.title, 'WordPress Developer');
  assert.equal(p.location, 'Riverton, NY');
  assert.match(p.text, /Workplace: hybrid\nCommitment: Full-time/);
  assert.match(p.text, /Requirements\n\n- 4\+ years building WordPress sites\n- PHP and modern JavaScript/);
  assert.match(p.text, /Salary range: 95,000 to 120,000 USD per year salary/);
});

test('Lever answering with HTML is retried once, then reported', async () => {
  const html = { body: '<html>busy</html>' };
  const ok = await fetchPosting(LEVER_URL, { get: fakeGet({ [LEVER_API]: [html, json(fixture('lever-posting.json'))] }) });
  assert.equal(ok.title, 'WordPress Developer');

  const get = fakeGet({ [LEVER_API]: [html, html] });
  await assert.rejects(fetchPosting(LEVER_URL, { get }), { kind: 'http', message: /something other than job data/ });
  assert.equal(get.calls.length, 2);
});

test('a closed Lever posting says so', async () => {
  await assert.rejects(fetchPosting(LEVER_URL, { get: fakeGet({}) }), { kind: 'not_found', message: /may have closed/ });
});

test('a plain job page is cleaned: no scripts, styles, navigation, forms or footer', async () => {
  const url = 'https://careers.example.com/jobs/frontend';
  const p = await fetchPosting(url, { get: fakeGet({ [url]: { body: fixture('generic-posting.html') } }) });
  assert.equal(p.source, 'link');
  assert.equal(p.title, 'Front-end Developer | Maple Row Careers');
  assert.match(p.text, /^Front-end Developer \| Maple Row Careers\n\nFront-end Developer\n\nMaple Row Cooperative \(a fictional company for testing\) · Remote, United States/);
  assert.match(p.text, /Requirements\n\n- 3\+ years of JavaScript and CSS\n- Experience with accessibility/);
  assert.doesNotMatch(p.text, /analytics|tracking pixel|font-family|About Maple Row|Apply now|Cookie settings/);
});

test('schema.org JobPosting data is used when the page has it', () => {
  const description = '<p>Join a fictional team.</p>' + '<p>Build accessible WordPress themes for libraries and museums.</p>'.repeat(4);
  const ld = {
    '@context': 'https://schema.org',
    '@graph': [
      { '@type': 'Organization', name: 'Ignored' },
      {
        '@type': 'JobPosting',
        title: 'WordPress Developer',
        description,
        hiringOrganization: { '@type': 'Organization', name: 'Fern &amp; Field' },
        jobLocation: { '@type': 'Place', address: { addressLocality: 'Riverton', addressRegion: 'NY' } },
        baseSalary: { currency: 'USD', value: { minValue: 80000, maxValue: 95000, unitText: 'YEAR' } },
      },
    ],
  };
  const found = jobPostingFromJsonLd(`<script type="application/ld+json">{ broken</script><script type="application/ld+json">${JSON.stringify(ld)}</script>`);
  assert.equal(found.title, 'WordPress Developer');
  assert.equal(found.company, 'Fern & Field');
  assert.equal(found.location, 'Riverton, NY');
  assert.equal(found.salary, 'Salary: 80,000 to 95,000 USD per year');
  assert.match(found.body, /^Join a fictional team\.\n\nBuild accessible/);
  assert.equal(jobPostingFromJsonLd('<p>none</p>'), null);
});

test('login pages and blocked pages ask for pasted text', async () => {
  const url = 'https://portal.example.com/jobs/9';
  const cases = [
    [{ body: fixture('login-wall.html') }, 'login'],
    [{ status: 401, body: '' }, 'login'],
    [{ status: 403, body: 'Forbidden' }, 'login'],
    [{ status: 429, body: '' }, 'blocked'],
    [{ url: 'https://portal.example.com/signin?next=/jobs/9', body: '<p>Welcome</p>' }, 'login'],
    [{ body: '<html><body><p>Please verify you are human. Complete the CAPTCHA.</p></body></html>' }, 'blocked'],
    [{ body: '<html><body><div id="root"></div><noscript>You need to enable JavaScript</noscript></body></html>' }, 'empty'],
    [{ headers: { 'content-type': 'application/pdf' }, body: '%PDF' }, 'not_text'],
    [{ status: 500, body: '' }, 'http'],
  ];
  for (const [reply, kind] of cases) {
    const err = await fetchPosting(url, { get: fakeGet({ [url]: reply }) }).catch((e) => e);
    assert.ok(err instanceof FetchError, kind);
    assert.equal(err.kind, kind, JSON.stringify(reply).slice(0, 80));
    assert.match(err.message, /paste/i, kind);
  }
});

test('entities and HTML are turned into readable text', () => {
  assert.equal(decodeEntities('Fish &amp; chips &#8211; &#x2019;s &copy; &unknown; &#0;'), 'Fish & chips – ’s © &unknown; &#0;');
  assert.equal(htmlToText('<p>One<br>Two</p><!-- note --><ul><li>A</li><li></li><li>B</li></ul><svg><text>x</text></svg>'), 'One\nTwo\n\n- A\n- B');
});

// Real sockets against a local test server. addressAllowed is opened up for 127.0.0.1 only here;
// the default (refusing it) is tested separately.
let server;
let base;
const hits = [];
const onlyLoopback = (ip) => ip === '127.0.0.1';

before(async () => {
  server = createServer((req, res) => {
    hits.push({ url: req.url, ua: req.headers['user-agent'] });
    if (req.url === '/redirect') return res.writeHead(302, { location: '/page' }).end();
    if (req.url === '/to-private') return res.writeHead(301, { location: 'http://10.0.0.1/secret' }).end();
    if (req.url === '/to-file') return res.writeHead(301, { location: 'file:///etc/passwd' }).end();
    if (req.url === '/loop') return res.writeHead(302, { location: '/loop' }).end();
    if (req.url === '/gzip') return res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync('<p>squeezed</p>'));
    if (req.url === '/big') return res.writeHead(200, { 'content-type': 'text/html' }).end('x'.repeat(5000));
    if (req.url === '/bomb') return res.writeHead(200, { 'content-type': 'text/html', 'content-encoding': 'gzip' }).end(gzipSync('x'.repeat(200000)));
    if (req.url === '/slow') return; // never answers
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end('<p>page</p>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

test('httpGet names the app, follows redirects and decompresses', async () => {
  const res = await httpGet(`${base}/redirect`, { addressAllowed: onlyLoopback });
  assert.equal(res.status, 200);
  assert.equal(res.body, '<p>page</p>');
  assert.equal(res.url, `${base}/page`);
  assert.equal(hits.at(-1).ua, USER_AGENT);
  assert.equal((await httpGet(`${base}/gzip`, { addressAllowed: onlyLoopback })).body, '<p>squeezed</p>');
});

test('httpGet checks every redirect and stops redirect loops', async () => {
  const before = hits.length;
  await assert.rejects(httpGet(`${base}/to-private`, { addressAllowed: onlyLoopback }), { kind: 'blocked_address' });
  await assert.rejects(httpGet(`${base}/to-file`, { addressAllowed: onlyLoopback }), { kind: 'bad_url' });
  await assert.rejects(httpGet(`${base}/loop`, { addressAllowed: onlyLoopback }), { kind: 'blocked', message: /redirected too many times/ });
  assert.equal(hits.length - before, 2 + 6);
});

test('httpGet caps the size, also after decompression, and times out', async () => {
  await assert.rejects(httpGet(`${base}/big`, { addressAllowed: onlyLoopback, maxBytes: 1000 }), { kind: 'too_large' });
  await assert.rejects(httpGet(`${base}/bomb`, { addressAllowed: onlyLoopback, maxBytes: 1000 }), { kind: 'too_large' });
  await assert.rejects(httpGet(`${base}/slow`, { addressAllowed: onlyLoopback, timeoutMs: 300 }), { kind: 'timeout', message: /did not answer within 0\.3 seconds/ });
});

test('by default httpGet never connects to this computer, by address or by DNS', async () => {
  const before = hits.length;
  await assert.rejects(httpGet(`${base}/page`), { kind: 'blocked_address' });
  const port = server.address().port;
  const toLoopback = (host, options, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
  await assert.rejects(httpGet(`http://jobs.example:${port}/page`, { lookup: toLoopback }), { kind: 'blocked_address' });
  assert.equal(hits.length, before);

  // The checked address is the one connected to: allowed, it reaches the local test server.
  const res = await httpGet(`http://jobs.example:${port}/page`, { lookup: toLoopback, addressAllowed: onlyLoopback });
  assert.equal(res.body, '<p>page</p>');
});
