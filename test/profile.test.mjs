import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_EXAMPLES_DIR,
  PreferencesSaveError,
  ResumeSaveError,
  emptyPreferences,
  loadProfile,
  savePreferences,
  saveResume,
  validatePreferences,
} from '../src/profile.mjs';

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
    location: { remote: false, remoteOnly: true, hybridNear: '  Testville, NY ', maxCommuteMiles: 25 },
    salaryFloor: null,
    dealbreakers: [' unpaid '],
    excludeTitles: [' Account Executive '],
    keywords: { ai: ['LLM'] },
    priorities: [' Plugin roles first. ', 'Custom code over page builders.'],
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(preferences, {
    tracks: ['wordpress'],
    location: { remote: false, remoteOnly: true, usOnly: false, hybridNear: 'Testville, NY', maxCommuteMiles: 25 },
    salaryFloor: null,
    dealbreakers: ['unpaid'],
    targetTitles: [],
    titleFamilies: [],
    excludeTitles: ['Account Executive'],
    keywords: { ai: ['LLM'], wordpress: [] },
    priorities: ['Plugin roles first.', 'Custom code over page builders.'],
  });
});

test('bad values are reported and replaced by defaults', () => {
  const { preferences, problems } = validatePreferences({
    tracks: ['crypto'],
    location: { remote: 'yes', remoteOnly: 'yes', maxCommuteMiles: -5, office: 'x' },
    salaryFloor: '90k',
    dealbreakers: 'unpaid',
    keywords: { ai: ['LLM', 42], design: [] },
    priorities: 'remote first',
    salary: 1,
  });
  assert.deepEqual(preferences, { ...emptyPreferences(), keywords: { ai: ['LLM'], wordpress: [] } });
  const all = problems.join('\n');
  for (const expected of [
    'unknown field "salary"',
    'tracks: unknown crypto',
    'location.remote must be true or false',
    'location.remoteOnly must be true or false',
    'location.maxCommuteMiles must be a positive number',
    'unknown field "location.office"',
    'salaryFloor must be a positive number',
    'dealbreakers must be a list of text',
    'keywords.ai: skipped an entry that is not text',
    'unknown field "keywords.design"',
    'priorities must be a list of text',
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

// ---- Saving an edited resume (Milestone 8) ----

const AT = new Date(2026, 9, 20, 9, 30, 5);

test('the first save writes resume.md with nothing to back up', () => {
  const dir = dataDir();
  assert.deepEqual(saveResume('# Sam Rivera\r\n\r\n- Built 40 sites\r\n\r\n\r\n', { dataDir: dir, now: AT }), { backup: null });
  assert.equal(readFileSync(join(dir, 'resume.md'), 'utf8'), '# Sam Rivera\n\n- Built 40 sites\n');
  assert.deepEqual(readdirSync(dir), ['resume.md'], 'no history folder and no temp file left behind');
  assert.equal(load(dir).source, 'data');
});

test('a save copies the old resume to resume-history first, with -2 when the name is taken', () => {
  const dir = dataDir({ 'resume.md': '# Old one\n' });
  assert.deepEqual(saveResume('# New one', { dataDir: dir, now: AT }), { backup: 'resume-history/resume-20261020-093005.md' });
  assert.deepEqual(saveResume('# Newer one', { dataDir: dir, now: AT }), { backup: 'resume-history/resume-20261020-093005-2.md' });
  const history = join(dir, 'resume-history');
  assert.equal(readFileSync(join(history, 'resume-20261020-093005.md'), 'utf8'), '# Old one\n');
  assert.equal(readFileSync(join(history, 'resume-20261020-093005-2.md'), 'utf8'), '# New one\n');
  assert.equal(readFileSync(join(dir, 'resume.md'), 'utf8'), '# Newer one\n');
  assert.deepEqual(readdirSync(dir).sort(), ['resume-history', 'resume.md']);
});

test('an empty old resume is not backed up', () => {
  const dir = dataDir({ 'resume.md': '  \n' });
  assert.deepEqual(saveResume('# New', { dataDir: dir, now: AT }), { backup: null });
  assert.ok(!existsSync(join(dir, 'resume-history')));
});

test('a resume with placeholders or bad text is refused and nothing changes', () => {
  const dir = dataDir({ 'resume.md': '# Old\n' });
  const refuse = (text, message) => assert.throws(() => saveResume(text, { dataDir: dir, now: AT }), (err) => err instanceof ResumeSaveError && message.test(err.message));
  refuse('# Sam\n\n- Built [number] sites\n- Cut load time by [percent]', /^Lines 3, 4 still have a placeholder such as \[number\]/);
  refuse('# Sam\n- Built [number] sites', /^Line 2 still has a placeholder/);
  refuse('   ', /empty/);
  refuse(42, /must be text/);
  assert.equal(readFileSync(join(dir, 'resume.md'), 'utf8'), '# Old\n');
  assert.deepEqual(readdirSync(dir), ['resume.md']);
  assert.doesNotThrow(() => saveResume('# Sam\n\nSee [my site](https://example.com)', { dataDir: dir, now: AT }), 'a Markdown link is not a placeholder');
});

// ---- Saving edited preferences from the Profile page ----

const EDITED = {
  tracks: ['ai'],
  location: { remote: true, remoteOnly: true, hybridNear: ' Hyde Park, NY ', maxCommuteMiles: null },
  salaryFloor: 120000,
  dealbreakers: ['unpaid', ' commission only '],
  excludeTitles: ['Account Executive'],
  keywords: { ai: ['LLM', 'RAG'], wordpress: [] },
  priorities: ['Applied AI roles first.'],
};

test('saving preferences writes clean JSON and backs up the old file', () => {
  const dir = dataDir({ 'resume.md': '# Sam\n', 'preferences.json': '{"tracks":["wordpress"]}' });
  const { preferences, backup } = savePreferences(EDITED, { dataDir: dir, now: AT });
  assert.equal(backup, 'preferences-history/preferences-20261020-093005.json');
  assert.equal(readFileSync(join(dir, 'preferences-history', 'preferences-20261020-093005.json'), 'utf8'), '{"tracks":["wordpress"]}');
  assert.equal(preferences.location.hybridNear, 'Hyde Park, NY', 'text is trimmed');
  assert.deepEqual(preferences.dealbreakers, ['unpaid', 'commission only']);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8')), preferences);
  assert.deepEqual(load(dir).preferences, preferences);
  assert.deepEqual(load(dir).problems, []);
  assert.deepEqual(readdirSync(dir).sort(), ['preferences-history', 'preferences.json', 'resume.md'], 'no temp file left behind');

  assert.equal(savePreferences(EDITED, { dataDir: dir, now: AT }).backup, 'preferences-history/preferences-20261020-093005-2.json');
});

test('the first preferences save has nothing to back up', () => {
  const dir = dataDir({ 'resume.md': '# Sam\n' });
  assert.equal(savePreferences(EDITED, { dataDir: dir, now: AT }).backup, null);
  assert.ok(!existsSync(join(dir, 'preferences-history')));
});

test('preferences with any problem are refused and nothing changes', () => {
  const dir = dataDir({ 'preferences.json': '{"tracks":["ai"]}' });
  const refuse = (raw, message) =>
    assert.throws(() => savePreferences(raw, { dataDir: dir, now: AT }), (err) => err instanceof PreferencesSaveError && message.test(err.message));
  refuse({ ...EDITED, salaryFloor: -5 }, /^Not saved: salaryFloor must be a positive number/);
  refuse({ ...EDITED, tracks: ['crypto'] }, /tracks: unknown crypto/);
  refuse({ ...EDITED, dealbreakers: ['ok', ''] }, /dealbreakers: skipped an entry that is not text/);
  refuse({ ...EDITED, extra: true }, /unknown field "extra"/);
  refuse(['not', 'an', 'object'], /must be a JSON object/);
  assert.equal(readFileSync(join(dir, 'preferences.json'), 'utf8'), '{"tracks":["ai"]}');
  assert.deepEqual(readdirSync(dir), ['preferences.json']);
});
