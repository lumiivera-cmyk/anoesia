/**
 * Liquid glass engine (the "Liquid Glass Engine" spec, 2 Dec 2026).
 *
 * Self-contained, no imports and no framework, so the same file can be
 * copied between Anoesia and Amaedori. Two kinds of glass:
 *
 * - `createGlassLayer(screenEl, wallpaperImg, settings)`: one WebGL canvas per
 *   screen that draws refracted wallpaper inside the elements registered with
 *   it (chat bubbles, rows: anything that sits straight on the wallpaper). It
 *   never reads the page, only the wallpaper image, with every wallpaper
 *   setting baked into its texture. It draws on scroll, layout, wobble, bend
 *   or a new texture, and is idle otherwise.
 * - `glassControl(el)`: bend-only SVG backdrop glass for one small floating
 *   control (a header lens, the composer), its displacement map drawn once
 *   per size. Chromium only; other browsers get a frosted fallback (CSS).
 *
 * Measured on a Galaxy S22 Ultra in Chrome: 59 FPS average and 47 at the 5%
 * low with both kinds on screen, the same as an empty screen. The spec's
 * Don'ts are measured; read them before changing anything here.
 */

/** The light comes from the top left; the shader and the map drawer share it. */
const LX = -0.552;
const LY = -0.834;

/** The settle after a wobble: an elastic ease out (0 to 1). */
export const elastic = (k) => (k >= 1 ? 1 : Math.pow(2, -10 * k) * Math.sin((k * 10 - 0.75) * 2.0944) + 1);

export const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/** Whether SVG backdrop filters draw here. Chromium says so in its brands; `CSS.supports` can't be trusted for this. */
export function isChromium() {
  const brands = globalThis.navigator?.userAgentData?.brands;
  return Array.isArray(brands) && brands.some((b) => /Chromium|Google Chrome|Microsoft Edge/i.test(b.brand));
}

/** A CSS object-position ("50% 38%", "center top") as fractions [x, y]. */
export function parsePosition(pos = "50% 50%") {
  const KEY = { left: 0, top: 0, center: 0.5, right: 1, bottom: 1 };
  let [a = "center", b = "center"] = String(pos).trim().split(/\s+/);
  if (a === "top" || a === "bottom" || b === "left" || b === "right") [a, b] = [b, a];
  const f = (s) => {
    if (s in KEY) return KEY[s];
    const n = parseFloat(s) / 100;
    return s.endsWith("%") && Number.isFinite(n) ? n : 0.5;
  };
  return [f(a), f(b)];
}

/** The power-of-two texture size for a photo: its shape kept, at most 2048 on the long side (WebGL1 mipmaps need powers of two). */
export function potSize(w, h) {
  const p = (n) => 2 ** Math.round(Math.log2(Math.max(1, n)));
  const long = Math.min(2048, Math.max(256, p(Math.max(w, h))));
  const short = Math.min(long, Math.max(1, p((long * Math.min(w, h)) / Math.max(w, h))));
  return w >= h ? [long, short] : [short, long];
}

/** Average FPS and the 5% low (the mean of the slowest 5% of frame times, as FPS) from frame times in ms. */
export function fpsScore(times) {
  if (!times.length) return { avg: 0, low: 0, frames: 0 };
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  const slow = [...times].sort((a, b) => b - a).slice(0, Math.max(1, Math.ceil(times.length * 0.05)));
  return { avg: 1000 / mean(times), low: 1000 / mean(slow), frames: times.length };
}

// ------------------------------------------------------------- the WebGL layer

const VS = `attribute vec2 a; uniform vec4 u_rect; uniform vec2 u_res; varying vec2 v_px;
void main(){
  v_px = u_rect.xy + a * u_rect.zw;
  vec2 c = v_px / u_res * 2.0 - 1.0;
  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);
}`;

