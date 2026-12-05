/*
 * Rewind — helper inside the archive iframe.
 *
 * Declared in manifest.json for https://web.archive.org/web/* in all frames at
 * document_start. It does nothing unless it runs inside a Rewind overlay frame
 * (a direct child of the top window named "__rewind_archive__N") or in a frame
 * nested in one, so normal visits to web.archive.org are untouched. There it:
 *
 *   - reports the snapshot's HTTP status (so 404/5xx years can be skipped)
 *     and its first paint (so it can be shown as soon as there is something),
 *   - forwards Esc / ← / → to the overlay while the old page has focus,
 *   - keeps clicked links and forms inside the time machine.
 *
 * About that last part: the overlay's iframe is sandboxed without
 * allow-top-navigation (see content.js), so nothing an old page does can
 * navigate the real tab away. But inside a sandbox every frame may only
 * navigate itself and its own descendants, which would break links an old page
 * relies on: target=_top/_parent, and framesets (a menu frame whose links say
 * target="main"). Those clicks are handed to the frame that IS allowed to make
 * the navigation: _top/_parent load in the overlay's frame, and a named frame
 * is navigated by its nearest ancestor. Links still go through the archive.
 */
(() => {
  'use strict';

  const PREFIX = '__rewind_archive__';
  const RELAY = '__rewind_navigate__'; // DOM event between Rewind's own frames (see relayTo)
  const WAYBACK = /^https?:\/\/web\.archive\.org\/web\/(\d{1,14})([a-z]{2}_)?(\/.*)$/i;
  const ARCHIVE = /^https:\/\/web\.archive\.org\//i;

  /** The direct child of the top window that holds this document (maybe this window), or null. */
  function topChild() {
    try {
      if (window === window.top) return null;
      let w = window;
      while (w.parent !== w.top) w = w.parent;
      return w;
    } catch {
      return null;
    }
  }

  const root = topChild();
  if (!root) return;
  let rootName;
  try {
    rootName = String(root.name || '');
  } catch {
    return; // a cross-origin ancestor: not one of ours
  }

  if (rootName.startsWith(PREFIX)) {
    start(rootName);
  } else {
    // Maybe an old page renamed our frame (window.name = 'main' was a common
    // trick). Ask the overlay; a web.archive.org iframe that some site embeds
    // itself gets "no" (or no answer) and is left alone.
    ask('rewind:frameCheck').then((res) => {
      if (res && typeof res.name === 'string' && res.name.startsWith(PREFIX)) start(res.name);
    });
  }

  function send(type, data) {
    try {
      chrome.runtime.sendMessage({ type, ...data }, () => void chrome.runtime.lastError);
    } catch {
      /* extension reloaded: nothing to talk to */
    }
  }

  function ask(type, data) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage({ type, ...data }, (res) => {
          void chrome.runtime.lastError;
          resolve(res || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  /** A frame called `name` among win's descendants (depth first, like the browser's lookup), or null. */
  function findFrame(win, name, depth = 0) {
    if (!name || depth > 8) return null;
    let count = 0;
    try {
      count = win.frames.length;
    } catch {
      return null;
    }
    for (let i = 0; i < count; i++) {
      let child = null;
      try {
        child = win.frames[i];
      } catch {
        continue;
      }
      if (!child) continue;
      try {
        if (child.name === name) return child;
      } catch {
        /* cross-origin frame: its name is private */
      }
      const deeper = findFrame(child, name, depth + 1);
      if (deeper) return deeper;
    }
    return null;
  }

  function nameOf(win) {
    try {
      return String(win.name);
    } catch {
      return null;
    }
  }

  function start(frameName) {
    const isRoot = root === window; // the overlay's iframe itself, not a nested frame

    // --- HTTP status of this snapshot ----------------------------------------
    if (isRoot) {
      let status = 0;
      try {
        const nav = performance.getEntriesByType('navigation')[0];
        if (nav && typeof nav.responseStatus === 'number') status = nav.responseStatus;
      } catch {
        /* unknown */
      }
      send('rewind:frameHello', { name: frameName, status, url: location.href });
    }

    // --- First paint -----------------------------------------------------------
    // The overlay shows a snapshot as soon as it has painted something, rather
    // than waiting for its last old banner ad to time out. (A frameset paints
    // in its frames, so nested frames report too.)
    try {
      const paints = new PerformanceObserver((list) => {
        if (!list.getEntriesByName('first-contentful-paint').length) return;
        paints.disconnect();
        send('rewind:framePaint', { name: frameName });
      });
      paints.observe({ type: 'paint', buffered: true });
    } catch {
      /* no paint timing: the overlay goes by DOMContentLoaded and load */
    }

    // --- Keys ------------------------------------------------------------------
    function isEditable(el) {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    }

    function scrollsSideways() {
      const el = document.scrollingElement || document.documentElement;
      return !!el && el.scrollWidth > el.clientWidth + 4;
    }

    window.addEventListener(
      'keydown',
      (e) => {
        if (!e.isTrusted || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
        const key = e.key;
        if (key === 'Escape') {
          send('rewind:frameKey', { key, name: frameName });
          return;
        }
        if (key !== 'ArrowLeft' && key !== 'ArrowRight') return;
        // Leave arrows to text fields and to (rare) pages that scroll sideways.
        if (isEditable(e.composedPath()[0] || e.target) || scrollsSideways()) return;
        e.preventDefault();
        send('rewind:frameKey', { key, name: frameName });
      },
      true,
    );

    // --- Links and forms -------------------------------------------------------
    function snapshotTimestamp() {
      const m = WAYBACK.exec(location.href);
      return m ? m[1] : '';
    }

    /** Keep archive links toolbar-free (if_) and send stray live links through the archive. */
    function archiveHref(href) {
      let u;
      try {
        u = new URL(href, location.href);
      } catch {
        return null;
      }
      const here = new URL(location.href);
      if (u.hash && u.href.split('#')[0] === here.href.split('#')[0]) return null; // in-page anchor
      const m = WAYBACK.exec(u.href);
      if (m) return m[2] ? null : `https://web.archive.org/web/${m[1]}if_${m[3]}`;
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== 'web.archive.org') {
        const ts = snapshotTimestamp();
        if (ts) return `https://web.archive.org/web/${ts}if_/${u.href}`;
      }
      return null;
    }

    function effectiveTarget(el, submitter) {
      if (submitter?.hasAttribute?.('formtarget')) return submitter.getAttribute('formtarget');
      if (el.hasAttribute('target')) return el.getAttribute('target');
      const base = document.querySelector('base[target]');
      return base ? base.getAttribute('target') : '';
    }

    /**
     * Who should carry out a navigation aimed at `target`, given the sandbox:
     *   null                    the browser can do it as it is (this frame, a
     *                           descendant, a new window),
     *   { retarget }            it can, once the target attribute is changed,
     *   { via, target }         only the ancestor frame `via` may: it is asked
     *                           to navigate `target` ('_self' = itself).
     */
    function route(target) {
      const t = String(target || '').trim();
      const lower = t.toLowerCase();
      if (!t || lower === '_self' || lower === '_blank') return null;
      if (lower === '_top') return isRoot ? { retarget: '_self' } : { via: root, target: '_self' };
      if (lower === '_parent') return isRoot ? { retarget: '_self' } : { via: window.parent, target: '_self' };
      if (nameOf(window) === t || findFrame(window, t)) return null;
      for (let w = window; w !== root; ) {
        w = w.parent;
        if (nameOf(w) === t) return { via: w, target: '_self' };
        if (findFrame(w, t)) return { via: w, target: t };
      }
      return null; // no such frame here: the browser opens a window by that name, as it did for the original site
    }

    /** Ask an ancestor (same origin, Rewind runs there too) to make a navigation only it may make. */
    function relayTo(win, target, url) {
      if (!ARCHIVE.test(url)) return;
      try {
        win.document.dispatchEvent(new CustomEvent(RELAY, { detail: JSON.stringify({ target, url }) }));
      } catch {
        /* out of reach: leave it */
      }
    }

    // ...and carry out such requests from frames below this one.
    document.addEventListener(RELAY, (e) => {
      let req = null;
      try {
        req = JSON.parse(String(e.detail));
      } catch {
        return;
      }
      if (!req || typeof req.url !== 'string' || !ARCHIVE.test(req.url)) return;
      const dest = req.target === '_self' ? window : findFrame(window, String(req.target || ''));
      if (!dest) return;
      setTimeout(() => {
        try {
          dest.location.href = req.url;
        } catch {
          /* the frame is gone */
        }
      }, 0);
    });

    /**
     * Relay once the click/submit has been through the page's own handlers
     * (from a listener that runs last), unless one of them cancelled it: an
     * onclick="…; return false" link is the page's call. Cancelling the
     * browser's own attempt matters too: the sandbox would not just block it
     * but open the link in a new window instead.
     */
    function relayAfter(e, r, url) {
      const last = (ev) => {
        if (ev !== e) return;
        window.removeEventListener(e.type, last);
        if (e.defaultPrevented) return;
        e.preventDefault();
        relayTo(r.via, r.target, url);
      };
      window.addEventListener(e.type, last); // bubbling phase: after every handler of the page
      setTimeout(() => window.removeEventListener(e.type, last), 0); // a handler stopped propagation
    }

    window.addEventListener(
      'click',
      (e) => {
        if (!e.isTrusted || e.button !== 0 || e.defaultPrevented) return;
        const link = e.composedPath().find((n) => n && (n.tagName === 'A' || n.tagName === 'AREA') && n.hasAttribute('href'));
        if (!link) return;
        // Modifier clicks open new tabs: leave those alone (still archive URLs).
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        const fixedHref = archiveHref(link.href);
        if (fixedHref) link.setAttribute('href', fixedHref);
        const r = route(effectiveTarget(link));
        if (!r) return;
        if (r.retarget) link.setAttribute('target', r.retarget);
        else relayAfter(e, r, link.href);
      },
      true,
    );

    window.addEventListener(
      'submit',
      (e) => {
        const form = e.target;
        if (!e.isTrusted || !form || form.tagName !== 'FORM') return;
        const submitter = e.submitter || null;
        const r = route(effectiveTarget(form, submitter));
        if (!r) return;
        if (r.retarget) {
          if (submitter?.hasAttribute('formtarget')) submitter.setAttribute('formtarget', r.retarget);
          else form.setAttribute('target', r.retarget);
          return;
        }
        // A GET form is just a link with a query. (POST can't be replayed, and
        // the archive holds no POST results anyway.)
        const method = String(submitter?.getAttribute('formmethod') || form.getAttribute('method') || 'get').toLowerCase();
        if (method !== 'get') return;
        try {
          const action = submitter?.hasAttribute('formaction') ? submitter.formAction : form.action;
          const u = new URL(archiveHref(action) || action);
          u.search = new URLSearchParams(new FormData(form, submitter || undefined)).toString();
          relayAfter(e, r, u.href);
        } catch {
          /* leave it */
        }
      },
      true,
    );
  }
})();
