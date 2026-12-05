/*
 * End-to-end tests for Rewind, fully offline.
 *
 *   node test/e2e.js [scenario ...]      (needs Playwright + Chromium, and port 443)
 *
 * Starts test/mock-archive.js on 127.0.0.1:443, then launches Chromium with a
 * test copy of the extension and every hostname resolved to the mock server.
 * The test copy differs from the real extension in two ways only:
 *   - host_permissions gains "<all_urls>", so the test can start Rewind from
 *     the service worker without a real key press (activeTab needs a gesture;
 *     test/shortcut.js covers the real Alt+T path with the real manifest),
 *   - the overlay's shadow root is "open", so selectors can look inside it.
 *
 * Screenshots go to $REWIND_SHOTS (default: test/artifacts/).
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('playwright');
const { startMockServer } = require('./mock-archive');

const ROOT = path.resolve(__dirname, '..');
const SHOTS = process.env.REWIND_SHOTS || path.join(__dirname, 'artifacts');
const VIEWPORT = { width: 1366, height: 800 };
const NOW_YEAR = new Date().getFullYear();

// ---------------------------------------------------------------------------
// Tiny test harness
// ---------------------------------------------------------------------------
const results = [];
let current = '';

function check(name, ok, detail = '') {
  results.push({ scenario: current, name, ok: !!ok, detail });
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return !!ok;
}

async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    check(name, false, String(err && err.message ? err.message.split('\n')[0] : err));
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function shot(page, name) {
  fs.mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: path.join(SHOTS, `${name}.png`) }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Test copy of the extension
// ---------------------------------------------------------------------------
function prepareExtension() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-ext-'));
  for (const entry of fs.readdirSync(ROOT)) {
    if (entry === 'test' || entry.startsWith('.')) continue;
    fs.cpSync(path.join(ROOT, entry), path.join(dir, entry), { recursive: true });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  manifest.host_permissions.push('<all_urls>');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
  const content = fs.readFileSync(path.join(dir, 'content.js'), 'utf8');
  const patched = content.replace("attachShadow({ mode: 'closed' })", "attachShadow({ mode: 'open' })");
  if (patched === content) throw new Error('could not open the shadow root for testing');
  fs.writeFileSync(path.join(dir, 'content.js'), patched);
  return dir;
}

// ---------------------------------------------------------------------------
// Helpers that talk to the extension
// ---------------------------------------------------------------------------
let context;
let sw;
let mock;

async function toggle(page) {
  await page.bringToFront();
  return sw.evaluate(async (url) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((t) => t.url === url);
    // eslint-disable-next-line no-undef
    return toggleRewind(tab);
  }, page.url());
}

async function tabIdOf(page) {
  return sw.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, page.url());
}

async function setSettings(settings) {
  await sw.evaluate(async (s) => chrome.storage.local.set({ settings: s }), settings);
}

async function sessionRules() {
  return sw.evaluate(async () => (await chrome.declarativeNetRequest.getSessionRules()).map((r) => r.id));
}

const text = (page, sel) => page.locator(sel).first().textContent({ timeout: 15000 });

async function waitViewing(page, timeout = 30000) {
  await page.locator('.rw-root.rw-viewing').waitFor({ state: 'attached', timeout });
  // the counter fades out over ~0.8 s after the reveal
  await sleep(900);
}

function archiveFrames(page) {
  return page.frames().filter((f) => /web\.archive\.org\/web\//.test(f.url()));
}

async function waitFrameUrl(page, re, timeout = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    const f = archiveFrames(page).find((fr) => re.test(fr.url()));
    if (f) return f;
    await sleep(100);
  }
  throw new Error(`no archive frame matching ${re}`);
}

/** Polls fn until it returns something truthy (returned), or the timeout passes (undefined). */
async function waitUntil(fn, timeout = 10000, every = 100) {
  const t0 = Date.now();
  for (;;) {
    const value = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (value || Date.now() - t0 > timeout) return value || undefined;
    await sleep(every);
  }
}

async function waitText(page, sel, re, timeout = 15000) {
  const loc = page.locator(sel).first();
  const t0 = Date.now();
  let last = '';
  while (Date.now() - t0 < timeout) {
    last = (await loc.textContent({ timeout: 1000 }).catch(() => '')) || '';
    if (re.test(last)) return last;
    await sleep(100);
  }
  throw new Error(`${sel} never matched ${re} (last: "${last}")`);
}

