/*
 * Rewind — background service worker.
 *
 *  - Activation (Alt+T or the popup): screenshot the tab, inject the overlay and
 *    hand it its assets. Pressing again exits.
 *  - All network access: Wayback CDX + Availability APIs and RDAP, through a
 *    polite throttled queue with a 24h cache in chrome.storage.local.
 *  - Follows navigation inside the archive <iframe> with chrome.webNavigation
 *    and relays it to the overlay, so the date label always shows the real
 *    snapshot date.
 *  - A per-tab declarativeNetRequest session rule strips X-Frame-Options / CSP
 *    from web.archive.org sub_frame responses, only in tabs where Rewind is open.
 */
'use strict';

importScripts('shared.js');

const RS = globalThis.RewindShared;

const COMMAND = 'toggle-rewind';
const CACHE_PREFIX = 'rw1:';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CDX_ENDPOINT = 'https://web.archive.org/cdx/search/cdx';
const AVAILABILITY_ENDPOINT = 'https://archive.org/wayback/available';
const RDAP_ENDPOINT = 'https://rdap.org/domain/';
// The per-year CDX query can be slow for huge sites. After this long without an
// answer the Availability API starts building the timeline too; the first
// complete answer wins.
const CDX_SOFT_DEADLINE_MS = 8000;
// Hard limit, kept under the 30 s a fetch may take before Chrome can stop an
// idle extension service worker.
const CDX_TIMEOUT_MS = 25000;

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Polite request queue for archive.org: at most 2 requests in flight, at least
// 300 ms between request starts, and a pause whenever the archive answers 429
// or 503. Every archive.org API call goes through here.
// ---------------------------------------------------------------------------
const ArchiveQueue = (() => {
  const MAX_ACTIVE = 2;
  const MIN_GAP_MS = 300;
  const waiting = [];
  let active = 0;
  let lastStart = 0;
  let pausedUntil = 0;
  let timer = 0;

  function pump() {
    if (!waiting.length || active >= MAX_ACTIVE) return;
    const now = Date.now();
    const readyAt = Math.max(lastStart + MIN_GAP_MS, pausedUntil);
    if (now < readyAt) {
      if (!timer) {
        timer = setTimeout(() => {
          timer = 0;
          pump();
        }, readyAt - now);
      }
      return;
    }
    // Highest priority first; FIFO within a priority.
    let best = 0;
    for (let i = 1; i < waiting.length; i++) if (waiting[i].priority > waiting[best].priority) best = i;
    const [job] = waiting.splice(best, 1);
    active += 1;
    lastStart = now;
    job.start();
    pump();
  }

  function run(fn, priority = 0) {
    return new Promise((resolve, reject) => {
      waiting.push({
        priority,
        start: () => {
          Promise.resolve()
            .then(fn)
            .then(resolve, reject)
            .finally(() => {
              active -= 1;
              pump();
            });
        },
      });
      pump();
    });
  }

  function backoff(ms) {
    pausedUntil = Math.max(pausedUntil, Date.now() + ms);
  }

  return { run, backoff };
})();

/**
 * GET a JSON document from archive.org through the queue, with a timeout.
 * `signal` cancels it, whether it is still queued or already running.
 */
function archiveJson(url, { timeoutMs = 15000, priority = 1, signal = null } = {}) {
  return ArchiveQueue.run(async () => {
    if (signal?.aborted) throw new Error('cancelled');
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    const cancel = () => ctrl.abort();
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      const res = await fetch(url, { signal: ctrl.signal, credentials: 'omit' });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after'));
        ArchiveQueue.backoff((retryAfter > 0 ? Math.min(retryAfter, 60) : 10) * 1000);
      }
      if (!res.ok) throw new HttpError(res.status);
      const text = await res.text();
      return text.trim() ? JSON.parse(text) : null;
    } catch (err) {
      if (err.name === 'AbortError') throw new Error(signal?.aborted ? 'cancelled' : `timed out after ${timeoutMs / 1000}s`);
      throw err;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    }
  }, priority);
}

