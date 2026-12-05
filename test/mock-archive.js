/*
 * Local stand-in for everything Rewind talks to, for offline end-to-end tests:
 *
 *   web.archive.org   CDX API (/cdx/search/cdx) and snapshot playback (/web/...)
 *   archive.org       Availability API (/wayback/available)
 *   rdap.org (+ the registry RDAP servers it redirects to)
 *   the "live" sites  plain local test pages standing in for each site
 *
 * The test browser resolves every hostname to 127.0.0.1 (--host-resolver-rules)
 * and trusts this server's self-signed certificate by its key hash only
 * (--ignore-certificate-errors-spki-list), so real hostnames can be used.
 *
 * Each site in SITES describes one test scenario (see test/README.md).
 */
'use strict';

const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

// ---------------------------------------------------------------------------
// Scenario data
// ---------------------------------------------------------------------------

/** One capture per year from `from` to `to`, on varied dates (never after 2026-11-30). */
function yearly(from, to, { skip = [], seed = 7 } = {}) {
  const out = [];
  for (let y = from; y <= to; y++) {
    if (skip.includes(y)) continue;
    const month = ((y * seed) % (y === 2026 ? 10 : 12)) + 1;
    const day = ((y * 13 + seed) % 27) + 1;
    const hh = (y * 7) % 24;
    const mm = (y * 11) % 60;
    out.push(`${y}${pad(month)}${pad(day)}${pad(hh)}${pad(mm)}${pad((y * 3) % 60)}`);
  }
  return out;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

const SITES = {
  'youtube.com': {
    live: 'www.youtube.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '2005-02-15T05:13:12Z' },
    // The very first capture (status 200) and one per year after that.
    pages: {
      '/': ['20050428042121', ...yearly(2006, 2026)],
      '/watch?v=abc123': ['20070314093000', '20090611120000', '20120102030405'],
      '/about': ['20060815101010'],
    },
    nonOk: { '/': ['20050301000000'] }, // an earlier redirect capture: "first seen" but not playable
  },
  'google.com': {
    live: 'www.google.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '1997-09-15T04:00:00Z' },
    pages: { '/': ['19981111184551', ...yearly(1999, 2026)] },
    cdx: 'down', // CDX answers 503: the extension must fall back to the Availability API
  },
  'flipkart.com': {
    live: 'www.flipkart.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '2007-09-05T10:51:14Z' },
    pages: { '/': yearly(2007, 2026) },
    // Listed by CDX as 200, but the archive fails to play them back.
    broken: { 2007: 404, 2012: 503 },
  },
  'amazon.in': {
    live: 'www.amazon.in',
    rdap: null, // .in: no RDAP via rdap.org → the "Domain registered" row must disappear
    pages: { '/': yearly(2007, 2026, { skip: [2008, 2009] }) },
  },
  'irctc.co.in': {
    live: 'www.irctc.co.in',
    rdap: null,
    pages: { '/': yearly(2002, 2026, { skip: [2004] }) },
  },
  'en.wikipedia.org': {
    live: 'en.wikipedia.org',
    livePath: '/wiki/Time_travel',
    rdapDomain: 'wikipedia.org',
    rdap: { server: 'rdap.publicinterestregistry.org', path: '/rdap/domain/', registered: '2001-01-13T00:12:14Z' },
    pages: {
      '/': yearly(2001, 2026),
      '/wiki/Time_travel': ['20040610101010', '20080303030303', '20150707070707', '20240101010101'],
    },
    strictLive: true, // the live page has a strict CSP + Trusted Types
    xfo: true, // and the archive answers with X-Frame-Options / frame-ancestors
  },
  'brand-new-site.dev': {
    live: 'brand-new-site.dev',
    rdap: { server: 'pubapi.registry.google', path: '/rdap/domain/', registered: '2026-11-28T09:00:00Z' },
    pages: {},
  },
  'fresh-launch.app': {
    live: 'fresh-launch.app',
    rdap: { server: 'pubapi.registry.google', path: '/rdap/domain/', registered: '2026-09-02T12:00:00Z' },
    pages: { '/': ['20261015101500'] },
  },
  'slow-archive.org': {
    live: 'slow-archive.org',
    rdap: { server: 'rdap.publicinterestregistry.org', path: '/rdap/domain/', registered: '2003-03-03T00:00:00Z' },
    pages: { '/': yearly(2009, 2026) },
    slowFirstPlayback: 23000, // the first snapshot request hangs for 23 s
  },
  'old-bank.com': {
    live: 'www.old-bank.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '1998-04-20T00:00:00Z' },
    pages: {
      '/': yearly(2003, 2026),
      '/about': yearly(2003, 2026),
      '/nav': yearly(2003, 2006),
      '/welcome': yearly(2003, 2006),
      '/search?q=loans': yearly(2003, 2006),
    },
    frameBuster: true, // its pages try to break out of frames: if (top !== self) top.location = ...
    framesetUntil: 2006, // until then its homepage is a frameset: a menu frame whose links target="main"
    renamesWindow: true, // its later pages name their window (window.name = 'oldbank'), as some old sites did
  },
  'retro-news.com': {
    live: 'www.retro-news.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '2003-09-09T00:00:00Z' },
    pages: { '/': yearly(2004, 2026) },
    hangingAd: 15000, // each snapshot shows an old banner ad that takes 15 s to arrive, so "load" comes late
  },
  'big-old-portal.com': {
    live: 'www.big-old-portal.com',
    rdap: { server: 'rdap.verisign.com', path: '/com/v1/domain/', registered: '1999-06-01T00:00:00Z' },
    pages: { '/': yearly(2004, 2026) },
    cdx: 'slow', // the per-year (collapse) CDX query takes 20 s; the first-capture query is quick
  },
};

/** "http://www.youtube.com:80/watch?v=1" → { site: 'youtube.com', path: '/watch?v=1' } */
function keyOf(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/^https?:\/\//i, '').replace(/^https?:\/(?!\/)/i, '');
  s = s.replace(/^www\d*\./i, '');
  const slash = s.search(/[/?#]/);
  let host = (slash === -1 ? s : s.slice(0, slash)).toLowerCase().replace(/:(80|443)$/, '');
  let rest = slash === -1 ? '/' : s.slice(slash);
  rest = rest.replace(/#.*$/, '');
  if (rest.startsWith('?')) rest = `/${rest}`;
  if (!rest) rest = '/';
  host = host.replace(/\.$/, '');
  return { site: host, path: rest };
}

function capturesFor(raw, { includeNonOk = false } = {}) {
  const { site, path: p } = keyOf(raw);
  const s = SITES[site];
  if (!s) return [];
  const original = `http://${s.live}${p === '/' ? '/' : p}`;
  const list = (s.pages[p] || []).map((ts) => ({ ts, status: '200', original }));
  if (includeNonOk) for (const ts of (s.nonOk || {})[p] || []) list.push({ ts, status: '301', original });
  return list.sort((a, b) => a.ts.localeCompare(b.ts));
}

function tsToMs(ts) {
  const s = String(ts).padEnd(14, '0');
  return Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1 || 0, +s.slice(6, 8) || 1, +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14));
}

function closest(list, ts) {
  const t = tsToMs(ts);
  let best = null;
  for (const c of list) if (!best || Math.abs(tsToMs(c.ts) - t) < Math.abs(tsToMs(best.ts) - t)) best = c;
  return best;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
function human(ts) {
  const d = new Date(tsToMs(ts));
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** old-bank.com before 2007: a frameset homepage, its menu frame and the pages that load beside it. */
function framesetPage(site, s, capture, modifier, p) {
  const ts = capture.ts;
  const year = ts.slice(0, 4);
  const a = (q) => `https://web.archive.org/web/${ts}${modifier}/http://${s.live}${q}`;
  const plain = (q) => `https://web.archive.org/web/${ts}/http://${s.live}${q}`; // as the archive rewrites links: no if_
  const buster = '<script>if (top !== self) top.location.href = self.location.href;</script>';
  const style = '<style>body{font-family:Verdana,sans-serif;font-size:14px;margin:10px} a{display:block;margin:8px 0}</style>';
  if (p === '/') {
    return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${esc(site)} (${year})</title>${buster}</head>
<frameset cols="220,*"><frame name="nav" src="${a('/nav')}"><frame name="main" src="${a('/welcome')}"></frameset></html>`;
  }
  const body = {
    '/nav': `<h3 id="nav-title">${esc(site)} ${year}</h3>
<a id="nav-about" href="${plain('/about')}" target="main">About us (target=main)</a>
<a id="nav-home" href="${plain('/about')}" target="_top">About us, whole window (target=_top)</a>
<a id="nav-jstop" href="#" onclick="top.location.href = '${a('/about')}'; return false;">About us (JavaScript top.location)</a>
<form id="nav-search" action="${plain('/search')}" target="main"><input name="q" value="loans"><button id="nav-go">Search</button></form>`,
    '/welcome': `<h1 id="welcome">Welcome to ${esc(site)} (${year})</h1><p>Use the menu on the left.</p>`,
    '/search?q=loans': `<h1 id="results">Search results for "loans" (${year})</h1>`,
  }[p];
  if (!body) return null;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(site)} (${year})</title>${style}</head><body>${body}</body></html>`;
}

/** A snapshot page in the style of its era (deliberately generic, no real branding). */
function snapshotPage(site, s, capture, modifier) {
  const year = Number(capture.ts.slice(0, 4));
  const era = year < 2006 ? 'early' : year < 2012 ? 'middle' : 'modern';
  const ts = capture.ts;
  const a = (p) => `https://web.archive.org/web/${ts}${modifier}/http://${s.live}${p}`;
  const styles = {
    early: 'body{background:#c0c0c0;font-family:"Times New Roman",serif;color:#000;margin:8px} h1{font-size:30px;color:#000080} .box{background:#fff;border:2px outset #ddd;padding:8px;margin:10px 0} a{color:#0000ee}',
    middle: 'body{background:#f4f4f4;font-family:Verdana,Arial,sans-serif;color:#222;margin:0} header{background:linear-gradient(#5a8ad8,#2c5bb5);color:#fff;padding:14px 20px} h1{margin:0;font-size:26px} main{padding:10px 20px} .box{background:#fff;border:1px solid #bbb;border-radius:6px;padding:10px;margin:10px 0} a{color:#1a4fb4}',
    modern: 'body{background:#fff;font-family:system-ui,sans-serif;color:#111;margin:0} header{padding:18px 28px;border-bottom:1px solid #eee} h1{margin:0;font-size:28px;font-weight:700} main{padding:12px 28px} .box{border-radius:14px;background:#f2f4f8;padding:16px;margin:12px 0} a{color:#0a66ff}',
  }[era];
  const toolbar = modifier ? '' : '<div id="wm-toolbar" style="background:#222;color:#fff;padding:6px">WAYBACK TOOLBAR (page loaded without if_)</div>';
  const filler = Array.from({ length: 30 }, (_, i) => `<p class="filler">Archived paragraph ${i + 1} of ${esc(site)} in ${year}.</p>`).join('');
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${esc(site)} (${year})</title><style>${styles}</style>${s.frameBuster ? '<script>if (top !== self) top.location.href = self.location.href;</script>' : ''}${
    // (only where its parent is the top window, so it can't upset the old frameset's own frame names)
    s.renamesWindow ? "<script>if (parent === top) window.name = 'oldbank';</script>" : ''
  }</head>
<body>${toolbar}
<header><h1 id="title">${esc(site)} · ${year}</h1></header>${
  s.hangingAd ? `\n<img id="banner" src="https://web.archive.org/web/${ts}im_/http://ads.${site}/banner.gif" width="468" height="60" alt="">` : ''
}
<main>
<p id="captured">Captured ${human(ts)} · ${esc(capture.original)}</p>
<div class="box">
  <a id="watch" href="https://web.archive.org/web/${ts}/http://${s.live}/watch?v=abc123">Old page (link without if_)</a><br>
  <a id="toplink" href="${a('/about')}" target="_top">About (target=_top)</a><br>
  <a id="livelink" href="http://example.org/old-live-link">Un-rewritten live link</a><br>
  <a id="missing" href="${a('/never-archived')}">A page that was never archived</a><br>
  <a id="hash" href="#bottom">Jump to the bottom (in-page)</a>${s.frameBuster ? `<br>
  <a id="jstop" href="#" onclick="top.location.href = '${a('/about')}'; return false;">About (JavaScript top.location)</a>` : ''}
</div>
${filler}
<p id="bottom">Bottom of the ${year} page.</p>
</main></body></html>`;
}

function notArchivedPage(original) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Wayback Machine</title></head>
<body style="font-family:sans-serif;padding:40px"><h2 id="notfound">Hrm. The Wayback Machine has not archived that URL.</h2><p>${esc(original)}</p></body></html>`;
}

/** Plain stand-in for a live site (local test fixture). */
function livePage(site, s, reqPath) {
  const tint = { 'youtube.com': '#e53935', 'google.com': '#1e88e5', 'flipkart.com': '#fbc02d', 'amazon.in': '#ff9800', 'irctc.co.in': '#3949ab', 'en.wikipedia.org': '#555', 'brand-new-site.dev': '#00897b', 'fresh-launch.app': '#8e24aa', 'slow-archive.org': '#6d4c41' }[site] || '#444';
  // Colours live in the stylesheet (not style="" attributes) so the strict-CSP page has no violations of its own.
  const cards = Array.from({ length: 24 }, (_, i) => `<div class="card"><div class="thumb t${i}"></div><b>Item ${i + 1}</b><span>Live content block</span></div>`).join('');
  const thumbs = Array.from({ length: 24 }, (_, i) => `.t${i}{background:hsl(${(i * 37) % 360} 55% 62%)}`).join('\n');
  const css = `body{margin:0;font-family:system-ui,sans-serif;background:#f6f7f9;color:#1b1b1f}
header{position:sticky;top:0;display:flex;align-items:center;gap:14px;padding:14px 24px;background:#fff;border-bottom:1px solid #e3e5ea;z-index:5}
.logo{width:34px;height:34px;border-radius:9px;background:${tint}}
h1{font-size:20px;margin:0}
.search{flex:1;max-width:520px;height:36px;border-radius:18px;border:1px solid #d5d8de;background:#fafbfc}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:16px;padding:20px 24px}
.card{display:grid;gap:6px;background:#fff;border-radius:12px;padding:10px;border:1px solid #e6e8ec}
.thumb{height:110px;border-radius:8px}
${thumbs}
span{color:#667}
dialog{display:none !important}
::backdrop{background:red !important}
*{z-index:auto}`;
  const head = s.strictLive ? `<link rel="stylesheet" href="/live.css">` : `<style>${css}</style>`;
  return {
    css,
    html: `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${esc(site)} — local test page</title>${head}</head>
<body><header><div class="logo"></div><h1 id="live-title">${esc(site)}</h1><div class="search"></div><small>local test page · ${esc(reqPath)}</small></header>
<main>${cards}</main>
<video id="vid" muted loop></video>
</body></html>`,
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

function makeCert(dir) {
  const key = path.join(dir, 'key.pem');
  const cert = path.join(dir, 'cert.pem');
  const hosts = ['web.archive.org', 'archive.org', 'rdap.org', 'rdap.verisign.com', 'rdap.publicinterestregistry.org', 'pubapi.registry.google', 'localhost'];
  for (const s of Object.values(SITES)) hosts.push(s.live);
  const san = hosts.map((h) => `DNS:${h}`).join(',');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=rewind-test', '-addext', `subjectAltName=${san}`], { stdio: 'ignore' });
  const spki = execFileSync('bash', ['-c', `openssl x509 -in '${cert}' -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`]).toString().trim();
  return { key: fs.readFileSync(key), cert: fs.readFileSync(cert), spki };
}

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64'); // 1×1 pixel

function startMockServer({ port = 443 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rewind-mock-'));
  const tls = makeCert(dir);
  const log = []; // every request: { t, end, host, path, kind }
  let inflightArchiveApi = 0;
  let maxInflightArchiveApi = 0;
  const playbackHits = new Map();

  const server = https.createServer({ key: tls.key, cert: tls.cert }, (req, res) => {
    const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
    const url = new URL(req.url, `https://${host}`);
    const entry = { t: Date.now(), end: 0, host, path: req.url, kind: 'other', status: 0 };
    log.push(entry);
    const send = (status, body, headers = {}) => {
      entry.status = status;
      res.writeHead(status, { 'cache-control': 'no-store', ...headers });
      res.end(body);
      entry.end = Date.now();
    };
    const json = (status, obj, extra = {}) => send(status, JSON.stringify(obj), { 'content-type': 'application/json', ...extra });

    // --- Wayback CDX API ----------------------------------------------------
    if (host === 'web.archive.org' && url.pathname === '/cdx/search/cdx') {
      entry.kind = 'cdx';
      inflightArchiveApi += 1;
      maxInflightArchiveApi = Math.max(maxInflightArchiveApi, inflightArchiveApi);
      res.on('close', () => (inflightArchiveApi -= 1)); // also fires when the client cancels
      const key = url.searchParams.get('url');
      const { site } = keyOf(key);
      const s = SITES[site];
      const slow = s?.cdx === 'slow' && url.searchParams.has('collapse');
      res.on('close', () => !entry.end && (entry.cancelled = true)); // the client gave up
      setTimeout(() => {
        if (entry.cancelled) return;
        if (s?.cdx === 'down') return send(503, 'Service Unavailable', { 'retry-after': '1' });
        const fl = (url.searchParams.get('fl') || 'urlkey,timestamp,original,mimetype,statuscode,digest,length').split(',');
        const filter = url.searchParams.get('filter') || '';
        const collapse = url.searchParams.get('collapse') || '';
        const limit = Number(url.searchParams.get('limit')) || 0;
        let rows = capturesFor(key, { includeNonOk: true });
        if (filter === 'statuscode:200') rows = rows.filter((r) => r.status === '200');
        if (collapse.startsWith('timestamp:')) {
          const n = Number(collapse.split(':')[1]);
          const seen = new Set();
          rows = rows.filter((r) => !seen.has(r.ts.slice(0, n)) && seen.add(r.ts.slice(0, n)));
        }
        if (limit) rows = rows.slice(0, limit);
        if (!rows.length) return json(200, []);
        const pick = (r) => fl.map((f) => ({ timestamp: r.ts, original: r.original, statuscode: r.status, mimetype: 'text/html' })[f] ?? '-');
        return json(200, [fl, ...rows.map(pick)]);
      }, slow ? 20000 : 120);
      return;
    }

    // --- Availability API -----------------------------------------------------
    if ((host === 'archive.org' || host === 'web.archive.org') && url.pathname === '/wayback/available') {
      entry.kind = 'availability';
      inflightArchiveApi += 1;
      maxInflightArchiveApi = Math.max(maxInflightArchiveApi, inflightArchiveApi);
      res.on('close', () => (inflightArchiveApi -= 1)); // also fires when the client cancels
      const key = url.searchParams.get('url');
      const ts = url.searchParams.get('timestamp') || '20260101';
      setTimeout(() => {
        const c = closest(capturesFor(key), ts);
        if (!c) return json(200, { url: key, archived_snapshots: {} }, { 'access-control-allow-origin': '*' });
        return json(
          200,
          {
            url: key,
            archived_snapshots: { closest: { status: c.status, available: true, url: `http://web.archive.org/web/${c.ts}/${c.original}`, timestamp: c.ts } },
            timestamp: ts,
          },
          { 'access-control-allow-origin': '*' },
        );
      }, 150);
      return;
    }

    // --- Snapshot playback ------------------------------------------------------
    const pm = /^\/web\/(\d{1,14})([a-z]{2}_)?\/(.+)$/i.exec(url.pathname + url.search);
    if (host === 'web.archive.org' && pm) {
      entry.kind = 'playback';
      const [, reqTs, modifier = '', rawOriginal] = pm;
      const original = rawOriginal.replace(/^(https?):\/(?!\/)/, '$1://');
      const { site } = keyOf(original);
      const adFor = SITES[site.replace(/^ads\./, '')];
      if (site.startsWith('ads.') && adFor?.hangingAd) {
        entry.kind = 'ad';
        const timer = setTimeout(() => send(200, GIF, { 'content-type': 'image/gif' }), adFor.hangingAd);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      const s = SITES[site];
      const frameHeaders = s?.xfo ? { 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" } : {};
      const html = { 'content-type': 'text/html; charset=utf-8', ...frameHeaders };
      const list = capturesFor(original);
      const c = closest(list, reqTs);
      const finish = () => {
        if (!s || !c) return send(404, notArchivedPage(original), html);
        if (c.ts !== reqTs) return send(302, '', { location: `https://web.archive.org/web/${c.ts}${modifier}/${c.original}`, ...frameHeaders });
        const brokenStatus = (s.broken || {})[Number(c.ts.slice(0, 4))];
        if (brokenStatus) return send(brokenStatus, notArchivedPage(original), html);
        const p = keyOf(original).path;
        const framed = s.framesetUntil && Number(c.ts.slice(0, 4)) <= s.framesetUntil ? framesetPage(site, s, c, modifier, p) : null;
        return send(200, framed || snapshotPage(site, s, c, modifier), html);
      };
      const hitKey = `${site}${keyOf(original).path}`;
      const hits = (playbackHits.get(hitKey) || 0) + 1;
      playbackHits.set(hitKey, hits);
      const delay = s?.slowFirstPlayback && hits === 1 ? s.slowFirstPlayback : 60;
      const timer = setTimeout(finish, delay);
      req.on('close', () => !res.writableEnded && clearTimeout(timer));
      return;
    }

    // --- RDAP ------------------------------------------------------------------------
    const cors = { 'access-control-allow-origin': '*' };
    if (host === 'rdap.org' && url.pathname.startsWith('/domain/')) {
      entry.kind = 'rdap';
      const domain = decodeURIComponent(url.pathname.slice('/domain/'.length)).toLowerCase();
      const s = Object.values(SITES).find((x) => (x.rdapDomain || keyOf(x.live).site.replace(/^en\./, '')) === domain);
      if (!s || !s.rdap) return json(404, { errorCode: 404, title: 'Not Found', description: ['No RDAP server for this TLD'] }, cors);
      return send(302, '', { location: `https://${s.rdap.server}${s.rdap.path}${domain}`, ...cors });
    }
    const rdapSite = Object.values(SITES).find((x) => x.rdap && x.rdap.server === host && url.pathname.startsWith(x.rdap.path));
    if (rdapSite) {
      entry.kind = 'rdap';
      const domain = url.pathname.split('/').pop();
      const s = Object.values(SITES).find((x) => x.rdap && x.rdap.server === host && (x.rdapDomain || keyOf(x.live).site) === domain);
      if (!s) return json(404, { errorCode: 404 }, cors);
      return json(
        200,
        {
          objectClassName: 'domain',
          ldhName: domain.toUpperCase(),
          events: [
            { eventAction: 'expiration', eventDate: '2030-01-01T00:00:00Z' },
            { eventAction: 'registration', eventDate: s.rdap.registered },
            { eventAction: 'last changed', eventDate: '2025-06-01T00:00:00Z' },
          ],
        },
        { 'content-type': 'application/rdap+json', ...cors },
      );
    }

    // --- Live test pages -----------------------------------------------------------------
    const liveSite = Object.entries(SITES).find(([, x]) => x.live === host || `www.${keyOf(x.live).site}` === host);
    if (liveSite) {
      entry.kind = 'live';
      const [site, s] = liveSite;
      const page = livePage(site, s, url.pathname + url.search);
      if (url.pathname === '/live.css') return send(200, page.css, { 'content-type': 'text/css' });
      if (url.pathname === '/favicon.ico') return send(404, '');
      const headers = { 'content-type': 'text/html; charset=utf-8' };
      if (s.strictLive) {
        headers['content-security-policy'] =
          "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; frame-src 'self'; child-src 'self'; font-src 'self'; connect-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'";
      }
      return send(200, page.html, headers);
    }

    send(404, 'not found', { 'content-type': 'text/plain' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      resolve({
        server,
        spki: tls.spki,
        log,
        stats: () => ({ maxInflightArchiveApi }),
        resetStats: () => {
          log.length = 0;
          maxInflightArchiveApi = 0;
        },
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

module.exports = { startMockServer, SITES, capturesFor, keyOf };

if (require.main === module) {
  startMockServer({ port: Number(process.env.PORT) || 443 }).then((m) => {
    console.log(`mock archive listening; SPKI ${m.spki}`);
  });
}
