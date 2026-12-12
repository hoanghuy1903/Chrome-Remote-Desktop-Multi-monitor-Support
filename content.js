// Multi-Monitor for Remote Desktop — content script for remotedesktop.google.com
//
// With "Show all displays", CRD receives one WebRTC video per remote monitor and
// paints each into its own <canvas>, side by side. We open one popup per remote
// monitor and play that monitor's MediaStream in it directly (no re-encoding).
// Input in a popup is mapped onto the matching canvas in the CRD tab and
// re-dispatched there as ordinary DOM events, which CRD forwards to the host.
//
// Older/other layouts that show a single stitched video are still handled by
// cropping that video into several regions (the "layout" settings).

(() => {
  'use strict';
  if (window.__crdMultiMonitor) return;
  window.__crdMultiMonitor = true;
  // Chrome can also inject this script into our own viewer popups (blank pages opened
  // from the CRD tab). They're driven from the CRD tab, so stay out of them.
  if (window.name.startsWith('crdmm_viewer_') || location.protocol === 'about:') return;

  const KEY = 'crdmm';
  // Bump with every change, so a CRD tab's console shows which build it is running
  // (the manifest version only changes on releases).
  const BUILD = '2026-12-11a';
  const DEFAULTS = {
    layout: 'auto',      // single-video mode only: auto | columns | rows | custom
    count: 2,
    custom: '',
    fullscreenMode: false, // shared by this tab and the pop-ups, remembered between sessions
    keyboardLock: true,  // capture Win, Alt+Tab, Ctrl+W… in viewers (needs page fullscreen)
    mainDisplay: 0,      // remote display kept in the CRD tab itself (-1 = show all, like stock CRD)
    assignments: {},     // remote display index -> local display id ('none' = don't place)
    collapsed: false,
  };
  let settings = { ...DEFAULTS };
  let displays = [];
  const viewers = new Map(); // index -> viewer
  let panelHost = null;
  let ui = null;

  // ---------------------------------------------------------------- helpers

  const send = (msg) => new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (r) => { void chrome.runtime.lastError; resolve(r); });
    } catch { resolve(null); }
  });
  const save = () => { try { chrome.storage.local.set({ [KEY]: settings }); } catch {} };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function deepAll(selector, root = document, out = []) {
    root.querySelectorAll(selector).forEach((el) => out.push(el));
    root.querySelectorAll('*').forEach((el) => { if (el.shadowRoot && el !== panelHost) deepAll(selector, el.shadowRoot, out); });
    return out;
  }

  const isBig = (el) => { const r = el.getBoundingClientRect(); return r.width >= 50 && r.height >= 50; };
  const hasStream = (v) => !!(v.videoWidth && v.srcObject && typeof v.srcObject.getTracks === 'function');

  function srcSize(el) {
    if (!el) return null;
    if (el.tagName === 'VIDEO') return el.videoWidth && el.videoHeight ? { W: el.videoWidth, H: el.videoHeight } : null;
    return el.width && el.height ? { W: el.width, H: el.height } : null;
  }

  const capturedStreams = new WeakMap();
  function captureOf(el) {
    if (typeof el.captureStream !== 'function') return null;
    let s = capturedStreams.get(el);
    if (!s) {
      try { s = el.captureStream(60); } catch { s = null; }
      if (s) capturedStreams.set(el, s);
    }
    return s;
  }

  // Where the picture actually sits inside its element (videos letterbox by default).
  function contentRect(el) {
    const r = el.getBoundingClientRect();
    const sz = srcSize(el);
    if (!sz || getComputedStyle(el).objectFit === 'fill') return r;
    const s = Math.min(r.width / sz.W, r.height / sz.H);
    const w = sz.W * s, h = sz.H * s;
    return { left: r.left + (r.width - w) / 2, top: r.top + (r.height - h) / 2, width: w, height: h };
  }

  // ---------------------------------------------------------------- remote displays

  // Pair each visible canvas with the hidden <video> that feeds it, by comparing
  // tiny thumbnails. DOM order alone isn't guaranteed to match.
  const ids = new WeakMap();
  let nextId = 1;
  const idOf = (el) => { if (!ids.has(el)) ids.set(el, nextId++); return ids.get(el); };
  let pairCache = { key: '', map: [], t: 0 };
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = 32; thumbCanvas.height = 18;
  const thumbCtx = thumbCanvas.getContext('2d', { willReadFrequently: true });
  const thumb = (el) => { thumbCtx.drawImage(el, 0, 0, 32, 18); return thumbCtx.getImageData(0, 0, 32, 18).data; };
  const thumbDiff = (a, b) => {
    let s = 0;
    for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    return s;
  };

  function pairVideos(canvases, videos) {
    if (!videos.length) return canvases.map(() => null);
    const key = canvases.map(idOf).join(',') + '|' + videos.map(idOf).join(',');
    const now = performance.now();
    if (pairCache.key === key && now - pairCache.t < 5000) return pairCache.map;
    let map;
    try {
      const cs = canvases.map(thumb), vs = videos.map(thumb);
      const pairs = [];
      cs.forEach((c, i) => vs.forEach((v, j) => pairs.push([thumbDiff(c, v), i, j])));
      pairs.sort((a, b) => a[0] - b[0]);
      map = canvases.map(() => null);
      const used = new Set();
      for (const [, i, j] of pairs) {
        if (map[i] || used.has(j)) continue;
        map[i] = videos[j]; used.add(j);
      }
    } catch {
      map = canvases.map((_, i) => videos[i] || null);
    }
    pairCache = { key, map, t: now };
    return map;
  }

  // A "unit" is one remote display: the element showing it in the CRD tab (input
  // target), the stream to play in the viewer, the frame size and the crop rect.
  let unitCache = { t: 0, mode: null, list: [] };
  function getUnits() {
    const now = performance.now();
    if (now - unitCache.t < 400 && unitCache.list.every((u) => u.el.isConnected)) return unitCache;
    unitCache = { ...computeUnits(), t: now };
    return unitCache;
  }

  function computeUnits() {
    const canvases = deepAll('canvas').filter((c) => c.width && c.height && isBig(c));
    const videos = deepAll('video').filter(hasStream);

    if (canvases.length >= 2) {
      // Number displays left to right as CRD lays them out. Once the main-tab layout
      // stacks them on top of each other positions are meaningless, so the order is
      // remembered on the canvases and only re-measured (with our layout switched
      // off) when CRD creates new ones.
      if (canvases.every((c) => c.dataset.crdmmOrder)) {
        canvases.sort((a, b) => a.dataset.crdmmOrder - b.dataset.crdmmOrder);
      } else {
        if (layoutStyle) layoutStyle.disabled = true;
        canvases.sort((a, b) => {
          const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
          return ra.left - rb.left || ra.top - rb.top;
        });
        canvases.forEach((c, i) => { c.dataset.crdmmOrder = String(i + 1); });
        if (layoutStyle) layoutStyle.disabled = false;
      }
      const pair = pairVideos(canvases, videos);
      return {
        mode: 'multi',
        list: canvases.map((c, i) => {
          const v = pair[i];
          const W = v ? v.videoWidth : c.width, H = v ? v.videoHeight : c.height;
          return { el: c, stream: v ? v.srcObject : captureOf(c), W, H, rect: { x: 0, y: 0, w: W, h: H } };
        }),
      };
    }

    // Single picture: the largest visible video or canvas.
    let src = null, best = 0;
    for (const el of [...canvases, ...deepAll('video').filter((v) => v.videoWidth && isBig(v))]) {
      const r = el.getBoundingClientRect();
      const score = r.width * r.height;
      if (score > best) { best = score; src = el; }
    }
    if (!src) return { mode: null, list: [] };
    let W, H, stream;
    if (src.tagName === 'VIDEO') {
      W = src.videoWidth; H = src.videoHeight;
      stream = hasStream(src) ? src.srcObject : captureOf(src);
    } else {
      const v = pairVideos([src], videos)[0];
      W = v ? v.videoWidth : src.width; H = v ? v.videoHeight : src.height;
      stream = v ? v.srcObject : captureOf(src);
    }
    return { mode: 'single', W, H, list: computeRects(W, H).map((rect) => ({ el: src, stream, W, H, rect })) };
  }

  function computeRects(W, H) {
    const n = clamp(parseInt(settings.count, 10) || 1, 1, 8);
    const cols = (k) => Array.from({ length: k }, (_, i) => {
      const x = Math.round((i * W) / k), x2 = Math.round(((i + 1) * W) / k);
      return { x, y: 0, w: x2 - x, h: H };
    });
    const rows = (k) => Array.from({ length: k }, (_, i) => {
      const y = Math.round((i * H) / k), y2 = Math.round(((i + 1) * H) / k);
      return { x: 0, y, w: W, h: y2 - y };
    });
    switch (settings.layout) {
      case 'columns': return cols(n);
      case 'rows': return rows(n);
      case 'custom': {
        const r = parseCustom(settings.custom, W, H);
        return r.length ? r : [{ x: 0, y: 0, w: W, h: H }];
      }
      default: {
        // Guess from aspect ratio, assuming ~16:9 monitors.
        const nc = Math.round(W / H / (16 / 9));
        const nr = Math.round(H / W / (9 / 16));
        if (nc >= 2) return cols(Math.min(nc, 8));
        if (nr >= 2) return rows(Math.min(nr, 8));
        return [{ x: 0, y: 0, w: W, h: H }];
      }
    }
  }

  function parseCustom(text, W, H) {
    try {
      const arr = JSON.parse(text);
      if (!Array.isArray(arr)) return [];
      return arr
        .map((a) => (Array.isArray(a) ? { x: +a[0], y: +a[1], w: +a[2], h: +a[3] } : { x: +a.x, y: +a.y, w: +a.w, h: +a.h }))
        .filter((r) => [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w > 0 && r.h > 0)
        .map((r) => {
          const x = clamp(r.x, 0, W - 1), y = clamp(r.y, 0, H - 1);
          return { x, y, w: Math.min(r.w, W - x), h: Math.min(r.h, H - y) };
        });
    } catch { return []; }
  }

  function sortedDisplays() {
    return [...displays].sort((a, b) => a.bounds.left - b.bounds.left || a.bounds.top - b.bounds.top);
  }

  function displayFor(index) {
    const id = settings.assignments[index];
    if (id === 'none') return null;
    return displays.find((d) => d.id === id) || sortedDisplays()[index] || null;
  }

  // ---------------------------------------------------------------- main-tab layout
  //
  // CRD puts each display's canvas in its own cell of a CSS grid. To keep only one
  // display in the CRD tab, all cells are stacked in one cell sized to that display:
  // the chosen one visible on top, the others transparent underneath. The hidden
  // canvases keep their real size and position, so input aimed at them still works.
  // The stacking is isolated inside the grid so CRD's own overlays (the side-panel
  // arrow) still paint above the displays.

  let layoutStyle = null;
  let layoutActive = false;
  let layoutSig = '';
  let layoutGrid = null;

  function applyMainLayout() {
    const { mode, list } = getUnits();
    const idx = settings.mainDisplay;
    const containers = list.map((u) => u.el.parentElement);
    const grid = containers[0] && containers[0].parentElement;
    const ok = mode === 'multi' && idx >= 0 && idx < list.length && grid
      && containers.every((c) => c && c.parentElement === grid);

    const sig = ok ? JSON.stringify([idx, innerWidth, innerHeight, list.map((u) => [idOf(u.el), u.W, u.H])]) : '';
    if (sig === layoutSig) return;
    layoutSig = sig;
    layoutActive = ok;
    if (layoutGrid && layoutGrid !== grid) layoutGrid.style.removeProperty('--cursor-image');
    layoutGrid = ok ? grid : null;
    if (!layoutStyle) {
      layoutStyle = document.createElement('style');
      layoutStyle.id = 'crdmm-layout';
      (document.head || document.documentElement).appendChild(layoutStyle);
    }
    markLetterbox(ok ? grid : null);
    if (!ok) { layoutStyle.textContent = ''; return; }

    containers.forEach((c, i) => { c.dataset.crdmmUnit = String(i); });
    grid.dataset.crdmmGrid = '';
    // Each display keeps its own shape (a portrait display next to a landscape one
    // must not be stretched), fitted into the tab and centered in the shared cell.
    const fit = (u) => {
      const k = Math.min(innerWidth / u.W, innerHeight / u.H);
      return [(u.W * k).toFixed(2) + 'px', (u.H * k).toFixed(2) + 'px'];
    };
    const [w, h] = fit(list[idx]);
    layoutStyle.textContent = `
[data-crdmm-grid]{width:${w}!important;height:${h}!important;grid-template-columns:100%!important;grid-template-rows:100%!important;isolation:isolate!important}
[data-crdmm-unit]{grid-area:1/1/2/2!important;place-self:center!important;position:relative!important;z-index:1!important;opacity:0!important}
${list.map((u, i) => {
    const [uw, uh] = fit(u);
    return `[data-crdmm-unit="${i}"],[data-crdmm-unit="${i}"] canvas{width:${uw}!important;height:${uh}!important}`;
  }).join('\n')}
[data-crdmm-unit="${idx}"]{z-index:2!important;opacity:1!important}
[data-crdmm-black]{background:#000!important}`;
    updateCursor();
  }

  // The bars beside a single display (aspect ratio differs from the tab) show CRD's
  // gray background; paint every box from the grid up to the one filling the tab
  // black, like the popups.
  let letterboxed = [];
  function markLetterbox(grid) {
    for (const el of letterboxed) delete el.dataset.crdmmBlack;
    letterboxed = [];
    for (let el = grid; el && el !== document.body; el = el.parentElement) {
      el.dataset.crdmmBlack = '';
      letterboxed.push(el);
      const r = el.getBoundingClientRect();
      if (r.width >= innerWidth - 1 && r.height >= innerHeight - 1) break;
    }
  }

  // ---------------------------------------------------------------- remote cursor
  //
  // CRD shows the remote cursor as a CSS cursor: a --cursor-image variable holding
  // image-set(url(...) <R>x) <hotX> <hotY>, auto, where R = remote pixels per CSS pixel
  // for CRD's own canvas size. Wherever a display is drawn at another size (the
  // enlarged main-tab display, the popups) R and the hotspot are recomputed, or the
  // cursor comes out too small or too big. Popups don't get CRD's cursor at all, so
  // it's copied there, which also makes link hands, text beams etc. show up.

  let cursorHost = null;
  let cursorObserver = null;

  function findCursorHost() {
    if (cursorHost && cursorHost.isConnected) return cursorHost;
    const u = getUnits().list[0];
    let el = u && u.el;
    // Skip the grid: the extension sets its own (scaled) --cursor-image there.
    while (el && (!(el.style && el.style.getPropertyValue('--cursor-image')) || 'crdmmGrid' in el.dataset)) el = el.parentElement;
    cursorHost = el || null;
    if (cursorObserver) cursorObserver.disconnect();
    if (cursorHost) {
      cursorObserver = new MutationObserver(updateCursor);
      cursorObserver.observe(cursorHost, { attributes: true, attributeFilter: ['style'] });
    }
    return cursorHost;
  }

  const CURSOR_RE = /^\s*image-set\(([\s\S]*\))\s+([\d.]+)x\)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*,\s*([\w-]+)\s*$/;

  // pxPerRemote: CSS pixels one remote pixel takes up where the cursor will be shown.
  function scaleCursor(value, pxPerRemote) {
    const m = CURSOR_RE.exec(value);
    if (!m || !(pxPerRemote > 0)) return value || 'auto';
    const res = +m[2], newRes = 1 / pxPerRemote;
    const k = res / newRes; // hotspot is in CSS px of the image at its resolution
    return `image-set(${m[1]} ${newRes}x) ${(+m[3] * k).toFixed(2)} ${(+m[4] * k).toFixed(2)}, ${m[5]}`;
  }

  // CRD only shows the remote cursor while its desktop holds the focus
  // (".SaCab:focus-within .VCqmx { cursor: var(--cursor-image) }"). Focus often sits
  // elsewhere here (a pop-up, this extension's section) while CRD still takes input,
  // so the tab showed the default arrow over Word, Revit, SketchUp… Show it always.
  let cursorStyle = null;
  function markCursorTargets() {
    if (!cursorStyle || !cursorStyle.isConnected) {
      cursorStyle = document.createElement('style');
      cursorStyle.id = 'crdmm-cursor';
      cursorStyle.textContent = '[data-crdmm-cursor]{cursor:var(--cursor-image)}';
      (document.head || document.documentElement).appendChild(cursorStyle);
    }
    for (const u of getUnits().list) {
      const c = u.el.parentElement;
      if (c && !('crdmmCursor' in c.dataset)) c.dataset.crdmmCursor = '';
    }
  }

  function updateCursor() {
    const host = findCursorHost();
    if (!host) return;
    const value = host.style.getPropertyValue('--cursor-image');
    const { list } = getUnits();
    if (layoutGrid) {
      const m = list[settings.mainDisplay];
      const w = m && m.el.getBoundingClientRect().width;
      if (w) layoutGrid.style.setProperty('--cursor-image', scaleCursor(value, w / m.W));
    }
    for (const v of viewers.values()) v.setCursor && v.setCursor(value);
    if (dragCursorIndex !== null) applyDragCursor();
  }

  // ---------------------------------------------------------------- input
  //
  // CRD listens for mouse events on the document and for wheel/keyboard events on its
  // desktop container. It finds the remote display from the event target (a canvas
  // with data-stream-id) and the position from that canvas's on-screen rect, and does
  // not check isTrusted. So plain DOM events dispatched on a display's canvas reach
  // the host like real input, also for canvases hidden by the main-tab layout.

  // CRD's first input filter drops everything except clicks and drags while its
  // desktop doesn't have focus, and it loses focus as soon as the user clicks into a
  // viewer. So after each real blur, a focus event is replayed on the display's
  // container (the element CRD listens on) before the next forwarded input.
  let crdNeedsFocus = !document.hasFocus();
  window.addEventListener('blur', () => { crdNeedsFocus = true; });
  window.addEventListener('focus', () => { crdNeedsFocus = false; });
  function wakeCrd(el) {
    if (!crdNeedsFocus || !el.parentElement) return;
    crdNeedsFocus = false;
    el.parentElement.dispatchEvent(new FocusEvent('focus', { composed: true, view: window }));
  }

  const BUTTON_BITS = [1, 4, 2, 8, 16]; // MouseEvent.button -> MouseEvent.buttons bit
  // Lock keys matter too: CRD sends the CapsLock/NumLock state with every key event and
  // the host syncs to it, so a re-dispatched event without them would turn CapsLock off.
  // Synthetic releases (on blur) have no real event to read from: reuse the last known state.
  let locks = { modifierCapsLock: false, modifierNumLock: false, modifierScrollLock: false };
  const mods = (e) => {
    if (e.getModifierState) {
      locks = {
        modifierCapsLock: e.getModifierState('CapsLock'),
        modifierNumLock: e.getModifierState('NumLock'),
        modifierScrollLock: e.getModifierState('ScrollLock'),
      };
    }
    return { ctrlKey: !!e.ctrlKey, shiftKey: !!e.shiftKey, altKey: !!e.altKey, metaKey: !!e.metaKey, ...locks };
  };

  function fireMouse(el, type, p, e, button = 0) {
    wakeCrd(el);
    el.dispatchEvent(new MouseEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: p.x, clientY: p.y, screenX: window.screenX + p.x, screenY: window.screenY + p.y,
      button, buttons: e.buttons, ...mods(e),
    }));
  }

  function fireWheel(el, p, e) {
    wakeCrd(el);
    el.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: p.x, clientY: p.y, deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ, deltaMode: e.deltaMode,
      ...mods(e),
    }));
  }

  // CRD maps keys by KeyboardEvent.code (to USB codes), which survives re-dispatch.
  function fireKey(el, type, k, e) {
    wakeCrd(el);
    el.dispatchEvent(new KeyboardEvent(type, {
      bubbles: true, cancelable: true, composed: true, view: window,
      key: k.key, code: k.code, location: k.location, repeat: !!k.repeat, ...mods(e),
    }));
  }

  // ---------------------------------------------------------------- drags across displays
  //
  // While a mouse button is held, the OS keeps sending the mouse to the window where
  // the press started. Dragging a remote window from the CRD tab onto a display shown
  // in a popup (or back) would therefore pin the remote cursor to the first display's
  // edge. Instead, the pointer's screen position is located on whichever surface shows
  // a display there, and the event is re-targeted to that display's canvas.

  // Screen position of a window's content area: exact from a real event (screenX -
  // clientX), estimated from the window frame until one arrives.
  const originFrom = (e) => ({ x: e.screenX - e.clientX, y: e.screenY - e.clientY });
  function estimateOrigin(w) {
    const border = (w.outerWidth - w.innerWidth) / 2;
    return { x: w.screenX + border, y: w.screenY + (w.outerHeight - w.innerHeight) - border };
  }
  let mainOrigin = null;
  for (const t of ['mousemove', 'mousedown', 'mouseup']) {
    window.addEventListener(t, (e) => { if (e.isTrusted) mainOrigin = originFrom(e); }, true);
  }

  // Every place a remote display is visible right now, in screen coordinates.
  function surfaces() {
    const { list } = getUnits();
    const out = [];
    const mo = mainOrigin || estimateOrigin(window);
    list.forEach((u, i) => {
      if (layoutActive && i !== settings.mainDisplay) return;
      const r = contentRect(u.el);
      // In single-video mode all units share one element; show each unit's crop.
      const fx = r.width / u.W, fy = r.height / u.H;
      const s = { index: i, inTab: true,
        left: mo.x + r.left + u.rect.x * fx, top: mo.y + r.top + u.rect.y * fy, width: u.rect.w * fx, height: u.rect.h * fy };
      // A tab showing a single display owns its letterbox bars too.
      if (layoutActive) s.frame = { left: mo.x, top: mo.y, width: innerWidth, height: innerHeight };
      out.push(s);
    });
    for (const v of viewers.values()) {
      const u = list[v.index];
      if (v.win.closed || !v.geom || !u) continue;
      const o = v.origin || estimateOrigin(v.win);
      out.push({ index: v.index, inTab: false,
        left: o.x + v.geom.offX, top: o.y + v.geom.offY, width: u.rect.w * v.geom.s, height: u.rect.h * v.geom.s,
        frame: { left: o.x, top: o.y, width: v.win.innerWidth, height: v.win.innerHeight } });
    }
    return out;
  }

  // Screen point -> { el, p } to dispatch on in the CRD tab, or null if no display is there.
  // A point in a surface's letterbox bars (e.g. a 16:9 display on a 16:10 screen) is
  // clamped onto the picture's edge: pushing a dragged window to the very top of the
  // screen must land on the remote display's top edge (maximize), not miss it and
  // fall back to the CRD tab's display corner (quarter snap).
  const inside = (r, x, y) => x >= r.left && y >= r.top && x < r.left + r.width && y < r.top + r.height;
  function locateOnScreen(sx, sy) {
    const all = surfaces();
    const s = all.find((t) => inside(t, sx, sy)) || all.find((t) => t.frame && inside(t.frame, sx, sy));
    if (s) {
      sx = clamp(sx, s.left, s.left + s.width - 0.01);
      sy = clamp(sy, s.top, s.top + s.height - 0.01);
      const u = getUnits().list[s.index];
      const rx = u.rect.x + ((sx - s.left) / s.width) * u.rect.w;
      const ry = u.rect.y + ((sy - s.top) / s.height) * u.rect.h;
      const cr = contentRect(u.el);
      return { el: u.el, index: s.index, inTab: s.inTab, p: { x: cr.left + (rx / u.W) * cr.width, y: cr.top + (ry / u.H) * cr.height } };
    }
    return null;
  }

  // While the drag is held by the CRD tab, Windows shows the tab's cursor even over a
  // pop-up, and the pop-up gets no mouse events to change it. So while the pointer is
  // over a pop-up's display, the whole tab takes on the remote cursor, scaled for that
  // pop-up, and keeps following it as the remote shape changes.
  // Chrome picks that cursor from the element at the tab's edge where the pointer left,
  // e.g. a button in this extension's section (hand), so the rule has to reach into
  // the section's shadow root too: page styles don't.
  let dragCursorIndex = null, dragCursorStyle = null, dragCursorShadowStyle = null;
  function setDragCursor(index) {
    if (index === dragCursorIndex) return;
    dragCursorIndex = index;
    applyDragCursor();
  }
  function applyDragCursor() {
    if (dragCursorIndex === null) {
      if (dragCursorStyle) dragCursorStyle.textContent = '';
      if (dragCursorShadowStyle) dragCursorShadowStyle.textContent = '';
      return;
    }
    const host = findCursorHost();
    const value = host ? host.style.getPropertyValue('--cursor-image') : '';
    const v = viewers.get(dragCursorIndex);
    // Same size on screen as in the pop-up, also when the two screens use different
    // Windows scaling: one remote pixel = geom.s pop-up CSS px, in tab CSS px.
    const cursor = v && v.geom && !v.win.closed
      ? scaleCursor(value, v.geom.s * v.win.devicePixelRatio / devicePixelRatio) : (value || 'auto');
    if (!dragCursorStyle || !dragCursorStyle.isConnected) {
      dragCursorStyle = document.createElement('style');
      dragCursorStyle.id = 'crdmm-drag-cursor';
      (document.head || document.documentElement).appendChild(dragCursorStyle);
    }
    dragCursorStyle.textContent = `html,html *{cursor:${cursor}!important}`;
    const shadow = panelHost && panelHost.shadowRoot;
    if (shadow) {
      if (!dragCursorShadowStyle || dragCursorShadowStyle.parentNode !== shadow) {
        dragCursorShadowStyle = document.createElement('style');
        shadow.appendChild(dragCursorShadowStyle);
      }
      dragCursorShadowStyle.textContent = `*,*::before,*::after{cursor:${cursor}!important}`;
    }
  }

  // A real drag in the CRD tab that has left the tab's display for a popup's display.
  function redirectTabDrag(e) {
    if (!e.isTrusted) return; // incl. the events forwarded below: leave the cursor alone
    if (!viewers.size) return setDragCursor(null);
    if (e.type === 'mousemove' && !e.buttons) return setDragCursor(null);
    const t = locateOnScreen(e.screenX, e.screenY);
    if (!t || t.inTab) return setDragCursor(null); // still over the CRD tab: CRD handles it
    e.stopImmediatePropagation();
    e.preventDefault();
    setDragCursor(e.type === 'mouseup' ? null : t.index);
    fireMouse(t.el, e.type, t.p, e, e.button);
  }
  window.addEventListener('mousemove', redirectTabDrag, true);
  window.addEventListener('mouseup', redirectTabDrag, true);
  window.addEventListener('blur', () => setDragCursor(null));

  // ---------------------------------------------------------------- viewer windows

  const VIEWER_HTML = (n) => `<!doctype html><html><head><meta charset="utf-8">
<title>CRD · Display ${n}</title>
<style>
html,body{margin:0;height:100%;background:#000;overflow:hidden;user-select:none}
#stage{position:fixed;inset:0;touch-action:none}
#clip{position:absolute;overflow:hidden;background:#000}
#v{position:absolute;object-fit:fill;pointer-events:none}
#msg{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);max-width:70%;color:#ddd;
  font:14px/1.5 system-ui,sans-serif;text-align:center;padding:16px 20px;background:rgba(255,255,255,.08);
  border-radius:8px;display:none}
#note{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);max-width:70%;color:#fff;
  font:600 16px/1.5 system-ui,sans-serif;text-align:center;background:rgba(32,33,36,.92);padding:12px 18px;
  border-radius:8px;transition:opacity .6s;opacity:0;pointer-events:none}
#tag{position:fixed;top:12px;left:12px;color:#fff;font:600 13px system-ui,sans-serif;
  background:rgba(26,115,232,.92);padding:6px 10px;border-radius:6px;transition:opacity .6s;pointer-events:none}
</style></head><body>
<div id="stage"><div id="clip"><video id="v" autoplay muted playsinline disablepictureinpicture></video></div></div>
<div id="msg"></div><div id="tag">Remote display ${n}</div><div id="note"></div>
</body></html>`;

  function createViewer(index, win) {
    const doc = win.document;
    doc.open(); doc.write(VIEWER_HTML(index + 1)); doc.close();
    const $ = (id) => doc.getElementById(id);
    const v = $('v'), clip = $('clip'), stage = $('stage'), msg = $('msg');
    const viewer = { index, win, geom: null, sig: '', pressed: new Map(), buttons: 0, lastPoint: null };
    setTimeout(() => { $('tag').style.opacity = '0'; }, 2500);
    let noteTimer = 0, lastNote = '';
    const showNote = (text) => {
      if (text === lastNote) return; // only when the situation changes
      lastNote = text;
      const note = $('note');
      note.textContent = text; note.style.opacity = '1';
      clearTimeout(noteTimer);
      noteTimer = setTimeout(() => { note.style.opacity = '0'; }, 4000);
    };

    const showMsg = (t) => { msg.textContent = t; msg.style.display = 'block'; clip.style.display = 'none'; viewer.sig = ''; };
    const hideMsg = () => { msg.style.display = 'none'; clip.style.display = ''; };

    viewer.update = () => {
      const { list } = getUnits();
      const u = list[index];
      if (!u) {
        viewer.geom = null;
        showMsg(list.length
          ? `CRD currently has only ${list.length} display(s). Close this window or change the layout in the Multi-Monitor section of the CRD side panel.`
          : 'Waiting for the picture from Chrome Remote Desktop…');
        return;
      }
      if (!u.stream) { viewer.geom = null; showMsg('Couldn\'t get the video stream from the CRD page.'); return; }
      if (v.srcObject !== u.stream) { v.srcObject = u.stream; v.play().catch(() => {}); }
      hideMsg();

      const { rect, W, H } = u;
      const vw = win.innerWidth, vh = win.innerHeight;
      const sig = [vw, vh, W, H, rect.x, rect.y, rect.w, rect.h].join(',');
      if (sig === viewer.sig) return;
      viewer.sig = sig;
      const s = Math.min(vw / rect.w, vh / rect.h);
      const offX = (vw - rect.w * s) / 2, offY = (vh - rect.h * s) / 2;
      Object.assign(clip.style, { left: offX + 'px', top: offY + 'px', width: rect.w * s + 'px', height: rect.h * s + 'px' });
      Object.assign(v.style, { left: -rect.x * s + 'px', top: -rect.y * s + 'px', width: W * s + 'px', height: H * s + 'px' });
      viewer.geom = { s, offX, offY };
      updateCursor();
    };
    viewer.setCursor = (value) => {
      if (viewer.geom) stage.style.cursor = scaleCursor(value, viewer.geom.s);
    };

    // Viewer coordinates -> CSS pixels in the CRD tab, on the element showing this display.
    const toMain = (cx, cy) => {
      const g = viewer.geom, u = getUnits().list[index];
      if (!g || !u) return null;
      const { rect, W, H } = u;
      const sx = clamp(rect.x + (cx - g.offX) / g.s, rect.x, rect.x + rect.w - 0.01);
      const sy = clamp(rect.y + (cy - g.offY) / g.s, rect.y, rect.y + rect.h - 0.01);
      const cr = contentRect(u.el);
      return { x: cr.left + (sx / W) * cr.width, y: cr.top + (sy / H) * cr.height };
    };

    const target = () => { const u = getUnits().list[index]; return u ? u.el : null; };

    // CRD sends mouse events without modifier flags: the remote computer only knows Ctrl
    // (Shift, Alt, Win) is held from an earlier key press. That press is missing when the
    // key went down in another window (CRD releases all keys when its tab loses focus) or
    // its keyup was lost, so Ctrl+click would arrive as a plain click. Before each mouse
    // or wheel event, bring the remote modifiers in line with the event's flags.
    const MODIFIERS = [['ctrlKey', 'Control', 'ControlLeft'], ['shiftKey', 'Shift', 'ShiftLeft'],
      ['altKey', 'Alt', 'AltLeft'], ['metaKey', 'Meta', 'MetaLeft']];
    const syncModifiers = (el, e) => {
      const held = [...viewer.pressed.values()];
      if (held.some((k) => k.key === 'AltGraph')) return; // AltGr reports Ctrl+Alt
      for (const [flag, key, code] of MODIFIERS) {
        const down = held.filter((k) => k.key === key);
        if (e[flag] && !down.length) {
          const k = { key, code, location: 1 };
          viewer.pressed.set(code, k);
          fireKey(el, 'keydown', k, e);
        } else if (!e[flag] && down.length) {
          for (const k of down) { viewer.pressed.delete(k.code); fireKey(el, 'keyup', k, e); }
        }
      }
    };

    // Keys like Win, Alt+Tab, Alt+F4 or Ctrl+W normally go to Windows or Chrome before
    // the page sees them. The Keyboard Lock API captures them, but only while the page
    // itself is fullscreen (requestFullscreen, not F11), which needs a click or key press.
    // That page fullscreen is only layered on a window that Fullscreen Mode has already
    // made fullscreen, so clicking into a pop-up never changes its size.
    const lockKeys = () => {
      if (!settings.keyboardLock) {
        showNote('System keys aren\'t captured: "Send system keys" is off in the Multi-Monitor section.');
        return;
      }
      const covers = Math.abs(win.outerWidth - win.screen.width) < 2 && Math.abs(win.outerHeight - win.screen.height) < 2;
      if (!settings.fullscreenMode || !covers) {
        showNote('System keys go to this computer. Use "Enter Fullscreen Mode" in the Multi-Monitor section to send them to the remote one.');
        return;
      }
      const kb = win.navigator.keyboard;
      // Lock once per page fullscreen. Calling lock() again re-installs Chrome's key
      // hook, which forgets keys being held: with Ctrl down, every click would release
      // it on the remote computer, so Ctrl+click only worked once.
      if (doc.fullscreenElement && viewer.keysLocked) return;
      const ua = win.navigator.userActivation;
      if (!doc.fullscreenElement && ua && !ua.isActive) return; // needs a click or key press
      (doc.fullscreenElement ? Promise.resolve() : doc.documentElement.requestFullscreen({ navigationUI: 'hide' }))
        .then(() => {
          if (!kb || !kb.lock) throw new Error('this browser doesn\'t support Keyboard Lock');
          return kb.lock();
        })
        .then(() => { viewer.keysLocked = true; showNote('System keys captured · hold Esc to exit'); })
        .catch((err) => showNote('Couldn\'t capture system keys: ' + (err && err.message || err)));
    };

    const onPointer = (e) => {
      if (e.isTrusted) viewer.origin = originFrom(e);
      let p = toMain(e.clientX, e.clientY), el = target();
      if (!p || !el) return;
      e.preventDefault();
      // Dragging out of this popup (it keeps the pointer captured): follow the pointer
      // onto the display under it, if any.
      const g = viewer.geom, u = getUnits().list[index];
      const outside = e.clientX < g.offX || e.clientY < g.offY
        || e.clientX >= g.offX + u.rect.w * g.s || e.clientY >= g.offY + u.rect.h * g.s;
      if (outside && (e.buttons || e.type === 'pointerup')) {
        const t = locateOnScreen(e.screenX, e.screenY);
        if (t && t.index !== index) { el = t.el; p = t.p; }
      }
      viewer.lastPoint = p;
      viewer.lastEl = el;
      if (e.type !== 'pointermove' || e.button >= 0) syncModifiers(el, e);
      if (e.type === 'pointerdown') {
        lockKeys();
        try { stage.setPointerCapture(e.pointerId); } catch {}
        win.focus();
        fireMouse(el, 'mousedown', p, e, e.button);
      } else if (e.type === 'pointerup') {
        fireMouse(el, 'mouseup', p, e, e.button);
      } else if (e.button >= 0) {
        // A second button pressed/released while another is held arrives as pointermove.
        fireMouse(el, e.buttons & (BUTTON_BITS[e.button] || 0) ? 'mousedown' : 'mouseup', p, e, e.button);
      } else {
        fireMouse(el, 'mousemove', p, e);
      }
      viewer.buttons = e.buttons;
    };
    stage.addEventListener('pointerdown', onPointer);
    stage.addEventListener('pointermove', onPointer);
    stage.addEventListener('pointerup', onPointer);
    stage.addEventListener('contextmenu', (e) => e.preventDefault());
    stage.addEventListener('wheel', (e) => {
      const p = toMain(e.clientX, e.clientY), el = target();
      if (!p || !el) return;
      e.preventDefault();
      syncModifiers(el, e);
      fireWheel(el, p, e);
    }, { passive: false });

    win.addEventListener('keydown', (e) => {
      if (e.key === 'F11') return; // leave fullscreen toggle to the browser
      e.preventDefault();
      if (e.key === 'Escape' && !e.repeat) viewer.escDown = performance.now();
      if (e.key !== 'Escape' && !doc.fullscreenElement) lockKeys();
      const el = target();
      if (!el) return;
      const k = { key: e.key, code: e.code, location: e.location, repeat: e.repeat };
      viewer.pressed.set(e.code, k);
      fireKey(el, 'keydown', k, e);
    }, true);
    win.addEventListener('keyup', (e) => {
      if (e.key === 'F11') return;
      e.preventDefault();
      if (e.key === 'Escape') viewer.escDown = 0;
      const el = target();
      if (!el) return;
      viewer.pressed.delete(e.code);
      fireKey(el, 'keyup', { key: e.key, code: e.code, location: e.location }, e);
    }, true);
    // Losing focus mid-press would leave keys or buttons stuck on the remote machine.
    win.addEventListener('blur', () => {
      const el = target();
      if (el) {
        for (const k of viewer.pressed.values()) fireKey(el, 'keyup', k, {});
        if (viewer.buttons && viewer.lastPoint) {
          BUTTON_BITS.forEach((bit, button) => {
            if (viewer.buttons & bit) fireMouse(viewer.lastEl || el, 'mouseup', viewer.lastPoint, { buttons: 0 }, button);
          });
        }
      }
      viewer.pressed.clear();
      viewer.buttons = 0;
    });
    win.addEventListener('resize', () => { viewer.sig = ''; viewer.update(); });
    // Holding Esc ends the page fullscreen that keyboard lock needs. Treat that as
    // leaving Fullscreen Mode, for every window, as the hint in the panel says.
    doc.addEventListener('fullscreenchange', () => {
      if (!doc.fullscreenElement) viewer.keysLocked = false; // Chrome drops the lock with it
      if (!doc.fullscreenElement && heldEsc(viewer.escDown)) { viewer.escDown = 0; setFullscreenMode(false); }
    });
    win.addEventListener('pagehide', () => { viewers.delete(index); afterViewersChanged(); });

    viewer.update();
    return viewer;
  }

  function afterViewersChanged() {
    renderPanel(true);
  }

  async function openViewer(index) {
    const existing = viewers.get(index);
    if (existing && !existing.win.closed) { existing.win.focus(); return true; }
    if (!getUnits().list.length) { toast('No remote picture yet. Connect to the remote computer first.'); return false; }

    const disp = displayFor(index);
    // In Fullscreen Mode, this tab is fullscreen too (window level, so focusing the
    // pop-ups doesn't end it) and the pop-up opens fullscreen.
    if (settings.fullscreenMode) send({ type: 'fullscreenMode', on: true });
    await send({ type: 'expectViewer', bounds: disp ? disp.bounds : null, fullscreen: settings.fullscreenMode });
    const b = disp ? disp.bounds
      : { left: window.screenX + 40 * (index + 1), top: window.screenY + 40 * (index + 1), width: 1280, height: 720 };
    const win = window.open('', 'crdmm_viewer_' + index,
      `popup=yes,left=${b.left},top=${b.top},width=${b.width},height=${b.height}`);
    if (!win) {
      send({ type: 'cancelExpect' });
      toast('Chrome blocked the pop-up. Click the blocked pop-up icon in the address bar → "Always allow".');
      return false;
    }
    viewers.set(index, createViewer(index, win));
    renderPanel(true);
    return true;
  }

  function closeViewer(index) {
    const v = viewers.get(index);
    viewers.delete(index);
    if (v && !v.win.closed) v.win.close();
    afterViewersChanged();
  }

  async function openAll() {
    const n = getUnits().list.length;
    if (!n) { toast('No remote picture yet. Connect to the remote computer first.'); return; }
    for (let i = 0; i < n; i++) {
      if (layoutActive && i === settings.mainDisplay) continue; // already shown in this tab
      if (!(await openViewer(i))) break;
    }
  }

  function closeAll() { for (const i of [...viewers.keys()]) closeViewer(i); }

  window.addEventListener('pagehide', closeAll);

  // ---------------------------------------------------------------- control panel
  //
  // The controls live in a "Multi-Monitor" section of CRD's own side panel, built
  // from CRD's section classes so it looks and collapses like the native ones, and
  // re-inserted if CRD re-renders the panel. The controls themselves sit in a shadow
  // root, styled from CRD's text color so they follow its light/dark theme.

  const PANEL_CSS = `
:host{display:block;color:inherit;font:inherit}
.panel{--muted:color-mix(in srgb,currentColor 62%,transparent);--line:color-mix(in srgb,currentColor 22%,transparent);
  --field:var(--crdmm-field,#000);--acc:#1e88e5;--acc-fg:#fff;
  font-size:13px;line-height:1.45}
b{font-weight:600}
button{font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:6px;padding:5px 10px;cursor:pointer;
  transition:var(--crdmm-transition,background-color 200ms ease)}
button:hover{background:var(--crdmm-hover,#182b3b)}
button.primary{background:var(--acc);color:var(--acc-fg);border-color:var(--acc)}
button.primary:hover{background:var(--acc);filter:brightness(1.12)}
.body{padding:4px 0 12px;display:grid;grid-template-columns:minmax(0,1fr);gap:9px}
[hidden]{display:none!important}
.status{color:var(--muted)}
.status.warn{color:#f29900}
.row{display:flex;align-items:center;gap:8px;justify-content:space-between}
select,input,textarea{font:inherit;color:inherit;background:var(--field);border:1px solid var(--line);border-radius:6px;padding:4px 6px}
option{color:#202124;background:#fff}
select{max-width:180px}
input[type=number]{width:60px}
input[type=checkbox]{accent-color:var(--acc);width:16px;height:16px;margin:0}
textarea{width:100%;box-sizing:border-box;font-family:ui-monospace,Consolas,monospace;font-size:12px;resize:vertical}
.hint{color:var(--muted);font-size:12px}
#list{display:grid;gap:5px}
.mon{border:1px solid var(--line);border-radius:8px;padding:8px;display:grid;gap:6px}
.mon .top{display:flex;justify-content:space-between;align-items:center}
.mon .dim{color:var(--muted);font-size:12px}
.mon select{max-width:none;flex:1;min-width:0;width:0}
.mon button{flex:none}
.check{display:flex;gap:8px;align-items:center}
.actions{display:flex;gap:8px}.actions button{flex:1}
.toast{background:rgba(242,139,130,.18);color:#f28b82;border-radius:6px;padding:6px 8px;font-size:12px}
#winFs{position:relative;display:flex;align-items:center;justify-content:center;gap:6px}
.info{flex:none;box-sizing:border-box;width:15px;height:15px;border-radius:50%;border:1px solid var(--muted);color:var(--muted);
  display:inline-flex;align-items:center;justify-content:center;font-size:10px;font-weight:600;line-height:1;cursor:help}
.info:hover{color:inherit;border-color:currentColor}
.tip{display:none;position:absolute;right:-1px;bottom:calc(100% + 8px);z-index:10;width:max-content;max-width:280px;
  text-align:left;font-size:12px;line-height:1.5;font-weight:400;cursor:default;pointer-events:none;
  background:var(--field);border:1px solid var(--line);border-radius:6px;padding:8px 10px;box-shadow:0 2px 8px rgba(0,0,0,.4)}
.tip span{display:block}.tip span::before{content:"\\2022\\00a0\\00a0"}
.info:hover + .tip{display:block}
`;

  let section = null;

  function buildPanel() {
    section = document.createElement('section');
    section.className = 'MboOLb';
    section.id = 'crdmm-section';
    section.setAttribute('role', 'region');
    section.setAttribute('aria-label', 'Multi-Monitor');
    section.innerHTML = `
<div class="p1H7kc" tabindex="0" role="button" aria-label="Show/hide section: Multi-Monitor">
  <div class="ZznB6">Multi-Monitor</div>
  <div class="UdYC5e" title="Show/hide section"><span class="DPvwYc" aria-hidden="true">&#xE316;</span></div>
</div>
<div class="Hyjxyd"><div id="crdmm-host"></div></div>`;
    const header = section.querySelector('.p1H7kc');
    const toggle = () => { settings.collapsed = !settings.collapsed; save(); applyCollapsed(true); };
    header.addEventListener('click', toggle);
    header.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });

    panelHost = section.querySelector('#crdmm-host');
    const root = panelHost.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${PANEL_CSS}</style>