/**
 * Keeps the service worker alive while `promise` runs: Chrome can stop an
 * extension service worker after 30 s without events or extension API calls,
 * and building a timeline from the Availability API can take longer than that.
 */
function keepAliveWhile(promise) {
  const timer = setInterval(() => chrome.runtime.getPlatformInfo().catch(() => {}), 20000);
  return promise.finally(() => clearInterval(timer));
}

// ---------------------------------------------------------------------------
// Cache (chrome.storage.local, 24h) and in-flight de-duplication
// ---------------------------------------------------------------------------
async function cacheGet(key) {
  const k = CACHE_PREFIX + key;
  try {
    const entry = (await chrome.storage.local.get(k))[k];
    if (entry && Date.now() - entry.t < CACHE_TTL_MS) return entry.v;
  } catch {
    /* storage unavailable: behave as a cache miss */
  }
  return undefined;
}

async function cacheSet(key, value) {
  try {
    await chrome.storage.local.set({ [CACHE_PREFIX + key]: { t: Date.now(), v: value } });
  } catch {
    /* quota or shutdown: caching is best effort */
  }
}

async function pruneCache() {
  const all = await chrome.storage.local.get(null);
  const now = Date.now();
  const stale = Object.keys(all).filter((k) => k.startsWith(CACHE_PREFIX) && !(now - (all[k]?.t || 0) < CACHE_TTL_MS));
  if (stale.length) await chrome.storage.local.remove(stale);
}

