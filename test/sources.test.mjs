import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FetchError } from '../src/fetch-posting.mjs';
import { adzunaKeys, adzunaSearch } from '../src/sources/adzuna.mjs';
import { ashbyBoard } from '../src/sources/ashby.mjs';
import { greenhouseBoard } from '../src/sources/greenhouse.mjs';
import { leverBoard } from '../src/sources/lever.mjs';
import { remotiveSearch } from '../src/sources/remotive.mjs';
import { ycJobPage, ycLocation, ycRolePage } from '../src/sources/ycombinator.mjs';

const fixture = (name) => readFileSync(new URL(`./fixtures/sources/${name}`, import.meta.url), 'utf8');

// A fake page fetcher: answers in order and remembers every address and option it was given.
function pages(...replies) {
  const fn = async (url, options) => {
    fn.calls.push({ url, options });
    const reply = replies[Math.min(fn.calls.length - 1, replies.length - 1)];
    if (reply instanceof Error) throw reply;
    return { headers: {}, url, ...reply };
  };
  fn.calls = [];
  return fn;
}

test('a Greenhouse board becomes postings with text, company and a link', async () => {
  const get = pages({ status: 200, body: fixture('greenhouse-lumenfieldlabs.json') });
  const postings = await greenhouseBoard('lumenfieldlabs', { get });
  assert.equal(get.calls[0].url, 'https://boards-api.greenhouse.io/v1/boards/lumenfieldlabs/jobs?content=true');
  assert.ok(get.calls[0].options.maxBytes > 10 * 1024 * 1024, 'big boards fit');
  assert.equal(postings.length, 3);
  const [first] = postings;
  assert.deepEqual(
    { source: first.source, externalId: first.externalId, company: first.company, title: first.title, location: first.location },
    { source: 'greenhouse', externalId: 'lumenfieldlabs/4001', company: 'Lumenfield Labs', title: 'AI Engineer, Applied LLM Products', location: 'Remote (United States)' },
  );
  assert.equal(first.url, 'https://job-boards.greenhouse.io/lumenfieldlabs/jobs/4001');
  assert.match(first.text, /take our LLM features from prototype to production/);
  assert.doesNotMatch(first.text, /<p>|&lt;/, 'HTML and entities are gone');
});

test('an Ashby board becomes listed postings with workplace, all locations and pay', async () => {
  const get = pages({ status: 200, body: fixture('ashby-quarrystone.json') });
  const postings = await ashbyBoard('quarrystone', { company: 'Quarrystone Labs', get });
  assert.equal(get.calls[0].url, 'https://api.ashbyhq.com/posting-api/job-board/quarrystone?includeCompensation=true');
  assert.equal(postings.length, 3, 'the unlisted job is skipped');
  const [hybrid, remote, onsite] = postings;
  assert.deepEqual(
    { source: hybrid.source, externalId: hybrid.externalId, company: hybrid.company, title: hybrid.title, location: hybrid.location, url: hybrid.url },
    {
      source: 'ashby',
      externalId: 'quarrystone/7c0ffee0-0000-4000-8000-000000000001',
      company: 'Quarrystone Labs',
      title: 'Applied AI Engineer',
      location: 'New York City; Albany, NY',
      url: 'https://jobs.ashbyhq.com/quarrystone/7c0ffee0-0000-4000-8000-000000000001',
    },
  );
  assert.match(hybrid.text, /Workplace: Hybrid/);
  assert.match(hybrid.text, /LLM features with RAG/);
  assert.match(hybrid.text, /Salary: \$150K - \$180K/);
  assert.equal(remote.location, 'San Francisco (remote)');
  assert.match(remote.text, /Help customers ship LLM agents/);
  assert.doesNotMatch(remote.text, /<p>|<li>/, 'HTML is turned into text when there is no plain version');
  assert.equal(onsite.location, 'Austin, TX');
  assert.match(onsite.text, /Workplace: On-site/);
});

