// Dependency-free lint: syntax-checks every .mjs file in the repo and the browser .js modules in
// public/ with `node --check` (package.json sets "type": "module", so .js files are checked as modules).
// Prints one line per problem and exits 1 if any file fails.
import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const skip = new Set(['node_modules', '.git', 'results']);

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.name.endsWith('.mjs') || (entry.name.endsWith('.js') && relative(root, dir) === 'public')) out.push(full);
  }
  return out;
}

let failed = 0;
const files = walk(root);
for (const file of files) {
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed++;
    const first = (r.stderr || '').split(/\r?\n/).find((l) => l.trim()) || 'syntax error';
    console.log(`${relative(root, file)}: ${first.trim()}`);
  }
}
console.log(`lint: ${files.length} files, ${failed} with errors`);
process.exit(failed ? 1 : 0);
