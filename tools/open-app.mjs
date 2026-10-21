// One step to use the app: opens http://127.0.0.1:8090 in the default browser, starting the server
// first when it is not running yet. The server then runs in this terminal; Ctrl+C stops it.
// Arguments go to the server, so `npm run open -- --example` starts the fictional example profile.
//
//   npm run open             (any OS)
//   tools\open-app.cmd       (Windows, double-click or a desktop shortcut)
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOST, PORT } from '../server.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const URL_TO_OPEN = `http://${HOST}:${PORT}/`;
const READY_TIMEOUT_MS = 20000;

// 'app' when Job Copilot answers on the port, 'other' when something else does, null when nothing does.
async function whoIsListening() {
  try {
    const res = await fetch(`${URL_TO_OPEN}api/health`, { signal: AbortSignal.timeout(1500) });
    const body = await res.json().catch(() => null);
    return res.ok && body?.ok === true ? 'app' : 'other';
  } catch (err) {
    return err.name === 'TimeoutError' ? 'other' : null;
  }
}

function openBrowser(url) {
  const [command, args] =
    process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsVerbatimArguments: process.platform === 'win32' });
  child.on('error', () => console.log(`Could not open a browser. Open ${url} yourself.`));
  child.unref();
}

const running = await whoIsListening();
if (running === 'app') {
  console.log(`Job Copilot is already running. Opening ${URL_TO_OPEN}`);
  openBrowser(URL_TO_OPEN);
} else if (running === 'other') {
  console.error(`Port ${PORT} is used by another program, so Job Copilot cannot start. Close that program and try again.`);
  process.exitCode = 1;
} else {
  const server = spawn(process.execPath, [join(root, 'server.mjs'), ...process.argv.slice(2)], { cwd: root, stdio: 'inherit' });
  let started = false;
  server.on('exit', (code) => {
    if (!started) console.error('The server stopped before it was ready; the reason is above.');
    process.exit(code ?? 1);
  });
  // Ctrl+C reaches the server too (same terminal); this script just waits for it to exit.
  process.on('SIGINT', () => {});

  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!started && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300));
    started = (await whoIsListening()) === 'app';
  }
  if (started) openBrowser(URL_TO_OPEN);
  else console.error(`The server did not answer within ${READY_TIMEOUT_MS / 1000} seconds. Open ${URL_TO_OPEN} once it says it is running.`);
}
