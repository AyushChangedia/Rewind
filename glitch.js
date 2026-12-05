/*
 * Rewind — GlitchEngine.
 *
 * Renders a picture (the live-page screenshot, or a capture of the archive
 * view) into a canvas with an animated "bad signal" effect:
 *   - RGB channel split (the image is pre-split once into a red and a cyan
 *     (green + blue) layer, recombined additively with opposite offsets every
 *     frame: two blends per frame instead of three)
 *   - horizontal slice displacement and block corruption
 *   - static noise, tear lines and screen shake
 * Scanlines and the vignette are cheap CSS layers on top (see overlay.css).
 *
 * Every parameter is a small eased ramp so callers can say "go to intensity
 * 0.6 over 900 ms" and the render loop does the rest at 60 fps.
 */
(() => {
  'use strict';

  const rand = Math.random;
  const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
  const easeOutQuad = (t) => 1 - (1 - t) * (1 - t);

  /** A value that eases from its current state to a target over a duration. */
  class Ramp {
    constructor(value) {
      this.from = value;
      this.to = value;
      this.t0 = 0;
      this.duration = 0;
    }

    set(to, duration, now = performance.now()) {
      this.from = this.value(now);
      this.to = to;
      this.t0 = now;
      this.duration = Math.max(0, duration || 0);
    }

    value(now = performance.now()) {
      if (!this.duration) return this.to;
      const t = clamp((now - this.t0) / this.duration, 0, 1);
      return this.from + (this.to - this.from) * easeOutQuad(t);
    }
  }

  function makeCanvas(w, h) {
    if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(w, h);
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    return c;
  }

  const NOISE_TILE = 128; // noise grains per tile side

  /**
   * A few tiles of grey static. Each grain is `grain` device pixels wide,
   * baked in here so drawing the static never needs scaling or filtering.
   */
  function makeNoiseTiles(grain, count = 4) {
    const tiles = [];
    const n = NOISE_TILE;
    const side = Math.max(1, Math.round(n * grain));
    for (let i = 0; i < count; i++) {
      const small = makeCanvas(n, n);
      const sx = small.getContext('2d');
      const img = sx.createImageData(n, n);
      const d = img.data;
      for (let p = 0; p < d.length; p += 4) {
        const v = (rand() * 255) | 0;
        d[p] = v;
        d[p + 1] = v;
        d[p + 2] = v;
        d[p + 3] = 255;
      }
      sx.putImageData(img, 0, 0);
      const tile = makeCanvas(side, side);
      const tx = tile.getContext('2d');
      tx.imageSmoothingEnabled = false; // chunky, square grains
      tx.drawImage(small, 0, 0, side, side);
      tiles.push(tile);
    }
    return tiles;
  }

  const TINTS = ['#ff2d95', '#2de2ff', '#7cff4f', '#ffe04d'];

  class GlitchEngine {
    /**
     * @param {HTMLCanvasElement} canvas
     * @param {{reducedMotion?: boolean, maxScale?: number, onFrame?: (intensity:number, shakeX:number, shakeY:number) => void}} opts
     */
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.reduced = !!opts.reducedMotion;
      this.maxScale = opts.maxScale || 1.5;
      this.onFrame = opts.onFrame || null;

      this.intensity = new Ramp(0); // overall glitch strength 0..1
      this.ghost = new Ramp(1); // how visible the source picture is 0..1
      this.noise = new Ramp(0); // baseline static 0..1 (added to intensity-driven static)
      this.opaque = true; // paint a dark backdrop every frame (false = overlay on top of content)

      this.source = null;
      this.crop = null;
      this.layers = null;
      this.w = 0;
      this.h = 0;
      this.cssW = 0;
      this.raf = 0;
      this.spikeUntil = 0;
      this.spikeAmount = 0;
      this.quality = 1; // backing-store scale; lowered if frames keep running long
      this.cssH = 0;
      this.lastTick = 0;
      this.frameTimes = [];
      this.noiseCanvas = null; // pre-tiled static, a little larger than the canvas
      this.noiseSide = 0; // tile size: per-frame offsets stay within one tile
      this.noiseKey = '';
      this.tick = this.tick.bind(this);
    }

    /** Matches the backing store to the element's CSS size (capped for performance). */
    resize(cssW, cssH) {
      cssW = Math.max(1, Math.round(cssW));
      cssH = Math.max(1, Math.round(cssH));
      let scale = Math.min(window.devicePixelRatio || 1, this.maxScale) * this.quality;
      // The engine keeps four canvases of this size (picture, red, cyan, static).
      const pixels = cssW * cssH * scale * scale;
      if (pixels > 4.2e6) scale *= Math.sqrt(4.2e6 / pixels);
      const w = Math.max(1, Math.round(cssW * scale));
      const h = Math.max(1, Math.round(cssH * scale));
      this.cssW = cssW;
      this.cssH = cssH;
      if (w === this.w && h === this.h) return;
      this.w = w;
      this.h = h;
      this.canvas.width = w;
      this.canvas.height = h;
      this.prepareNoise();
      this.prepare();
    }

    /**
     * Static: a random mosaic of noise tiles, one tile larger than the canvas
     * each way, so every frame can blit it at a random whole-pixel offset
     * (a plain blit costs well under half of a pattern fill).
     */
    prepareNoise() {
      const { w, h } = this;
      // Grains about 1.4 CSS px wide, whatever the pixel density.
      const grain = Math.max(1, Math.round(1.4 * (w / Math.max(1, this.cssW)) * 4) / 4);
      const key = `${w}x${h}@${grain}`;
      if (key === this.noiseKey) return;
      this.noiseKey = key;
      const tiles = makeNoiseTiles(grain);
      const side = tiles[0].width;
      const big = makeCanvas(w + side, h + side);
      const bx = big.getContext('2d');
      for (let y = 0; y < big.height; y += side) {
        for (let x = 0; x < big.width; x += side) bx.drawImage(tiles[(rand() * tiles.length) | 0], x, y);
      }
      this.noiseCanvas = big;
      this.noiseSide = side;
    }

    /**
     * @param {CanvasImageSource|null} source picture to glitch (null = static only)
     * @param {{x:number,y:number,w:number,h:number}|null} crop region of the source to show
     */
    setSource(source, crop = null) {
      this.source = source || null;
      this.crop = crop;
      this.prepare();
    }

    /** Pre-renders the source at canvas size, plus a red and a cyan (green + blue) layer. */
    prepare() {
      this.layers = null;
      const src = this.source;
      if (!src || !this.w) return;
      const { w, h } = this;
      const c = this.crop || { x: 0, y: 0, w: src.width, h: src.height };
      const base = makeCanvas(w, h);
      const bx = base.getContext('2d');
      bx.imageSmoothingQuality = 'high';
      try {
        bx.drawImage(src, c.x, c.y, c.w, c.h, 0, 0, w, h);
      } catch {
        // The picture is gone (a closed ImageBitmap): carry on with static only.
        this.source = null;
        return;
      }
      const channel = (color) => {
        const layer = makeCanvas(w, h);
        const lx = layer.getContext('2d');
        lx.drawImage(base, 0, 0);
        lx.globalCompositeOperation = 'multiply';
        lx.fillStyle = color;
        lx.fillRect(0, 0, w, h);
        return layer;
      };
      this.layers = { base, r: channel('#ff0000'), c: channel('#00ffff') };
    }

    /** Short burst of maximum glitch (used at the moment of each "jump"). */
    spike(amount = 1, ms = 140) {
      this.spikeAmount = amount;
      this.spikeUntil = performance.now() + ms;
    }

    start() {
      if (this.raf) return;
      this.lastTick = 0;
      this.frameTimes.length = 0;
      this.raf = requestAnimationFrame(this.tick);
    }

    stop() {
      if (this.raf) cancelAnimationFrame(this.raf);
      this.raf = 0;
      this.canvas.style.transform = '';
    }

    get running() {
      return !!this.raf;
    }

    destroy() {
      this.stop();
      this.layers = null;
      this.source = null;
      this.noiseCanvas = null;
      this.noiseKey = '';
      this.canvas.width = 1;
      this.canvas.height = 1;
    }

    tick(now) {
      this.raf = requestAnimationFrame(this.tick);
      this.watchFrameRate(now);
      this.render(now);
    }

    /**
     * Safety net for machines without GPU raster (or with huge screens): if the
     * animation keeps missing frames, draw fewer pixels for the rest of the
     * session. The browser scales the canvas up; mid-glitch nobody can tell.
     */
    watchFrameRate(now) {
      const last = this.lastTick;
      this.lastTick = now;
      const dt = now - last;
      if (!last || dt > 100 || this.quality <= 0.57) return; // ignore pauses (hidden tab, first frame)
      const times = this.frameTimes;
      times.push(dt);
      if (times.length < 45) return;
      const mean = times.reduce((a, b) => a + b, 0) / times.length;
      times.length = 0;
      if (mean <= 21) return; // ~48 fps or better: fine
      this.quality *= 0.75;
      this.w = 0; // force the backing store to be rebuilt
      this.resize(this.cssW, this.cssH);
    }

    /** Draws one frame. Safe to call directly (e.g. to paint the very first frame synchronously). */
    render(now = performance.now()) {
      const { ctx, w, h } = this;
      if (!w || !h) return;

      let I = this.intensity.value(now);
      if (now < this.spikeUntil) I = Math.max(I, this.spikeAmount);
      if (I > 0.05 && rand() < 0.07) I = Math.min(1, I + rand() * 0.45); // organic flicker
      if (this.reduced) I *= 0.25;
      const ghost = this.ghost.value(now);
      const noiseBase = this.noise.value(now);
      const px = w / Math.max(1, this.cssW); // device px per CSS px

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.globalCompositeOperation = 'source-over';
      if (this.opaque) {
        ctx.fillStyle = '#05060a';
        ctx.fillRect(0, 0, w, h);
      } else {
        ctx.clearRect(0, 0, w, h);
      }

      const L = this.layers;
      if (L && ghost > 0.002) {
        ctx.globalAlpha = ghost;
        if (I < 0.03) {
          ctx.drawImage(L.base, 0, 0);
        } else {
          // RGB split: the cyan layer drawn normally, the red one added on top
          // with the opposite offset (where they overlap, red + cyan is the
          // original picture). Offsets are whole pixels: fractional ones make
          // every blit about three times slower.
          const amp = I * w * 0.011 * (0.45 + rand());
          const vy = I * h * 0.004;
          ctx.drawImage(L.c, Math.round(amp * (0.55 + rand() * 0.9)), Math.round((rand() - 0.5) * vy));
          ctx.globalCompositeOperation = 'lighter';
          ctx.drawImage(L.r, Math.round(-amp), Math.round((rand() - 0.5) * vy));

          // Horizontal slice displacement: bands of the picture shifted sideways.
          const slices = (I * 9 + (rand() < I ? 5 : 0)) | 0;
          for (let i = 0; i < slices; i++) {
            const sh = Math.max(2, (rand() * rand() * h * 0.12) | 0);
            const sy = (rand() * (h - sh)) | 0;
            const dx = Math.round((rand() - 0.5) * I * w * 0.2);
            const da = Math.round(amp * 1.6);
            ctx.globalCompositeOperation = 'source-over';
            if (this.opaque) {
              ctx.fillStyle = '#05060a';
              ctx.fillRect(0, sy, w, sh);
            } else {
              ctx.clearRect(0, sy, w, sh);
            }
            ctx.drawImage(L.c, 0, sy, w, sh, dx + da, sy, w, sh);
            ctx.globalCompositeOperation = 'lighter';
            ctx.drawImage(L.r, 0, sy, w, sh, dx - da, sy, w, sh);
          }
          ctx.globalCompositeOperation = 'source-over';

          // Block corruption: copied rectangles with a colour-difference tint.
          if (I > 0.4 && rand() < I * 0.7) {
            const blocks = 1 + ((rand() * 4) | 0);
            for (let i = 0; i < blocks; i++) {
              const bw = w * (0.04 + rand() * 0.22);
              const bh = h * (0.015 + rand() * 0.08);
              const sx = rand() * (w - bw);
              const sy = rand() * (h - bh);
              const dx = clamp(sx + (rand() - 0.5) * w * 0.12, 0, w - bw);
              const dy = clamp(sy + (rand() - 0.5) * h * 0.06, 0, h - bh);
              ctx.globalAlpha = ghost;
              ctx.drawImage(L.base, sx, sy, bw, bh, dx, dy, bw, bh);
              ctx.globalCompositeOperation = 'difference';
              ctx.globalAlpha = 0.35 + rand() * 0.4;
              ctx.fillStyle = TINTS[(rand() * TINTS.length) | 0];
              ctx.fillRect(dx, dy, bw, bh);
              ctx.globalCompositeOperation = 'source-over';
            }
          }
        }
        ctx.globalAlpha = 1;
      }

      // Static noise: the pre-tiled static at a random whole-pixel offset.
      const na = clamp(noiseBase + I * 0.26, 0, 0.92);
      if (na > 0.004 && this.noiseCanvas) {
        ctx.globalAlpha = na;
        ctx.drawImage(this.noiseCanvas, -((rand() * this.noiseSide) | 0), -((rand() * this.noiseSide) | 0));
        ctx.globalAlpha = 1;
      }

      // Tear lines.
      if (I > 0.15 && rand() < I * 0.55) {
        ctx.globalAlpha = 0.2 + rand() * 0.4;
        ctx.fillStyle = rand() < 0.5 ? '#ffffff' : TINTS[(rand() * 2) | 0];
        ctx.fillRect(0, (rand() * h) | 0, w, Math.max(1, (rand() * 3 * px) | 0));
        ctx.globalAlpha = 1;
      }

      // Screen shake (applied to the canvas element; GPU-composited).
      let sx = 0;
      let sy = 0;
      if (!this.reduced && I > 0.08) {
        sx = (rand() - 0.5) * I * 10;
        sy = (rand() - 0.5) * I * 6;
      }
      this.canvas.style.transform = sx || sy ? `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)` : '';
      if (this.onFrame) this.onFrame(I, sx, sy);
    }
  }

  globalThis.RewindGlitch = GlitchEngine;
})();
