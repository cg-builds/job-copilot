import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_EXAMPLES_DIR, emptyPreferences, loadProfile, validatePreferences } from '../src/profile.mjs';

let tmp;
let n = 0;
before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'job-copilot-profile-'));
});
after(() => rmSync(tmp, { recursive: true, force: true }));

// A fresh fake data/ folder holding the given files.
function dataDir(files = {}) {
  const dir = mkdtempSync(join(tmp, `data${n++}-`));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

const load = (dir) => loadProfile({ dataDir: dir, examplesDir: DEFAULT_EXAMPLES_DIR });

test('an empty data folder shows the full example profile', () => {
  const profile = load(dataDir());
  assert.equal(profile.source, 'example');
  assert.match(profile.resume, /Jordan Avery/);
  assert.equal(profile.preferencesFound, true);
  assert.equal(profile.preferences.salaryFloor, 85000);
  assert.deepEqual(profile.problems, []);
});

test('the example preferences file is valid', () => {
  const profile = load(dataDir());
  assert.deepEqual(profile.problems, []);
  assert.deepEqual(profile.preferences.tracks, ['ai', 'wordpress']);
  assert.equal(profile.preferences.location.hybridNear, 'Riverton, NY');
});

test('an own resume without preferences uses empty preferences, never the example ones', () => {
  const profile = load(dataDir({ 'resume.md': '# Test Person\n\n- Fictional skill' }));
  assert.equal(profile.source, 'data');
  assert.equal(profile.resume, '# Test Person\n\n- Fictional skill');
  assert.equal(profile.preferencesFound, false);
  assert.deepEqual(profile.preferences, emptyPreferences());
});

test('an empty resume file falls back to the example and says so', () => {
  const profile = load(dataDir({ 'resume.md': '  \n' }));
  assert.equal(profile.source, 'example');
  assert.match(profile.problems[0], /empty/);
});

test('broken preferences JSON is reported and does not crash', () => {
  const profile = load(dataDir({ 'resume.md': '# Test Person', 'preferences.json': '{ "tracks": [' }));
  assert.equal(profile.preferencesFound, true);
  assert.deepEqual(profile.preferences, emptyPreferences());
  assert.match(profile.problems[0], /^data\/preferences\.json is not valid JSON/);
});

test('a byte order mark from Windows Notepad is ignored', () => {
  const profile = load(dataDir({ 'resume.md': '# Test Person', 'preferences.json': '﻿{"salaryFloor": 70000}' }));
  assert.deepEqual(profile.problems, []);
  assert.equal(profile.preferences.salaryFloor, 70000);
});

test('valid preferences are cleaned up', () => {
  const { preferences, problems } = validatePreferences({
    tracks: ['wordpress', 'wordpress'],
    location: { remote: false, hybridNear: '  Testville, NY ', maxCommuteMiles: 25 },
    salaryFloor: null,
    dealbreakers: [' unpaid '],
    keywords: { ai: ['LLM'] },
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(preferences, {
    tracks: ['wordpress'],
    location: { remote: false, hybridNear: 'Testville, NY', maxCommuteMiles: 25 },
    salaryFloor: null,
    dealbreakers: ['unpaid'],
    keywords: { ai: ['LLM'], wordpress: [] },
  });
});

test('bad values are reported and replaced by defaults', () => {
  const { preferences, problems } = validatePreferences({
    tracks: ['crypto'],
    location: { remote: 'yes', maxCommuteMiles: -5, office: 'x' },
    salaryFloor: '90k',
    dealbreakers: 'unpaid',
    keywords: { ai: ['LLM', 42], design: [] },
    salary: 1,
  });
  assert.deepEqual(preferences, { ...emptyPreferences(), keywords: { ai: ['LLM'], wordpress: [] } });
  const all = problems.join('\n');
  for (const expected of [
    'unknown field "salary"',
    'tracks: unknown crypto',
    'location.remote must be true or false',
    'location.maxCommuteMiles must be a positive number',
    'unknown field "location.office"',
    'salaryFloor must be a positive number',
    'dealbreakers must be a list of text',
    'keywords.ai: skipped an entry that is not text',
    'unknown field "keywords.design"',
  ]) {
    assert.ok(all.includes(expected), `missing problem: ${expected}`);
  }
});

test('preferences that are not an object are refused', () => {
  for (const raw of [null, [], 'text', 3]) {
    const { preferences, problems } = validatePreferences(raw);
    assert.deepEqual(preferences, emptyPreferences());
    assert.deepEqual(problems, ['must be a JSON object']);
  }
});