const inflight = new Map();
/** Runs fn once per key at a time; concurrent callers share the same promise. */
function dedupe(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = Promise.resolve()
    .then(fn)
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

// ---------------------------------------------------------------------------
// Wayback Machine data
// ---------------------------------------------------------------------------
function cdxUrl({ url, fl, limit, filter, collapse }) {
  const q = new URLSearchParams({ url, output: 'json', fl });
  if (filter) q.set('filter', filter);
  if (collapse) q.set('collapse', collapse);
  if (limit) q.set('limit', String(limit));
  return `${CDX_ENDPOINT}?${q}`;
}

/** Closest snapshot to a timestamp via the Availability API (or null). */
async function availabilityClosest(key, timestamp, priority = 1, signal = null) {
  const url = `${AVAILABILITY_ENDPOINT}?url=${encodeURIComponent(key)}&timestamp=${timestamp}`;
  const json = await archiveJson(url, { timeoutMs: 15000, priority, signal });
  const c = json?.archived_snapshots?.closest;
  if (!c || c.available === false || !/^\d{4,14}$/.test(String(c.timestamp || ''))) return null;
  const parsed = RS.parseWaybackUrl(String(c.url || '').replace(/^http:\/\//i, 'https://'));
  return { ts: String(c.timestamp), original: parsed?.original || `http://${key}/`, status: String(c.status || '') };
}

/**
 * Earliest capture of a page ("First seen online").
 * CDX: /cdx/search/cdx?url={key}&output=json&fl=timestamp,original&limit=1
 */
function getFirstCapture(key) {
  return dedupe(`first:${key}`, async () => {
    const cached = await cacheGet(`first:${key}`);
    if (cached) return cached;
    let value;
    try {
      const rows = await archiveJson(cdxUrl({ url: key, fl: 'timestamp,original', limit: 1 }), {
        timeoutMs: 15000,
        priority: 3,
      });
      const row = Array.isArray(rows) && rows.length > 1 ? rows[1] : null;
      value = { first: row ? { ts: String(row[0]), original: String(row[1]) } : null, source: 'cdx' };
    } catch (err) {
      console.info('[Rewind] CDX first-capture lookup failed, trying the Availability API:', err.message);
      // The closest snapshot to 1 Jan 1996 is the earliest one the archive has.
      const snap = await availabilityClosest(key, '19960101', 3);
      value = { first: snap ? { ts: snap.ts, original: snap.original } : null, source: 'availability' };
    }
    await cacheSet(`first:${key}`, value);
    return value;
  });
}

/**
 * One snapshot per year (first HTTP 200 capture of each year), cached for 24h.
 * CDX first; if CDX fails, or hasn't answered after CDX_SOFT_DEADLINE_MS, the
 * Availability API (one throttled request per year) builds it as well, and the
 * first complete answer wins while the other is cancelled.
 */
function getTimeline(key) {
  return dedupe(`timeline:${key}`, () =>
    keepAliveWhile(
      (async () => {
        const cached = await cacheGet(`timeline:${key}`);
        if (cached) return cached;
        const value = await raceTimeline(key);
        if (value.complete) await cacheSet(`timeline:${key}`, value);
        return value;
      })(),
    ),
  );
}

async function raceTimeline(key) {
  const stopCdx = new AbortController();
  const stopFallback = new AbortController();
  const cdx = timelineViaCdx(key, stopCdx.signal);
  let softTimer = 0;
  const soft = new Promise((resolve) => (softTimer = setTimeout(resolve, CDX_SOFT_DEADLINE_MS)));
  try {
    const first = await Promise.race([cdx.then((value) => ({ value }), (error) => ({ error })), soft.then(() => ({ slow: true }))]);
    if (first.value) return first.value;
    if (first.error) {
      console.info('[Rewind] CDX timeline failed, falling back to the Availability API:', first.error.message);
      return await timelineViaAvailability(key);
    }
    console.info('[Rewind] CDX is slow, building the timeline from the Availability API meanwhile');
    const fallback = timelineViaAvailability(key, stopFallback.signal);
    try {
      const winner = await Promise.any([cdx.then((value) => ({ value, from: 'cdx' })), fallback.then((value) => ({ value, from: 'availability' }))]);
      if (winner.from === 'cdx') {
        stopFallback.abort();
        return winner.value;
      }
      // The fallback had errors on some years: CDX, if it still answers, is better.
      if (!winner.value.complete) return (await cdx.catch(() => null)) || winner.value;
      stopCdx.abort();
      return winner.value;
    } catch (err) {
      throw err instanceof AggregateError ? err.errors[1] || err.errors[0] : err;
    }
  } finally {
    clearTimeout(softTimer);
  }
}

/** CDX: ...&fl=timestamp,original,statuscode&filter=statuscode:200&collapse=timestamp:4 */
async function timelineViaCdx(key, signal) {
  const rows = await archiveJson(
    cdxUrl({ url: key, fl: 'timestamp,original,statuscode', filter: 'statuscode:200', collapse: 'timestamp:4' }),
    { timeoutMs: CDX_TIMEOUT_MS, priority: 2, signal },
  );
  const years = {};
  for (const row of Array.isArray(rows) ? rows.slice(1) : []) {
    const ts = String(row[0] || '');
    if (!/^\d{4,14}$/.test(ts)) continue;
    const year = ts.slice(0, 4);
    if (!years[year]) years[year] = { ts, original: String(row[1]) };
  }
  return { years, source: 'cdx', complete: true };
}

/**
 * Builds the per-year timeline from the Availability API. Each answer also
 * proves that nothing exists closer to the probed date, which lets us skip
 * years that are certainly empty instead of asking about every one of them.
 */
async function timelineViaAvailability(key, signal = null) {
  const nowYear = new Date().getUTCFullYear();
  const first = (await getFirstCapture(key).catch(() => null))?.first;
  let year = first ? RS.tsYear(first.ts) : 1996;
  const years = {};
  let errors = 0;
  let probes = 0;
  while (year <= nowYear && probes < 40) {
    if (signal?.aborted) throw new Error('cancelled');
    probes += 1;
    let snap;
    try {
      snap = await availabilityClosest(key, `${year}0701`, 1, signal);
    } catch (err) {
      if (signal?.aborted) throw err;
      errors += 1;
      if (errors >= 3) {
        if (!Object.keys(years).length) throw err;
        break;
      }
      year += 1;
      continue;
    }
    if (!snap) break; // nothing archived at all
    const snapYear = RS.tsYear(snap.ts);
    if (!years[snapYear]) years[snapYear] = { ts: snap.ts, original: snap.original };
    const target = Date.UTC(year, 6, 1);
    const gap = Math.abs(RS.tsToDate(snap.ts).getTime() - target);
    const clearUntilYear = new Date(target + gap).getUTCFullYear();
    year = Math.max(year + 1, snapYear > year ? snapYear + 1 : clearUntilYear);
  }
  return { years, source: 'availability', complete: errors === 0 };
}

/** Snapshot for one specific year via the Availability API (used when the timeline is incomplete). */
async function resolveYear(key, year) {
  const snap = await availabilityClosest(key, `${year}0701`, 2);
  return { snap: snap && RS.tsYear(snap.ts) === Number(year) ? { ts: snap.ts, original: snap.original } : null };
}

// ---------------------------------------------------------------------------
// RDAP: when was the domain registered? (Many ccTLDs, e.g. .in, have no RDAP:
// the overlay simply hides that row.)
// ---------------------------------------------------------------------------
function getRegistration(domain) {
  return dedupe(`rdap:${domain}`, async () => {
    const cached = await cacheGet(`rdap:${domain}`);
    if (cached) return cached;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12000);
    try {
      const res = await fetch(RDAP_ENDPOINT + encodeURIComponent(domain), {
        credentials: 'omit',
        headers: { accept: 'application/rdap+json, application/json' },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const value = { registered: null, status: res.status };
        // A definitive "no such record / no RDAP for this TLD" is worth caching.
        if (res.status === 404 || res.status === 400 || res.status === 501) await cacheSet(`rdap:${domain}`, value);
        return value;
      }
      const json = await res.json();
      const event = (json.events || []).find((e) => String(e.eventAction || '').toLowerCase() === 'registration');
      const date = event && !Number.isNaN(Date.parse(event.eventDate)) ? event.eventDate : null;
      let server = '';
      try {
        server = new URL(res.url).hostname;
      } catch {
        /* ignore */
      }
      const value = { registered: date ? { date, server } : null, status: res.status };
      await cacheSet(`rdap:${domain}`, value);
      return value;
    } catch (err) {
      // Network/CORS failure: don't cache, just report "unknown".
      return { registered: null, error: String(err.message || err) };
    } finally {
      clearTimeout(timer);
    }
  });
}

// ---------------------------------------------------------------------------
// Screenshots (chrome.tabs.captureVisibleTab allows ~2 calls per second)
// ---------------------------------------------------------------------------
let lastCaptureAt = 0;

async function captureVisible(windowId, { maxWaitMs = 1000, quality = 82 } = {}) {
  const wait = lastCaptureAt + 550 - Date.now();
  if (wait > maxWaitMs) return null;
  if (wait > 0) await sleep(wait);
  lastCaptureAt = Date.now();
  try {
    return await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality });
  } catch (err) {
    console.info('[Rewind] captureVisibleTab failed:', err.message);
    return null;
  }
}

async function captureForSender(sender) {
  if (!sender.tab) return { dataUrl: null };
  const tab = await chrome.tabs.get(sender.tab.id).catch(() => null);
  if (!tab || !tab.active) return { dataUrl: null };
  return { dataUrl: await captureVisible(tab.windowId, { maxWaitMs: 450 }) };
}

// ---------------------------------------------------------------------------
// Overlay assets: the content script gets its stylesheet and font through
// messaging, so nothing has to be web-accessible (and page CSP never applies).
// ---------------------------------------------------------------------------
let assetsPromise = null;

function bytesToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

function getAssets() {
  if (!assetsPromise) {
    assetsPromise = Promise.all([
      fetch(chrome.runtime.getURL('overlay.css')).then((r) => r.text()),
      fetch(chrome.runtime.getURL('fonts/VT323-Regular.woff'))
        .then((r) => r.arrayBuffer())
        .then(bytesToBase64)
        .catch(() => ''),
    ])
      .then(([css, font]) => ({ css, font }))
      .catch((err) => {
        assetsPromise = null;
        throw err;
      });
  }
  return assetsPromise;
}

// ---------------------------------------------------------------------------
// Which tabs have an open overlay (kept in storage.session so it survives the
// service worker being suspended).
// ---------------------------------------------------------------------------
const activeTabs = new Set();
const activeTabsReady = chrome.storage.session
  .get('activeTabs')
  .then(({ activeTabs: ids }) => {
    for (const id of ids || []) activeTabs.add(id);
  })
  .catch(() => {});

async function setTabActive(tabId, active) {
  await activeTabsReady;
  if (active) activeTabs.add(tabId);
  else activeTabs.delete(tabId);
  await chrome.storage.session.set({ activeTabs: [...activeTabs] }).catch(() => {});
}

async function isTabActive(tabId) {
  await activeTabsReady;
  return activeTabs.has(tabId);
}

/** Lets web.archive.org be framed in this tab only (session rule, id = tab id). */
async function allowFraming(tabId) {
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [tabId],
    addRules: [
      {
        id: tabId,
        priority: 1,
        action: {
          type: 'modifyHeaders',
          responseHeaders: [
            { header: 'x-frame-options', operation: 'remove' },
            { header: 'content-security-policy', operation: 'remove' },
          ],
        },
        condition: { requestDomains: ['web.archive.org'], resourceTypes: ['sub_frame'], tabIds: [tabId] },
      },
    ],
  });
}