test('Ashby errors and bad board names are explained', async () => {
  await assert.rejects(ashbyBoard('nosuchboard', { get: pages({ status: 404, body: 'Not Found' }) }), { kind: 'not_found', message: /no job board called "nosuchboard"/ });
  await assert.rejects(ashbyBoard('quarrystone', { get: pages({ status: 429, body: '' }) }), { kind: 'blocked' });
  await assert.rejects(ashbyBoard('quarrystone', { get: pages({ status: 200, body: '<html>' }) }), { message: /something other than a job list/ });
  const get = pages({ status: 200, body: '{}' });
  await assert.rejects(ashbyBoard('../etc', { get }), { kind: 'invalid' });
  assert.equal(get.calls.length, 0, 'a bad name is never requested');
});

test('unknown boards, bad names and errors are explained', async () => {
  await assert.rejects(greenhouseBoard('nosuchboard', { get: pages({ status: 404, body: '' }) }), { kind: 'not_found', message: /no job board called "nosuchboard"/ });
  await assert.rejects(greenhouseBoard('../etc', { get: pages() }), { kind: 'invalid' });
  await assert.rejects(greenhouseBoard('lumenfieldlabs', { get: pages({ status: 429, body: '' }) }), { kind: 'blocked' });
  await assert.rejects(greenhouseBoard('lumenfieldlabs', { get: pages({ status: 200, body: '<html>' }) }), { kind: 'http' });
  await assert.rejects(leverBoard('nosuch', { get: pages({ status: 404, body: '{}' }) }), { kind: 'not_found', message: /Lever has no company/ });
});

test('a Lever board is read, with one retry when Lever sends HTML', async () => {
  const get = pages({ status: 200, body: '<!doctype html><p>Loading</p>' }, { status: 200, body: fixture('lever-cedarquill.json') });
  const postings = await leverBoard('cedarquill', { company: 'Cedar & Quill Agency', get });
  assert.equal(get.calls.length, 2);
  assert.equal(get.calls[0].url, 'https://api.lever.co/v0/postings/cedarquill?mode=json');
  assert.deepEqual(postings.map((p) => [p.externalId, p.company, p.title]), [
    ['cedarquill/1a2b3c4d-0000-4000-8000-00000000c0de', 'Cedar & Quill Agency', 'WordPress Developer'],
    ['cedarquill/1a2b3c4d-0000-4000-8000-00000000beef', 'Cedar & Quill Agency', 'Bookkeeper'],
  ]);
  assert.match(postings[0].text, /Workplace: hybrid/);

  const twice = pages({ status: 200, body: '<html>' });
  await assert.rejects(leverBoard('cedarquill', { get: twice }), { message: /web page instead of job data/ });
  assert.equal(twice.calls.length, 2, 'only one retry');
});

test('Remotive results keep their link for the "via Remotive" credit', async () => {
  const get = pages({ status: 200, body: fixture('remotive-search.json') });
  const postings = await remotiveSearch('AI engineer', { get });
  assert.equal(get.calls[0].url, 'https://remotive.com/api/remote-jobs?search=AI%20engineer');
  assert.deepEqual(postings.map((p) => [p.source, p.externalId, p.company, p.title]), [
    ['remotive', '900001', 'Northwind Paperworks', 'Full Stack Web Developer'],
    ['remotive', '900002', 'Lumenfield Labs', 'AI Engineer, Applied LLM Products'],
  ]);
  assert.equal(postings[0].url, 'https://remotive.com/remote-jobs/software-dev/full-stack-web-developer-900001');
  assert.match(postings[0].text, /Location: USA \(remote\)/);
  assert.match(postings[0].text, /Strong PHP and MySQL/);
  await assert.rejects(remotiveSearch('x', { get: pages({ status: 429, body: '' }) }), { kind: 'blocked' });
});

