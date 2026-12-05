/*
 * Rewind — overlay controller (content script, top frame only).
 *
 * Injected on demand by background.js (after shared.js and glitch.js). All UI
 * lives in a closed Shadow DOM hosted inside a modal <dialog>: the dialog puts
 * us in the browser's top layer (above any z-index, fixed header or open
 * modal) and makes the page underneath inert, while the Shadow DOM keeps the
 * host page's CSS out. Every change to the page (scroll lock, paused media,
 * the added font face) is undone on exit.
 *
 * Flow:  start → glitch the live screenshot → birth card + year counter roll
 *        → archive iframe loads → crossfade in → scrub/step/split/copy/open
 *        → Esc / "Back to 2026" → reverse glitch → page restored.
 */
(() => {
  'use strict';

  // Retire an older copy of this script (e.g. left behind by an extension reload).
  try {
    globalThis.__rewindOverlayApi?.dispose();
  } catch {
    /* stale extension context */
  }

  const RS = globalThis.RewindShared;
  const GlitchEngine = globalThis.RewindGlitch;

  const FONT_FAMILY = 'Rewind VT323';
  const FRAME_NAME = '__rewind_archive__';
  // The archive iframe is sandboxed WITHOUT allow-top-navigation, so nothing an
  // old page does (frame-busting scripts, `top.location = …` links, Flash
  // getURL(…, "_top") run by Ruffle) can navigate the real tab away. Everything
  // else an ordinary iframe may do stays allowed, except modal dialogs: an old
  // page's alert()/confirm() or "Leave this page?" prompt would block the time
  // machine. archive-frame.js keeps _top/_parent links and framesets working
  // inside the sandbox.
  const FRAME_SANDBOX = [
    'allow-scripts',
    'allow-same-origin', // stays web.archive.org, so the archive's own playback scripts keep working
    'allow-forms',
    'allow-popups', // target=_blank and modifier-clicks open real tabs
    'allow-popups-to-escape-sandbox',
    'allow-downloads',
    'allow-pointer-lock',
    'allow-top-navigation-to-custom-protocols', // mailto: links still open the mail app
  ].join(' ');
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const SCRUB_DEBOUNCE_MS = 400;
  const KEY_DEBOUNCE_MS = 180; // quick ← → presses add up to one trip
  const PRELOAD_AFTER_MS = 900; // how long to stay on a year before the next one is loaded out of sight
  const SLOW_HINT_MS = 4000;
  const VERY_SLOW_MS = 20000;

  let fontFace = null; // created once per page, added/removed per session
  let overlay = null; // the open Overlay, if any

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------
  function onMessage(msg, sender, sendResponse) {
    if (sender.id !== chrome.runtime.id || !msg || typeof msg.type !== 'string') return false;
    switch (msg.type) {
      case 'rewind:ping':
        sendResponse({ active: !!overlay });
        return false;
      case 'rewind:start': {
        if (overlay) {
          sendResponse({ ok: true, already: true });
          return false;
        }
        const o = new Overlay(msg);
        overlay = o;
        o.open().then(
          () => sendResponse({ ok: true }),
          (err) => {
            console.warn('[Rewind] could not open the overlay:', err);
            o.destroy({ silent: true });
            sendResponse({ ok: false, error: String(err?.message || err) });
          },
        );
        return true;
      }
      case 'rewind:exit':
        overlay?.exit();
        sendResponse({ ok: true });
        return false;
      case 'rewind:frame':
        overlay?.onFrameEvent(msg);
        return false;
      case 'rewind:whichFrame': // archive-frame.js in a frame an old page renamed (see background.js)
        sendResponse({ name: overlay?.frameNameFor(msg.frameId) || '' });
        return false;
      default:
        return false;
    }
  }

  chrome.runtime.onMessage.addListener(onMessage);
  globalThis.__rewindOverlayApi = {
    dispose() {
      try {
        chrome.runtime.onMessage.removeListener(onMessage);
      } catch {
        /* ignore */
      }
      overlay?.destroy({ silent: true });
    },
  };

  /** chrome.runtime.sendMessage as a promise that rejects on errors. */
  function send(type, data = {}) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({ type, ...data }, (res) => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error(err.message));
          else if (res && res.error) reject(new Error(res.error));
          else resolve(res);
        });
      } catch (err) {
        reject(err); // "Extension context invalidated" after an update
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------------
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

  function withTimeout(promise, ms) {
    return Promise.race([promise, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
  }

  function base64ToBytes(b64) {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }

  /** data: URL → ImageBitmap without touching the DOM (so page CSP never applies). */
  async function decodeDataUrl(dataUrl) {
    const comma = dataUrl.indexOf(',');
    const mime = dataUrl.slice(5, comma).split(';')[0] || 'image/jpeg';
    const blob = new Blob([base64ToBytes(dataUrl.slice(comma + 1))], { type: mime });
    return createImageBitmap(blob);
  }

  function isEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    const tag = el.tagName;
    return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
  }

  /** Tiny DOM builder (no innerHTML anywhere: Trusted Types pages stay happy). */
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value == null || value === false) continue;
        if (key === 'class') el.className = value;
        else if (key === 'text') el.textContent = value;
        else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
        else el.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      el.append(child instanceof Node ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  const ICONS = {
    rewind: { fill: true, d: 'M11 18.5 2.5 12 11 5.5v13Zm10.5 0L13 12l8.5-6.5v13Z' },
    external: { d: 'M14 4h6v6M20 4l-9 9M18 14v4.5a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 18.5v-11A1.5 1.5 0 0 1 5.5 6H10' },
    link: {
      d: 'M9.5 14.5a4.5 4.5 0 0 0 6.36 0l3-3a4.5 4.5 0 0 0-6.36-6.36l-1.1 1.1M14.5 9.5a4.5 4.5 0 0 0-6.36 0l-3 3a4.5 4.5 0 0 0 6.36 6.36l1.1-1.1',
    },
    split: { d: 'M12 3v18M4.5 5h15A1.5 1.5 0 0 1 21 6.5v11a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 17.5v-11A1.5 1.5 0 0 1 4.5 5Z' },
    back: { d: 'M4 12a8 8 0 1 0 2.4-5.7M4 4.5V9h4.5' },
    retry: { d: 'M20 12a8 8 0 1 1-2.4-5.7M20 4.5V9h-4.5' },
    prev: { d: 'M15 18l-6-6 6-6' },
    next: { d: 'M9 18l6-6-6-6' },
    close: { d: 'M18 6 6 18M6 6l12 12' },
    grip: { d: 'M9 7l-4 5 4 5M15 7l4 5-4 5' },
    record: { d: 'M7 3h7l5 5v11.5A1.5 1.5 0 0 1 17.5 21h-10A1.5 1.5 0 0 1 6 19.5v-15A1.5 1.5 0 0 1 7.5 3M14 3v5h5M9 13h7M9 17h5' },
    camera: { d: 'M4 8.5h3l1.8-2.5h6.4L17 8.5h3V19H4ZM12 16.5a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z' },
  };

  function icon(name) {
    const def = ICONS[name];
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'rw-ico');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', def.d);
    if (def.fill) {
      path.setAttribute('fill', 'currentColor');
    } else {
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', 'currentColor');
      path.setAttribute('stroke-width', '2');
      path.setAttribute('stroke-linecap', 'round');
      path.setAttribute('stroke-linejoin', 'round');
    }
    svg.append(path);
    return svg;
  }

  /** Inline !important styles: beat any page rule that targets our light-DOM elements. */
  function forceStyles(el, styles) {
    for (const [prop, value] of Object.entries(styles)) el.style.setProperty(prop, value, 'important');
  }

  const DIALOG_STYLES = {
    all: 'initial',
    display: 'block',
    position: 'fixed',
    inset: '0',
    width: '100%',
    height: '100%',
    'max-width': 'none',
    'max-height': 'none',
    margin: '0',
    padding: '0',
    border: '0',
    background: 'transparent',
    overflow: 'hidden',
    'z-index': '2147483647',
    'color-scheme': 'dark',
    opacity: '1',
    visibility: 'visible',
    transform: 'none',
    filter: 'none',
    transition: 'none',
    animation: 'none',
    'pointer-events': 'auto',
    outline: 'none',
    'box-sizing': 'border-box',
  };

  const HOST_STYLES = {
    all: 'initial',
    display: 'block',
    position: 'absolute',
    inset: '0',
    width: '100%',
    height: '100%',
    overflow: 'hidden',
    'pointer-events': 'auto',
    contain: 'strict',
  };

  // ---------------------------------------------------------------------------
  // Odometer: a mechanical year counter. Each digit is a vertical strip
  // "0123456789 0"; higher digits only move while the lower ones wrap.
  // ---------------------------------------------------------------------------
  class Odometer {
    constructor(digits = 4) {
      this.digits = digits;
      this.value = 0;
      this.raf = 0;
      this.strips = [];
      this.el = h('div', { class: 'rw-odo', 'aria-hidden': 'true' });
      for (let i = 0; i < digits; i++) {
        const strip = h('div', { class: 'rw-odo-strip' });
        for (let d = 0; d <= 10; d++) strip.append(h('span', { text: String(d % 10) }));
        this.el.append(h('div', { class: 'rw-odo-col' }, strip));
        this.strips.unshift(strip); // strips[0] is the ones digit
      }
    }

    set(v) {
      this.value = v;
      for (let i = 0; i < this.digits; i++) {
        const p = 10 ** i;
        const pos = (Math.floor(v / p) % 10) + Math.max(0, (v % p) - (p - 1));
        this.strips[i].style.transform = `translate3d(0, ${(-pos).toFixed(4)}em, 0)`;
      }
    }

    animate(to, ms) {
      this.stop();
      const from = this.value;
      const t0 = performance.now();
      let last = from;
      let lastT = t0;
      return new Promise((resolve) => {
        const step = (now) => {
          const t = ms > 0 ? Math.min(1, (now - t0) / ms) : 1;
          const v = from + (to - from) * easeInOutCubic(t);
          this.set(v);
          const speed = Math.abs(v - last) / Math.max(1, now - lastT); // years per ms
          this.el.style.setProperty('--rw-speed', Math.min(1, speed * 40).toFixed(3));
          last = v;
          lastT = now;
          if (t < 1) {
            this.raf = requestAnimationFrame(step);
          } else {
            this.raf = 0;
            this.set(to);
            this.el.style.setProperty('--rw-speed', '0');
            resolve();
          }
        };
        this.raf = requestAnimationFrame(step);
      });
    }

    stop() {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
    }
  }

  // ---------------------------------------------------------------------------
  // Timeline: years from birth to today. Bright ticks = snapshot available.
  // Drag to scrub (debounced), click to jump, Home/End/PageUp/PageDown.
  // ---------------------------------------------------------------------------
  class TimelineUI {
    constructor(owner) {
      this.o = owner;
      this.start = owner.nowYear;
      this.end = owner.nowYear;
      this.born = null;
      this.available = new Set();
      this.bad = new Set();
      this.selected = null;
      this.ready = false;
      this.dragging = false;

      this.track = h('div', { class: 'rw-tl-track' });
      this.ticks = h('div', { class: 'rw-tl-ticks' });
      this.hoverEl = h('div', { class: 'rw-tl-hover', hidden: true });
      this.thumb = h('div', { class: 'rw-tl-thumb', hidden: true });
      this.track.append(this.ticks, this.hoverEl, this.thumb);
      // "🎂 Born 2005" sits in the label row, under the birth year's tick.
      this.bornLabel = h('span');
      this.bornEl = h('div', { class: 'rw-tl-born', hidden: true }, h('span', { class: 'rw-tl-cake', text: '🎂' }), this.bornLabel);
      this.labels = h('div', { class: 'rw-tl-labels' });
      this.el = h(
        'div',
        { class: 'rw-tl rw-tl-loading', role: 'slider', tabindex: '0', 'aria-label': 'Snapshot year', 'aria-valuetext': 'Loading snapshots' },
        this.track,
        this.labels,
      );

      this.track.addEventListener('pointerdown', this.onDown);
      this.track.addEventListener('pointermove', this.onMove);
      this.track.addEventListener('pointerup', this.onUp);
      this.track.addEventListener('pointercancel', this.onUp);
      this.track.addEventListener('pointerleave', () => {
        if (!this.dragging) this.hoverEl.hidden = true;
      });
      this.ro = new ResizeObserver(() => this.layoutLabels());
      this.ro.observe(this.track);
    }

    destroy() {
      this.ro.disconnect();
    }

    count() {
      return this.end - this.start + 1;
    }

    pos(year) {
      return ((year - this.start + 0.5) / this.count()) * 100;
    }

    yearAt(clientX) {
      const r = this.track.getBoundingClientRect();
      const i = Math.floor(((clientX - r.left) / Math.max(1, r.width)) * this.count());
      return clamp(this.start + i, this.start, this.end);
    }

    setRange(start, end, born) {
      this.start = Math.min(start, end);
      this.end = end;
      this.born = born;
      this.render();
    }

    setAvailable(years) {
      this.available = new Set(years);
      this.ready = true;
      this.el.classList.remove('rw-tl-loading');
      this.render();
    }

    setLoading(on) {
      this.ready = !on;
      this.el.classList.toggle('rw-tl-loading', on);
    }

    markBad(year) {
      this.bad.add(year);
      this.render();
    }

    clearBad() {
      this.bad.clear();
      this.render();
    }

    setSelected(year) {
      this.selected = year;
      this.updateThumb();
      this.layoutLabels();
      this.updateAria();
    }

    render() {
      const frag = document.createDocumentFragment();
      for (let y = this.start; y <= this.end; y++) {
        const cls = ['rw-tl-tick'];
        if (this.available.has(y)) cls.push('on');
        if (this.bad.has(y)) cls.push('bad');
        if (y === this.born) cls.push('born');
        const tick = h('div', { class: cls.join(' ') });
        tick.style.left = `${this.pos(y)}%`;
        frag.append(tick);
      }
      this.ticks.replaceChildren(frag);
      if (this.born != null && this.born >= this.start && this.born <= this.end) {
        this.bornEl.hidden = false;
        this.bornEl.style.left = `${this.pos(this.born)}%`;
        this.bornEl.classList.toggle('rw-right', this.pos(this.born) > 75);
        this.bornLabel.textContent = `Born ${this.born}`;
        this.bornEl.title = `First seen online / registered in ${this.born}`;
      } else {
        this.bornEl.hidden = true;
      }
      this.updateThumb();
      this.layoutLabels();
      this.updateAria();
    }

    layoutLabels() {
      const width = this.track.clientWidth || 600;
      const slot = width / this.count();
      const step = [1, 2, 5, 10, 20].find((s) => slot * s >= 40) || 50;
      const minGap = Math.ceil(40 / slot);
      const shown = new Set();
      for (let y = this.start; y <= this.end; y++) if (y % step === 0) shown.add(y);
      for (const edge of [this.start, this.end]) {
        for (const y of [...shown]) if (y !== edge && Math.abs(y - edge) < minGap) shown.delete(y);
        shown.add(edge);
      }
      const withBorn = !this.bornEl.hidden;
      if (withBorn) {
        // Keep year labels clear of the ~95px wide "🎂 Born 2005" label.
        const px = (y) => (this.pos(y) / 100) * width;
        const bx = px(this.born);
        const [lo, hi] = this.bornEl.classList.contains('rw-right') ? [bx - 115, bx + 28] : [bx - 28, bx + 115];
        for (const y of [...shown]) if (px(y) > lo && px(y) < hi) shown.delete(y);
      }
      const frag = document.createDocumentFragment();
      for (const y of [...shown].sort((a, b) => a - b)) {
        const label = h('span', { class: `rw-tl-label${y === this.selected ? ' sel' : ''}${this.available.has(y) ? ' on' : ''}`, text: String(y) });
        label.style.left = `${this.pos(y)}%`;
        frag.append(label);
      }
      if (withBorn) frag.append(this.bornEl);
      this.labels.replaceChildren(frag);
    }

    updateThumb() {
      if (this.selected == null || this.selected < this.start || this.selected > this.end) {
        this.thumb.hidden = true;
        return;
      }
      this.thumb.hidden = false;
      this.thumb.style.left = `${this.pos(this.selected)}%`;
    }

    updateAria() {
      this.el.setAttribute('aria-valuemin', String(this.start));
      this.el.setAttribute('aria-valuemax', String(this.end));
      if (this.selected != null) {
        this.el.setAttribute('aria-valuenow', String(this.selected));
        this.el.setAttribute('aria-valuetext', `${this.selected}${this.available.has(this.selected) ? '' : ', no snapshot'}`);
      }
    }

    /** Nearest year with a working snapshot. */
    snap(year) {
      return this.o.nearestWorkingYear(year);
    }

    showHover(year) {
      this.hoverEl.hidden = false;
      this.hoverEl.style.left = `${this.pos(year)}%`;
      this.hoverEl.textContent = this.available.has(year) && !this.bad.has(year) ? String(year) : `${year} · no snapshot`;
    }

    onDown = (e) => {
      if (e.button !== 0 || !this.ready) return;
      e.preventDefault();
      this.track.setPointerCapture(e.pointerId);
      this.dragging = true;
      this.downX = e.clientX;
      this.moved = false;
      this.el.focus({ preventScroll: true });
      const year = this.yearAt(e.clientX);
      this.showHover(year);
      this.lastDragYear = null;
    };

    onMove = (e) => {
      if (!this.ready) return;
      const year = this.yearAt(e.clientX);
      this.showHover(year);
      if (!this.dragging) return;
      if (Math.abs(e.clientX - this.downX) > 4) this.moved = true;
      if (!this.moved) return;
      const snapped = this.snap(year);
      if (snapped != null && snapped !== this.lastDragYear) {
        this.lastDragYear = snapped;
        this.o.selectYear(snapped, 'drag');
      }
    };

    onUp = (e) => {
      if (!this.dragging) return;
      this.dragging = false;
      try {
        this.track.releasePointerCapture(e.pointerId);
      } catch {
        /* already released */
      }
      this.hoverEl.hidden = true;
      if (e.type === 'pointercancel') return;
      const year = this.yearAt(e.clientX);
      if (!this.moved) {
        this.o.selectYear(year, 'click', { exact: true });
      } else {
        const snapped = this.snap(year);
        if (snapped != null) this.o.selectYear(snapped, 'release');
      }
    };
  }

  // ---------------------------------------------------------------------------
  // The overlay
  // ---------------------------------------------------------------------------
  class Overlay {
    constructor(init) {
      this.init = init;
      this.settings = { ...RS.DEFAULT_SETTINGS, ...(init.settings || {}) };
      this.site = RS.siteFromUrl(init.url || location.href) || RS.siteFromUrl(location.href);
      this.nowYear = new Date().getFullYear();
      this.reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

      this.state = 'intro'; // intro | view | empty | error
      this.closing = false;
      this.destroyed = false;
      this.timers = new Set();
      this.listeners = [];

      this.birth = { first: undefined, registered: this.site?.domain ? undefined : null };
      this.timeline = null; // { years: Map<year,{ts,original}>, source, complete, key }
      this.badYears = new Set();
      this.frames = []; // { el, name, href, frameId, visible, year, userNav, view }
      this.deadFrames = new Set(); // frame ids of iframes we already removed
      this.frameSeq = 0;
      this.navToken = 0;
      this.dataToken = 0;
      this.pending = null;
      this.view = null; // { ts, original, year }
      this.selectedYear = null;
      this.netFailures = 0;
      this.splitOn = false;
      this.splitPct = 50;
      this.cardOpen = false;
      this.counterVisible = false;
      this.jumpFx = null; // set while a year-to-year glitch transition is on screen
    }

    // ----- lifecycle -------------------------------------------------------

    async open() {
      if (!this.site) throw new Error('unsupported page');
      if (!(document.documentElement instanceof HTMLHtmlElement)) throw new Error('not an HTML document');
      this.captureViewport = { w: innerWidth, h: innerHeight };
      this.shot = this.init.screenshot ? await decodeDataUrl(this.init.screenshot).catch(() => null) : null;
      this.lockPage();
      this.build();
      this.mount();
      this.ensureFont(this.init.assets?.font);
      this.startIntro();
      this.loadData();
    }

    lockPage() {
      const remember = (el) =>
        el && {
          el,
          hadStyle: el.hasAttribute('style'),
          value: el.style.getPropertyValue('overflow'),
          priority: el.style.getPropertyPriority('overflow'),
        };
      this.savedOverflow = [remember(document.documentElement), remember(document.body)].filter(Boolean);
      this.savedScroll = { x: scrollX, y: scrollY };
      for (const s of this.savedOverflow) s.el.style.setProperty('overflow', 'hidden', 'important');
      this.prevFocus = document.activeElement;
      // Silence playing media while we're "in the past"; resumed on exit.
      this.pausedMedia = [];
      for (const media of document.querySelectorAll('video, audio')) {
        try {
          if (!media.paused && !media.ended) {
            media.pause();
            this.pausedMedia.push(media);
          }
        } catch {
          /* ignore */
        }
      }
    }

    unlockPage() {
      if (this.unlocked || !this.savedOverflow) return;
      this.unlocked = true;
      for (const s of this.savedOverflow) {
        if (s.value) s.el.style.setProperty('overflow', s.value, s.priority);
        else s.el.style.removeProperty('overflow');
        if (!s.hadStyle && s.el.getAttribute('style') === '') s.el.removeAttribute('style');
      }
      if (scrollX !== this.savedScroll.x || scrollY !== this.savedScroll.y) scrollTo(this.savedScroll.x, this.savedScroll.y);
      for (const media of this.pausedMedia) {
        try {
          media.play()?.catch?.(() => {});
        } catch {
          /* ignore */
        }
      }
      this.pausedMedia = [];
    }

    ensureFont(b64) {
      try {
        if (!fontFace && b64) fontFace = new FontFace(FONT_FAMILY, base64ToBytes(b64).buffer, { display: 'block' });
        if (fontFace && !document.fonts.has(fontFace)) document.fonts.add(fontFace);
        fontFace?.load().catch(() => {});
      } catch {
        /* the monospace fallback still looks fine */
      }
    }

    // ----- DOM -------------------------------------------------------------

    build() {
      this.dialog = document.createElement('dialog');
      this.dialog.setAttribute('aria-label', 'Rewind — website time machine');
      forceStyles(this.dialog, DIALOG_STYLES);
      this.host = document.createElement('rewind-overlay');
      forceStyles(this.host, HOST_STYLES);
      this.dialog.append(this.host);

      this.shadow = this.host.attachShadow({ mode: 'closed' });
      const css = this.init.assets?.css || '';
      try {
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(css);
        this.shadow.adoptedStyleSheets = [sheet];
      } catch {
        this.shadow.append(h('style', { text: css }));
      }

      this.root = h('div', { class: 'rw-root', tabindex: '-1' });
      if (this.reduced) this.root.classList.add('rw-reduced');
      this.stage = h('div', { class: 'rw-stage' });
      this.buildSplit();
      this.fxCanvas = h('canvas', { class: 'rw-fx', 'aria-hidden': 'true' });
      this.fxWrap = h('div', { class: 'rw-fxwrap', 'data-geo': 'full' }, this.fxCanvas, h('div', { class: 'rw-crt', 'aria-hidden': 'true' }));
      this.toasts = h('div', { class: 'rw-toasts', role: 'status', 'aria-live': 'polite' });
      const bar = this.buildBar(); // first: the card also fills in the bar's birth pill
      const counter = this.buildCounter();
      const card = this.buildCard();
      this.hud = h('div', { class: 'rw-hud' }, card, counter, this.toasts);
      this.root.append(h('div', { class: 'rw-bg', 'aria-hidden': 'true' }), this.stage, this.fxWrap, bar, this.hud);
      this.shadow.append(this.root);

      this.fx = new GlitchEngine(this.fxCanvas, {
        reducedMotion: this.reduced,
        onFrame: (I, sx, sy) => this.onFxFrame(I, sx, sy),
      });
    }

    buildCounter() {
      this.odo = new Odometer(4);
      this.odo.set(this.nowYear);
      this.counterCaption = h('div', { class: 'rw-counter-cap', text: 'Rewinding' });
      this.statusText = h('div', { class: 'rw-status-text' });
      this.retryBtn = h('button', { class: 'rw-btn rw-retry', type: 'button', hidden: true, onclick: () => this.retry() }, icon('retry'), h('span', { text: 'Retry' }));
      this.statusEl = h('div', { class: 'rw-status', role: 'status', 'aria-live': 'polite' }, this.statusText, this.retryBtn);
      this.counter = h('div', { class: 'rw-counter', 'data-place': 'pair' }, this.counterCaption, this.odo.el, this.statusEl);
      return this.counter;
    }

    buildBar() {
      this.tl = new TimelineUI(this);
      this.yearEl = h('div', { class: 'rw-year', 'aria-live': 'polite', text: '····' });
      this.prevBtn = h('button', { class: 'rw-step', type: 'button', title: 'Previous snapshot year (←)', 'aria-label': 'Previous year', onclick: () => this.step(-1) }, icon('prev'));
      this.nextBtn = h('button', { class: 'rw-step', type: 'button', title: 'Next snapshot year (→)', 'aria-label': 'Next year', onclick: () => this.step(1) }, icon('next'));
      this.whereEl = h('div', { class: 'rw-where' });
      this.modeHome = h('button', { type: 'button', 'aria-pressed': 'true', onclick: () => this.setMode('home') }, 'Homepage');
      this.modePage = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => this.setMode('page') }, 'This exact page');
      const button = (name, text, title, onclick, extra = '') =>
        h('button', { class: `rw-btn ${extra}`.trim(), type: 'button', title, 'aria-label': title, onclick }, icon(name), h('span', { class: 'rw-btn-text', text }));
      this.openBtn = button('external', 'Open in new tab', 'Open this snapshot in a new tab', () => this.openSnapshot());
      this.copyBtn = button('link', 'Copy link', 'Copy a link to this snapshot', () => this.copyLink());
      this.splitBtn = button('split', 'Then vs Now', 'Compare this snapshot with the live page', () => this.toggleSplit());
      this.splitBtn.setAttribute('aria-pressed', 'false');
      this.backBtn = button('back', `Back to ${this.nowYear}`, `Back to ${this.nowYear} (Esc)`, () => this.exit(), 'rw-btn-primary');
      this.bornPill = h('button', { class: 'rw-born-pill', type: 'button', title: 'Show the website birth record', onclick: () => this.toggleCard() }, h('span', { class: 'rw-born-cake', text: '🎂' }), (this.bornText = h('span', { text: 'Reading the archive…' })));
      const credit = h('a', { class: 'rw-credit', href: 'https://web.archive.org/', target: '_blank', rel: 'noopener noreferrer' }, 'Snapshots from the Internet Archive Wayback Machine');

      this.bar = h(
        'div',
        { class: 'rw-bar', role: 'region', 'aria-label': 'Rewind controls' },
        h(
          'div',
          { class: 'rw-bar-top' },
          h('div', { class: 'rw-brand' }, icon('rewind'), h('span', { text: 'REWIND' })),
          h('div', { class: 'rw-yearbox' }, this.prevBtn, this.yearEl, this.nextBtn),
          this.whereEl,
          h('div', { class: 'rw-spacer' }),
          h('div', { class: 'rw-seg', role: 'group', 'aria-label': 'What to time-travel' }, this.modeHome, this.modePage),
          this.openBtn,
          this.copyBtn,
          this.splitBtn,
          this.backBtn,
        ),
        this.tl.el,
        h('div', { class: 'rw-bar-foot' }, this.bornPill, h('div', { class: 'rw-spacer' }), credit),
      );
      this.updateModeButtons();
      this.updateButtons();
      this.updateWhere();
      return this.bar;
    }

    buildCard() {
      const row = (kind, label, iconName) => {
        const value = h('div', { class: 'rw-row-value rw-skel' });
        const source = h('div', { class: 'rw-row-source rw-skel' });
        const el = h('div', { class: `rw-row rw-row-${kind}` }, h('div', { class: 'rw-row-ico' }, icon(iconName)), h('div', { class: 'rw-row-label', text: label }), value, source);
        return { el, value, source };
      };
      this.rowReg = row('registered', 'Domain registered', 'record');
      this.rowFirst = row('first', 'First seen online', 'camera');
      if (this.birth.registered === null) this.rowReg.el.hidden = true;
      this.cardAge = h('p', { class: 'rw-card-age' });
      this.cardMsg = h('div', { class: 'rw-card-msg', hidden: true });
      this.cardActions = h('div', { class: 'rw-card-actions', hidden: true });
      this.cardClose = h('button', { class: 'rw-card-close', type: 'button', 'aria-label': 'Close birth record', hidden: true, onclick: () => this.hideCard() }, icon('close'));
      const name = this.site.display;
      this.card = h(
        'section',
        { class: 'rw-card', 'data-place': 'pair', 'aria-label': 'Website birth record' },
        this.cardClose,
        h('div', { class: 'rw-card-kicker' }, h('span', { class: 'rw-dot' }), 'Website birth record'),
        h('div', { class: 'rw-card-head' }, h('div', { class: 'rw-card-mono', 'aria-hidden': 'true', text: (name[0] || '?').toUpperCase() }), h('div', { class: 'rw-card-host', text: name })),
        this.cardAge,
        h('div', { class: 'rw-card-rows' }, this.rowReg.el, this.rowFirst.el),
        this.cardMsg,
        this.cardActions,
      );
      this.renderCard();
      return this.card;
    }

    buildSplit() {
      this.splitCanvas = h('canvas', { class: 'rw-split-now', 'aria-hidden': 'true' });
      this.splitHandle = h('button', { class: 'rw-split-handle', type: 'button', title: 'Drag to compare (← →)', 'aria-label': 'Drag to compare then and now' }, icon('grip'));
      this.splitDivider = h('div', { class: 'rw-split-div' }, this.splitHandle);
      this.splitThen = h('div', { class: 'rw-split-tag rw-then' });
      this.splitNow = h('div', { class: 'rw-split-tag rw-now', text: `NOW · ${this.nowYear}` });
      this.splitShield = h('div', { class: 'rw-split-shield', hidden: true });
      this.split = h('div', { class: 'rw-split', hidden: true }, this.splitCanvas, this.splitThen, this.splitNow, this.splitDivider, this.splitShield);
      this.stage.append(this.split);

      const move = (e) => {
        const r = this.stage.getBoundingClientRect();
        this.setSplitPos(((e.clientX - r.left) / Math.max(1, r.width)) * 100);
      };
      const down = (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        this.splitDivider.setPointerCapture(e.pointerId);
        this.splitShield.hidden = false; // keeps the iframe from swallowing the drag
        this.splitDragging = true;
        this.splitHandle.focus({ preventScroll: true });
      };
      const up = (e) => {
        if (!this.splitDragging) return;
        this.splitDragging = false;
        this.splitShield.hidden = true;
        try {
          this.splitDivider.releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
      };
      this.splitDivider.addEventListener('pointerdown', down);
      this.splitDivider.addEventListener('pointermove', (e) => this.splitDragging && move(e));
      this.splitDivider.addEventListener('pointerup', up);
      this.splitDivider.addEventListener('pointercancel', up);
    }

    mount() {
      document.documentElement.append(this.dialog);
      try {
        this.dialog.showModal();
      } catch {
        try {
          this.dialog.show();
        } catch {
          this.dialog.setAttribute('open', '');
        }
      }
      this.root.focus({ preventScroll: true });

      this.on(window, 'keydown', this.onKeyDown, true);
      this.on(window, 'keyup', this.onKeyOther, true);
      this.on(window, 'keypress', this.onKeyOther, true);
      this.on(window, 'resize', this.onResize);
      this.on(window, 'pagehide', () => this.destroy());
      this.on(this.dialog, 'cancel', (e) => {
        e.preventDefault();
        this.exit();
      });
      this.on(this.dialog, 'close', () => this.destroy());
      // Keep our events away from the page's own listeners.
      const stop = (e) => e.stopPropagation();
      for (const type of ['click', 'dblclick', 'auxclick', 'mousedown', 'mouseup', 'mousemove', 'pointerdown', 'pointerup', 'pointermove', 'touchstart', 'touchmove', 'touchend', 'wheel', 'contextmenu', 'focusin', 'focusout', 'input', 'change', 'copy', 'cut', 'paste', 'dragstart']) {
        this.on(this.dialog, type, stop, { passive: type === 'wheel' || type.startsWith('touch') });
      }
      this.fxRO = new ResizeObserver(() => {
        if (this.fx.running) this.syncFx();
      });
      this.fxRO.observe(this.fxWrap);
    }

    on(target, type, fn, opts) {
      target.addEventListener(type, fn, opts);
      this.listeners.push([target, type, fn, opts]);
    }

    later(ms, fn) {
      const id = setTimeout(() => {
        this.timers.delete(id);
        if (!this.destroyed) fn();
      }, ms);
      this.timers.add(id);
      return id;
    }

    cancel(id) {
      if (id) {
        clearTimeout(id);
        this.timers.delete(id);
      }
    }

    // ----- glitch layer ----------------------------------------------------

    /** geo: 'full' (whole viewport, under the bar) | 'stage' (archive area) | 'top' (everything) */
    setFx(geo, visible = true, fadeMs = 0) {
      if (geo) this.fxWrap.dataset.geo = geo;
      if (fadeMs) this.fxWrap.style.setProperty('--rw-fx-fade', `${fadeMs}ms`);
      this.fxWrap.classList.toggle('rw-fx-off', !visible);
      if (visible) this.syncFx();
    }

    syncFx() {
      const r = this.fxWrap.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) this.fx.resize(r.width, r.height);
    }

    onFxFrame(I, sx, sy) {
      if (!this.counterVisible) return;
      this.counter.style.setProperty('--rw-glitch', I.toFixed(3));
      this.odo.el.style.translate = `${(sx * 0.6).toFixed(1)}px ${(sy * 0.6).toFixed(1)}px`;
    }

    /** Crop of a full-viewport capture that matches the archive stage. */
    stageCrop(bitmap) {
      const r = this.stage.getBoundingClientRect();
      const sx = bitmap.width / innerWidth;
      const sy = bitmap.height / innerHeight;
      return { x: r.left * sx, y: r.top * sy, w: r.width * sx, h: r.height * sy };
    }

    counterShow(year, caption) {
      if (!this.counterVisible) {
        if (year != null) this.odo.set(year);
        // During the intro the counter sits under the birth card; otherwise centred.
        this.counter.dataset.place = this.state === 'intro' && !this.closing ? 'pair' : 'center';
      }
      if (caption) this.counterCaption.textContent = caption;
      this.counter.classList.add('rw-in');
      this.counterVisible = true;
    }

    counterHide() {
      this.counter.classList.remove('rw-in');
      this.counterVisible = false;
    }

    rollDuration(from, to, compact) {
      if (this.reduced) return 300;
      const d = Math.abs(to - from);
      return compact ? clamp(300 + d * 55, 360, 1300) : clamp(700 + d * 70, 800, 2400);
    }

    // ----- intro -----------------------------------------------------------

    startIntro() {
      const now = performance.now();
      const fx = this.fx;
      this.introStart = now;
      this.setFx('full', true);
      fx.opaque = true;
      fx.setSource(this.shot);
      fx.intensity.set(0, 0, now);
      fx.ghost.set(1, 0, now);
      fx.noise.set(this.shot ? 0 : 0.35, 0, now);
      fx.render(now); // first frame is exactly the page as it was: no visible "pop"
      fx.intensity.set(1, this.reduced ? 500 : 340, now);
      fx.noise.set(0.08, 1200, now);
      fx.start();
      // The data can beat these steps (cache hit, or a site with no past at
      // all): each one only runs while the intro is still on.
      const stillIntro = () => this.state === 'intro' && !this.closing;
      this.later(460, () => {
        if (!stillIntro()) return;
        const t = performance.now();
        fx.intensity.set(0.6, 900, t);
        fx.ghost.set(this.shot ? 0.28 : 0, 2200, t);
        fx.noise.set(0.15, 2200, t);
      });
      this.later(360, () => stillIntro() && this.bar.classList.add('rw-in'));
      this.later(620, () => stillIntro() && !this.counterVisible && this.counterShow(this.nowYear, 'Rewinding'));
      this.statusClock('data');
    }

    // ----- data ------------------------------------------------------------

    timelineKey(mode = this.settings.mode) {
      return mode === 'page' && !this.site.isHome ? this.site.pageKey : this.site.homeKey;
    }

    async loadData() {
      const token = ++this.dataToken;
      const { site } = this;
      const stale = () => token !== this.dataToken || this.closing;
      this.later(650, () => !stale() && this.showCard());

      send('rewind:getBirth', { key: site.homeKey }).then(
        (r) => {
          if (stale()) return;
          this.birth.first = r?.first || null;
          this.birthError = null;
          this.afterBirthData();
        },
        (err) => {
          if (stale()) return;
          this.birth.first = null;
          this.birthError = err;
          this.afterBirthData();
        },
      );
      if (site.domain) {
        send('rewind:getRegistration', { domain: site.domain }).then(
          (r) => {
            if (stale()) return;
            this.birth.registered = r?.registered || null;
            this.afterBirthData();
          },
          () => {
            if (stale()) return;
            this.birth.registered = null;
            this.afterBirthData();
          },
        );
      }

      try {
        let key = this.timelineKey();
        let tl = await send('rewind:getTimeline', { key });
        if (stale()) return;
        if (this.settings.mode === 'page' && key !== site.homeKey && !Object.keys(tl?.years || {}).length) {
          // This exact page was never archived: fall back to the homepage.
          this.toast('This exact page has no recorded past, so here is the homepage instead');
          this.settings.mode = 'home';
          this.updateModeButtons();
          key = site.homeKey;
          tl = await send('rewind:getTimeline', { key });
          if (stale()) return;
        }
        this.applyTimeline(tl, key);
      } catch (err) {
        if (stale()) return;
        this.showError(err);
      }
    }

    afterBirthData() {
      this.renderCard();
      this.updateRange();
      if (this.timeline && !this.timeline.years.size) this.checkEmpty();
      this.maybeTravel();
    }

    applyTimeline(tl, key) {
      const years = new Map();
      for (const [y, snap] of Object.entries(tl?.years || {})) years.set(Number(y), snap);
      this.timeline = { years, source: tl?.source || 'cdx', complete: tl?.complete !== false, key };
      this.tl.setAvailable(years.keys());
      this.updateRange();
      this.renderCard();
      if (!years.size) this.checkEmpty();
      else this.maybeTravel();
    }

    /** No 200 snapshots: use the first capture if there is one, else show the empty state. */
    checkEmpty() {
      if (this.state !== 'intro' || this.pending || !this.timeline || this.timeline.years.size) return;
      if (this.birth.first === undefined) return; // still waiting
      if (this.birth.first) {
        const y = RS.tsYear(this.birth.first.ts);
        this.timeline.years.set(y, this.birth.first);
        this.tl.setAvailable(this.timeline.years.keys());
        this.renderCard();
        this.maybeTravel();
      } else {
        this.showEmpty();
      }
    }

    bornDate() {
      const dates = [];
      if (this.birth.first) dates.push(RS.tsToDate(this.birth.first.ts));
      if (this.birth.registered) {
        const d = new Date(this.birth.registered.date);
        if (!Number.isNaN(d.getTime())) dates.push(d);
      }
      return dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : null;
    }

    updateRange() {
      const born = this.bornDate();
      const candidates = [];
      if (born) candidates.push(born.getUTCFullYear());
      if (this.timeline?.years.size) candidates.push(Math.min(...this.timeline.years.keys()));
      if (!candidates.length) return;
      const start = clamp(Math.min(...candidates), 1985, this.nowYear);
      this.tl.setRange(start, this.nowYear, born ? clamp(born.getUTCFullYear(), 1985, this.nowYear) : null);
    }

    availableYears() {
      if (!this.timeline) return [];
      return [...this.timeline.years.keys()].filter((y) => !this.badYears.has(y)).sort((a, b) => a - b);
    }

    /** Closest year with a working snapshot; a tie goes the way we were travelling (dir < 0: earlier). */
    nearestWorkingYear(year, dir = 1) {
      let best = null;
      for (const y of this.availableYears()) {
        const d = Math.abs(y - year);
        const bd = best == null ? Infinity : Math.abs(best - year);
        if (d < bd || (d === bd && (dir < 0 ? y < best : y > best))) best = y;
      }
      return best;
    }

    pickStartYear() {
      const ys = this.availableYears();
      if (!ys.length) return null;
      if (this.settings.startAt === 'decade') return this.nearestWorkingYear(this.nowYear - 10);
      if (this.settings.startAt === 'random') {
        const pool = ys.length > 1 ? ys.filter((y) => y !== this.nowYear) : ys;
        return pool[Math.floor(Math.random() * pool.length)];
      }
      return ys[0];
    }

    /** Decide where the intro goes as soon as we know enough. */
    maybeTravel() {
      if (this.state !== 'intro' || this.pending || this.closing) return;
      if (this.timeline?.years.size) {
        const year = this.pickStartYear();
        if (year != null) this.travel(year, null, 'intro');
        return;
      }
      // The year-by-year list is slow (big sites): after 3 s head for the first capture anyway.
      if (!this.timeline && this.birth.first && this.settings.startAt === 'oldest') {
        const wait = this.introStart + 3000 - performance.now();
        if (wait <= 0) this.travel(RS.tsYear(this.birth.first.ts), this.birth.first, 'intro');
        else if (!this.travelWait) {
          // Timers can fire a fraction of a millisecond "early" by performance.now():
          // add a frame of slack, and always clear the handle so a re-check can re-arm it.
          this.travelWait = this.later(wait + 16, () => {
            this.travelWait = 0;
            this.maybeTravel();
          });
        }
      }
    }

    // ----- travelling --------------------------------------------------------

    /** Load a year's snapshot into a fresh iframe (the old one stays visible until it's ready). */
    travel(year, snap, reason) {
      snap = snap || this.timeline?.years.get(year);
      if (!snap || this.closing) return;
      this.cancel(this.commitTimer);
      const token = ++this.navToken;
      const fromYear = this.counterVisible ? Math.round(this.odo.value) : this.view?.year ?? this.nowYear;
      this.selectedYear = year;
      this.tl.setSelected(year);
      this.setBarYear(year, true);
      const dir = year < (this.view?.year ?? year) ? -1 : 1;
      this.lastDir = dir;
      const p = { token, year, dir, snap, url: RS.frameUrl(snap.ts, snap.original), started: performance.now(), reason, frame: null, failed: false };
      this.pending = p;
      this.statusClock('travel', year);

      if (this.state === 'intro') {
        this.counterShow(this.nowYear, 'Rewinding');
        const delay = Math.max(0, this.introStart + 760 - performance.now());
        const dur = this.rollDuration(fromYear, year, false);
        p.rollEndsAt = performance.now() + delay + dur;
        this.later(delay, () => {
          if (this.pending === p) this.odo.animate(year, dur).then(() => this.pending === p && (this.counterCaption.textContent = 'Arriving'));
        });
      } else {
        this.beginJump(fromYear, p);
      }
      if (!this.adoptPreload(p)) this.createFrame(p);
    }

    /**
     * Use the snapshot already loading (or loaded) out of sight for this year,
     * if there is one (see scheduleNeighbours). Returns false if there is none.
     */
    adoptPreload(p) {
      const rec = this.frames.find((f) => f.preload && f.url === p.url);
      if (!rec) return false;
      if (rec.netError) {
        this.removeFrame(rec); // try again with a fresh frame
        return false;
      }
      rec.preload = false;
      rec.el.removeAttribute('inert');
      p.frame = rec;
      if (rec.status >= 400) {
        this.later(0, () => this.pending === p && this.onFrameStatus(rec, p, rec.status));
      } else {
        this.later(0, () => this.tryReveal(p.token));
        if (rec.domAt) this.later(Math.max(0, rec.domAt + 1550 - performance.now()), () => this.tryReveal(p.token));
      }
      return true;
    }

    /**
     * Load a snapshot into a new iframe underneath the one on screen. A
     * preload frame (the next year, fetched while you look at this one) is
     * inert until travel() adopts it.
     */
    createFrame(p, { preload = false } = {}) {
      for (const f of this.frames.filter((fr) => !fr.visible)) this.removeFrame(f);
      const name = `${FRAME_NAME}${++this.frameSeq}`;
      const el = h('iframe', {
        class: 'rw-frame',
        name,
        src: p.url,
        title: `${this.site.display} in ${p.year} — Internet Archive Wayback Machine`,
        referrerpolicy: 'no-referrer',
        loading: 'eager',
        credentialless: true,
        sandbox: FRAME_SANDBOX,
        inert: preload,
      });
      let href = p.url;
      try {
        href = new URL(p.url).href; // what webNavigation will report for its first navigation
      } catch {
        /* keep as is */
      }
      // loaded/domAt/paintAt/status/netError: how far its first page has got (see onFrameEvent)
      const rec = { el, name, href, url: p.url, frameId: null, visible: false, preload, year: p.year, userNav: false, view: null };
      rec.loaded = false;
      rec.domAt = rec.paintAt = 0;
      rec.status = 0;
      rec.netError = '';
      this.frames.push(rec);
      if (!preload) p.frame = rec;
      el.addEventListener('load', () => this.onFrameLoad(rec));
      this.stage.insertBefore(el, this.stage.firstChild); // underneath the frame on screen
      return rec;
    }

    /** The name we gave the iframe with this frame id ('' if it is not one of ours). */
    frameNameFor(frameId) {
      if (this.closing || this.destroyed) return '';
      return this.frames.find((f) => f.frameId != null && f.frameId === frameId)?.name || '';
    }

    removeFrame(rec) {
      if (!rec) return;
      if (rec.frameId != null) this.deadFrames.add(rec.frameId);
      rec.el.remove();
      this.frames = this.frames.filter((f) => f !== rec);
    }

    /**
     * Map a frame id (from webNavigation or archive-frame.js) to one of our
     * iframes. A new iframe is recognised by its name (archive-frame.js says
     * it) or by its very first navigation, whose URL is exactly the src we set.
     */
    recFor(msg) {
      const id = msg.frameId;
      if (id == null || this.deadFrames.has(id)) return null;
      const known = this.frames.find((f) => f.frameId === id);
      if (known) return known;
      let fresh = null;
      if (msg.name) fresh = this.frames.find((f) => f.frameId == null && f.name === msg.name);
      else if (msg.kind === 'before') fresh = this.frames.find((f) => f.frameId == null && f.href === msg.url);
      if (fresh) fresh.frameId = id;
      return fresh;
    }

    onFrameEvent(msg) {
      if (this.closing || this.destroyed) return;
      if (msg.kind === 'key') {
        this.onRemoteKey(msg.key);
        return;
      }
      if (msg.kind === 'paint') {
        // May come from a frame nested in ours (a frameset), so it goes by name, not frame id.
        const painted = this.frames.find((f) => f.name === msg.name);
        if (!painted || painted.paintAt) return;
        painted.paintAt = performance.now();
        const pp = this.pending;
        if (pp && pp.frame === painted) this.later(130, () => this.tryReveal(pp.token));
        return;
      }
      const rec = this.recFor(msg);
      if (!rec) return;
      const p = this.pending && this.pending.frame === rec ? this.pending : null;
      switch (msg.kind) {
        case 'before':
          if (!p && rec.visible) {
            rec.userNav = true;
            this.setLoadingLabel(true);
          }
          break;
        case 'committed':
        case 'history': {
          const wb = RS.parseWaybackUrl(msg.url);
          if (!wb || !/^\d{4,14}$/.test(wb.timestamp)) break;
          rec.view = { ts: wb.timestamp, original: wb.original, year: RS.tsYear(wb.timestamp) };
          if (rec.visible) this.setView(rec.view);
          break;
        }
        case 'dom':
          if (!rec.domAt) rec.domAt = performance.now();
          if (p) this.later(1550, () => this.tryReveal(p.token));
          break;
        case 'completed':
          if (rec.visible) this.setLoadingLabel(false);
          break;
        case 'error':
          if (/ERR_ABORTED/.test(msg.error)) break; // superseded by another navigation
          if (!rec.visible) rec.netError = msg.error || 'network error';
          if (p) this.failPending(p, 'network', msg.error);
          else if (rec.visible) {
            this.setLoadingLabel(false);
            this.toast("That page couldn't be loaded from the archive");
          }
          break;
        case 'hello': // archive-frame.js started in a new document: it reports the HTTP status
          if (!rec.visible) rec.status = Number(msg.status) || 0;
          this.onFrameStatus(rec, p, Number(msg.status) || 0);
          break;
        default:
          break;
      }
    }

    /** 404/5xx from the archive: skip the year (while loading it) or just say so (later clicks). */
    onFrameStatus(rec, p, status) {
      if (status < 400) return;
      const why = status === 404 ? 'not archived' : `HTTP ${status}`;
      if (p) this.failPending(p, 'http', why);
      else if (rec.visible && !rec.userNav && performance.now() - (rec.revealedAt || 0) < 4000) this.failYear(rec.year, why);
      else if (rec.visible) this.toast(status === 404 ? 'The Wayback Machine has no copy of that page' : `The archive answered ${why}`);
    }

    onFrameLoad(rec) {
      rec.loaded = true;
      const p = this.pending;
      if (p && p.frame === rec) {
        // Give a late 404/5xx or error report a moment to arrive before revealing.
        this.later(250, () => this.tryReveal(p.token));
      } else if (rec.visible) {
        this.setLoadingLabel(false);
      }
    }

    tryReveal(token) {
      const p = this.pending;
      if (!p || p.token !== token || p.failed || this.closing) return;
      const now = performance.now();
      const rec = p.frame;
      if (!rec) return;
      // Ready once it has painted something (or finished loading). An old page's
      // last banner ad can hold up "load" for many seconds; DOMContentLoaded is the
      // fallback when paint timing has nothing to say (a frameset, say).
      const ready = rec.loaded || (rec.paintAt && now - rec.paintAt >= 120) || (rec.domAt && now - rec.domAt >= 1500);
      if (!ready) return;
      let wait = 0;
      if (p.rollEndsAt) wait = Math.max(wait, p.rollEndsAt + 150 - now);
      // Leave the birth card on screen long enough to be read.
      if (this.state === 'intro') wait = Math.max(wait, (this.cardShownAt || this.introStart + 650) + (this.reduced ? 1200 : 2300) - now);
      if (wait > 16) {
        this.later(wait, () => this.tryReveal(token));
        return;
      }
      this.reveal(p);
    }

    reveal(p) {
      this.pending = null;
      this.netFailures = 0;
      this.statusClock(null);
      const rec = p.frame;
      for (const f of [...this.frames]) if (f !== rec) this.removeFrame(f);
      rec.visible = true;
      rec.revealedAt = performance.now();
      this.setView(rec.view || { ts: p.snap.ts, original: p.snap.original, year: p.year });
      if (this.state === 'intro') this.finishIntro();
      else this.finishJump();
      this.state = 'view';
      this.updateButtons();
      this.scheduleNeighbours();
    }

    finishIntro() {
      const fx = this.fx;
      fx.spike(1, 170);
      this.later(140, () => {
        this.setFx(null, false, this.reduced ? 300 : 750);
        this.counterHide();
        this.hideCard();
        this.root.classList.add('rw-viewing');
        this.later(800, () => {
          if (this.state === 'view' && !this.jumpFx && !this.closing) fx.stop();
        });
      });
    }

    /**
     * Year-to-year transition: glitch a capture of the current view (over the
     * archive area only) while the counter rolls to the new year. If a jump is
     * already on screen, the counter is simply sent to the new target.
     */
    async beginJump(fromYear, p) {
      if (this.jumpFx) {
        const from = this.counterVisible ? this.odo.value : fromYear;
        const dur = this.rollDuration(from, p.year, true);
        if (this.jumpFx.ready) {
          p.rollEndsAt = performance.now() + dur;
          this.counterCaption.textContent = p.year > from ? 'Fast-forward' : 'Rewinding';
          this.odo.animate(p.year, dur);
          this.later(dur + 160, () => this.tryReveal(p.token));
        } else {
          p.rollEndsAt = performance.now() + 2000; // set properly once the transition is up
        }
        return;
      }
      const jf = { ready: false };
      this.jumpFx = jf;
      p.rollEndsAt = performance.now() + 2000;
      this.root.classList.add('rw-jumping');
      let bmp = null;
      if (!this.reduced) {
        try {
          const r = await withTimeout(send('rewind:capture'), 500);
          if (r?.dataUrl) bmp = await decodeDataUrl(r.dataUrl);
        } catch {
          /* static-only transition */
        }
      }
      const target = this.pending; // may be newer than p by now
      if (this.jumpFx !== jf || this.closing || !target) {
        bmp?.close?.();
        if (this.jumpFx === jf) {
          this.jumpFx = null;
          this.root.classList.remove('rw-jumping');
        }
        return;
      }
      try {
        this.startJumpFx(jf, bmp, fromYear, target);
      } catch (err) {
        // The snapshot still loads; it just arrives without the transition.
        console.warn('[Rewind] jump transition failed:', err);
        bmp?.close?.();
        if (this.jumpFx === jf) this.jumpFx = null;
        this.root.classList.remove('rw-jumping');
        this.setFx(null, false);
        target.rollEndsAt = performance.now();
      }
    }

    startJumpFx(jf, bmp, fromYear, target) {
      const fx = this.fx;
      const now = performance.now();
      // Hand the engine its new picture before the old one is released.
      fx.setSource(bmp, bmp ? this.stageCrop(bmp) : null);
      this.jumpBitmap?.close?.();
      this.jumpBitmap = bmp;
      this.setFx('stage', true, 160);
      fx.opaque = !!bmp;
      fx.intensity.set(0, 0, now);
      fx.ghost.set(1, 0, now);
      fx.noise.set(bmp ? 0.04 : 0.32, 0, now);
      fx.render(now);
      fx.intensity.set(0.95, 220, now);
      fx.start();
      this.later(260, () => {
        if (this.jumpFx !== jf) return;
        const t = performance.now();
        fx.intensity.set(0.55, 700, t);
        fx.ghost.set(0.5, 1400, t);
        fx.noise.set(bmp ? 0.12 : 0.38, 900, t);
      });
      const dur = this.rollDuration(fromYear, target.year, true);
      this.counterShow(fromYear, target.year > fromYear ? 'Fast-forward' : 'Rewinding');
      target.rollEndsAt = performance.now() + dur;
      this.odo.animate(target.year, dur);
      this.later(dur + 160, () => this.tryReveal(target.token));
      jf.ready = true;
    }

    finishJump() {
      const jf = this.jumpFx;
      this.jumpFx = null; // from here on, a new jump starts its own transition
      if (!jf) return;
      const fx = this.fx;
      fx.spike(0.9, 120);
      this.later(110, () => {
        if (this.jumpFx || this.closing) return; // a newer jump owns the glitch layer now
        this.setFx(null, false, 420);
        this.counterHide();
        this.later(460, () => {
          if (this.jumpFx || this.closing) return;
          this.root.classList.remove('rw-jumping');
          fx.stop();
          if (this.jumpBitmap && fx.source === this.jumpBitmap) fx.setSource(null); // never keep a closed picture
          this.jumpBitmap?.close?.();
          this.jumpBitmap = null;
        });
      });
    }

    /** A year's snapshot failed (404/5xx/network): mark it and go to the nearest working year. */
    failPending(p, kind, detail) {
      if (!p || p.failed || p !== this.pending) return;
      p.failed = true;
      this.removeFrame(p.frame);
      if (kind === 'network') {
        this.netFailures += 1;
        if (this.netFailures >= 2) {
          // Probably the archive refusing to load here at all, not a bad year.
          this.pending = null;
          this.showLoadError(`The Wayback Machine didn't load (${detail || 'network error'}).`);
          return;
        }
      }
      this.pending = null;
      this.failYear(p.year, kind === 'http' ? detail : 'unreachable', p.dir);
    }

    failYear(year, why, dir = 1) {
      this.badYears.add(year);
      this.tl.markBad(year);
      const next = this.nearestWorkingYear(year, dir);
      if (next == null) {
        this.showLoadError('None of the snapshots could be loaded right now.');
        return;
      }
      this.toast(`${year} snapshot unavailable (${why}), jumped to ${next}`);
      this.travel(next, null, 'fallback');
    }

    retry() {
      this.retryBtn.hidden = true;
      if (this.state === 'error' || this.state === 'empty') {
        this.badYears.clear();
        this.tl.clearBad();
        this.netFailures = 0;
        this.state = 'intro';
        this.card.classList.remove('rw-card-error', 'rw-card-empty');
        this.cardMsg.hidden = true;
        this.cardActions.hidden = true;
        this.cardClose.hidden = true;
        this.placeCard('pair');
        this.bar.classList.add('rw-in');
        const fx = this.fx;
        const t = performance.now();
        this.setFx(this.root.classList.contains('rw-viewing') ? 'stage' : 'full', true, 200);
        fx.intensity.set(0.6, 400, t);
        fx.start();
        this.counterShow(this.view?.year ?? this.nowYear, 'Rewinding');
        this.introStart = performance.now();
        if (this.timeline?.years.size) this.maybeTravel();
        else this.loadData();
        return;
      }
      const p = this.pending;
      if (p) {
        this.removeFrame(p.frame);
        this.pending = null;
        this.travel(p.year, p.snap, 'retry');
      } else if (!this.timeline) {
        this.statusClock('data');
        this.loadData();
      }
    }

    // ----- view state ------------------------------------------------------

    setView(view) {
      this.view = view;
      this.selectedYear = view.year;
      this.tl.setSelected(view.year);
      this.setBarYear(view.year, false);
      this.updateWhere();
      this.updateButtons();
      this.updateSplitTags();
    }

    setBarYear(year, pending) {
      this.yearEl.textContent = String(year);
      this.yearEl.classList.toggle('rw-pending', !!pending);
      this.yearEl.classList.remove('rw-flash');
      void this.yearEl.offsetWidth; // restart the flash animation
      this.yearEl.classList.add('rw-flash');
    }

    updateWhere() {
      const v = this.view;
      if (!v) {
        this.whereEl.replaceChildren(h('span', { class: 'rw-where-text rw-where-dim', text: `Locating ${this.site.display} in the archive…` }));
        return;
      }
      // When space is short the address gives way; the snapshot date always stays readable.
      this.whereEl.replaceChildren(
        h('span', { class: 'rw-where-text' }, h('span', { class: 'rw-where-dim', text: 'You’re on ' }), h('strong', { text: RS.prettyUrl(v.original, 46), title: v.original })),
        h('span', { class: 'rw-where-dim rw-where-sep', text: ' · ' }),
        h('span', { class: 'rw-where-date', text: RS.formatTs(v.ts) }),
      );
    }

    setLoadingLabel(on) {
      this.whereEl.classList.toggle('rw-loading', !!on);
    }

    updateButtons() {
      const hasView = !!this.view;
      this.openBtn.disabled = !hasView;
      this.copyBtn.disabled = !hasView;
      this.splitBtn.disabled = !hasView || !this.shot;
      if (!this.shot) this.splitBtn.title = 'The live screenshot is not available on this page';
      const ys = this.availableYears();
      const cur = this.selectedYear;
      this.prevBtn.disabled = !ys.length || cur == null || !ys.some((y) => y < cur);
      this.nextBtn.disabled = !ys.length || cur == null || !ys.some((y) => y > cur);
    }

    updateModeButtons() {
      const page = this.settings.mode === 'page';
      this.modeHome.setAttribute('aria-pressed', String(!page));
      this.modePage.setAttribute('aria-pressed', String(page));
      this.modePage.disabled = this.site.isHome;
      this.modePage.title = this.site.isHome ? 'You are on the homepage' : 'Time-travel this exact URL';
      this.modeHome.title = 'Time-travel the site’s homepage';
    }

    /** "Traveling to 2007…" after 4 s, "The archive is slow…" + Retry after 20 s. */
    statusClock(phase, year) {
      for (const id of this.statusTimers || []) this.cancel(id);
      this.statusTimers = [];
      const wasShowing = !!this.statusText.textContent;
      if (!phase) {
        this.setStatus('', false);
        return;
      }
      const label = () => (year != null ? `Traveling to ${year}` : 'Traveling back in time');
      if (wasShowing) this.setStatus(label(), false);
      this.statusTimers.push(this.later(SLOW_HINT_MS, () => this.setStatus(label(), false)));
      this.statusTimers.push(this.later(VERY_SLOW_MS, () => this.setStatus('The archive is slow, still traveling…', true)));
    }

    setStatus(text, showRetry) {
      this.statusText.textContent = text;
      this.statusEl.classList.toggle('rw-on', !!text);
      this.statusEl.classList.toggle('rw-dots', !!text && !showRetry);
      this.retryBtn.hidden = !showRetry;
    }

    // ----- user actions ----------------------------------------------------

    /** Timeline/keyboard selection. Drag & keys are debounced; clicks load at once. */
    async selectYear(year, how, { exact = false } = {}) {
      if (this.closing || !this.timeline) return;
      if (exact && !this.timeline.years.has(year) && !this.timeline.complete) {
        // Incomplete (fallback) data: ask the archive about this specific year.
        const r = await send('rewind:resolveYear', { key: this.timeline.key, year }).catch(() => null);
        if (r?.snap) {
          this.timeline.years.set(year, r.snap);
          this.tl.setAvailable(this.timeline.years.keys());
        }
      }
      const target = this.timeline.years.has(year) && !this.badYears.has(year) ? year : this.nearestWorkingYear(year);
      if (target == null) return;
      this.selectedYear = target;
      this.tl.setSelected(target);
      this.setBarYear(target, true);
      this.updateButtons();
      this.cancel(this.commitTimer);
      if (how === 'click' || how === 'release') this.commitYear(target);
      else this.commitTimer = this.later(how === 'key' ? KEY_DEBOUNCE_MS : SCRUB_DEBOUNCE_MS, () => this.commitYear(target));
    }

    commitYear(year) {
      this.commitTimer = null;
      if (this.pending?.year === year) return;
      if (!this.pending && this.view?.year === year && this.state === 'view') {
        this.setBarYear(year, false);
        return;
      }
      this.travel(year, null, 'jump');
    }

    step(dir) {
      if (this.closing || this.state === 'empty' || this.state === 'error') return;
      const ys = this.availableYears();
      const cur = this.selectedYear ?? this.view?.year;
      if (!ys.length || cur == null) return;
      const next = dir < 0 ? [...ys].reverse().find((y) => y < cur) : ys.find((y) => y > cur);
      if (next == null) {
        this.tl.el.classList.remove('rw-bump');
        void this.tl.el.offsetWidth;
        this.tl.el.classList.add('rw-bump');
        return;
      }
      this.selectYear(next, 'key');
    }

    async setMode(mode) {
      if (mode === this.settings.mode || this.closing) return;
      if (mode === 'page' && this.site.isHome) return;
      const previous = this.settings.mode;
      this.settings.mode = mode;
      this.updateModeButtons();
      RS.saveSettings({ mode }).catch(() => {});
      const key = this.timelineKey(mode);
      this.tl.setLoading(true);
      let tl;
      try {
        tl = await send('rewind:getTimeline', { key });
      } catch {
        tl = null;
      }
      if (this.closing || this.settings.mode !== mode) return;
      this.tl.setLoading(false);
      if (!tl || !Object.keys(tl.years || {}).length) {
        this.toast(mode === 'page' ? 'This exact page has no recorded past' : 'The homepage history could not be loaded');
        this.settings.mode = previous;
        this.updateModeButtons();
        RS.saveSettings({ mode: previous }).catch(() => {});
        this.tl.setAvailable(this.timeline ? this.timeline.years.keys() : []);
        return;
      }
      this.badYears.clear();
      this.tl.clearBad();
      this.applyTimeline(tl, key);
      const target = this.nearestWorkingYear(this.view?.year ?? this.selectedYear ?? this.nowYear);
      if (target != null && this.state !== 'intro') this.travel(target, null, 'mode');
    }

    openSnapshot() {
      const v = this.view;
      if (!v) return;
      send('rewind:openTab', { url: RS.publicUrl(v.ts, v.original) }).catch(() => {
        window.open(RS.publicUrl(v.ts, v.original), '_blank', 'noopener');
      });
    }

    async copyLink() {
      const v = this.view;
      if (!v) return;
      const url = RS.publicUrl(v.ts, v.original);
      let ok = false;
      try {
        await navigator.clipboard.writeText(url);
        ok = true;
      } catch {
        const ta = h('textarea', { class: 'rw-sr', readonly: true });
        ta.value = url;
        this.root.append(ta);
        ta.focus();
        ta.select();
        try {
          ok = document.execCommand('copy');
        } catch {
          ok = false;
        }
        ta.remove();
        this.copyBtn.focus({ preventScroll: true });
      }
      this.toast(ok ? 'Snapshot link copied' : url);
    }

    // ----- Then vs Now -----------------------------------------------------

    toggleSplit(force) {
      const on = force ?? !this.splitOn;
      if (on && (!this.shot || !this.view)) return;
      this.splitOn = on;
      this.splitBtn.setAttribute('aria-pressed', String(on));
      this.split.hidden = !on;
      if (on) {
        this.drawSplit();
        this.setSplitPos(this.splitPct);
        this.updateSplitTags();
        this.splitHandle.focus({ preventScroll: true });
      }
    }

    drawSplit() {
      if (!this.shot) return;
      const r = this.stage.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const c = this.splitCanvas;
      c.width = Math.max(1, Math.round(r.width * dpr));
      c.height = Math.max(1, Math.round(r.height * dpr));
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#05060a';
      ctx.fillRect(0, 0, c.width, c.height);
      // The live page's top-left corner lines up with the archived page's.
      const sx = this.shot.width / this.captureViewport.w;
      const sy = this.shot.height / this.captureViewport.h;
      const w = Math.min(r.width, this.captureViewport.w);
      const hgt = Math.min(r.height, this.captureViewport.h);
      ctx.drawImage(this.shot, 0, 0, w * sx, hgt * sy, 0, 0, w * dpr, hgt * dpr);
    }

    setSplitPos(pct) {
      this.splitPct = clamp(pct, 0, 100);
      this.splitCanvas.style.clipPath = `inset(0 0 0 ${this.splitPct}%)`;
      this.splitDivider.style.left = `${this.splitPct}%`;
      this.splitThen.classList.toggle('rw-hide', this.splitPct < 14);
      this.splitNow.classList.toggle('rw-hide', this.splitPct > 86);
      this.splitHandle.setAttribute('aria-valuenow', String(Math.round(this.splitPct)));
    }

    updateSplitTags() {
      if (this.view) this.splitThen.textContent = `THEN · ${RS.formatTs(this.view.ts)}`;
    }

    // ----- birth card ------------------------------------------------------

    renderCard() {
      const { first, registered } = this.birth;
      const fill = (row, value, source) => {
        row.value.textContent = value;
        row.source.textContent = source;
        row.value.classList.toggle('rw-skel', value === '');
        row.source.classList.toggle('rw-skel', source === '');
      };
      // Registration date (RDAP). Hidden silently when unavailable.
      if (registered === null) this.rowReg.el.hidden = true;
      else if (registered === undefined) fill(this.rowReg, '', '');
      else {
        this.rowReg.el.hidden = false;
        fill(this.rowReg, RS.formatDate(registered.date), `RDAP registry record${registered.server ? ` · ${registered.server}` : ''}`);
      }
      // First capture (Wayback CDX).
      if (first === undefined) fill(this.rowFirst, '', '');
      else if (first === null) fill(this.rowFirst, this.birthError ? 'Unknown' : 'Never', this.birthError ? 'Wayback Machine unreachable' : 'No captures in the Wayback Machine');
      else fill(this.rowFirst, RS.formatTs(first.ts), 'Wayback Machine · earliest capture');

      // "youtube.com · Born Feb 2005 · 21 years on the web · archived in 22 different years"
      const born = this.bornDate();
      const parts = [];
      if (born) parts.push(`Born ${RS.formatMonthYear(born)}`, RS.ageText(born));
      else if (first === undefined) parts.push('Reading the archive…');
      if (this.timeline) {
        const n = this.timeline.years.size;
        parts.push(n > 1 ? `archived in ${n} different years` : n === 1 ? 'archived in 1 year' : 'never archived');
      } else if (first !== undefined) parts.push('counting archived years…');
      this.cardAge.replaceChildren(h('strong', { text: this.site.display }), ...parts.flatMap((p) => [h('span', { class: 'rw-sep', text: ' · ' }), p]));
      this.bornText.textContent = parts.length ? parts.join(' · ') : 'Reading the archive…';
      if (born) this.bornPill.classList.add('rw-ready');
    }

    /** 'pair' = above the counter (intro), 'center' = alone (empty/error), 'pop' = above the birth pill. */
    cardPlace() {
      if (this.state === 'empty' || this.state === 'error') return 'center';
      return this.state === 'view' ? 'pop' : 'pair';
    }

    placeCard(place) {
      if (this.card.dataset.place === place) return;
      if (this.cardOpen) {
        this.card.dataset.place = place; // visible: glide to the new spot
        return;
      }
      // Hidden: move without animating, so it doesn't fly in from the old spot.
      this.card.classList.add('rw-instant');
      this.card.dataset.place = place;
      void this.card.offsetWidth;
      this.card.classList.remove('rw-instant');
    }

    showCard() {
      if (this.closing) return;
      this.placeCard(this.cardPlace());
      if (this.cardOpen) return;
      this.cardOpen = true;
      this.card.classList.add('rw-in');
      this.cardClose.hidden = this.state === 'intro';
      if (this.state === 'intro' && !this.cardShownAt) this.cardShownAt = performance.now();
    }

    hideCard() {
      if (!this.cardOpen) return;
      this.cardOpen = false;
      this.card.classList.remove('rw-in');
    }

    toggleCard() {
      if (this.cardOpen) this.hideCard();
      else {
        this.showCard();
        this.cardClose.hidden = false;
      }
    }

    showEmpty() {
      this.state = 'empty';
      this.statusClock(null);
      this.counterHide();
      this.calmFx();
      this.bar.classList.remove('rw-in');
      this.card.classList.add('rw-card-empty');
      this.cardMsg.hidden = false;
      this.cardMsg.replaceChildren(
        h('strong', { text: 'No time travel available, this site has no recorded past' }),
        h('span', { text: 'The Wayback Machine has never captured this site. Check back once it has been archived.' }),
      );
      this.setCardActions([this.backAction()]);
      this.showCard();
      this.cardClose.hidden = true;
    }

    showError(err) {
      this.state = 'error';
      this.statusClock(null);
      this.counterHide();
      this.calmFx();
      if (!this.view) this.bar.classList.remove('rw-in'); // nothing to scrub: the card has Retry / Back
      this.card.classList.add('rw-card-error');
      this.cardMsg.hidden = false;
      this.cardMsg.replaceChildren(
        h('strong', { text: 'Couldn’t reach the Wayback Machine' }),
        h('span', { text: `The archive didn’t answer (${String(err?.message || err || 'unknown error')}). It may be busy, so try again in a moment.` }),
      );
      this.setCardActions([h('button', { class: 'rw-btn', type: 'button', onclick: () => this.retry() }, icon('retry'), h('span', { text: 'Retry' })), this.backAction()]);
      this.showCard();
      this.cardClose.hidden = true;
    }

    showLoadError(message) {
      this.state = 'error';
      this.pending = null;
      this.jumpFx = null;
      this.root.classList.remove('rw-jumping');
      this.statusClock(null);
      this.counterHide();
      this.calmFx();
      this.card.classList.add('rw-card-error');
      this.cardMsg.hidden = false;
      this.cardMsg.replaceChildren(h('strong', { text: 'The time machine stalled' }), h('span', { text: `${message} The archive may be busy or blocking embedding on this page.` }));
      const snap = this.timeline?.years.get(this.selectedYear) || this.timeline?.years.get(this.availableYears()[0]);
      const actions = [h('button', { class: 'rw-btn', type: 'button', onclick: () => this.retry() }, icon('retry'), h('span', { text: 'Retry' }))];
      if (snap) actions.push(h('button', { class: 'rw-btn', type: 'button', onclick: () => send('rewind:openTab', { url: RS.publicUrl(snap.ts, snap.original) }).catch(() => {}) }, icon('external'), h('span', { text: 'Open in new tab' })));
      actions.push(this.backAction());
      this.setCardActions(actions);
      this.showCard();
      this.cardClose.hidden = true;
    }

    backAction() {
      return h('button', { class: 'rw-btn rw-btn-primary', type: 'button', onclick: () => this.exit() }, icon('back'), h('span', { text: `Back to ${this.nowYear}` }));
    }

    setCardActions(buttons) {
      this.cardActions.replaceChildren(...buttons);
      this.cardActions.hidden = false;
      this.later(30, () => buttons[buttons.length - 1]?.focus({ preventScroll: true }));
    }

    /** Low, steady static behind the empty/error card. */
    calmFx() {
      const t = performance.now();
      this.setFx(this.root.classList.contains('rw-viewing') ? 'stage' : 'full', true, 300);
      this.fx.intensity.set(0.1, 900, t);
      this.fx.ghost.set(0.16, 900, t);
      this.fx.noise.set(0.1, 900, t);
      this.fx.start();
    }

    // ----- toasts ----------------------------------------------------------

    toast(text) {
      const el = h('div', { class: 'rw-toast', text });
      this.toasts.append(el);
      while (this.toasts.childElementCount > 3) this.toasts.firstElementChild.remove();
      this.later(3800, () => {
        el.classList.add('rw-out');
        this.later(350, () => el.remove());
      });
    }

    // ----- keyboard & resize -----------------------------------------------

    onKeyDown = (e) => {
      if (this.destroyed) return;
      const path = e.composedPath();
      const key = e.key;
      const plain = !e.altKey && !e.ctrlKey && !e.metaKey;
      // Nothing below should reach the page's own shortcut handlers.
      e.stopPropagation();
      if (key === 'Escape') {
        e.preventDefault();
        if (this.cardOpen && this.state === 'view') this.hideCard();
        else this.exit();
        return;
      }
      if (!plain || this.closing) return;
      if (path.includes(this.splitHandle) && (key === 'ArrowLeft' || key === 'ArrowRight')) {
        e.preventDefault();
        this.setSplitPos(this.splitPct + (key === 'ArrowLeft' ? -5 : 5));
        return;
      }
      if (key === 'ArrowLeft' || key === 'ArrowRight') {
        if (isEditable(path[0])) return;
        e.preventDefault();
        this.step(key === 'ArrowLeft' ? -1 : 1);
        return;
      }
      if (path.includes(this.tl.el) && ['Home', 'End', 'PageUp', 'PageDown'].includes(key)) {
        e.preventDefault();
        const ys = this.availableYears();
        if (!ys.length) return;
        const cur = this.selectedYear ?? ys[0];
        const target = key === 'Home' ? ys[0] : key === 'End' ? ys[ys.length - 1] : this.nearestWorkingYear(cur + (key === 'PageUp' ? -5 : 5));
        if (target != null) this.selectYear(target, 'key');
        return;
      }
      if ((key === ' ' || key === 'PageDown' || key === 'PageUp' || key === 'ArrowUp' || key === 'ArrowDown') && !path.some((n) => n instanceof HTMLButtonElement)) {
        e.preventDefault(); // the real page is locked; don't let the browser scroll it
      }
    };

    onKeyOther = (e) => {
      e.stopPropagation();
    };

    /** Keys forwarded from inside the archived page (archive-frame.js). */
    onRemoteKey(key) {
      if (key === 'Escape') this.exit();
      else if (key === 'ArrowLeft') this.step(-1);
      else if (key === 'ArrowRight') this.step(1);
    }

    onResize = () => {
      this.cancel(this.resizeTimer);
      this.resizeTimer = this.later(120, () => {
        if (this.splitOn) this.drawSplit();
      });
    };

    /**
     * Get the neighbouring years ready so stepping is snappy: the next year in
     * the direction you are travelling loads for real in an inert iframe under
     * the one on screen (one page, which you would have loaded on the next
     * step anyway). The year the other way is only warmed up at the archive.
     */
    scheduleNeighbours() {
      this.cancel(this.warmTimer);
      this.warmTimer = this.later(PRELOAD_AFTER_MS, () => {
        if (!this.view || this.pending || this.commitTimer || this.closing || this.state !== 'view' || !this.timeline) return;
        const ys = this.availableYears();
        const y = this.selectedYear ?? this.view.year;
        const prev = [...ys].reverse().find((v) => v < y);
        const next = ys.find((v) => v > y);
        const ahead = (this.lastDir || 1) < 0 ? prev ?? next : next ?? prev;
        const behind = ahead === next ? prev : next;
        if (ahead != null) this.preloadYear(ahead);
        if (behind != null) {
          const s = this.timeline.years.get(behind);
          send('rewind:warm', { urls: [RS.frameUrl(s.ts, s.original)] }).catch(() => {});
        }
      });
    }

    preloadYear(year) {
      const snap = this.timeline.years.get(year);
      if (!snap || this.badYears.has(year)) return;
      const url = RS.frameUrl(snap.ts, snap.original);
      if (this.frames.some((f) => f.preload && f.url === url)) return;
      this.createFrame({ year, url }, { preload: true }); // (replaces any other preload)
    }

    // ----- exit ------------------------------------------------------------

    async exit() {
      if (this.closing || this.destroyed) return;
      this.closing = true;
      this.statusClock(null);
      this.cancel(this.commitTimer);
      this.pending = null;
      this.navToken += 1;
      this.root.classList.add('rw-exiting');
      // Whatever happens to the animation, the page is handed back within a few seconds.
      this.exitFailsafe = setTimeout(() => this.destroy(), 6000);

      if (document.visibilityState === 'hidden') {
        this.destroy(); // nobody is watching: skip the show
        return;
      }
      if (this.reduced) {
        this.unlockPage();
        this.root.classList.add('rw-fade-away');
        this.later(320, () => this.destroy());
        return;
      }

      // Capture the past as it is on screen, so the glitch starts from it.
      let past = null;
      if (this.state !== 'intro') {
        try {
          const r = await withTimeout(send('rewind:capture'), 600);
          if (r?.dataUrl) past = await decodeDataUrl(r.dataUrl);
        } catch {
          /* static instead */
        }
      }
      if (this.destroyed) {
        past?.close?.();
        return;
      }
      this.pastBitmap = past;
      this.jumpFx = null;
      try {
        this.exitAnimation(past);
      } catch (err) {
        // Never strand the user behind a frozen overlay.
        console.warn('[Rewind] exit animation failed:', err);
        this.destroy();
      }
    }

    exitAnimation(past) {
      const fx = this.fx;
      const now = performance.now();
      this.hideCard();
      for (const t of this.toasts.children) t.classList.add('rw-out');
      this.counter.dataset.place = 'center';
      if (past) fx.setSource(past);
      else if (this.state !== 'intro') fx.setSource(null);
      this.setFx('top', true, 120);
      fx.opaque = true;
      fx.ghost.set(1, 0, now);
      fx.noise.set(past ? 0.03 : 0.4, 0, now);
      fx.intensity.set(0, 0, now);
      fx.render(now);
      fx.intensity.set(1, 260, now);
      fx.start();

      const fromYear = this.view?.year ?? Math.round(this.odo.value) ?? this.nowYear;
      const dur = clamp(650 + Math.abs(this.nowYear - fromYear) * 40, 650, 1600);
      this.later(230, () => {
        // Peak of the glitch: swap the past for the present.
        const t = performance.now();
        fx.setSource(this.shot);
        fx.ghost.set(0.35, 0, t);
        fx.ghost.set(1, dur, t);
        fx.noise.set(0.18, 0, t);
        fx.noise.set(0, dur + 200, t);
        if (!this.counterVisible) this.odo.set(fromYear);
        this.counterShow(fromYear, 'Returning');
        this.odo.animate(this.nowYear, dur);
        // Timers, not the animation's promise: a paused rAF must not strand the user.
        this.later(dur + 30, () => {
          const t2 = performance.now();
          fx.intensity.set(0, 380, t2);
          this.counterHide();
          this.later(420, () => this.finishExit());
        });
      });
    }

    finishExit() {
      // The page underneath must already look like the final frame.
      this.unlockPage();
      if (!this.shot) {
        this.root.classList.add('rw-fade-away');
        this.later(320, () => this.destroy());
        return;
      }
      requestAnimationFrame(() => requestAnimationFrame(() => this.destroy()));
      this.later(120, () => this.destroy()); // in case frames are paused
    }

    /** Remove everything we added and restore the page. Safe to call more than once. */
    destroy({ silent = false } = {}) {
      if (this.destroyed) return;
      this.destroyed = true;
      this.closing = true;
      clearTimeout(this.exitFailsafe);
      for (const id of this.timers) clearTimeout(id);
      this.timers.clear();
      this.odo?.stop();
      this.fx?.destroy();
      this.fxRO?.disconnect();
      this.tl?.destroy();
      for (const [target, type, fn, opts] of this.listeners) target.removeEventListener(type, fn, opts);
      this.listeners = [];
      for (const f of this.frames) f.el.remove();
      this.frames = [];
      try {
        if (this.dialog?.open) this.dialog.close();
      } catch {
        /* ignore */
      }
      this.dialog?.remove();
      this.unlockPage();
      try {
        if (fontFace) document.fonts.delete(fontFace);
      } catch {
        /* ignore */
      }
      for (const bmp of [this.shot, this.jumpBitmap, this.pastBitmap]) bmp?.close?.();
      try {
        if (this.prevFocus && this.prevFocus.isConnected) this.prevFocus.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
      if (!silent) send('rewind:closed').catch(() => {});
      if (overlay === this) overlay = null;
    }
  }
})();