async function disallowFraming(tabId) {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [tabId] }).catch(() => {});
}

async function overlayClosed(tabId) {
  await setTabActive(tabId, false);
  await disallowFraming(tabId);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------
function sendToTab(tabId, message) {
  return chrome.tabs.sendMessage(tabId, message, { frameId: 0 });
}

async function pingTab(tabId) {
  try {
    return await sendToTab(tabId, { type: 'rewind:ping' });
  } catch {
    return null; // overlay script not injected (or orphaned by an extension reload)
  }
}

const defaultTitle = chrome.runtime.getManifest().action?.default_title || 'Rewind';

async function flashBadge(tabId, title = "Can't time-travel this page") {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color: '#ff3d71' });
    await chrome.action.setBadgeText({ tabId, text: '×' });
    await chrome.action.setTitle({ tabId, title: `Rewind — ${title}` });
    setTimeout(() => {
      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
      chrome.action.setTitle({ tabId, title: defaultTitle }).catch(() => {});
    }, 3500);
  } catch {
    /* tab closed */
  }
}

/** Starts lookups as early as possible; the overlay later asks for the same (deduped) data. */
function prefetch(site, settings) {
  const swallow = () => {};
  getFirstCapture(site.homeKey).catch(swallow);
  getTimeline(settings.mode === 'page' && !site.isHome ? site.pageKey : site.homeKey).catch(swallow);
  if (site.domain) getRegistration(site.domain).catch(swallow);
}

