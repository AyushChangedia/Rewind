/*
 * Rewind — shared helpers.
 *
 * Loaded by the service worker (importScripts), the popup (<script>) and the
 * overlay content script (chrome.scripting.executeScript). Everything here is
 * a pure function except the two small settings helpers at the bottom.
 *
 * The file always (re)defines globalThis.RewindShared, so re-injecting it after
 * an extension reload replaces stale copies instead of keeping them.
 */
(() => {
  'use strict';

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  /** User-tunable options (stored in chrome.storage.local under "settings"). */
  const DEFAULT_SETTINGS = Object.freeze({
    mode: 'home', // 'home' = the site's homepage, 'page' = this exact page
    startAt: 'oldest', // 'oldest' | 'decade' (≈10 years ago) | 'random'
  });

  /**
   * Compact subset of the Public Suffix List: multi-label suffixes under which
   * people register names (co.uk, co.in, ...) plus popular hosting platforms
   * where every subdomain belongs to a different owner. Anything not listed
   * falls back to "the last label is the public suffix", which is right for
   * every gTLD and most ccTLDs.
   */
  const MULTI_LABEL_SUFFIXES = new Set(`
    co.uk org.uk ac.uk gov.uk me.uk net.uk ltd.uk plc.uk sch.uk nhs.uk police.uk
    co.in net.in org.in firm.in gen.in ind.in ac.in edu.in res.in gov.in mil.in nic.in
    com.au net.au org.au edu.au gov.au asn.au id.au
    co.nz org.nz net.nz govt.nz ac.nz school.nz geek.nz
    co.jp ne.jp or.jp ac.jp go.jp ad.jp ed.jp gr.jp lg.jp
    com.br net.br org.br gov.br edu.br
    com.cn net.cn org.cn gov.cn edu.cn ac.cn
    com.hk org.hk net.hk edu.hk gov.hk
    com.sg net.sg org.sg edu.sg gov.sg
    com.my net.my org.my edu.my gov.my
    co.za org.za gov.za ac.za net.za
    com.mx org.mx gob.mx edu.mx
    com.ar gob.ar org.ar
    com.tr org.tr gov.tr edu.tr net.tr
    co.kr or.kr go.kr ac.kr ne.kr
    com.tw org.tw gov.tw edu.tw net.tw
    co.id or.id go.id ac.id web.id
    co.il org.il gov.il ac.il net.il
    com.pk org.pk gov.pk edu.pk net.pk
    com.bd org.bd gov.bd edu.bd
    com.ng org.ng gov.ng edu.ng
    com.eg gov.eg edu.eg
    com.sa gov.sa edu.sa org.sa
    com.ua gov.ua org.ua net.ua
    co.th in.th ac.th go.th or.th
    com.vn gov.vn edu.vn
    com.ph gov.ph edu.ph
    com.np gov.np
    com.lk gov.lk
    co.ke or.ke go.ke ac.ke
    github.io gitlab.io pages.dev workers.dev vercel.app netlify.app herokuapp.com
    blogspot.com wordpress.com appspot.com web.app firebaseapp.com glitch.me
    onrender.com fly.dev azurewebsites.net cloudfront.net neocities.org tumblr.com
  `.split(/\s+/).filter(Boolean));

  /** Query parameters that only track the visitor; dropped from "this exact page" lookups. */
  const TRACKING_PARAM = /^(utm_[a-z_]+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi|ref_src|si)$/i;

  /** /web/<timestamp><modifier>/<original url> */
  const WAYBACK_PATH = /^https?:\/\/web\.archive\.org\/web\/(\d{0,14})([a-z]{2}_)?\*?\/(.+)$/i;

  // ---------------------------------------------------------------------------
  // Restricted pages
  // ---------------------------------------------------------------------------

  /**
   * Pages where extensions may not inject scripts or which make no sense to
   * time-travel (browser UI, extension pages, local files, the Web Store).
   */
  function isRestrictedUrl(url) {
    if (!url) return true;
    let u;
    try {
      u = new URL(url);
    } catch {
      return true;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const host = u.hostname.toLowerCase();
    if (host === 'chromewebstore.google.com') return true;
    if (host === 'chrome.google.com' && u.pathname.startsWith('/webstore')) return true;
    if (host === 'microsoftedge.microsoft.com' && u.pathname.startsWith('/addons')) return true;
    return false;
  }

  /** Short human description of why a URL is restricted (for the popup). */
  function describeRestricted(url) {
    if (!url) return 'This tab';
    let u;
    try {
      u = new URL(url);
    } catch {
      return 'This tab';
    }
    if (u.protocol === 'chrome:' || u.protocol === 'edge:' || u.protocol === 'brave:') return 'Browser settings page';
    if (u.protocol === 'chrome-extension:' || u.protocol === 'extension:') return 'Extension page';
    if (u.protocol === 'file:') return 'Local file';
    if (u.protocol === 'about:' || u.protocol === 'data:' || u.protocol === 'blob:') return 'Blank or generated page';
    if (/chromewebstore\.google\.com|chrome\.google\.com|microsoftedge\.microsoft\.com/.test(u.hostname)) return 'Extension store';
    return 'This page';
  }

  // ---------------------------------------------------------------------------
  // Hosts and domains
  // ---------------------------------------------------------------------------

  function isIpAddress(host) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') || host.includes(':');
  }

  /**
   * The registrable domain ("eTLD+1") of a host, e.g. www.amazon.in → amazon.in,
   * news.bbc.co.uk → bbc.co.uk. Returns null for IPs, localhost and bare suffixes.
   */
  function registrableDomain(host) {
    host = String(host || '').toLowerCase().replace(/\.$/, '');
    if (!host || isIpAddress(host) || !host.includes('.')) return null;
    const labels = host.split('.');
    for (let n = Math.min(3, labels.length); n >= 2; n--) {
      const suffix = labels.slice(-n).join('.');
      if (MULTI_LABEL_SUFFIXES.has(suffix)) {
        return labels.length > n ? labels.slice(-(n + 1)).join('.') : null;
      }
    }
    return labels.slice(-2).join('.');
  }

  /** Parses a Wayback Machine URL into its parts, or returns null. */
  function parseWaybackUrl(url) {
    const m = WAYBACK_PATH.exec(String(url || ''));
    if (!m) return null;
    let original = m[3].replace(/#.*$/, '');
    // Wayback sometimes collapses "http://" to "http:/" inside the path.
    original = original.replace(/^(https?):\/(?!\/)/i, '$1://');
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(original)) original = `http://${original}`;
    return { timestamp: m[1] || '', modifier: m[2] || '', original };
  }

  /**
   * Everything Rewind needs to know about the page the user is on.
   * If the page is itself a Wayback Machine snapshot, the archived URL is used.
   */
  function siteFromUrl(rawUrl) {
    let target = rawUrl;
    const wb = /^https?:\/\/web\.archive\.org\/web\//i.test(String(rawUrl)) ? parseWaybackUrl(rawUrl) : null;
    if (wb) target = wb.original;
    let u;
    try {
      u = new URL(target);
    } catch {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;

    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    const display = host.replace(/^www\./, '');
    const defaultPort = (u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443');
    const port = u.port && !defaultPort ? `:${u.port}` : '';

    for (const key of [...u.searchParams.keys()]) {
      if (TRACKING_PARAM.test(key)) u.searchParams.delete(key);
    }
    const query = u.searchParams.toString();
    const path = u.pathname || '/';
    const search = query ? `?${query}` : '';

    return {
      url: `${u.protocol}//${u.host}${path}${search}`,
      host,
      display: display + port,
      domain: registrableDomain(host),
      homeKey: display + port, // CDX/Availability lookup key for the homepage
      pageKey: display + port + path + search, // ...and for this exact page
      isHome: (path === '/' || path === '') && !search,
      fromWayback: !!wb,
    };
  }

  // ---------------------------------------------------------------------------
  // Snapshot URLs, dates and text
  // ---------------------------------------------------------------------------

  /** URL loaded in the overlay iframe ("if_" hides the Wayback toolbar). */
  function frameUrl(ts, original) {
    return `https://web.archive.org/web/${ts}if_/${original}`;
  }

  /** Shareable snapshot URL (with the normal Wayback toolbar). */
  function publicUrl(ts, original) {
    return `https://web.archive.org/web/${ts}/${original}`;
  }

  function isWaybackUrl(url) {
    return /^https:\/\/web\.archive\.org\/web\/\d{1,14}[a-z_]*\/\S+$/i.test(String(url || ''));
  }

  /** Wayback timestamps (YYYYMMDDhhmmss, UTC) → Date. Shorter prefixes are allowed. */
  function tsToDate(ts) {
    const s = String(ts || '').padEnd(14, '0');
    const num = (a, b, min = 0) => Math.max(min, Number(s.slice(a, b)) || 0);
    return new Date(Date.UTC(num(0, 4), Math.max(0, num(4, 6, 1) - 1), num(6, 8, 1), num(8, 10), num(10, 12), num(12, 14)));
  }

  function tsYear(ts) {
    return Number(String(ts || '').slice(0, 4)) || null;
  }

  /** "20070314123456" → "14 Mar 2007" */
  function formatTs(ts) {
    const d = tsToDate(ts);
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }

  /** Date → "14 Mar 2007" */
  function formatDate(date) {
    const d = date instanceof Date ? date : new Date(date);
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }

  /** Date → "Mar 2007" */
  function formatMonthYear(date) {
    const d = date instanceof Date ? date : new Date(date);
    return `${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  }

  /** "21 years on the web", "5 months on the web", ... */
  function ageText(born, now = new Date()) {
    const b = born instanceof Date ? born : new Date(born);
    let months = (now.getUTCFullYear() - b.getUTCFullYear()) * 12 + (now.getUTCMonth() - b.getUTCMonth());
    if (now.getUTCDate() < b.getUTCDate()) months -= 1;
    if (months >= 12) {
      const years = Math.floor(months / 12);
      return `${years} year${years === 1 ? '' : 's'} on the web`;
    }
    if (months >= 1) return `${months} month${months === 1 ? '' : 's'} on the web`;
    return 'brand new on the web';
  }

  /** "http://www.youtube.com:80/watch?v=abc" → "youtube.com/watch?v=abc" (shortened with …). */
  function prettyUrl(original, max = 48) {
    let s;
    try {
      const u = new URL(original);
      let path = u.pathname === '/' ? '' : u.pathname;
      try {
        path = decodeURI(path);
      } catch {
        /* keep encoded */
      }
      s = u.hostname.replace(/^www\./, '') + path + u.search;
    } catch {
      s = String(original || '');
    }
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  // ---------------------------------------------------------------------------
  // Settings (chrome.storage.local)
  // ---------------------------------------------------------------------------

  async function loadSettings() {
    try {
      const { settings } = await chrome.storage.local.get('settings');
      return { ...DEFAULT_SETTINGS, ...(settings || {}) };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  async function saveSettings(patch) {
    const next = { ...(await loadSettings()), ...patch };
    await chrome.storage.local.set({ settings: next });
    return next;
  }

  globalThis.RewindShared = Object.freeze({
    MONTHS,
    DEFAULT_SETTINGS,
    isRestrictedUrl,
    describeRestricted,
    isIpAddress,
    registrableDomain,
    parseWaybackUrl,
    siteFromUrl,
    frameUrl,
    publicUrl,
    isWaybackUrl,
    tsToDate,
    tsYear,
    formatTs,
    formatDate,
    formatMonthYear,
    ageText,
    prettyUrl,
    loadSettings,
    saveSettings,
  });
})();