test('Adzuna only runs with a key, never shows the key, and drops guessed salaries', async () => {
  assert.equal(adzunaKeys({}), null);
  assert.equal(adzunaKeys({ ADZUNA_APP_ID: 'id', ADZUNA_APP_KEY: ' ' }), null);
  await assert.rejects(adzunaSearch('WordPress', { env: {}, get: pages() }), { kind: 'no_key' });

  const env = { ADZUNA_APP_ID: 'fixture-id', ADZUNA_APP_KEY: 'fixture-secret' };
  const get = pages({ status: 200, body: fixture('adzuna-search.json') });
  const [posting] = await adzunaSearch('WordPress', { env, get });
  assert.match(get.calls[0].url, /^https:\/\/api\.adzuna\.com\/v1\/api\/jobs\/us\/search\/1\?/);
  assert.equal(posting.title, 'WordPress Developer', 'tags removed');
  assert.equal(posting.company, 'Riverbend Web Co (fictional company for testing)');
  assert.doesNotMatch(posting.text, /70,000|Salary/, 'a predicted salary is not presented as fact');

  for (const reply of [{ status: 401, body: '' }, { status: 500, body: '' }, new FetchError('Could not reach api.adzuna.com (ECONNRESET).', 'network')]) {
    await assert.rejects(adzunaSearch('WordPress', { env, get: pages(reply) }), (err) => {
      assert.doesNotMatch(err.message, /fixture-secret|fixture-id|app_key/);
      return true;
    });
  }
});

test('a Y Combinator role page becomes remote listings, with country codes written out', async () => {
  const get = pages({ status: 200, body: fixture('yc-role-sales.html') });
  const postings = await ycRolePage('sales-manager', { get });
  assert.equal(get.calls.length, 1);
  assert.equal(get.calls[0].url, 'https://www.ycombinator.com/jobs/role/sales-manager/remote');
  assert.match(get.calls[0].options.accept, /text\/html/);
  assert.equal(postings.length, 6, 'a listing that does not link to a YC job page is skipped');
  const [first] = postings;
  assert.deepEqual(
    { source: first.source, externalId: first.externalId, company: first.company, title: first.title, location: first.location, url: first.url },
    {
      source: 'ycombinator',
      externalId: '9001',
      company: 'Brightloom',
      title: 'Solutions Engineer',
      location: 'US / Remote (US)',
      url: 'https://www.ycombinator.com/companies/brightloom/jobs/aB1cD2e-solutions-engineer',
    },
  );
  assert.match(first.text, /Salary: \$120K - \$150K, 0\.1% - 0\.3% equity/);
  assert.doesNotMatch(first.text, /workatastartup|account\.ycombinator/, 'the sign-in apply link is not used');
  assert.equal(postings[2].location, 'United Kingdom / Ireland / Remote (United Kingdom; Ireland)');

  await assert.rejects(ycRolePage('../companies', { get: pages() }), { kind: 'invalid' });
  await assert.rejects(ycRolePage('sales-manager', { get: pages({ status: 429, body: '' }) }), { kind: 'blocked' });
  await assert.rejects(ycRolePage('sales-manager', { get: pages({ status: 200, body: '<html>no data</html>' }) }), /without job data/);
});

test('YC locations: only country codes change, US state codes stay', () => {
  assert.equal(ycLocation('MX / CO / Remote (MX; CO)'), 'Mexico / Colombia / Remote (Mexico; Colombia)');
  assert.equal(ycLocation('Toronto, ON, CA / Remote (CA)'), 'Toronto, ON, Canada / Remote (Canada)');
  assert.equal(ycLocation('San Francisco, CA, US / Remote (US)'), 'San Francisco, CA, US / Remote (US)');
  assert.equal(ycLocation('San Francisco, CA'), 'San Francisco, CA');
  assert.equal(ycLocation('Remote'), 'Remote');
  assert.equal(ycLocation(''), null);
});