<div class="panel"><div class="body">
    <div class="status" id="status"></div>
    <label class="row" id="mainRow">This tab shows
      <select id="main"></select></label>
    <div id="toast" class="toast" hidden></div>
    <div id="layoutBox">
      <label class="row">Layout
        <select id="layout">
          <option value="auto">Automatic (by aspect ratio)</option>
          <option value="columns">Split into columns</option>
          <option value="rows">Split into rows</option>
          <option value="custom">Custom (JSON)</option>
        </select></label>
      <label class="row" id="countRow">Remote displays <input id="count" type="number" min="1" max="8"></label>
      <div id="customRow">
        <textarea id="custom" rows="3" placeholder="[[0,0,1920,1080],[1920,0,2560,1440]]"></textarea>
        <div class="hint">Each entry is [x, y, width, height] in source video pixels.</div>
      </div>
    </div>
    <div id="list"></div>
    <label class="check"><input type="checkbox" id="kl"> Send system keys (Win, Alt+Tab, Alt+F4, Ctrl+W…)</label>
    <div class="actions"><button id="openAll" class="primary">Open all</button><button id="closeAll">Close all</button></div>
    <button id="winFs"><span id="winFsLabel">Enter Fullscreen Mode</span><span class="info" aria-label="Help">i</span><span class="tip">
      <span>Alt+Shift+F: this tab and all pop-ups together</span>
      <span>Exit: hold Esc, or Alt+Shift+F</span>
      <span>System keys: click a window in this mode</span>
      <span>Don't use CRD's own Full-screen button</span>
      <span>Open all: allow pop-ups for this site</span>
    </span></button>