const busyTabs = new Set();

/**
 * Toggle Rewind in a tab: exit if it's open, otherwise screenshot → inject →
 * start. Returns {ok, action} or {ok:false, reason}.
 */
async function toggleRewind(tab, { fromShortcut = false } = {}) {
  if (!tab || tab.id == null) return { ok: false, reason: 'no-tab' };
  if (RS.isRestrictedUrl(tab.url)) {
    // From the shortcut, also open the popup: it explains "Can't time-travel this page".
    // (Called first, while still handling the key press.)
    if (fromShortcut) {
      try {
        chrome.action.openPopup({ windowId: tab.windowId }).catch(() => {});
      } catch {
        /* openPopup unavailable in this Chrome version: the badge is enough */
      }
    }
    await flashBadge(tab.id);
    return { ok: false, reason: 'restricted' };
  }
  if (busyTabs.has(tab.id)) return { ok: false, reason: 'busy' };
  busyTabs.add(tab.id);
  try {
    const ping = await pingTab(tab.id);
    if (ping?.active) {
      await sendToTab(tab.id, { type: 'rewind:exit' });
      return { ok: true, action: 'exit' };
    }

    const settings = await RS.loadSettings();
    const site = RS.siteFromUrl(tab.url);
    if (!site) throw new Error('unsupported URL');
    prefetch(site, settings);

    // Screenshot first, so the glitch starts from exactly what the user sees.
    const screenshot = await captureVisible(tab.windowId, { maxWaitMs: 1200 });
    await allowFraming(tab.id);
    if (!ping) {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        files: ['shared.js', 'glitch.js', 'content.js'],
      });
    }
    const assets = await getAssets();
    await setTabActive(tab.id, true);
    const res = await sendToTab(tab.id, { type: 'rewind:start', url: tab.url, screenshot, assets, settings });
    if (!res?.ok) throw new Error(res?.error || 'the overlay did not start');
    return { ok: true, action: 'start' };
  } catch (err) {
    console.warn('[Rewind] activation failed:', err);
    await setTabActive(tab.id, false);
    await disallowFraming(tab.id);
    await flashBadge(tab.id, 'Something went wrong, try again');
    return { ok: false, reason: 'error', error: String(err.message || err) };
  } finally {
    busyTabs.delete(tab.id);
  }
}

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== COMMAND) return;
  const target = tab?.id != null ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
  toggleRewind(target, { fromShortcut: true });
});