test('a YC job page gives the full description as plain text, and nothing but YC pages is fetched', async () => {
  const [listing] = await ycRolePage('sales-manager', { get: pages({ status: 200, body: fixture('yc-role-sales.html') }) });
  const get = pages({ status: 200, body: fixture('yc-job-brightloom.html') });
  const full = await ycJobPage(listing, { get });
  assert.equal(get.calls[0].url, listing.url);
  assert.deepEqual([full.source, full.externalId, full.title, full.company], ['ycombinator', '9001', 'Solutions Engineer', 'Brightloom']);
  assert.match(full.text, /^Solutions Engineer\nBrightloom \(AI copilots for field crews\)\nLocation: US \/ Remote \(US\)/);
  assert.match(full.text, /build demos with LLM workflows and our API, and hand off/);
  assert.doesNotMatch(full.text, /\*\*|## |\]\(/, 'Markdown is gone');

  const elsewhere = { ...listing, url: 'https://www.workatastartup.com/jobs/9001' };
  const none = pages();
  await assert.rejects(ycJobPage(elsewhere, { get: none }), { kind: 'invalid' });
  assert.equal(none.calls.length, 0);
  const signIn = pages({ status: 200, url: 'https://account.ycombinator.com/authenticate', body: '<form></form>' });
  await assert.rejects(ycJobPage(listing, { get: signIn }), { kind: 'login' });
  await assert.rejects(ycJobPage(listing, { get: pages({ status: 404, body: '' }) }), { kind: 'not_found' });
});

test('Himalayas: US search, the apply link kept unchanged, the Himalayas page as the link', async () => {
  const { himalayasSearch } = await import('../src/sources/himalayas.mjs');
  const get = pages({ status: 200, body: fixture('himalayas-search.json') });
  const [first, second] = await himalayasSearch('Implementation Manager', { get });
  assert.equal(get.calls[0].url, 'https://himalayas.app/jobs/api/search?q=Implementation%20Manager&country=US&sort=recent');
  assert.deepEqual([first.source, first.title, first.company, first.location], ['himalayas', 'Implementation Manager', 'Brightloom (fictional)', 'United States (remote)']);
  assert.equal(first.url, 'https://himalayas.app/companies/brightloom/jobs/implementation-manager');
  assert.equal(first.applyUrl, 'https://jobs.ashbyhq.com/brightloom/0b7e0000-0000-4000-8000-000000000001');
  assert.match(first.text, /Lead customer implementations/);
  assert.match(first.text, /Salary: 110000 to 130000 USD a year/);
  assert.equal(second.location, 'United Kingdom (remote)');
  await assert.rejects(himalayasSearch('x', { get: pages({ status: 429, body: '' }) }), { kind: 'blocked' });
});

test('Jobicy and Remote OK: one request each, credited links, the legal notice skipped', async () => {
  const { jobicyLatest, JOBICY_URL } = await import('../src/sources/jobicy.mjs');
  const { remoteOkLatest } = await import('../src/sources/remoteok.mjs');
  let get = pages({ status: 200, body: fixture('jobicy-latest.json') });
  const jobs = await jobicyLatest({ get });
  assert.equal(get.calls[0].url, JOBICY_URL);
  assert.deepEqual(jobs.map((j) => [j.source, j.externalId, j.title, j.url]), [
    ['jobicy', '701', 'Customer Success Manager', 'https://jobicy.com/jobs/701-customer-success-manager'],
    ['jobicy', '702', 'Backend Engineer', 'https://jobicy.com/jobs/702-backend-engineer'],
  ]);
  assert.equal(jobs[0].location, 'USA (remote)');
  get = pages({ status: 200, body: fixture('remoteok-latest.json') });
  const ok = await remoteOkLatest({ get });
  assert.equal(get.calls[0].url, 'https://remoteok.com/api');
  assert.equal(ok.length, 2, 'the first element is the legal notice, not a job');
  assert.deepEqual([ok[0].title, ok[0].location, ok[0].applyUrl], ['Solutions Engineer', 'US Only (remote)', 'https://job-boards.greenhouse.io/orchardnine/jobs/4004']);
  assert.doesNotMatch(ok[0].text, /Salary/, 'a zero salary is not shown');
});
