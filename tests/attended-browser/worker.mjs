// Synthetic OS display and browser. The container has no external network.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { chromium } from 'playwright';
console.log('Fixture service started');

// A private loopback viewer for this disposable, offline test container only.
const vnc = spawn('x11vnc', ['-display', process.env.DISPLAY, '-localhost', '-rfbport', '5900', '-nopw', '-forever', '-noxdamage', '-nosel'], { stdio: 'ignore' });
const viewer = spawn('websockify', ['--web=/usr/share/novnc', '127.0.0.1:6080', '127.0.0.1:5900'], { stdio: 'ignore' });
let released = false;
let page;
const server = createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/return' && page && !released) {
    released = true;
    res.writeHead(204).end();
  } else if (req.method === 'GET' && req.url === '/ready') {
    res.writeHead(page ? 200 : 503).end();
  } else {
    res.writeHead(404).end();
  }
}).listen(7080, '127.0.0.1');
let browser;
try {
  console.log('Launching isolated Chromium in the native display');
  browser = await chromium.launch({ headless: false, chromiumSandbox: true, timeout: 120000, args: ['--kiosk'] });
  console.log('Chromium launched');
  const context = await browser.newContext({ viewport: null, offline: true });
  const original = await context.newPage();
  const mutations = [];
  await original.exposeFunction('sampleChange', (action) => {
    assert.equal(released, true);
    mutations.push(action);
  });
  await original.setContent('<title>Offline example</title><style>button {position:fixed;inset:0;width:100%;font-size:26px}</style>' +
    '<button onclick="sessionStorageReady=true;this.textContent=\'Example buyer ready\';this.disabled=true">Finish example sign-in</button>');
  page = original;
  console.log('Offline browser is ready for the separate operator');
  const deadline = Date.now() + 120000;
  while (!released && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(released, true, 'operator returned this run');
  await original.waitForFunction(() => window.sessionStorageReady === true, null, { timeout: 5000 });
  assert.deepEqual(mutations, []);
  await original.setContent('<button id="add" onclick="sampleChange(\'add\');document.querySelector(\'#line\').hidden=false">Add one example item</button>' +
    '<section id="line" hidden>Example package · quantity 1<button onclick="sampleChange(\'remove\');this.parentElement.remove();document.querySelector(\'#empty\').hidden=false">Remove</button></section>' +
    '<span id="empty" hidden>Empty cart</span>');
  await original.getByRole('button', { name: 'Add one example item' }).click();
  assert.match(await original.locator('#line').innerText(), /quantity 1/);
  await original.getByRole('button', { name: 'Remove' }).click();
  assert.equal(await original.getByText('Empty cart', {exact:true}).isVisible(), true);
  assert.deepEqual(mutations, ['add', 'remove']);
  assert.equal(context.pages().length, 1);
  console.log('PASS native operator input, explicit return, same tab, one add, one removal, empty receipt');
} finally {
  await browser?.close();
  server.close();
  vnc.kill();
  viewer.kill();
}