// ---------------------------------------------------------------------------
// Follow navigation inside the archive iframe. Our iframe is a direct child of
// the page's top frame, so only frames with parentFrameId 0 are relayed; the
// overlay then matches frame ids to its own iframes.
// ---------------------------------------------------------------------------
const NAV_FILTER = { url: [{ hostEquals: 'web.archive.org', pathPrefix: '/web/' }] };

async function relayNavigation(kind, details) {
  if (details.frameId === 0 || details.parentFrameId !== 0) return;
  if (!(await isTabActive(details.tabId))) return;
  sendToTab(details.tabId, {
    type: 'rewind:frame',
    kind,
    frameId: details.frameId,
    url: details.url,
    error: details.error || '',
    transitionType: details.transitionType || '',
  }).catch(() => {});
}

chrome.webNavigation.onBeforeNavigate.addListener((d) => relayNavigation('before', d), NAV_FILTER);
chrome.webNavigation.onCommitted.addListener((d) => relayNavigation('committed', d), NAV_FILTER);
chrome.webNavigation.onHistoryStateUpdated.addListener((d) => relayNavigation('history', d), NAV_FILTER);
chrome.webNavigation.onDOMContentLoaded.addListener((d) => relayNavigation('dom', d), NAV_FILTER);
chrome.webNavigation.onCompleted.addListener((d) => relayNavigation('completed', d), NAV_FILTER);
chrome.webNavigation.onErrorOccurred.addListener((d) => relayNavigation('error', d), NAV_FILTER);

/** Messages from archive-frame.js (inside the old page): its frame name + HTTP status, and keys. */
async function relayFromArchiveFrame(sender, payload) {
  const tabId = sender.tab?.id;
  if (tabId == null || !(await isTabActive(tabId))) return { ok: false };
  await sendToTab(tabId, { type: 'rewind:frame', frameId: sender.frameId, ...payload }).catch(() => {});
  return { ok: true };
}

/**
 * archive-frame.js recognises the overlay's iframe by its name, but an old page
 * can rename its own window (`window.name = 'main'` was a common trick), and
 * the name sticks for the next pages loaded in that frame. Then the script
 * asks here: find the frame's ancestor that is a direct child of the page, and
 * ask the overlay whether that iframe is one of its own (and what it is called).
 */
async function whichRewindFrame(sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || !(sender.frameId > 0) || !(await isTabActive(tabId))) return { name: '' };
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  const byId = new Map((frames || []).map((f) => [f.frameId, f]));
  let frame = byId.get(sender.frameId);
  for (let hops = 0; frame && frame.parentFrameId > 0 && hops < 32; hops++) frame = byId.get(frame.parentFrameId);
  if (!frame || frame.parentFrameId !== 0) return { name: '' };
  const answer = await sendToTab(tabId, { type: 'rewind:whichFrame', frameId: frame.frameId }).catch(() => null);
  return { name: String(answer?.name || '') };
}

// ---------------------------------------------------------------------------
// Warm up neighbouring snapshots so stepping years feels snappy. One HTML GET
// per URL per session, lowest priority, never repeated.
// ---------------------------------------------------------------------------
const warmed = new Set();