const FS = `precision highp float;
uniform sampler2D u_tex; uniform vec4 u_rect; uniform vec4 u_rad; uniform vec4 u_cover;
uniform float u_scale; uniform float u_depth; uniform float u_plus;
varying vec2 v_px;
vec3 tap(vec2 px, float bias){ return texture2D(u_tex, px * u_cover.xy + u_cover.zw, bias).rgb; }
void main(){
  vec2 hs = u_rect.zw * 0.5; vec2 c = v_px - u_rect.xy - hs;
  bool rt = c.x > 0.0, bt = c.y > 0.0;
  float r = bt ? (rt ? u_rad.z : u_rad.w) : (rt ? u_rad.y : u_rad.x);
  vec2 q = abs(c) - (hs - r); float sd; vec2 n;
  if (q.x > 0.0 && q.y > 0.0) { float l = length(q); sd = l - r; n = q / l; }
  else if (q.x > q.y) { sd = q.x - r; n = vec2(1.0, 0.0); } else { sd = q.y - r; n = vec2(0.0, 1.0); }
  n *= vec2(rt ? 1.0 : -1.0, bt ? 1.0 : -1.0);
  float a = clamp(0.5 - sd, 0.0, 1.0);
  if (a <= 0.0) discard;
  float d = max(-sd, 0.0); float t = min(d / u_depth, 1.0); float mag = pow(1.0 - t, 2.2);
  vec2 off = -n * mag * u_scale * 0.5;
  vec3 col;
  if (u_plus > 0.5) {
    col = vec3(tap(v_px + off, 0.0).r, tap(v_px + off * 0.95, 0.0).g, tap(v_px + off * 0.9, 0.0).b);
    float f = dot(n, vec2(${LX}, ${LY}));
    float wgt = min(1.0, 0.22 + 0.78 * pow(max(f, 0.0), 1.4) + 0.5 * pow(max(-f, 0.0), 1.6));
    float band = pow(max(1.0 - d / 3.0, 0.0), 1.2) + 0.32 * exp(-d / 6.0);
    vec3 hot = tap(v_px + off, 3.0); float l = dot(hot, vec3(0.2126, 0.7152, 0.0722));
    hot = clamp(mix(vec3(l), hot, 4.0) * 3.2 + 0.04, 0.0, 1.0);
    col += hot * min(1.0, band * wgt) * 0.2;
  } else col = tap(v_px + off, 0.0);
  gl_FragColor = vec4(col * a, a);
}`;

const UNIFORMS = ["u_rect", "u_res", "u_tex", "u_rad", "u_cover", "u_scale", "u_depth", "u_plus"];

/**
 * One WebGL glass layer for a screen.
 *
 * `screenEl` is positioned; the canvas goes in as its first child (or before
 * `settings.before`) and covers it. `wallpaperImg` is the <img> the screen
 * shows, drawn with `object-fit: cover`; the glass maps the photo the same
 * way, from the image's own box and `settings.position`.
 *
 * settings:
 *   scroller   the element the registered elements scroll in (one per layer)
 *   content    what to watch for layout changes (default: the scroller's first child)
 *   before     an element inside screenEl to put the canvas in front of
 *   bend       bend strength (default 0.6)
 *   dim        how much the screen darkens the photo, baked into the texture
 *   dimColor   the colour it darkens towards, [r, g, b] (default [4, 4, 8])
 *   position   the photo's object-position
 *   bake       (ctx, w, h) => void, to bake anything else the screen does to the photo
 *
 * Returns { ok, canvas, register, unregister, clear, has, measure, draw,
 * setWallpaper, setBend, wobble, destroy }. When WebGL is missing or the
 * shader fails, `ok` is false, there's no canvas and every call does nothing:
 * the elements keep their CSS layers and simply have no bend.
 */
