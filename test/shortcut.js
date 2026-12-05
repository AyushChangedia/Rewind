/*
 * Rewind: the real keyboard shortcut, with the real manifest.
 *
 *   xvfb-run -a -s "-screen 0 1366x900x24" node test/shortcut.js
 *
 * Needs Playwright + Chromium, python3 with python-xlib (pip install
 * python-xlib), an X server ($DISPLAY; xvfb-run provides one) and port 443
 * for the mock server.
 *
 * test/e2e.js starts Rewind from the service worker, which only works because
 * its copy of the extension gets "<all_urls>". This test loads the extension
 * exactly as shipped and presses Alt+T through the X server (XTEST): Chrome
 * handles extension shortcuts in the browser process and grants activeTab only
 * for a real invocation. It shows that activeTab alone covers everything
 * Rewind does on activation: capturing the tab, injecting the overlay, and the
 * per-tab rule that lets web.archive.org be framed. (The mock's
 * en.wikipedia.org snapshots answer with X-Frame-Options: DENY, and Chrome
 * applies a header rule only when the extension may access both the archive
 * and the page that embeds it.)
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { startMockServer } = require('./mock-archive');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.REWIND_SHOTS || path.join(__dirname, 'artifacts');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let total = 0;
let failures = 0;
function check(name, ok, detail = '') {
  total += 1;
  if (!ok) failures += 1;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
}

/** Real key presses / pointer moves through the X server (see xkeys.py). */
function x11(...args) {
  execFileSync('python3', [path.join(__dirname, 'xkeys.py'), ...args], { stdio: 'inherit' });
}

/** Evaluates an expression in a DevTools target (by its WebSocket URL) and returns the value. */
function cdpEval(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error('DevTools timeout'));
    }, 5000);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      resolve(msg.result?.result?.value);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('DevTools connection failed'));
    };
  });
}

/** Polls fn until it returns something truthy, or the timeout passes. */
async function waitFor(fn, timeout = 10000, every = 100) {
  const t0 = Date.now();
  for (;;) {
    const value = await fn().catch(() => undefined);
    if (value || Date.now() - t0 > timeout) return value;
    await sleep(every);
  }
}

(async () => {
  if (!process.env.DISPLAY) {
    console.error('No $DISPLAY. Run: xvfb-run -a -s "-screen 0 1366x900x24" node test/shortcut.js');
    process.exit(2);
  }
  fs.mkdirSync(SHOTS, { recursive: true });
  const mock = await startMockServer({ port: 443 });

  // The extension exactly as shipped (only the test folder and dotfiles left out).
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-real-'));
  for (const entry of fs.readdirSync(ROOT)) {
    if (entry === 'test' || entry.startsWith('.')) continue;
    fs.cpSync(path.join(ROOT, entry), path.join(extDir, entry), { recursive: true });
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-real-profile-'));
  const context = await chromium.launchPersistentContext(profile, {
    channel: 'chromium',
    headless: false,
    viewport: null,
    args: [
      '--window-position=0,0',
      '--window-size=1366,900',
      '--remote-debugging-port=0', // to reach the extension popup, which Playwright doesn't list as a page
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--host-resolver-rules=MAP * 127.0.0.1',
      '--no-proxy-server',
      `--ignore-certificate-errors-spki-list=${mock.spki}`,
    ],
  });
  const sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  const page = context.pages()[0] || (await context.newPage());
  for (const p of context.pages()) if (p !== page) await p.close();

  const activeTabId = () => sw.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id);
  const sessionRules = () => sw.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id));
  const overlayOpen = () => page.evaluate(() => !!document.querySelector('rewind-overlay'));
  const overlayGone = async () => !(await overlayOpen());

  try {
    console.log('\n▶ Alt+T on en.wikipedia.org (strict CSP; its snapshots send X-Frame-Options: DENY)');
    await page.goto('https://en.wikipedia.org/wiki/Time_travel');
    await page.bringToFront();
    x11('--pointer', '683', '420', '--click'); // focus the page, as a user would
    const manifest = await sw.evaluate(() => chrome.runtime.getManifest());
    check('loaded with the real manifest', manifest.host_permissions.join(' ') === 'https://web.archive.org/* https://archive.org/*', manifest.host_permissions.join(' '));
    const tabId = await activeTabId();

    x11('alt+t');
    check('Alt+T opens the overlay', await waitFor(overlayOpen, 8000));
    check('its shadow root is closed to the page', await page.evaluate(() => document.querySelector('rewind-overlay')?.shadowRoot === null));
    const frame = await waitFor(async () => page.frames().find((f) => /\/web\/2001\d+if_\//.test(f.url())), 20000);
    check('archive iframe loads the oldest snapshot', !!frame, frame?.url());
    const title = frame ? await waitFor(() => frame.textContent('#title', { timeout: 1000 }), 15000) : null;
    check('snapshot renders despite X-Frame-Options: DENY (framing rule works with activeTab alone)', title === 'en.wikipedia.org · 2001', String(title));
    const rules = await sessionRules();
    check('per-tab framing rule installed', rules.includes(tabId), `rules=${rules} tab=${tabId}`);
    await sleep(4000); // let the reveal finish
    await page.screenshot({ path: path.join(SHOTS, 'shortcut-01-viewing.png') });

    x11('alt+t');
    check('Alt+T again returns to the live page', await waitFor(overlayGone, 8000));
    await sleep(300);
    check('framing rule removed', (await sessionRules()).length === 0);

    x11('alt+t');
    check('Alt+T opens it again', await waitFor(overlayOpen, 8000));
    await sleep(1500);
    x11('escape');
    check('Esc exits', await waitFor(overlayGone, 8000));

    console.log('\n▶ Alt+T on a page extensions cannot touch');
    await page.goto('chrome://version/').catch(() => {});
    await sleep(500);
    x11('--pointer', '683', '420', '--click');
    x11('alt+t');
    const restrictedId = await activeTabId();
    const badge = await waitFor(() => sw.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), restrictedId), 3000);
    check('the toolbar badge says no', badge === '×', JSON.stringify(badge));
    const port = Number(fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
    const listTargets = async () => (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const popup = await waitFor(async () => (await listTargets()).find((t) => /^chrome-extension:\/\/[^/]+\/popup\.html/.test(t.url)), 5000);
    const heading = popup
      ? await waitFor(() => cdpEval(popup.webSocketDebuggerUrl, "(() => { const r = document.querySelector('#restricted'); return r && !r.hidden ? r.querySelector('h2').textContent : ''; })()"), 4000)
      : null;
    check('the popup opens: "Can\'t time-travel this page"', heading === "Can't time-travel this page", popup ? String(heading) : 'chrome.action.openPopup() opened nothing');
  } catch (err) {
    check('shortcut test crashed', false, err.stack.split('\n').slice(0, 3).join(' '));
  }

  await context.close();
  await mock.close();
  console.log(`\n${total - failures}/${total} checks passed`);
  process.exit(failures ? 1 : 0);
})();