async function exitAndVerify(page, label, { scrollY = 0 } = {}) {
  const vis = await page.evaluate(() => document.visibilityState);
  if (vis !== 'visible') console.log(`    (note: tab is ${vis} before exit)`);
  const t0 = Date.now();
  await page.keyboard.press('Escape');
  await page.waitForTimeout(500);
  await shot(page, `${label}-exit-glitch`);
  await page.waitForFunction(() => !document.querySelector('rewind-overlay') && !document.querySelector('dialog'), null, { timeout: 8000, polling: 50 });
  const exitMs = Date.now() - t0;
  // The overlay has a 6 s failsafe; finishing well before it proves the animated exit ran to completion.
  check(`${label}: animated exit finished (not the failsafe)`, exitMs < 4500, `${exitMs} ms`);
  const after = await page.evaluate(() => ({
    htmlOverflow: document.documentElement.style.overflow,
    bodyOverflow: document.body.style.overflow,
    htmlStyleAttr: document.documentElement.getAttribute('style'),
    bodyStyleAttr: document.body.getAttribute('style'),
    scrollY: Math.round(scrollY),
    fonts: [...document.fonts].map((f) => f.family),
    extraNodes: [...document.documentElement.children].map((n) => n.tagName),
  }));
  check(`${label}: overlay DOM removed`, true);
  check(`${label}: page scroll lock released`, !after.htmlOverflow && !after.bodyOverflow && after.htmlStyleAttr == null && after.bodyStyleAttr == null, JSON.stringify(after));
  check(`${label}: scroll position restored`, after.scrollY === scrollY, `scrollY=${after.scrollY}`);
  check(`${label}: font face removed`, !after.fonts.some((f) => /Rewind/.test(f)), after.fonts.join(','));
  check(`${label}: only HEAD and BODY left under <html>`, after.extraNodes.join(',') === 'HEAD,BODY', after.extraNodes.join(','));
  await sleep(300);
  const rules = await sessionRules();
  check(`${label}: framing rule removed`, rules.length === 0, `rules=${rules}`);
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
const scenarios = {};

scenarios.youtube = async () => {
  const page = await context.newPage();
  await page.goto('https://www.youtube.com/');
  await page.evaluate(() => {
    window.scrollTo(0, 420);
    window.__keys = 0;
    document.addEventListener('keydown', () => (window.__keys += 1));
  });
  mock.resetStats();

  const res = await toggle(page);
  check('activation succeeds', res && res.ok && res.action === 'start', JSON.stringify(res));
  await page.waitForSelector('rewind-overlay', { state: 'attached', timeout: 5000 });
  await shot(page, 'youtube-01-intro-0ms');
  await sleep(450);
  await shot(page, 'youtube-02-intro-glitch');

  await step('dialog is modal, visible and on top despite hostile page CSS', async () => {
    const d = await page.evaluate(() => {
      const dlg = document.querySelector('dialog');
      const cs = getComputedStyle(dlg);
      return { modal: dlg.matches(':modal'), display: cs.display, html: getComputedStyle(document.documentElement).overflow };
    });
    check('dialog is modal, visible and on top despite hostile page CSS', d.modal && d.display === 'block', JSON.stringify(d));
    check('real page scrolling is locked', d.html === 'hidden', d.html);
  });

  await step('birth card', async () => {
    await page.locator('.rw-card.rw-in').waitFor({ timeout: 5000 });
    await waitText(page, '.rw-row-registered .rw-row-value', /\d{4}/);
    await waitText(page, '.rw-card-age', /archived in/);
    await sleep(700);
    await shot(page, 'youtube-03-birth-card');
    const reg = await text(page, '.rw-row-registered .rw-row-value');
    const regSrc = await text(page, '.rw-row-registered .rw-row-source');
    const first = await text(page, '.rw-row-first .rw-row-value');
    const firstSrc = await text(page, '.rw-row-first .rw-row-source');
    const age = await text(page, '.rw-card-age');
    check('registration date from RDAP', reg === '15 Feb 2005', reg);
    check('registration source labelled', /RDAP/.test(regSrc) && /rdap\.verisign\.com/.test(regSrc), regSrc);
    check('first capture from Wayback CDX', first === '1 Mar 2005', first);
    check('first capture source labelled', /Wayback Machine/.test(firstSrc), firstSrc);
    check('age line', age.replace(/\s+/g, ' ').trim() === 'youtube.com · Born Feb 2005 · 21 years on the web · archived in 22 different years', age);
  });

  await step('counter rolls down', async () => {
    const vals = [];
    for (let i = 0; i < 8; i++) {
      vals.push(await page.evaluate(() => {
        const odo = document.querySelector('rewind-overlay').shadowRoot.querySelector('.rw-odo');
        return [...odo.querySelectorAll('.rw-odo-strip')].map((s) => s.style.transform).join('|');
      }));
      await sleep(120);
    }
    check('year counter animates', new Set(vals).size > 3, `${new Set(vals).size} distinct frames`);
  });

  await step('reveal 2005', async () => {
    await waitViewing(page);
    await shot(page, 'youtube-04-viewing-2005');
    const frame = await waitFrameUrl(page, /\/web\/20050428042121if_\//);
    check('oldest year loads first', (await frame.textContent('#title')) === 'youtube.com · 2005');
    check('bar year label', (await text(page, '.rw-year')) === '2005');
    const where = await text(page, '.rw-where');
    check('date label shows the real snapshot date', where.replace(/\s+/g, ' ').includes('youtube.com · 28 Apr 2005'), where);
    check('timeline: 22 bright ticks', (await page.locator('.rw-tl-tick.on').count()) === 22);
    check('timeline: born marker', /Born 2005/.test(await text(page, '.rw-tl-born')));
    check('timeline: range ends this year', (await page.locator('.rw-tl-tick').count()) === NOW_YEAR - 2005 + 1);
    check('credit line', /Snapshots from the Internet Archive Wayback Machine/.test(await text(page, '.rw-credit')));
  });

  await step('archive page is interactive (scroll + click)', async () => {
    const frame = await waitFrameUrl(page, /\/web\/20050428042121if_\//);
    await frame.evaluate(() => window.scrollTo(0, 600));
    check('archived page scrolls', (await frame.evaluate(() => Math.round(scrollY))) > 0);
    await frame.click('#watch');
    const f2 = await waitFrameUrl(page, /\/web\/20070314093000if_\/http:\/\/www\.youtube\.com\/watch\?v=abc123/);
    check('link kept toolbar-free (if_ added)', !(await f2.$('#wm-toolbar')));
    const where = await waitText(page, '.rw-where', /14 Mar 2007/);
    check('label follows navigation with the actual date', /youtube\.com\/watch\?v=abc123 · 14 Mar 2007/.test(where.replace(/\s+/g, ' ')), where);
    check('year follows navigation', (await text(page, '.rw-year')) === '2007');
    check('real page did not navigate', page.url() === 'https://www.youtube.com/');
    await shot(page, 'youtube-05-followed-link-2007');
  });

  await step('target=_top link stays inside the time machine', async () => {
    const frame = await waitFrameUrl(page, /watch\?v=abc123/);
    await frame.click('#toplink');
    await waitFrameUrl(page, /\/web\/20060815101010if_\/http:\/\/www\.youtube\.com\/about/);
    await waitText(page, '.rw-where', /15 Aug 2006/);
    check('target=_top link stays inside the time machine', page.url() === 'https://www.youtube.com/');
  });

  await step('un-rewritten live link goes through the archive', async () => {
    const frame = await waitFrameUrl(page, /\/about/);
    await frame.click('#livelink');
    await waitFrameUrl(page, /\/web\/\d+if_\/http:\/\/example\.org\/old-live-link/);
    const toast = await waitText(page, '.rw-toasts', /no copy of that page/);
    check('un-rewritten live link goes through the archive (404 toast)', !!toast, toast);
    check('real page still not navigated', page.url() === 'https://www.youtube.com/');
  });

  await step('keyboard stepping from inside the archive', async () => {
    // focus is inside the archived page: archive-frame.js forwards the key
    const frame = await waitFrameUrl(page, /example\.org/);
    await frame.click('body');
    await page.keyboard.press('ArrowRight');
    await sleep(250);
    await shot(page, 'youtube-06-jump-glitch');
    await waitFrameUrl(page, /\/web\/2007\d+if_\/http:\/\/www\.youtube\.com\/$/, 15000);
    await waitText(page, '.rw-year', /^2007$/);
    await waitViewing(page);
    check('→ from inside the archive steps to the next year', true);
    await page.keyboard.press('ArrowLeft');
    await waitFrameUrl(page, /\/web\/2006\d+if_\/http:\/\/www\.youtube\.com\/$/, 15000);
    await waitText(page, '.rw-year', /^2006$/);
    check('← steps back', true);
    check('page never saw our key presses', (await page.evaluate(() => window.__keys)) === 0);
  });

  await step('timeline click', async () => {
    await sleep(800);
    const box = await page.locator('.rw-tl-track').boundingBox();
    const count = NOW_YEAR - 2005 + 1;
    const x = box.x + box.width * ((2012 - 2005 + 0.5) / count);
    await page.mouse.click(x, box.y + box.height / 2);
    await waitFrameUrl(page, /\/web\/2012\d+if_\//, 15000);
    await waitText(page, '.rw-year', /^2012$/);
    await waitViewing(page);
    check('clicking a year jumps there', true);
  });

  await step('drag to scrub (debounced)', async () => {
    const box = await page.locator('.rw-tl-track').boundingBox();
    const count = NOW_YEAR - 2005 + 1;
    const xOf = (y) => box.x + box.width * ((y - 2005 + 0.5) / count);
    const y0 = box.y + box.height / 2;
    const before = mock.log.filter((e) => e.kind === 'playback').length;
    await page.mouse.move(xOf(2012), y0);
    await page.mouse.down();
    for (let y = 2012; y <= 2019; y++) {
      await page.mouse.move(xOf(y), y0, { steps: 3 });
      await sleep(60);
    }
    const during = mock.log.filter((e) => e.kind === 'playback').length;
    check('no loads while scrubbing quickly', during === before, `${during - before} loads`);
    check('year label follows the drag', (await text(page, '.rw-year')) === '2019');
    await sleep(700); // pause > 400 ms: the debounce commits
    await waitFrameUrl(page, /\/web\/2019\d+if_\//, 15000);
    check('pausing for 400 ms loads the year', true);
    await page.mouse.move(xOf(2021), y0, { steps: 4 });
    await page.mouse.up();
    await waitFrameUrl(page, /\/web\/2021\d+if_\//, 15000);
    await waitViewing(page);
    check('release loads the final year', (await text(page, '.rw-year')) === '2021');
  });

  await step('neighbour years are warmed', async () => {
    await sleep(2200);
    const warmed = mock.log.filter((e) => e.kind === 'playback' && /\/web\/(2020|2022)\d+if_\//.test(e.path));
    check('neighbouring snapshots preloaded', warmed.length >= 2, warmed.map((e) => e.path.slice(5, 9)).join(','));
  });

  await step('then vs now', async () => {
    await page.locator('.rw-btn', { hasText: 'Then vs Now' }).click();
    await page.locator('.rw-split').waitFor({ state: 'visible' });
    const handle = await page.locator('.rw-split-handle').boundingBox();
    await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
    await page.mouse.down();
    await page.mouse.move(VIEWPORT.width * 0.32, handle.y + handle.height / 2, { steps: 6 });
    await page.mouse.up();
    const clip = await page.evaluate(() => document.querySelector('rewind-overlay').shadowRoot.querySelector('.rw-split-now').style.clipPath);
    check('split divider drags', /inset\(0(px)? 0(px)? 0(px)? 3[0-9](\.\d+)?%\)/.test(clip), clip);
    await shot(page, 'youtube-07-then-vs-now');
    await page.locator('.rw-btn', { hasText: 'Then vs Now' }).click();
    check('split closes', !(await page.locator('.rw-split').isVisible()));
  });

  await step('copy link', async () => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: 'https://www.youtube.com' });
    await page.locator('.rw-btn', { hasText: 'Copy link' }).click();
    await waitText(page, '.rw-toasts', /copied|web\.archive\.org/);
    const clip = await page.evaluate(() => navigator.clipboard.readText()).catch((e) => `error: ${e.message}`);
    check('copied the public snapshot link', /^https:\/\/web\.archive\.org\/web\/2021\d{10}\/http:\/\/www\.youtube\.com\/$/.test(clip), clip);
  });

  await step('open in new tab', async () => {
    const [popup] = await Promise.all([context.waitForEvent('page', { timeout: 5000 }), page.locator('.rw-btn', { hasText: 'Open in new tab' }).click()]);
    await popup.waitForLoadState('domcontentloaded').catch(() => {});
    check('opens the snapshot in a new tab', /^https:\/\/web\.archive\.org\/web\/2021\d{10}\/http:\/\/www\.youtube\.com\/$/.test(popup.url()), popup.url());
    await popup.close();
  });

  await step('exit', async () => {
    await page.bringToFront();
    await exitAndVerify(page, 'youtube', { scrollY: 420 });
    await page.keyboard.press('KeyA');
    check('page gets its keys back after exit', (await page.evaluate(() => window.__keys)) === 1);
  });

  await step('second visit is served from cache', async () => {
    mock.resetStats();
    await toggle(page);
    await waitViewing(page);
    const api = mock.log.filter((e) => ['cdx', 'availability', 'rdap'].includes(e.kind));
    check('no archive API requests the second time (24h cache)', api.length === 0, api.map((e) => e.path).join(' '));
    // toggling again (the shortcut while open) exits
    const res = await toggle(page);
    check('pressing the shortcut again exits', res.action === 'exit', JSON.stringify(res));
    await page.waitForFunction(() => !document.querySelector('rewind-overlay'), null, { timeout: 8000 });
  });
  await page.close();
};

scenarios.google = async () => {
  const page = await context.newPage();
  await page.goto('https://www.google.com/');
  mock.resetStats();
  const res = await toggle(page);
  check('activation succeeds', res && res.ok, JSON.stringify(res));
  await step('falls back to the Availability API', async () => {
    await waitViewing(page, 40000);
    await shot(page, 'google-01-viewing');
    check('oldest year via fallback', (await text(page, '.rw-year')) === '1998');
    const t0 = Date.now();
    while (Date.now() - t0 < 30000 && (await page.locator('.rw-tl-tick.on').count()) < 29) await sleep(300);
    const n = await page.locator('.rw-tl-tick.on').count();
    check('full timeline rebuilt from the Availability API', n === 29, `${n} years`);
    const cdx = mock.log.filter((e) => e.kind === 'cdx');
    check('CDX was tried first', cdx.length >= 1 && cdx.every((e) => e.status === 503));
  });
  await step('throttling', async () => {
    const api = mock.log.filter((e) => e.kind === 'cdx' || e.kind === 'availability').sort((a, b) => a.t - b.t);
    const gaps = api.slice(1).map((e, i) => e.t - api[i].t);
    const minGap = Math.min(...gaps);
    check('at most 2 archive API requests in flight', mock.stats().maxInflightArchiveApi <= 2, `max ${mock.stats().maxInflightArchiveApi}`);
    check('>= 300 ms between archive API requests', minGap >= 280, `min gap ${minGap} ms over ${api.length} requests`);
    // Every 503 carries "Retry-After: 1": the next archive API request must wait about a second.
    const t0 = api[0].t;
    const trace = api.slice(0, 6).map((e) => `${e.kind}@${e.t - t0}-${e.end - t0}:${e.status}`).join(' ');
    const waits = api.filter((e) => e.status === 503).map((e) => {
      const next = api.find((n) => n.t >= e.end);
      return next ? next.t - e.end : Infinity;
    });
    check('backs off after each 503 (Retry-After)', waits.length > 0 && Math.min(...waits) >= 900, `waits ${waits.join(', ')} ms; ${trace}`);
  });
  await exitAndVerify(page, 'google');
  await page.close();
};

scenarios.flipkart = async () => {
  const page = await context.newPage();
  await page.goto('https://www.flipkart.com/');
  await toggle(page);
  await step('broken year is skipped with a toast', async () => {
    const toast = await waitText(page, '.rw-toasts', /2007 snapshot unavailable/, 30000);
    check('404 year → toast', /2007 snapshot unavailable \(not archived\), jumped to 2008/.test(toast), toast);
    await waitViewing(page);
    await shot(page, 'flipkart-01-skipped-404');
    check('lands on the nearest working year', (await text(page, '.rw-year')) === '2008');
    check('bad year marked on the timeline', (await page.locator('.rw-tl-tick.bad').count()) === 1);
  });
  await step('5xx year while stepping forward continues forward', async () => {
    await page.keyboard.press('ArrowRight'); // 2009
    await page.keyboard.press('ArrowRight'); // 2010
    await page.keyboard.press('ArrowRight'); // 2011
    await page.keyboard.press('ArrowRight'); // 2012 (503)
    const toast = await waitText(page, '.rw-toasts', /2012 snapshot unavailable/, 30000);
    check('503 year → toast', /HTTP 503/.test(toast), toast);
    await waitText(page, '.rw-year', /^2013$/, 20000);
    await waitViewing(page);
    check('continues to 2013', true);
  });
  await exitAndVerify(page, 'flipkart');
  await page.close();
};

scenarios.amazon = async () => {
  const page = await context.newPage();
  await page.goto('https://www.amazon.in/');
  await toggle(page);
  await step('.in domain without RDAP', async () => {
    await waitText(page, '.rw-card-age', /archived in/, 15000);
    await sleep(400);
    await shot(page, 'amazon-01-card-no-rdap');
    check('registration row hidden', await page.locator('.rw-row-registered').isHidden());
    check('first-seen row shown', /2007/.test(await text(page, '.rw-row-first .rw-row-value')));
    const age = await text(page, '.rw-card-age');
    check('age line from the first capture', /amazon\.in · Born \w{3} 2007 · 19 years on the web · archived in 18 different years/.test(age.replace(/\s+/g, ' ')), age);
    await waitViewing(page);
    const dim = await page.locator('.rw-tl-tick:not(.on)').count();
    check('years without snapshots are dim', dim === 2, `${dim} dim ticks`);
  });
  await exitAndVerify(page, 'amazon');
  await page.close();

  const page2 = await context.newPage();
  await page2.goto('https://www.irctc.co.in/');
  await toggle(page2);
  await step('co.in registrable domain', async () => {
    await waitText(page2, '.rw-card-age', /archived in/, 15000);
    check('irctc.co.in: registration row hidden', await page2.locator('.rw-row-registered').isHidden());
    await waitViewing(page2);
    check('irctc.co.in: oldest year', (await text(page2, '.rw-year')) === '2002');
  });
  await exitAndVerify(page2, 'irctc');
  await page2.close();
};

scenarios.wikipedia = async () => {
  const page = await context.newPage();
  const errors = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('https://en.wikipedia.org/wiki/Time_travel');
  await toggle(page);
  await step('strict CSP + Trusted Types page', async () => {
    await waitViewing(page, 30000);
    await shot(page, 'wikipedia-01-viewing');
    const frame = await waitFrameUrl(page, /\/web\/2001\d+if_\//);
    check('snapshot framed despite X-Frame-Options: DENY', (await frame.textContent('#title')) === 'en.wikipedia.org · 2001');
    const styled = await page.evaluate(() => {
      const bar = document.querySelector('rewind-overlay').shadowRoot.querySelector('.rw-bar');
      const cs = getComputedStyle(bar);
      return { radius: cs.borderTopLeftRadius, h: bar.getBoundingClientRect().height };
    });
    check('overlay styles applied under strict CSP', styled.radius === '16px' && styled.h > 60, JSON.stringify(styled));
    const fontOk = await page.evaluate(() => document.fonts.check('20px "Rewind VT323"'));
    check('retro font loaded under strict CSP', fontOk);
    check('wikipedia.org registration via RDAP', (await text(page, '.rw-row-registered .rw-row-value')) === '13 Jan 2001');
    check('no CSP/TT violations from the overlay', !errors.some((e) => /Content Security Policy|TrustedHTML|Trusted Type/i.test(e)), errors.join(' | '));
  });
  await step('this exact page', async () => {
    await page.locator('.rw-seg button', { hasText: 'This exact page' }).click();
    await waitFrameUrl(page, /\/web\/2004\d+if_\/http:\/\/en\.wikipedia\.org\/wiki\/Time_travel/, 20000);
    await waitViewing(page);
    const n = await page.locator('.rw-tl-tick.on').count();
    check('exact-page timeline', n === 4, `${n} years`);
    const where = await text(page, '.rw-where');
    check('exact-page label', /wikipedia\.org\/wiki\/Time_travel · 10 Jun 2004/.test(where.replace(/\s+/g, ' ')), where);
    await shot(page, 'wikipedia-02-exact-page');
    await page.locator('.rw-seg button', { hasText: 'Homepage' }).click();
    await waitFrameUrl(page, /\/web\/2004\d+if_\/http:\/\/en\.wikipedia\.org\/$/, 20000);
    check('back to homepage timeline', true);
  });
  await exitAndVerify(page, 'wikipedia');

  await step('framing rule is scoped to Rewind tabs', async () => {
    const control = await context.newPage();
    await control.goto('https://fresh-launch.app/');
    const blocked = await control.evaluate(async () => {
      const f = document.createElement('iframe');
      f.src = 'https://web.archive.org/web/20010101000000if_/http://en.wikipedia.org/';
      document.body.append(f);
      await new Promise((r) => setTimeout(r, 2500));
      try {
        return !f.contentDocument || f.contentDocument.URL === 'about:blank' || !f.contentDocument.querySelector('#title');
      } catch {
        return true; // cross-origin: we cannot read it, but neither did it load as same-origin
      }
    });
    const frames = control.frames().filter((fr) => /web\.archive\.org/.test(fr.url()));
    let loaded = false;
    for (const fr of frames) loaded = loaded || !!(await fr.$('#title').catch(() => null));
    check('X-Frame-Options still enforced in other tabs', blocked && !loaded);
    await control.close();
  });
  await page.close();
};

scenarios.newsite = async () => {
  const page = await context.newPage();
  await page.goto('https://brand-new-site.dev/');
  await toggle(page);
  await step('never archived', async () => {
    const msg = await waitText(page, '.rw-card-msg', /no recorded past/, 20000);
    check('friendly empty card', /No time travel available, this site has no recorded past/.test(msg), msg);
    await sleep(600);
    await shot(page, 'newsite-01-empty');
    check('registration still shown', (await text(page, '.rw-row-registered .rw-row-value')) === '28 Nov 2026');
    check('first seen: never', (await text(page, '.rw-row-first .rw-row-value')) === 'Never');
    check('control bar hidden', !(await page.locator('.rw-bar.rw-in').count()));
    await page.locator('.rw-card-actions .rw-btn-primary').click();
    await page.waitForFunction(() => !document.querySelector('rewind-overlay'), null, { timeout: 8000 });
    check('"Back to now" exits', true);
  });
  await page.close();

  const page2 = await context.newPage();
  await page2.goto('https://fresh-launch.app/');
  await toggle(page2);
  await step('one-year site', async () => {
    await waitViewing(page2, 20000);
    await shot(page2, 'onlyyear-01-viewing');
    check('loads the single snapshot', (await text(page2, '.rw-year')) === '2026');
    check('one tick', (await page2.locator('.rw-tl-tick').count()) === 1 && (await page2.locator('.rw-tl-tick.on').count()) === 1);
    const pill = await text(page2, '.rw-born-pill');
    check('birth info for a young site', /Born Sep 2026 · 3 months on the web · archived in 1 year/.test(pill), pill);
    check('stepping disabled', (await page2.locator('.rw-step').first().isDisabled()) && (await page2.locator('.rw-step').last().isDisabled()));
  });
  await exitAndVerify(page2, 'onlyyear');
  await page2.close();
};

scenarios.slow = async () => {
  const page = await context.newPage();
  await page.goto('https://slow-archive.org/');
  await toggle(page);
  await step('slow archive messages', async () => {
    await sleep(6000);
    const s4 = await text(page, '.rw-status-text');
    check('"Traveling to 2009…" after 4 s', /Traveling to 2009/.test(s4), s4);
    await shot(page, 'slow-01-traveling');
    await waitText(page, '.rw-status-text', /archive is slow, still traveling/, 20000);
    check('"The archive is slow, still traveling…" at 20 s', true);
    check('retry button shown', await page.locator('.rw-retry').isVisible());
    await shot(page, 'slow-02-still-traveling');
    await page.locator('.rw-retry').click();
    await waitViewing(page, 20000);
    check('retry loads the snapshot', (await text(page, '.rw-year')) === '2009');
  });
  await exitAndVerify(page, 'slow');
  await page.close();
};

scenarios.slowcdx = async () => {
  const page = await context.newPage();
  await page.goto('https://www.big-old-portal.com/');
  mock.resetStats();
  const t0 = Date.now();
  await toggle(page);
  await step('CDX is slow: the Availability API builds the timeline meanwhile', async () => {
    await waitViewing(page, 15000);
    check('oldest snapshot shown while CDX is still busy', (await text(page, '.rw-year')) === '2004');
    while (Date.now() - t0 < 30000 && (await page.locator('.rw-tl-tick.on').count()) < 23) await sleep(250);
    const n = await page.locator('.rw-tl-tick.on').count();
    const tDone = Date.now() - t0;
    check('timeline complete before the slow CDX would have answered', n === 23 && tDone < 19500, `${n} years after ${tDone} ms`);
    const cdx = mock.log.find((e) => e.kind === 'cdx' && /collapse=/.test(e.path));
    const avail = mock.log.filter((e) => e.kind === 'availability');
    check('waited for CDX before falling back (soft deadline)', avail.length > 0 && avail[0].t - cdx.t >= 7500, `${avail.length ? avail[0].t - cdx.t : '-'} ms`);
    await sleep(400);
    check('the slow CDX request was cancelled once the fallback won', !!cdx.cancelled, JSON.stringify({ end: cdx.end, status: cdx.status }));
    await shot(page, 'slowcdx-01-timeline');
  });
  await exitAndVerify(page, 'slowcdx');
  await page.close();
};

// Year-to-year speed. Every retro-news.com snapshot has an old banner ad that
// takes 15 s to arrive (common in the Wayback Machine), so the frame's "load"
// event comes late: Rewind must show a year once it has painted, and preload
// the next year so stepping to it is quick.
scenarios.speed = async () => {
  const page = await context.newPage();
  await page.goto('https://www.retro-news.com/');
  const res = await toggle(page);
  check('activation succeeds', res && res.ok, JSON.stringify(res));
  await waitViewing(page);
  const frames = () =>
    page.evaluate(() => [...document.querySelector('rewind-overlay').shadowRoot.querySelectorAll('iframe.rw-frame')].map((f) => ({ src: f.src, name: f.name, inert: f.inert })));
  const shownYear = async () => ((await page.locator('.rw-where').first().textContent()) || '').trim().slice(-4);

  let preloaded = null;
  await step('next year preloads out of sight', async () => {
    preloaded = await waitUntil(async () => (await frames()).find((f) => f.inert), 6000);
    check('the next year loads out of sight (an inert iframe under the one on screen)', !!preloaded && /\/web\/2005\d+if_\//.test(preloaded.src), JSON.stringify(await frames()));
  });

  await step('step to the preloaded year', async () => {
    await sleep(1200); // it has painted by now
    const t0 = Date.now();
    await page.keyboard.press('ArrowRight');
    const ok = await waitUntil(async () => (await shownYear()) === '2005', 8000, 25);
    const ms = Date.now() - t0;
    check('→ shows the preloaded year within a second', ok && ms < 1000, `${ms} ms`);
    const now = await frames();
    check('…in the frame that was preloaded', !!preloaded && now.some((f) => f.name === preloaded.name && !f.inert), JSON.stringify(now));
    check('real page did not navigate', page.url() === 'https://www.retro-news.com/');
  });

  await step('jump to a year that was not preloaded', async () => {
    await sleep(1500);
    const ticks = page.locator('.rw-tl-tick');
    const start = NOW_YEAR - (await ticks.count()) + 1;
    const box = await ticks.nth(2015 - start).boundingBox();
    const t0 = Date.now();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const ok = await waitUntil(async () => (await shownYear()) === '2015', 10000, 25);
    const ms = Date.now() - t0;
    // Waiting for "load" would take 15 s here (the ad); the old rule (DOMContentLoaded + 2.5 s) about 2.7 s.
    check('a year that was not preloaded shows once it has painted, not when its slow ad arrives', ok && ms < 2000, `${ms} ms`);
    await shot(page, 'speed-01-jumped-2015');
  });

  await step('preloading follows the direction of travel', async () => {
    await page.keyboard.press('ArrowLeft'); // to 2014: now travelling back in time
    await waitUntil(async () => (await shownYear()) === '2014', 8000, 25);
    const pre = await waitUntil(async () => (await frames()).find((f) => f.inert), 6000);
    check('after stepping back, the year before is the one preloaded', !!pre && /\/web\/2013\d+if_\//.test(pre.src), JSON.stringify(await frames()));
  });

  await exitAndVerify(page, 'speed');
  await page.close();
};

// An old site that tries to break out of frames, uses a frameset, and renames
// its window. The real page must never be navigated away, and the old site's
// own links (target="main", target=_top, forms) must keep working.
scenarios.framebust = async () => {
  const LIVE = 'https://www.old-bank.com/';
  const page = await context.newPage();
  await page.goto(LIVE);
  await page.evaluate(() => (window.__liveDoc = 'original'));
  const tabsBefore = context.pages().length;
  const res = await toggle(page);
  check('activation succeeds', res && res.ok, JSON.stringify(res));
  await waitViewing(page);

  const isRoot = (f) => f.parentFrame() === page.mainFrame();
  const rootFrame = () => archiveFrames(page).find(isRoot);
  const stillHome = async () => page.url() === LIVE && (await page.evaluate(() => !!document.querySelector('rewind-overlay')).catch(() => false));

  await step('iframe sandbox', async () => {
    const sandbox = await page.evaluate(() => document.querySelector('rewind-overlay').shadowRoot.querySelector('iframe.rw-frame').getAttribute('sandbox'));
    const tokens = String(sandbox).split(/\s+/);
    check('archive iframe is sandboxed without any top-navigation permission', tokens.includes('allow-scripts') && tokens.includes('allow-same-origin') && !tokens.some((t) => /^allow-top-navigation(-by-user-activation)?$/.test(t)), sandbox);
  });

  await step('frameset loads; frame busters are harmless', async () => {
    const root = await waitFrameUrl(page, /\/web\/2003\d+if_\/http:\/\/www\.old-bank\.com\/$/);
    check('oldest snapshot (2003) is the frameset', isRoot(root), root.url());
    await waitFrameUrl(page, /old-bank\.com\/nav$/);
    await waitFrameUrl(page, /old-bank\.com\/welcome$/);
    await sleep(800);
    check('on-load frame buster did not navigate the real page', await stillHome(), page.url());
    await shot(page, 'framebust-01-frameset-2003');
  });

  await step('frameset GET form with target="main"', async () => {
    const nav = await waitFrameUrl(page, /\/nav#?$/);
    await nav.click('#nav-go');
    const main = await waitFrameUrl(page, /\/web\/2003\d+if_\/http:\/\/www\.old-bank\.com\/search\?q=loans$/);
    check('frameset GET form with target="main" loads in the sibling frame', !isRoot(main), main.url());
    check('real page did not navigate', await stillHome());
  });

  await step('frameset link with target="main"', async () => {
    const nav = await waitFrameUrl(page, /\/nav#?$/);
    await nav.click('#nav-about');
    const main = await waitFrameUrl(page, /\/web\/2003\d+if_\/http:\/\/www\.old-bank\.com\/about$/);
    check('frameset link with target="main" loads in the sibling frame (if_ added)', !isRoot(main), main.url());
    check('the menu frame stays', archiveFrames(page).some((f) => /\/nav#?$/.test(f.url())));
    check('real page did not navigate', await stillHome());
  });

  await step('JavaScript top.location from a menu click', async () => {
    const nav = await waitFrameUrl(page, /\/nav#?$/);
    const before = rootFrame()?.url();
    // A real click: Chrome's own frame-busting guard would let this one through. In the
    // sandbox the assignment throws, so the link falls back to its href ("#").
    await nav.click('#nav-jstop');
    await sleep(1500);
    check('JavaScript top.location on a click did not navigate the real page', await stillHome(), page.url());
    check('…and the time machine stayed where it was', rootFrame()?.url() === before, rootFrame()?.url());
  });

  await step('target=_top inside a frame', async () => {
    const nav = await waitFrameUrl(page, /\/nav#?$/);
    await nav.click('#nav-home');
    const ok = await waitUntil(() => /\/web\/2003\d+if_\/http:\/\/www\.old-bank\.com\/about$/.test(rootFrame()?.url() || ''));
    check('target=_top inside a frame replaces the frameset, inside the overlay', ok, rootFrame()?.url());
    const where = await waitText(page, '.rw-where', /old-bank\.com\/about/);
    check('label follows', /old-bank\.com\/about · \d+ \w+ 2003/.test(where.replace(/\s+/g, ' ')), where);
    check('real page did not navigate', await stillHome());
    await shot(page, 'framebust-02-top-link');
  });

  await step('page that renames its window', async () => {
    let root = rootFrame();
    const name = await root.evaluate(() => window.name);
    check('the old page renamed its window', name === 'oldbank', name);
    await root.click('#jstop');
    await sleep(1500);
    check('JavaScript top.location link did not navigate the real page', await stillHome(), page.url());
    // A new document in the renamed frame: archive-frame.js has to ask the overlay whether it is ours.
    await root.evaluate(() => (window.__doc = 1));
    await root.click('#toplink');
    const reloaded = await waitUntil(async () => (await rootFrame()?.evaluate(() => window.__doc || 'new')) === 'new');
    check('target=_top link reloads the frame', reloaded);
    await sleep(400);
    root = rootFrame();
    await root.evaluate(() => (window.__doc = 2));
    await root.click('#toplink'); // dead under the sandbox unless archive-frame.js recognised this frame
    const again = await waitUntil(async () => (await rootFrame()?.evaluate(() => window.__doc || 'new')) === 'new');
    check('links still work after the old page renamed its frame', again);
    check('real page did not navigate', await stillHome());
  });

  await step('Esc from inside the renamed frame', async () => {
    await sleep(400);
    await rootFrame().click('#captured'); // focus inside the old page
    await exitAndVerify(page, 'framebust');
    check('real page is still the original document', page.url() === LIVE && (await page.evaluate(() => window.__liveDoc)) === 'original');
    check('no tabs or windows were opened', context.pages().length === tabsBefore, `${context.pages().length} vs ${tabsBefore}`);
  });
  await page.close();
};

scenarios.exactpage = async () => {
  await setSettings({ mode: 'page', startAt: 'oldest' });
  const page = await context.newPage();
  await page.goto('https://www.youtube.com/watch?v=abc123&utm_source=test');
  await toggle(page);
  await step('exact page mode from settings', async () => {
    await waitViewing(page, 20000);
    const where = await text(page, '.rw-where');
    check('exact page, tracking params dropped', /youtube\.com\/watch\?v=abc123 · 14 Mar 2007/.test(where.replace(/\s+/g, ' ')), where);
    check('3 years for this page', (await page.locator('.rw-tl-tick.on').count()) === 3);
  });
  await exitAndVerify(page, 'exactpage');
  await page.goto('https://www.youtube.com/never-archived-page');
  await toggle(page);
  await step('exact page never archived → homepage', async () => {
    const toast = await waitText(page, '.rw-toasts', /homepage instead/, 20000);
    check('falls back to the homepage with a toast', !!toast, toast);
    await waitViewing(page, 20000);
    check('homepage timeline', (await page.locator('.rw-tl-tick.on').count()) === 22);
  });
  await exitAndVerify(page, 'exactpage-fallback');
  await setSettings({ mode: 'home', startAt: 'oldest' });
  await page.close();
};

scenarios.popup = async () => {
  const site = await context.newPage();
  await site.goto('https://www.youtube.com/');
  const tabId = await tabIdOf(site);
  const pop = await context.newPage();
  await pop.setViewportSize({ width: 360, height: 420 });
  await pop.goto(`chrome-extension://${extId}/popup.html?tabId=${tabId}`);
  await step('popup on a normal site', async () => {
    await pop.locator('#ready').waitFor({ state: 'visible', timeout: 5000 });
    check('popup shows the site', (await pop.textContent('#host')) === 'youtube.com');
    const facts = await pop.textContent('#facts');
    check('popup shows cached birth info', /Born Feb 2005 · archived in 22 years/.test(facts), facts);
    check('popup shows the shortcut', /Alt\+T/.test(await pop.textContent('#key')));
    await pop.screenshot({ path: path.join(SHOTS, 'popup-01-site.png') });
  });
  await step('popup on a restricted page', async () => {
    // Extensions can't read chrome:// URLs, so find the new tab by its id instead.
    const idsBefore = await sw.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.id));
    const chromePage = await context.newPage();
    await chromePage.goto('chrome://version/').catch(() => {});
    const restrictedId = await sw.evaluate(async (before) => (await chrome.tabs.query({})).find((t) => !before.includes(t.id))?.id, idsBefore);
    check('found the chrome://version tab', Number.isInteger(restrictedId), String(restrictedId));
    await pop.goto(`chrome-extension://${extId}/popup.html?tabId=${restrictedId}`);
    await pop.locator('#restricted').waitFor({ state: 'visible', timeout: 5000 });
    check("popup says \"Can't time-travel this page\"", (await pop.textContent('#restricted h2')) === "Can't time-travel this page");
    await pop.screenshot({ path: path.join(SHOTS, 'popup-02-restricted.png') });
    const r = await sw.evaluate(async (id) => {
      // eslint-disable-next-line no-undef
      const res = await toggleRewind(await chrome.tabs.get(id));
      return { res, badge: await chrome.action.getBadgeText({ tabId: id }) };
    }, restrictedId);
    check('shortcut on a restricted page is refused with a badge', r.res.reason === 'restricted' && r.badge === '×', JSON.stringify(r));
    await chromePage.close();
  });
  await pop.close();
  await site.close();
};

scenarios.perf = async () => {
  const page = await context.newPage();
  await page.goto('https://www.youtube.com/');
  await toggle(page);
  await step('animation frame rate during the intro', async () => {
    await sleep(300);
    const fps = await page.evaluate(
      () =>
        new Promise((resolve) => {
          const times = [];
          const tick = (t) => {
            times.push(t);
            if (times.length < 90) requestAnimationFrame(tick);
            else {
              const d = times.slice(1).map((v, i) => v - times[i]);
              d.sort((a, b) => a - b);
              resolve({ fps: Math.round(1000 / (d.reduce((a, b) => a + b, 0) / d.length)), p50: Math.round(d[d.length >> 1]), p95: Math.round(d[Math.floor(d.length * 0.95)]) });
            }
          };
          requestAnimationFrame(tick);
        }),
    );
    // Headless Chromium has no GPU raster, so this is the worst case: the median
    // frame must still be on time at 60 Hz, with only occasional drops.
    check('intro animates at 60 fps (median frame on time, software rendering)', fps.p50 <= 18 && fps.fps >= 45, JSON.stringify(fps));
  });
  await waitViewing(page);
  await exitAndVerify(page, 'perf');
  await page.close();
};

// ---------------------------------------------------------------------------
let extId = '';

(async () => {
  const wanted = process.argv.slice(2);
  const names = wanted.length ? wanted : Object.keys(scenarios);
  mock = await startMockServer({ port: 443 });
  const extDir = prepareExtension();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-profile-'));
  context = await chromium.launchPersistentContext(userDataDir, {
    channel: 'chromium',
    headless: true,
    viewport: VIEWPORT,
    deviceScaleFactor: 1,
    args: [
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
      '--host-resolver-rules=MAP * 127.0.0.1',
      '--no-proxy-server',
      `--ignore-certificate-errors-spki-list=${mock.spki}`,
    ],
  });
  sw = context.serviceWorkers()[0] || (await context.waitForEvent('serviceworker'));
  extId = new URL(sw.url()).host;
  for (const p of context.pages()) await p.close().catch(() => {});

  for (const name of names) {
    current = name;
    console.log(`\n▶ ${name}`);
    try {
      await scenarios[name]();
    } catch (err) {
      check(`${name} crashed`, false, err.stack.split('\n').slice(0, 3).join(' '));
    }
  }

  await context.close();
  await mock.close();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAIL [${f.scenario}] ${f.name} ${f.detail}`);
  process.exit(failed.length ? 1 : 0);
})();