export function createGlassLayer(screenEl, wallpaperImg, settings = {}) {
  const scroller = settings.scroller ?? null;
  const content = settings.content ?? scroller?.firstElementChild ?? null;
  const wall = { dim: 0, dimColor: [4, 4, 8], position: "50% 50%", bake: null };
  for (const k of Object.keys(wall)) if (settings[k] !== undefined) wall[k] = settings[k];
  let bend = settings.bend ?? 0.6;
  let img = wallpaperImg;

  const canvas = document.createElement("canvas");
  canvas.className = "glass-gl";
  canvas.setAttribute("aria-hidden", "true");
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none";
  if (settings.before && settings.before.parentNode === screenEl) screenEl.insertBefore(canvas, settings.before);
  else screenEl.prepend(canvas);

  /** el -> { left, top, w, h, rad, mult, wob } in the screen's CSS px (top/left inside the scroll content). */
  const items = new Map();
  let gl = null;
  let U = {};
  let tex = null;
  let texReady = false;
  let texKey = "";
  let iw = 1;
  let ih = 1;
  let W = 0;
  let H = 0;
  let dpr = 1;
  let cover = [1, 1, 0, 0];
  let clip = null;
  let queued = 0;
  let dirty = true;
  let alive = true;
  let lost = false;

  function init() {
    gl = canvas.getContext("webgl", { premultipliedAlpha: true, alpha: true, antialias: false });
    if (!gl || gl.isContextLost()) return false;
    const shader = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return gl.getShaderParameter(s, gl.COMPILE_STATUS) ? s : null;
    };
    const vs = shader(gl.VERTEX_SHADER, VS);
    const fs = shader(gl.FRAGMENT_SHADER, FS);
    if (!vs || !fs) return false;
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return false;
    gl.useProgram(prog);
    U = Object.fromEntries(UNIFORMS.map((n) => [n, gl.getUniformLocation(prog, n)]));
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.uniform1i(U.u_tex, 0);
    texReady = false;
    texKey = "";
    return true;
  }

  /** Draw the wallpaper (with its settings baked in) into a power-of-two canvas and upload it. The old texture stays until then. */
  function upload() {
    if (!gl || lost || !alive || !img?.complete || !img.naturalWidth) return;
    const key = [img.currentSrc || img.src, wall.dim, wall.dimColor.join(",")].join("|");
    if (key === texKey) return;
    iw = img.naturalWidth;
    ih = img.naturalHeight;
    const [tw, th] = potSize(iw, ih);
    const pot = document.createElement("canvas");
    pot.width = tw;
    pot.height = th;
    const g = pot.getContext("2d");
    g.drawImage(img, 0, 0, tw, th);
    if (wall.dim > 0) {
      g.fillStyle = `rgba(${wall.dimColor.join(",")},${wall.dim})`;
      g.fillRect(0, 0, tw, th);
    }
    wall.bake?.(g, tw, th);
    try {
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, pot);
      gl.generateMipmap(gl.TEXTURE_2D);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    } catch {
      return; // a photo from another origin taints the canvas: no glass, CSS layers only
    }
    texKey = key;
    texReady = true;
    dirty = true;
    schedule();
  }

  /** Read layout: the canvas size, where the photo sits, and every element's box. Once per layout, never per frame. */
  function doMeasure() {
    if (!alive) return;
    // Hidden with its page: keep the canvas as it is, and measure when it's back.
    if (!screenEl.clientWidth || !screenEl.clientHeight) return;
    dirty = false;
    const sr = screenEl.getBoundingClientRect();
    const x0 = sr.left + screenEl.clientLeft;
    const y0 = sr.top + screenEl.clientTop;
    W = screenEl.clientWidth;
    H = screenEl.clientHeight;
    dpr = Math.min(globalThis.devicePixelRatio || 1, 3);
    const bw = Math.max(1, Math.round(W * dpr));
    const bh = Math.max(1, Math.round(H * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    // object-fit: cover over the image's own box, offset by where the screen sits in it.
    const ir = img.getBoundingClientRect();
    const pw = img.naturalWidth || iw;
    const ph = img.naturalHeight || ih;
    const s = Math.max(ir.width / pw, ir.height / ph) || 1;
    const dw = pw * s;
    const dh = ph * s;
    const [fx, fy] = parsePosition(wall.position);
    const ox = ir.left + (ir.width - dw) * fx - x0;
    const oy = ir.top + (ir.height - dh) * fy - y0;
    cover = [1 / dw, 1 / dh, -ox / dw, -oy / dh];
    const st = scroller ? scroller.scrollTop : 0;
    const sl = scroller ? scroller.scrollLeft : 0;
    if (scroller) {
      const r = scroller.getBoundingClientRect();
      clip = [r.left + scroller.clientLeft - x0, r.top + scroller.clientTop - y0, scroller.clientWidth, scroller.clientHeight];
    } else clip = null;
    for (const [el, it] of items) {
      if (!el.isConnected) {
        items.delete(el);
        continue;
      }
      const r = el.getBoundingClientRect();
      it.left = r.left - x0 + (it.scrolls ? sl : 0);
      it.top = r.top - y0 + (it.scrolls ? st : 0);
      it.w = r.width;
      it.h = r.height;
    }
  }

  function draw() {
    if (queued) cancelAnimationFrame(queued);
    queued = 0;
    if (!gl || lost || !alive) return;
    if (dirty) doMeasure();
    if (dirty) return;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (!texReady) return;
    gl.uniform4f(U.u_cover, ...cover);
    gl.uniform2f(U.u_res, W, H);
    gl.uniform1f(U.u_plus, 1);
    if (clip) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(Math.floor(clip[0] * dpr), Math.floor((H - clip[1] - clip[3]) * dpr), Math.ceil(clip[2] * dpr), Math.ceil(clip[3] * dpr));
    }
    const st = scroller ? scroller.scrollTop : 0;
    const sl = scroller ? scroller.scrollLeft : 0;
    const now = performance.now();
    let moving = false;
    for (const it of items.values()) {
      if (it.wob) {
        const k = (now - it.wob.t0) / it.wob.ms;
        if (k >= 1) {
          it.wob = null;
          it.mult = it.base;
        } else {
          it.mult = it.base * (it.wob.from + (1 - it.wob.from) * elastic(k));
          moving = true;
        }
      }
      const x = it.left - (it.scrolls ? sl : 0);
      const y = it.top - (it.scrolls ? st : 0);
      if (it.w <= 0 || it.h <= 0 || y > H || y + it.h < 0 || x > W || x + it.w < 0) continue;
      gl.uniform4f(U.u_rect, x, y, it.w, it.h);
      gl.uniform4f(U.u_rad, ...it.rad);
      gl.uniform1f(U.u_scale, 40 * bend * it.mult);
      gl.uniform1f(U.u_depth, Math.min(18, it.h * 0.42));
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    if (moving) schedule();
  }

  function schedule() {
    if (!queued && alive) queued = requestAnimationFrame(draw);
  }

  const onScroll = () => schedule();
  const onResize = () => {
    dirty = true;
    schedule();
  };
  const onImgLoad = () => upload();
  const onLost = (e) => {
    e.preventDefault();
    lost = true;
    texReady = false;
    texKey = "";
  };
  const onRestored = () => {
    lost = false;
    if (init()) {
      upload();
      onResize();
    }
  };

  const ok = init();
  if (!ok) {
    canvas.remove();
    const noop = () => {};
    return { ok: false, canvas: null, register: noop, unregister: noop, clear: noop, has: () => false, measure: noop, draw: noop, setWallpaper: noop, setBend: noop, wobble: noop, destroy: noop };
  }

  canvas.addEventListener("webglcontextlost", onLost);
  canvas.addEventListener("webglcontextrestored", onRestored);
  scroller?.addEventListener("scroll", onScroll, { passive: true });
  addEventListener("resize", onResize);
  img.addEventListener("load", onImgLoad);
  const ro = new ResizeObserver(onResize);
  ro.observe(screenEl);
  if (scroller) ro.observe(scroller);
  if (content) ro.observe(content);
  document.fonts?.ready.then(onResize);
  upload();

  return {
    ok: true,
    canvas,
    /** Glass behind `el`. radii: [top-left, top-right, bottom-right, bottom-left]; mult scales its bend. */
    register(el, { radii = [18, 18, 18, 6], mult = 1, scrolls = Boolean(scroller) } = {}) {
      const old = items.get(el);
      items.set(el, { left: 0, top: 0, w: 0, h: 0, rad: radii, base: mult, mult: old?.mult ?? mult, wob: old?.wob ?? null, scrolls });
      dirty = true;
      schedule();
    },
    unregister(el) {
      if (items.delete(el)) schedule();
    },
    clear() {
      items.clear();
      schedule();
    },
    has: (el) => items.has(el),
    /** Re-read layout (messages added or edited, images or fonts loaded, the keyboard opened) and redraw. */
    measure() {
      dirty = true;
      schedule();
    },
    /** Draw now, in this frame (the FPS test scrolls and draws in the same frame). */
    draw,
    /** A new photo or new wallpaper settings: rebuild the texture (keeping the old one until it's ready) and remeasure. */
    setWallpaper(nextImg, next = {}) {
      if (nextImg && nextImg !== img) {
        img.removeEventListener("load", onImgLoad);
        img = nextImg;
        img.addEventListener("load", onImgLoad);
      }
      for (const k of Object.keys(wall)) if (next[k] !== undefined) wall[k] = next[k];
      if (next.bake !== undefined) texKey = "";
      dirty = true;
      upload();
      schedule();
    },
    setBend(n) {
      if (n === bend) return;
      bend = n;
      schedule();
    },
    /** Bend harder for a moment and settle like a drop of water. Bend strength only; nothing moves. */
    wobble(el, from = 2.2, ms = 1100) {
      const it = items.get(el);
      if (!it || reducedMotion()) return;
      it.wob = { from, ms, t0: performance.now() };
      schedule();
    },
    destroy() {
      if (!alive) return;
      alive = false;
      if (queued) cancelAnimationFrame(queued);
      ro.disconnect();
      scroller?.removeEventListener("scroll", onScroll);
      removeEventListener("resize", onResize);
      img.removeEventListener("load", onImgLoad);
      canvas.removeEventListener("webglcontextlost", onLost);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
      items.clear();
      canvas.remove();
    },
  };
}

// ------------------------------------------------------ floating control glass

/**
 * Write a piece's displacement map (R: x shift, G: y shift, 128: none) into
 * `md` and its rim mask (alpha) into `rd`. sh = { x, y, w, h, rad: [tl, tr,
 * br, bl], depth }; ss is the supersampling.
 */
export function drawShape(md, rd, CW, CH, sh, ss) {
  const w = sh.w;
  const h = sh.h;
  const depth = sh.depth;
  const x0 = Math.max(0, Math.floor(sh.x * ss));
  const y0 = Math.max(0, Math.floor(sh.y * ss));
  const x1 = Math.min(CW, Math.ceil((sh.x + w) * ss));
  const y1 = Math.min(CH, Math.ceil((sh.y + h) * ss));
  for (let Y = y0; Y < y1; Y++) {
    for (let X = x0; X < x1; X++) {
      const px = (X + 0.5) / ss - sh.x;
      const py = (Y + 0.5) / ss - sh.y;
      const right = px > w / 2;
      const bottom = py > h / 2;
      const r = bottom ? (right ? sh.rad[2] : sh.rad[3]) : right ? sh.rad[1] : sh.rad[0];
      const qx = Math.abs(px - w / 2) - (w / 2 - r);
      const qy = Math.abs(py - h / 2) - (h / 2 - r);
      let sd;
      let nx;
      let ny;
      if (qx > 0 && qy > 0) {
        const l = Math.hypot(qx, qy);
        sd = l - r;
        nx = qx / l;
        ny = qy / l;
      } else if (qx > qy) {
        sd = qx - r;
        nx = 1;
        ny = 0;
      } else {
        sd = qy - r;
        nx = 0;
        ny = 1;
      }
      if (!right) nx = -nx;
      if (!bottom) ny = -ny;
      if (sd > 0.5 / ss) continue;
      const i = (Y * CW + X) * 4;
      const d = Math.max(-sd, 0);
      const t = Math.min(d / depth, 1);
      const mag = sd > 0 ? 0 : Math.pow(1 - t, 2.2);
      md[i] = 128 - 127 * nx * mag;
      md[i + 1] = 128 - 127 * ny * mag;
      const f = nx * LX + ny * LY;
      const wgt = Math.min(1, 0.22 + 0.78 * Math.pow(Math.max(f, 0), 1.4) + 0.5 * Math.pow(Math.max(-f, 0), 1.6));
      const band = Math.pow(Math.max(1 - d / 3, 0), 1.2) + 0.32 * Math.exp(-d / 6);
      rd[i + 3] = 255 * Math.min(1, band * wgt * Math.min(1, Math.max(0, 0.5 - sd * ss)));
    }
  }
}

const mapCache = new Map();

/** A piece's map (and rim mask) as data URLs, drawn once per size and shared by pieces of the same size. */
export function maps(w, h, rad, depth, ss = 2) {
  const key = [w, h, rad.join("."), depth, ss].join(":");
  const hit = mapCache.get(key);
  if (hit) return hit;
  const CW = Math.max(1, Math.round(w * ss));
  const CH = Math.max(1, Math.round(h * ss));
  const c = document.createElement("canvas");
  c.width = CW;
  c.height = CH;
  const ctx = c.getContext("2d");
  const mi = ctx.createImageData(CW, CH);
  const ri = ctx.createImageData(CW, CH);
  const md = mi.data;
  const rd = ri.data;
  for (let i = 0; i < md.length; i += 4) {
    md[i] = 128;
    md[i + 1] = 128;
    md[i + 3] = 255;
    rd[i] = rd[i + 1] = rd[i + 2] = 255;
  }
  drawShape(md, rd, CW, CH, { x: 0, y: 0, w, h, rad, depth }, ss);
  ctx.putImageData(mi, 0, 0);
  const map = c.toDataURL();
  ctx.putImageData(ri, 0, 0);
  const out = { map, rim: c.toDataURL() };
  if (mapCache.size > 64) mapCache.delete(mapCache.keys().next().value);
  mapCache.set(key, out);
  return out;
}

const SVG = "http://www.w3.org/2000/svg";
let defs = null;
let filterCount = 0;

function filterDefs() {
  if (defs?.isConnected) return defs;
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("width", "0");
  svg.setAttribute("height", "0");
  svg.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
  defs = document.createElementNS(SVG, "defs");
  svg.append(defs);
  document.body.append(svg);
  return defs;
}

/** An element's four corner radii in px, [tl, tr, br, bl], each at most half the short side. */
function radiiOf(el, w, h) {
  const cs = getComputedStyle(el);
  const cap = Math.min(w, h) / 2;
  return ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomRightRadius", "borderBottomLeftRadius"].map((k) => {
    const v = cs[k];
    const n = parseFloat(v) || 0;
    return Math.min(cap, v.includes("%") ? (n / 100) * Math.min(w, h) : n);
  });
}