</div></div>`;
    const $ = (id) => root.getElementById(id);
    ui = {
      root, panel: root.querySelector('.panel'),
      status: $('status'), toast: $('toast'), layoutBox: $('layoutBox'), layout: $('layout'),
      count: $('count'), countRow: $('countRow'), custom: $('custom'), customRow: $('customRow'),
      list: $('list'), winFsLabel: $('winFsLabel'), kl: $('kl'), main: $('main'), mainRow: $('mainRow'), sig: '', mainSig: '',
    };
    $('openAll').onclick = openAll;
    // The click is a user gesture, so the page fullscreen + keyboard lock can start now.
    $('winFs').onclick = (e) => { if (!e.target.closest('.info')) setFullscreenMode(!settings.fullscreenMode); };
    $('closeAll').onclick = closeAll;
    ui.layout.onchange = () => { settings.layout = ui.layout.value; save(); refreshAll(); };
    ui.count.onchange = () => { settings.count = clamp(parseInt(ui.count.value, 10) || 1, 1, 8); save(); refreshAll(); };
    ui.custom.oninput = () => { settings.custom = ui.custom.value; save(); refreshAll(); };
    ui.main.onchange = () => { settings.mainDisplay = +ui.main.value; save(); refreshAll(); };
    ui.kl.onchange = () => { settings.keyboardLock = ui.kl.checked; save(); };
    ui.list.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-i]');
      if (!btn) return;
      const i = +btn.dataset.i;
      viewers.has(i) ? closeViewer(i) : openViewer(i);
    });
    ui.list.addEventListener('change', (e) => {
      const sel = e.target.closest('select[data-i]');
      if (!sel) return;
      settings.assignments = { ...settings.assignments, [sel.dataset.i]: sel.value };
      save();
    });
    // Keep keystrokes and clicks in the section away from the remote session.
    for (const t of ['keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'pointerdown', 'wheel']) {
      section.addEventListener(t, (e) => e.stopPropagation());
    }
    syncFields();
    applyCollapsed();
  }

  // CRD's side panel: the container holding its sections. After a dropped connection
  // CRD builds a new panel for the new session and may leave the old one in the page,
  // so take the newest one that has a "Displays" section.
  function findSidePanel() {
    const boxes = [...document.querySelectorAll('[jsname="j19Rqc"]')];
    const current = boxes.filter((b) => b.querySelector(':scope > section[aria-label="Displays"]')).pop() || boxes.pop();
    if (current) return current;
    const displays = [...document.querySelectorAll('section[aria-label="Displays"]')].pop();
    return displays && displays.parentElement;
  }

  // Put the section after CRD's "Displays" section (again, if CRD re-rendered or
  // replaced its panel).
  function ensureSection() {
    if (!section) return;
    const box = findSidePanel();
    if (!box || (section.isConnected && section.parentElement === box)) return;
    const displays = box.querySelector(':scope > section[aria-label="Displays"]');
    if (displays) displays.after(section); else box.appendChild(section);
    syncTheme();
  }

  // Buttons and fields use the fill of CRD's own buttons ("Upload file" / "Download file"),
  // black in the dark theme, so they follow its theme.
  function syncTheme() {
    const box = findSidePanel();
    if (!box || !panelHost) return;
    const native = [...box.querySelectorAll('button,[role="button"]')]
      .find((b) => !section.contains(b) && /^(upload|download) file$/i.test((b.textContent || '').trim()));
    if (!native) return;
    const st = getComputedStyle(native);
    const set = (name, value) => (value ? panelHost.style.setProperty(name, value) : panelHost.style.removeProperty(name));
    set('--crdmm-field', st.backgroundColor);
    // Hover fill and transition, as CRD's buttons have them. Lists of values (one per
    // property) are skipped, since the shorthand can't be rebuilt from them reliably.
    const single = (v) => v && !/,(?![^()]*\))/.test(v);
    set('--crdmm-transition', parseFloat(st.transitionDuration) > 0 && single(st.transitionDuration) && single(st.transitionTimingFunction)
      ? `background-color ${st.transitionDuration} ${st.transitionTimingFunction}${parseFloat(st.transitionDelay) ? ' ' + st.transitionDelay : ''}` : '');
    set('--crdmm-hover', nativeHoverFill(native));
  }

  // The background a ":hover" rule gives this button, read from CRD's own stylesheets.
  function nativeHoverFill(el) {
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; } // cross-origin sheet
      for (const r of rules) {
        if (!r.selectorText || !r.selectorText.includes(':hover') || !r.style.backgroundColor) continue;
        try {
          if (el.matches(r.selectorText.replace(/:hover/g, ''))) return r.style.backgroundColor;
        } catch {}
      }
    }
    return '';
  }

  // Same as CRD's own sections: a class on the section (turns the chevron) and a
  // 200 ms height transition on the body, ending in display:none when collapsed.
  let collapseTimer = 0;
  function applyCollapsed(animate = false) {
    if (!section) return;
    const body = section.querySelector('.Hyjxyd');
    const collapse = settings.collapsed;
    section.classList.toggle('q3lLfc', collapse);
    clearTimeout(collapseTimer);
    if (!animate || !section.getBoundingClientRect().width) {
      body.style.cssText = collapse ? 'display:none' : '';
      return;
    }
    const from = collapse ? body.scrollHeight : 0;
    body.style.cssText = `box-sizing:border-box;overflow:hidden;height:${from}px;transition:height 200ms`;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      body.style.height = collapse ? '0px' : body.scrollHeight + 'px';
    }));
    collapseTimer = setTimeout(() => { body.style.cssText = collapse ? 'height:0px;display:none' : ''; }, 200);
  }

  // CRD hides its side panel with display:none while it is closed, which throws away
  // the panel's scroll position. Remember it and put it back as the panel is shown,
  // before it is painted (ResizeObserver runs between layout and paint). CRD's own
  // scroll to the top on opening is stopped in page-hook.js.
  let panelScroller = null, panelScroll = 0, panelShown = false;
  const panelObserver = new ResizeObserver(() => {
    const sc = panelScroller;
    if (!sc) return;
    const shown = sc.clientHeight > 0;
    if (shown && !panelShown) sc.scrollTop = panelScroll;
    panelShown = shown;
  });
  function watchPanelScroll() {
    const box = findSidePanel();
    let sc = box;
    while (sc && sc !== document.body && !/(auto|scroll)/.test(getComputedStyle(sc).overflowY)) sc = sc.parentElement;
    if (!sc || sc === document.body || sc === panelScroller) return;
    if (panelScroller) panelObserver.unobserve(panelScroller);
    panelScroller = sc;
    panelShown = sc.clientHeight > 0;
    panelObserver.observe(sc);
    sc.addEventListener('scroll', () => { if (sc.clientHeight) panelScroll = sc.scrollTop; }, { passive: true });
  }

  // Open CRD's side panel and bring the section into view (extension icon / Alt+Shift+M).
  function revealSection() {
    ensureSection();
    if (!section || !section.isConnected) { notify('CRD\'s side panel isn\'t there yet. Connect to the remote computer first.'); return; }
    if (settings.collapsed) { settings.collapsed = false; save(); applyCollapsed(true); }
    if (!section.getBoundingClientRect().width) {
      const arrow = document.querySelector('span.DPvwYc.A469B');
      const opener = arrow && (arrow.closest('[jsaction]') || arrow.parentElement);
      if (opener) opener.click();
    }
    setTimeout(() => section.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 300);
  }

  function syncFields() {
    if (!ui) return;
    ui.layout.value = settings.layout;
    ui.count.value = settings.count;
    ui.custom.value = settings.custom;
    ui.winFsLabel.textContent = settings.fullscreenMode ? 'Exit Fullscreen Mode' : 'Enter Fullscreen Mode';
    ui.kl.checked = settings.keyboardLock;
  }

  // Messages that need attention even with the side panel closed: shown in the
  // section and, briefly, as a small floating notice.
  let toastTimer = 0;
  let notice = null;
  function notify(text) {
    if (ui) { ui.toast.textContent = text; ui.toast.hidden = false; }
    if (!notice) {
      notice = document.createElement('div');
      notice.style.cssText = 'position:fixed;inset:auto auto 24px 50%;transform:translateX(-50%);margin:0;max-width:60vw;'
        + 'padding:10px 16px;border:0;border-radius:8px;background:#3c4043;color:#fff;'
        + 'font:13px/1.45 system-ui,"Segoe UI",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.3);z-index:2147483647';
      if (typeof notice.showPopover === 'function') notice.popover = 'manual'; // stays above fullscreen content
      document.documentElement.appendChild(notice);
    }
    notice.textContent = text;
    notice.style.display = 'block';
    try { if (notice.popover && !notice.matches(':popover-open')) notice.showPopover(); } catch {}
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (ui) ui.toast.hidden = true;
      try { if (notice.popover) notice.hidePopover(); } catch {}
      notice.style.display = 'none';
    }, 8000);
  }
  const toast = notify;

  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  function renderPanel(force = false) {
    if (!ui) return;
    const { mode, list, W, H } = getUnits();

    ui.layoutBox.hidden = mode !== 'single';
    ui.mainRow.hidden = mode !== 'multi';
    const mainSig = list.length + ':' + settings.mainDisplay;
    if (mode === 'multi' && mainSig !== ui.mainSig && ui.root.activeElement !== ui.main) {
      ui.mainSig = mainSig;
      ui.main.innerHTML = '<option value="-1">All displays (like stock CRD)</option>'
        + list.map((_, i) => `<option value="${i}">Only remote display ${i + 1}</option>`).join('');
      ui.main.value = String(settings.mainDisplay < list.length ? settings.mainDisplay : -1);
    }
    ui.countRow.hidden = !(settings.layout === 'columns' || settings.layout === 'rows');
    ui.customRow.hidden = settings.layout !== 'custom';

    if (!mode) {
      ui.status.className = 'status warn';
      ui.status.textContent = 'No remote picture yet. Connect to the remote computer.';
    } else if (mode === 'multi') {
      ui.status.className = 'status';
      ui.status.textContent = `CRD is showing ${list.length} remote displays.`;
    } else if (list.length === 1 && settings.layout === 'auto') {
      ui.status.className = 'status warn';
      ui.status.textContent = `Only 1 display found (${W}×${H}). In the CRD side panel, under Displays, choose "Show all displays".`;
    } else {
      ui.status.className = 'status';
      ui.status.textContent = `One ${W}×${H} picture, split into ${list.length} displays.`;
    }

    const sig = JSON.stringify([list.map((u) => [u.W, u.H, u.rect]), displays.map((d) => d.id), [...viewers.keys()], settings.assignments, layoutActive && settings.mainDisplay]);
    if (!force && sig === ui.sig) return;
    if (ui.root.activeElement && ui.root.activeElement.tagName === 'SELECT') return; // don't yank an open dropdown
    ui.sig = sig;

    const sorted = sortedDisplays();
    ui.list.innerHTML = list.map((u, i) => {
      const cur = displayFor(i);
      const opts = [`<option value="none"${settings.assignments[i] === 'none' ? ' selected' : ''}>Don't place</option>`]
        .concat(sorted.map((d, k) => {
          const label = `${k + 1}. ${d.name || 'Display'} ${d.bounds.width}×${d.bounds.height}${d.isPrimary ? ' (primary)' : ''}`;
          return `<option value="${esc(d.id)}"${cur && cur.id === d.id ? ' selected' : ''}>${esc(label)}</option>`;
        })).join('');
      const open = viewers.has(i);
      const inTab = layoutActive && i === settings.mainDisplay;
      const dim = (inTab ? 'in this tab · ' : '')
        + (mode === 'multi' ? `${u.W}×${u.H}` : `${u.rect.w}×${u.rect.h} @ ${u.rect.x},${u.rect.y}`);
      return `<div class="mon"><div class="top"><b>Remote display ${i + 1}</b><span class="dim">${dim}</span></div>
        <div class="row"><select data-i="${i}" title="Which local screen to show it on">${opts}</select>
        <button data-i="${i}"${open ? '' : ' class="primary"'}>${open ? 'Close' : 'Open'}</button></div></div>`;
    }).join('');
  }

  function refreshAll() {
    unitCache.t = 0;
    layoutSig = 'stale';
    applyMainLayout();
    for (const v of viewers.values()) { v.sig = ''; v.update(); }
    renderPanel(true);
  }

  // ---------------------------------------------------------------- wiring

  // ---------------------------------------------------------------- tab fullscreen
  //
  // Window fullscreen (background.js) survives focusing a viewer, but leaves system
  // keys (Win, Alt+Tab…) to the local OS while CRD also forwards them. Keyboard Lock
  // fixes that but needs the page's own fullscreen, which Chrome drops whenever a
  // viewer gets focus. So the page fullscreen + lock is layered on top and re-entered
  // on the next click or key press in this tab.

  // Fullscreen Mode: this tab's window and all pop-ups are fullscreen together
  // (background.js does the windows). The mode is remembered in the settings.
  function setFullscreenMode(on) {
    applyFullscreenMode(on);
    send({ type: 'fullscreenMode', on });
  }
  function applyFullscreenMode(on) {
    if (settings.fullscreenMode !== on) { settings.fullscreenMode = on; save(); }
    syncFields();
    if (on) lockTabKeys();
    else {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      for (const v of viewers.values()) {
        const d = !v.win.closed && v.win.document;
        if (d && d.fullscreenElement) d.exitFullscreen().catch(() => {});
      }
    }
  }
  // True when this window covers its whole screen, whatever made it so.
  const windowCoversScreen = () => Math.abs(window.outerWidth - screen.width) < 2 && Math.abs(window.outerHeight - screen.height) < 2;
  function lockTabKeys() {
    if (!settings.fullscreenMode || !settings.keyboardLock || document.fullscreenElement || !windowCoversScreen()) return;
    // requestFullscreen needs a click or key press; without one Chrome logs an error.
    if (navigator.userActivation && !navigator.userActivation.isActive) return;
    document.documentElement.requestFullscreen({ navigationUI: 'hide' })
      .then(() => navigator.keyboard && navigator.keyboard.lock && navigator.keyboard.lock())
      .catch(() => {});
  }
  // Chrome also ends the page fullscreen by itself (e.g. when a pop-up gets focus), so
  // only a page fullscreen that ends while Esc is held means the user wants out.
  const heldEsc = (since) => since > 0 && performance.now() - since > 1000;
  let tabEscDown = 0;
  window.addEventListener('pointerdown', (e) => { if (e.isTrusted) lockTabKeys(); }, true);
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted) return;
    if (e.key === 'Escape') { if (!e.repeat) tabEscDown = performance.now(); } else lockTabKeys();
  }, true);
  window.addEventListener('keyup', (e) => { if (e.key === 'Escape') tabEscDown = 0; }, true);
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && settings.fullscreenMode && heldEsc(tabEscDown)) { tabEscDown = 0; setFullscreenMode(false); }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg.type === 'fullscreenMode') applyFullscreenMode(msg.on);
    if (msg.type === 'toggleFullscreenMode') setFullscreenMode(!settings.fullscreenMode);
    if (msg.type !== 'togglePanel') return;
    revealSection();
    renderPanel(true);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes[KEY]) return;
    const wasCollapsed = settings.collapsed;
    settings = { ...DEFAULTS, ...changes[KEY].newValue };
    syncFields(); refreshAll();
    // Our own saves come back here too; don't cut a running collapse animation short.
    if (settings.collapsed !== wasCollapsed) applyCollapsed();
  });

  // Text CRD copies from the remote machine (see page-hook.js). CRD writes it with the
  // page's Clipboard API, which fails while a pop-up has focus, so write it from the focused
  // pop-up. Pop-ups are same-origin with this page, so they may use the Clipboard API too.
  window.addEventListener('crdmm-clipboard', (e) => {
    const text = e.detail;
    if (typeof text !== 'string' || document.hasFocus()) return; // the tab can do it itself
    const v = [...viewers.values()].find((x) => !x.win.closed && x.win.document.hasFocus());
    if (!v) return;
    const d = v.win.document;
    v.win.navigator.clipboard.writeText(text).catch(() => {
      const ta = d.createElement('textarea');
      ta.value = text; d.body.appendChild(ta); ta.select();
      try { d.execCommand('copy'); } catch {}
      ta.remove();
    });
  });

  async function loadDisplays() {
    const list = await send({ type: 'getDisplays' });
    if (Array.isArray(list)) displays = list;
  }

  async function init() {
    try {
      const stored = await chrome.storage.local.get(KEY);
      settings = { ...DEFAULTS, ...(stored[KEY] || {}) };
    } catch {}
    await loadDisplays();
    buildPanel();
    ensureSection();
    applyMainLayout();
    renderPanel(true);
    window.addEventListener('resize', applyMainLayout);
    console.info('[CRD-MM] ready · build', BUILD, '· local screens:', displays.length);

    // Each step runs on its own, so one that throws (e.g. while CRD tears down a
    // dropped session) can't keep the others, like putting the section back, from running.
    const step = (fn) => { try { fn(); } catch (e) { console.warn('[CRD-MM]', e); } };
    let tick = 0;
    setInterval(() => {
      tick++;
      for (const [i, v] of viewers) {
        step(() => {
          if (v.win.closed) { viewers.delete(i); afterViewersChanged(); } else v.update();
        });
      }
      step(ensureSection);
      step(watchPanelScroll);
      step(applyMainLayout);
      step(markCursorTargets);
      if (tick % 4 === 0) step(syncTheme);
      if (tick % 2 === 0) step(renderPanel);
      if (tick % 10 === 0) loadDisplays();
    }, 500);
  }

  init();
})();