function warm(urls) {
  for (const url of (Array.isArray(urls) ? urls : []).slice(0, 2)) {
    if (!RS.isWaybackUrl(url) || warmed.has(url)) continue;
    if (warmed.size > 500) warmed.clear();
    warmed.add(url);
    ArchiveQueue.run(async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 20000);
      try {
        const res = await fetch(url, { credentials: 'omit', signal: ctrl.signal });
        await res.arrayBuffer();
      } catch {
        /* best effort */
      } finally {
        clearTimeout(timer);
      }
    }, -1);
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Popup support
// ---------------------------------------------------------------------------
async function popupInfo(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { restricted: true };
  if (RS.isRestrictedUrl(tab.url)) return { restricted: true, url: tab.url || '' };
  const site = RS.siteFromUrl(tab.url);
  const ping = await pingTab(tabId);
  const [first, timeline, rdap] = site
    ? await Promise.all([
        cacheGet(`first:${site.homeKey}`),
        cacheGet(`timeline:${site.homeKey}`),
        site.domain ? cacheGet(`rdap:${site.domain}`) : undefined,
      ])
    : [];
  return {
    restricted: false,
    active: !!ping?.active,
    site: site && { display: site.display, isHome: site.isHome },
    cached: {
      first: first?.first || null,
      years: timeline ? Object.keys(timeline.years || {}).length : null,
      registered: rdap?.registered || null,
    },
  };
}

/** Answers at once so the popup can close before the glitch starts (it would cover the page). */
async function popupToggle(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return { ok: false, reason: 'no-tab' };
  if (RS.isRestrictedUrl(tab.url)) return { ok: false, reason: 'restricted' };
  toggleRewind(tab);
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Message router
// ---------------------------------------------------------------------------
const handlers = {
  'rewind:getBirth': (m) => getFirstCapture(String(m.key)),
  'rewind:getRegistration': (m) => getRegistration(String(m.domain)),
  'rewind:getTimeline': (m) => getTimeline(String(m.key)),
  'rewind:resolveYear': (m) => resolveYear(String(m.key), Number(m.year)),
  'rewind:capture': (m, sender) => captureForSender(sender),
  'rewind:openTab': async (m, sender) => {
    if (!RS.isWaybackUrl(m.url)) return { ok: false };
    await chrome.tabs.create({
      url: m.url,
      index: sender.tab ? sender.tab.index + 1 : undefined,
      openerTabId: sender.tab?.id,
    });
    return { ok: true };
  },
  'rewind:warm': (m) => warm(m.urls),
  'rewind:closed': (m, sender) => (sender.tab ? overlayClosed(sender.tab.id) : { ok: false }),
  'rewind:frameHello': (m, sender) =>
    relayFromArchiveFrame(sender, {
      kind: 'hello',
      name: String(m.name || ''),
      status: Number(m.status) || 0,
      url: String(m.url || ''),
    }),
  'rewind:frameKey': (m, sender) => relayFromArchiveFrame(sender, { kind: 'key', key: String(m.key), name: String(m.name || '') }),
  'rewind:framePaint': (m, sender) => relayFromArchiveFrame(sender, { kind: 'paint', name: String(m.name || '') }),
  'rewind:frameCheck': (m, sender) => whichRewindFrame(sender),
  'rewind:popupInfo': (m) => popupInfo(Number(m.tabId)),
  'rewind:popupToggle': (m) => popupToggle(Number(m.tabId)),
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message.type !== 'string') return false;
  const handler = handlers[message.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(
      (result) => sendResponse(result ?? { ok: true }),
      (err) => sendResponse({ error: String(err?.message || err) }),
    );
  return true; // async response
});

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------
chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeTabs.has(tabId)) overlayClosed(tabId);
});

chrome.runtime.onInstalled.addListener(() => {
  pruneCache().catch(() => {});
  chrome.declarativeNetRequest
    .getSessionRules()
    .then((rules) => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: rules.map((r) => r.id) }))
    .catch(() => {});
  chrome.storage.session.set({ activeTabs: [] }).catch(() => {});
  activeTabs.clear();
});

chrome.runtime.onStartup.addListener(() => {
  pruneCache().catch(() => {});
});
