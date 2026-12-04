import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const binary = process.platform === 'win32' ? process.argv[2] : '/ms-playwright/chromium-1255/chrome-linux64/chrome';
const state = { check: 'protected Chromium on about:blank', result: 'starting' };
const server = createServer((request, response) => {
  if (request.method !== 'GET' || !['/', '/healthz'].includes(request.url)) {
    response.writeHead(404).end();
    return;
  }
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(state));
});
const checkOnly = process.argv.includes('--check-only');
if (!checkOnly) server.listen(Number(process.env.PORT || 10000), process.platform === 'win32' ? '127.0.0.1' : '0.0.0.0');

async function check() {
  if (process.platform === 'linux' && process.getuid() === 0) return 'wrong_process_user';
  const profile = await mkdtemp(join(tmpdir(), 'blank-browser-'));
  try {
    const { stdout } = await promisify(execFile)(binary, [
      '--headless', '--no-first-run', '--disable-gpu', '--disable-background-networking',
      '--disable-component-update', '--disable-sync', '--disable-extensions', '--host-resolver-rules=MAP * ~NOTFOUND',
      '--user-data-dir=' + profile, '--dump-dom', 'about:blank',
    ], { timeout: 90000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 256 * 1024 });
    return /<html[\s>]/i.test(stdout) && /<body><\/body>/i.test(stdout) ? 'opened_blank_page' : 'no_blank_page_evidence';
  } catch (error) {
    if (/no usable sandbox|failed to move to new namespace|namespace sandbox.*not permitted/i.test(error.stderr || '')) return 'browser_isolation_unavailable';
    if (error.code === 'ENOENT') return 'browser_missing';
    if (error.killed) return 'browser_timeout';
    return 'browser_start_failed';
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}
try { state.result = await check(); }
catch { state.result = 'check_failed'; }
console.log(JSON.stringify(state));
if (checkOnly && state.result !== 'opened_blank_page') process.exitCode = 1;
