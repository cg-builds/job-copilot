// Loads CG's resume and preferences from data/, or the fictional example profile when data/ has no resume.
// Also saves an edited resume or preferences, keeping a copy of the old file.
import { constants, copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { placeholdersIn, resumeProblem } from './resume-review.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_DATA_DIR = join(root, 'data');
export const DEFAULT_EXAMPLES_DIR = join(root, 'examples');

export const TRACKS = ['ai', 'wordpress'];
const PREFERENCE_FIELDS = ['tracks', 'location', 'salaryFloor', 'dealbreakers', 'targetTitles', 'titleFamilies', 'excludeTitles', 'keywords', 'priorities'];
const LOCATION_FIELDS = ['remote', 'remoteOnly', 'usOnly', 'hybridNear', 'maxCommuteMiles'];

export function emptyPreferences() {
  return {
    tracks: [...TRACKS],
    location: { remote: true, remoteOnly: false, usOnly: false, hybridNear: null, maxCommuteMiles: null },
    salaryFloor: null,
    dealbreakers: [],
    targetTitles: [],
    titleFamilies: [],
    excludeTitles: [],
    keywords: { ai: [], wordpress: [] },
    priorities: [],
  };
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

// source is 'data' or 'example'. preferencesFound is false when preferences.json is missing
// (empty defaults are used). problems lists anything in the files that was ignored.
export function loadProfile({ dataDir = DEFAULT_DATA_DIR, examplesDir = DEFAULT_EXAMPLES_DIR } = {}) {
  const ownResume = readText(join(dataDir, 'resume.md'));
  const source = ownResume !== null && ownResume.trim() ? 'data' : 'example';
  const dir = source === 'data' ? dataDir : examplesDir;
  const label = source === 'data' ? 'data' : 'examples';

  const resume = source === 'data' ? ownResume : readText(join(examplesDir, 'resume.md'));
  if (resume === null) throw new Error(`No resume found in ${dataDir} or ${examplesDir}.`);

  const problems = [];
  if (ownResume !== null && source === 'example') problems.push('data/resume.md is empty, so the example profile is shown.');

  let preferences = emptyPreferences();
  const prefsText = readText(join(dir, 'preferences.json'));
  if (prefsText !== null) {
    let raw;
    try {
      raw = JSON.parse(prefsText);
    } catch (err) {
      problems.push(`${label}/preferences.json is not valid JSON (${err.message}); using empty preferences.`);
    }
    if (raw !== undefined) {
      const checked = validatePreferences(raw);
      preferences = checked.preferences;
      problems.push(...checked.problems.map((p) => `${label}/preferences.json: ${p}`));
    }
  }

  return { source, resume, preferences, preferencesFound: prefsText !== null, problems };
}

// A resume that cannot be saved as it is; the message is in plain words for the page.
export class ResumeSaveError extends Error {}

export const RESUME_HISTORY_DIR = 'resume-history';

function stamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

// Copies dataDir/<name>.<ext> to <historyDir>/<name>-YYYYMMDD-HHMMSS.<ext> (then -2, -3 when the
// name is taken) and returns that path relative to the data folder.
function backUp(dataDir, file, historyDir, now) {
  const dot = file.lastIndexOf('.');
  const [name, ext] = [file.slice(0, dot), file.slice(dot)];
  const dir = join(dataDir, historyDir);
  mkdirSync(dir, { recursive: true });
  for (let n = 1; ; n++) {
    const copy = `${name}-${stamp(now)}${n > 1 ? `-${n}` : ''}${ext}`;
    try {
      copyFileSync(join(dataDir, file), join(dir, copy), constants.COPYFILE_EXCL);
      return `${historyDir}/${copy}`;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

// Writes text to a temp file that is renamed over dataDir/file, so a crash never leaves half a file.
function writeAtomic(dataDir, file, text) {
  const temp = join(dataDir, `.${file}-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: 'wx' });
    renameSync(temp, join(dataDir, file));
  } finally {
    rmSync(temp, { force: true });
  }
}

// Writes text to dataDir/resume.md. A non-empty old resume is copied to resume-history/ first, and
// the new text goes to a temp file that is renamed over resume.md, so a crash never leaves half a
// file. Throws ResumeSaveError for text that cannot be saved. Returns { backup } (null when there
// was nothing to keep).
export function saveResume(text, { dataDir = DEFAULT_DATA_DIR, now = new Date() } = {}) {
  const problem = resumeProblem(text);
  if (problem) throw new ResumeSaveError(problem);
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const open = lines.flatMap((line, i) => (placeholdersIn(line).length ? [i + 1] : []));
  if (open.length) {
    throw new ResumeSaveError(`Line${open.length > 1 ? 's' : ''} ${open.join(', ')} still ${open.length > 1 ? 'have' : 'has'} a placeholder such as [number]. Fill ${open.length > 1 ? 'them' : 'it'} in or remove ${open.length > 1 ? 'them' : 'it'} first.`);
  }

  mkdirSync(dataDir, { recursive: true });
  const old = readText(join(dataDir, 'resume.md'));
  const backup = old !== null && old.trim() ? backUp(dataDir, 'resume.md', RESUME_HISTORY_DIR, now) : null;
  writeAtomic(dataDir, 'resume.md', `${lines.join('\n').trimEnd()}\n`);
  return { backup };
}

// Preferences that cannot be saved as they are; the message is in plain words for the page.
export class PreferencesSaveError extends Error {}

export const PREFERENCES_HISTORY_DIR = 'preferences-history';

// Writes raw preferences to dataDir/preferences.json. Unlike loading, any problem refuses the
// save, so nothing CG typed is silently dropped. The old file is copied to preferences-history/
// first. Returns { preferences, backup } (backup is null when there was no file to keep).
export function savePreferences(raw, { dataDir = DEFAULT_DATA_DIR, now = new Date() } = {}) {
  const { preferences, problems } = validatePreferences(raw);
  if (problems.length) throw new PreferencesSaveError(`Not saved: ${problems.join('; ')}.`);
  mkdirSync(dataDir, { recursive: true });
  const old = readText(join(dataDir, 'preferences.json'));
  const backup = old !== null && old.trim() ? backUp(dataDir, 'preferences.json', PREFERENCES_HISTORY_DIR, now) : null;
  writeAtomic(dataDir, 'preferences.json', `${JSON.stringify(preferences, null, 2)}\n`);
  return { preferences, backup };
}

// Returns clean preferences plus a list of problems. Bad values are reported and replaced
// by defaults instead of throwing, so a typo never stops the app from starting.
export function validatePreferences(raw) {
  const prefs = emptyPreferences();
  const problems = [];
  if (!isPlainObject(raw)) return { preferences: prefs, problems: ['must be a JSON object'] };

  for (const key of Object.keys(raw)) {
    if (!PREFERENCE_FIELDS.includes(key)) problems.push(`unknown field "${key}" was ignored`);
  }

  if (raw.tracks !== undefined) {
    const tracks = textList(raw.tracks, 'tracks', problems);
    const unknown = tracks.filter((t) => !TRACKS.includes(t));
    if (unknown.length) problems.push(`tracks: unknown ${unknown.join(', ')} (use ${TRACKS.join(' or ')})`);
    const known = [...new Set(tracks.filter((t) => TRACKS.includes(t)))];
    if (known.length) prefs.tracks = known;
    else problems.push('tracks: none left, so both tracks are used');
  }

  if (raw.location !== undefined) {
    const loc = raw.location;
    if (!isPlainObject(loc)) {
      problems.push('location must be an object');
    } else {
      for (const key of Object.keys(loc)) {
        if (!LOCATION_FIELDS.includes(key)) problems.push(`unknown field "location.${key}" was ignored`);
      }
      if (loc.remote !== undefined) {
        if (typeof loc.remote === 'boolean') prefs.location.remote = loc.remote;
        else problems.push('location.remote must be true or false');
      }
      if (loc.remoteOnly !== undefined) {
        if (typeof loc.remoteOnly === 'boolean') prefs.location.remoteOnly = loc.remoteOnly;
        else problems.push('location.remoteOnly must be true or false');
      }
      // usOnly: skip found jobs whose location names only places outside the United States.
      if (loc.usOnly !== undefined) {
        if (typeof loc.usOnly === 'boolean') prefs.location.usOnly = loc.usOnly;
        else problems.push('location.usOnly must be true or false');
      }
      if (loc.hybridNear != null) {
        if (typeof loc.hybridNear === 'string' && loc.hybridNear.trim()) prefs.location.hybridNear = loc.hybridNear.trim();
        else problems.push('location.hybridNear must be a place name or null');
      }
      if (loc.maxCommuteMiles != null) {
        if (isPositiveNumber(loc.maxCommuteMiles)) prefs.location.maxCommuteMiles = loc.maxCommuteMiles;
        else problems.push('location.maxCommuteMiles must be a positive number or null');
      }
    }
  }

  if (raw.salaryFloor != null) {
    if (isPositiveNumber(raw.salaryFloor)) prefs.salaryFloor = raw.salaryFloor;
    else problems.push('salaryFloor must be a positive number (yearly, in dollars) or null');
  }

  // Phrase lists: an entry written as "Senior, Staff, Lead" counts as three phrases, not one.
  if (raw.dealbreakers !== undefined) prefs.dealbreakers = phraseList(raw.dealbreakers, 'dealbreakers', problems);

  // The roles CG wants, such as "AI Solutions Consultant". Found jobs must have one of these as their title,
  // and the score leans on it (src/analyze.mjs).
  if (raw.targetTitles !== undefined) prefs.targetTitles = phraseList(raw.targetTitles, 'targetTitles', problems);

  // Wider role families, such as "Implementation" or "Customer Success". A found job passes the
  // search's title gate when its title matches a target title or a family; the reading screen then
  // judges the work. Families do not raise the score the way target titles do.
  if (raw.titleFamilies !== undefined) prefs.titleFamilies = phraseList(raw.titleFamilies, 'titleFamilies', problems);

  // Phrases checked against the job title only, such as "Senior" or "Account Executive".
  if (raw.excludeTitles !== undefined) prefs.excludeTitles = phraseList(raw.excludeTitles, 'excludeTitles', problems);

  if (raw.keywords !== undefined) {
    if (!isPlainObject(raw.keywords)) {
      problems.push(`keywords must be an object with ${TRACKS.join(' and ')} lists`);
    } else {
      for (const key of Object.keys(raw.keywords)) {
        if (TRACKS.includes(key)) prefs.keywords[key] = phraseList(raw.keywords[key], `keywords.${key}`, problems);
        else problems.push(`unknown field "keywords.${key}" was ignored`);
      }
    }
  }

  // Plain sentences for the scorer, most important first.
  if (raw.priorities !== undefined) prefs.priorities = textList(raw.priorities, 'priorities', problems);

  return { preferences: prefs, problems };
}

function textList(value, field, problems) {
  if (!Array.isArray(value)) {
    problems.push(`${field} must be a list of text`);
    return [];
  }
  const out = [];
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) out.push(item.trim());
    else problems.push(`${field}: skipped an entry that is not text`);
  }
  return out;
}

// A text list where commas also separate entries. A comma between digits ("$100,000") is kept.
function phraseList(value, field, problems) {
  const out = [];
  for (const item of textList(value, field, problems)) {
    for (const part of item.split(/,(?!\d)/)) {
      const phrase = part.trim();
      if (phrase && !out.some((p) => p.toLowerCase() === phrase.toLowerCase())) out.push(phrase);
    }
  }
  return out;
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