/**
 * Bend-only SVG backdrop glass for one floating control.
 *
 * Adds `.fx` (carries the backdrop filter and the smoke tint) and `.lt` (the
 * highlight and inner edge) as the element's first children and the class
 * `gpiece` (or `gpiece gpiece-flat` without SVG backdrop filters); the CSS
 * draws the rest. The element needs `overflow: hidden`, its own radius, and
 * its content positioned above the two layers. Keep pieces small and
 * separate, and never put one inside another.
 *
 * options: bend (default 0.6), base (filter scale per unit of bend, 30),
 * tag (the layers' tag: "li" inside a list, else "span").
 * Returns { el, rebuild, ensure, wobble, setBend, destroy }.
 */
export function glassControl(el, { bend = 0.6, base = 30, tag = "span" } = {}) {
  const real = isChromium();
  const id = `glass-f${++filterCount}`;
  const fx = document.createElement(tag);
  const lt = document.createElement(tag);
  fx.className = "fx";
  lt.className = "lt";
  for (const n of [fx, lt]) n.setAttribute("aria-hidden", "true");
  el.classList.add("gpiece");
  el.classList.toggle("gpiece-flat", !real);
  let filter = null;
  let feImage = null;
  let disp = null;
  if (real) {
    filter = document.createElementNS(SVG, "filter");
    for (const [k, v] of Object.entries({ id, x: "0", y: "0", width: "100%", height: "100%", "color-interpolation-filters": "sRGB" })) filter.setAttribute(k, v);
    feImage = document.createElementNS(SVG, "feImage");
    for (const [k, v] of Object.entries({ x: "0", y: "0", preserveAspectRatio: "none", result: "map" })) feImage.setAttribute(k, v);
    disp = document.createElementNS(SVG, "feDisplacementMap");
    for (const [k, v] of Object.entries({ in: "SourceGraphic", in2: "map", xChannelSelector: "R", yChannelSelector: "G" })) disp.setAttribute(k, v);
    filter.append(feImage, disp);
    filterDefs().append(filter);
  }
  let w = 0;
  let h = 0;
  let mult = 1;
  let timer = 0;
  let raf = 0;
  const setScale = () => disp?.setAttribute("scale", String(base * bend * mult));

  /** Put the layers back if the element's content was redrawn. */
  function ensure() {
    if (fx.parentNode !== el || lt.parentNode !== el || el.firstChild !== fx) el.prepend(fx, lt);
  }

  function rebuild() {
    clearTimeout(timer);
    ensure();
    if (!filter) return;
    const nw = el.offsetWidth;
    const nh = el.offsetHeight;
    if (!nw || !nh) return;
    const rad = radiiOf(el, nw, nh);
    const m = maps(nw, nh, rad, Math.max(1, Math.round(nh * 0.27)));
    feImage.setAttribute("href", m.map);
    feImage.setAttribute("width", String(nw));
    feImage.setAttribute("height", String(nh));
    const f = `url(#${id})`;
    if (fx.style.backdropFilter !== f) {
      fx.style.backdropFilter = f;
      fx.style.webkitBackdropFilter = f;
    }
    w = nw;
    h = nh;
    setScale();
  }

  // A new size: redraw the map (at once the first time, else after the size settles).
  const ro = new ResizeObserver(() => {
    if (el.offsetWidth === w && el.offsetHeight === h) return;
    clearTimeout(timer);
    if (!w) rebuild();
    else timer = setTimeout(rebuild, 250);
  });
  ro.observe(el);
  rebuild();
  document.fonts?.ready.then(() => filter && rebuild());

  return {
    el,
    rebuild,
    ensure,
    setBend(n) {
      bend = n;
      setScale();
    },
    wobble(from = 1.8, ms = 700) {
      if (!disp || reducedMotion()) return;
      cancelAnimationFrame(raf);
      const t0 = performance.now();
      const step = (t) => {
        const k = (t - t0) / ms;
        mult = k >= 1 ? 1 : from + (1 - from) * elastic(k);
        setScale();
        if (k < 1) raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    },
    destroy() {
      clearTimeout(timer);
      cancelAnimationFrame(raf);
      ro.disconnect();
      filter?.remove();
      fx.remove();
      lt.remove();
      el.classList.remove("gpiece", "gpiece-flat");
    },
  };
}

// --------------------------------------------------------------- the FPS test

/**
 * The bench's auto-scroll test: jump to the bottom, wait 400 ms, then for
 * `ms` scroll to the top and back on a cosine, calling `onFrame` (redraw the
 * glass) in the same frame, and score the frame times.
 */
export async function runFpsTest(scroller, { ms = 6000, onFrame } = {}) {
  const max = scroller.scrollHeight - scroller.clientHeight;
  const behavior = scroller.style.scrollBehavior;
  scroller.style.scrollBehavior = "auto";
  scroller.scrollTop = max;
  onFrame?.();
  await new Promise((r) => setTimeout(r, 400));
  const times = [];
  await new Promise((resolve) => {
    let t0 = 0;
    let last = 0;
    const step = (t) => {
      if (!t0) t0 = last = t;
      else {
        times.push(t - last);
        last = t;
      }
      const e = t - t0;
      if (e >= ms) return resolve();
      scroller.scrollTop = max * (0.5 + 0.5 * Math.cos((2 * Math.PI * e) / ms));
      onFrame?.();
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  scroller.style.scrollBehavior = behavior;
  return fpsScore(times);
}

/** A live FPS readout in `el` (developer only: it runs a frame loop while it's on). Pink under 50. Returns stop(). */
export function fpsMeter(el) {
  let raf = 0;
  let frames = 0;
  let since = 0;
  const step = (t) => {
    if (!since) since = t;
    frames++;
    if (t - since >= 500) {
      const fps = Math.round((frames * 1000) / (t - since));
      el.textContent = `${fps}`;
      el.classList.toggle("low", fps < 50);
      frames = 0;
      since = t;
    }
    raf = requestAnimationFrame(step);
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}
