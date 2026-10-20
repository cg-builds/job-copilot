// Loads CG's resume and preferences from data/, or the fictional example profile when data/ has no resume.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const DEFAULT_DATA_DIR = join(root, 'data');
export const DEFAULT_EXAMPLES_DIR = join(root, 'examples');

export const TRACKS = ['ai', 'wordpress'];
const PREFERENCE_FIELDS = ['tracks', 'location', 'salaryFloor', 'dealbreakers', 'keywords'];
const LOCATION_FIELDS = ['remote', 'hybridNear', 'maxCommuteMiles'];

export function emptyPreferences() {
  return {
    tracks: [...TRACKS],
    location: { remote: true, hybridNear: null, maxCommuteMiles: null },
    salaryFloor: null,
    dealbreakers: [],
    keywords: { ai: [], wordpress: [] },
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

  if (raw.dealbreakers !== undefined) prefs.dealbreakers = textList(raw.dealbreakers, 'dealbreakers', problems);

  if (raw.keywords !== undefined) {
    if (!isPlainObject(raw.keywords)) {
      problems.push(`keywords must be an object with ${TRACKS.join(' and ')} lists`);
    } else {
      for (const key of Object.keys(raw.keywords)) {
        if (TRACKS.includes(key)) prefs.keywords[key] = textList(raw.keywords[key], `keywords.${key}`, problems);
        else problems.push(`unknown field "keywords.${key}" was ignored`);
      }
    }
  }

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

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}
