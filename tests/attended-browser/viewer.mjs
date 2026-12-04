// Runs outside the worker CPU and memory cgroup, sharing only its isolated loopback network.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
let ready = false;
for (let i = 0; i < 190; i++) {
  ready = await fetch('http://127.0.0.1:7080/ready').then(r => r.ok).catch(() => false);
  if (ready) break;
  await new Promise(resolve => setTimeout(resolve, 1000));
}
assert.equal(ready, true, 'worker browser ready');
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1000, height: 720 } });
  await page.goto('http://127.0.0.1:6080/vnc.html?autoconnect=1&resize=scale&path=websockify');
  await page.waitForFunction(() => document.documentElement.classList.contains('noVNC_connected'));
  const display = page.locator('#noVNC_container canvas');
  await display.click();
  // The sample has only one large button. Return the synthetic desktop to the worker.
  const reply = await fetch('http://127.0.0.1:7080/return', { method: 'POST' });
  assert.equal(reply.status, 204);
} finally { await browser.close(); }
