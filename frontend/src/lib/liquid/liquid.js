/* eslint-disable */
// @ts-nocheck
/* 液态玻璃引擎：从样稿 02 仪表盘样稿/assets/liquid.js 原样移植（版本四「浮层」）。
   落地时改了四处：动效默认跟随系统「减少动效」；去掉样稿专用的地址参数；DOM 变动后的重扫合并到一次微任务；
   透镜选中块会自己盯着 aria-pressed / aria-current / aria-checked，React 换了选中项它跟着滑过去；另加 autoLens。
   Liquid-glass engine ported verbatim from the sample. Changes: motion follows the OS setting; no sample-only URL
   params; DOM rescans coalesced into one microtask; lenses watch aria state so React-driven selection slides; autoLens. */
/* ══════════════════════════════════════════════════════════════════════════
   液态玻璃 · 第三轮（版本四用）

   和上一轮的 glass.js 比，换了三样东西：
   1. 折射用的位移图不再「按这块玻璃的尺寸画一整张」，而是拆成四个角、四条边。
      玻璃变大变小时只挪这八块的位置、不重画，所以变形的每一帧边缘的弯折都是对的
      ——菜单从按钮里长出来、下单条展开成面板，靠的就是这个。
   2. 控件平时是实心的，按住才浮起来变成一颗透镜（开关、滑杆、分段选中块、滑动确认）。
   3. 按钮有弹性：悬停微微鼓起，按下更鼓，拖着走会被拉长，松手弹回。

   折射仍然只有 Chromium 内核能显示（SVG 滤镜挂在 backdrop-filter 上）；
   Safari / Firefox 自动退回「模糊 + 高光描边」，交互和变形照常。地址带 lg=0 可强制看降级。

   用法：
     <div data-lq="bar">…</div>                标记一块玻璃，LQ.mount() 接管
     LQ.auto('.btn.primary', 'pill', {…})      之后才出现的元素，按选择器自动接管
     LQ.lens(track, { items: 'a' })            透镜选中块
     LQ.toggle(el, { onChange })               开关
     LQ.slider(el, { min, max, step, value })  滑杆
     LQ.confirm(el, { onConfirm })             滑动确认
     LQ.pop({ trigger, render, … })            从触发它的那块玻璃里长出来的面板
   ══════════════════════════════════════════════════════════════════════════ */
import { planFlight, sampleFlight, flightLength } from './flight';
import { createMapCache } from './mapCache';
import { dilute, mixTint } from './tint';
(function (g) {
  'use strict';
  var doc = document, root = doc.documentElement;
  var NS = 'http://www.w3.org/2000/svg', XL = 'http://www.w3.org/1999/xlink';
  function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function smooth(a, b, t) { t = clamp((t - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); }
  function now() { return g.performance && performance.now ? performance.now() : Date.now(); }
  function val(v, arg) { return typeof v === 'function' ? v(arg) : v; }

  var ua = navigator.userAgent, cr = /Chrom(?:e|ium)\/(\d+)/.exec(ua);
  var REFRACT = !!cr && Number(cr[1]) >= 76 && !/Firefox\/|CriOS\/|FxiOS\//.test(ua)
    && !!(g.CSS && CSS.supports && CSS.supports('backdrop-filter', 'blur(1px)'));
  

  /* 动效：这份样稿就是拿来看动效的，所以默认播放。系统开着「减少动效」时页面上会说明，并给一个一键关掉的开关；
     地址里带 motion=0 / motion=1 也行。选过之后记在本机，几个版本通用。真正落地时要反过来：默认跟随系统。 */
  var SYS_CALM = !!(g.matchMedia && g.matchMedia('(prefers-reduced-motion: reduce)').matches), MPREF = null, mq = null;
  var CALM = false;
  try { CALM = g.localStorage.getItem('sl-motion') === '0'; } catch (e) { CALM = false; }   // 2.0：默认播放，偏好里可关 / plays by default; off in preferences
  function chooseMotion(on) {
    var v = on ? '1' : '0', kept = false;
    try { g.localStorage.setItem('sl-motion', v); kept = g.localStorage.getItem('sl-motion') === v; } catch (e) { kept = false; }
    if (!kept || mq) {   /* 记不住（有的浏览器不让本地文件存东西）就写进地址里 */
      var h = (g.location.hash || '').replace(/^#/, '').split('&').filter(function (p) { return p && !/^motion=/.test(p); });
      h.push('motion=' + v);
      g.location.hash = h.join('&');
    }
    if (on === CALM) g.location.reload();
  }
  root.classList.add(REFRACT ? 'lq-refract' : 'lq-flat');
  root.classList.toggle('motion-ok', !CALM);
  root.classList.toggle('lq-calm', CALM);

  /* 每种玻璃件的光学参数：bezel 弧面宽度（px），depth 边缘最大位移（px），mag 中央放大，
     disp 色散（蓝光比红光多弯多少；要多算两遍，只给小件用），tone 透过它看到的东西染上的颜色 */
  var PRESETS = {
    bar: { bezel: 20, depth: 24, mag: 0, disp: 0.05 },
    pill: { bezel: 14, depth: 15, mag: 0, disp: 0.06 },
    panel: { bezel: 22, depth: 20, mag: 0, disp: 0, pad: 0 },
    tip: { bezel: 12, depth: 12, mag: 0, disp: 0.05 },
    lens: { bezel: 9, depth: 7, mag: 0.08, disp: 0, curve: 4, pad: 2, tone: [0.9, 0.86, 1] },   // 压在字和图标上：只有最外面一圈在弯，中间是干净的放大；不做色散。整颗都弯的话，图标和字会被甩成一团
    knob: { bezel: 999, depth: 11, mag: 0.16, disp: 0.06, pad: 0 },
    nub: { bezel: 999, depth: 5, mag: 0.12, disp: 0.03, pad: 0 }   // 压在一条细轨道上的小滑块：弯得太狠，轨道会在里面裂成两道，所以收着点
  };

  /* ───────── 一个共用的动画循环 ───────── */
  var tasks = [], rafId = 0, lastT = 0;
  /* 慢放：地址带 slow=4 就把所有弹簧放慢 4 倍（变形、透镜、按钮的弹性都跟着慢），方便看清楚中间过程 */
  var SLOW = 1;
  function frame(t) {
    rafId = 0;
    var dt = (lastT ? Math.min(0.034, (t - lastT) / 1000) : 0.016) / SLOW;
    lastT = t;
    for (var i = tasks.length - 1; i >= 0; i--) {
      var keep = false;
      try { keep = tasks[i](dt, t); } catch (e) { console.error(e); }
      if (!keep) tasks.splice(i, 1);
    }
    if (tasks.length) rafId = g.requestAnimationFrame(frame); else lastT = 0;
  }
  /* 弹窗长大 / 收回的这半秒多，节日常驻动画（雪、花瓣、烟花）先停一下：它们每画一帧，上面所有玻璃（包括正在长大的弹窗）都要重算一次模糊，
     弹窗就一卡一卡的。雪落得很慢，停半秒看不出来。LQ.hold(ms) 给其它自己做动画的弹窗用，LQ.busy() 给节日动画查。
     While a popup grows or shrinks (~0.5 s) the festival ambient scene holds still: each frame it draws makes every glass above it,
     the growing popup included, re-blur, and the popup stutters. Slow snow pausing for half a second is not visible.
     LQ.hold(ms) is for popups that animate themselves; LQ.busy() is what the ambient loops check. */
  var holdUntil = 0;
  function hold(ms) { var t = now() + (ms || 500); if (t > holdUntil) holdUntil = t; }
  function busy() { return now() < holdUntil; }
  function run(fn) { if (tasks.indexOf(fn) < 0) tasks.push(fn); if (!rafId) rafId = g.requestAnimationFrame(frame); }

  /* 弹簧：w 是快慢（弧度 / 秒），z 是阻尼比（1 = 不回弹，越小弹得越多）。用解析解算，掉帧也不会炸 */
  function Spring(x, w, z, eps) { this.x = this.to = x || 0; this.v = 0; this.w = w || 16; this.z = z == null ? 1 : z; this.eps = eps || 0.001; }
  Spring.prototype.step = function (dt) {
    if (CALM) { this.x = this.to; this.v = 0; return false; }
    var w = this.w, z = this.z, x0 = this.x - this.to, v0 = this.v, e, B;
    if (z < 0.999) {
      var wd = w * Math.sqrt(1 - z * z), c = Math.cos(wd * dt), s = Math.sin(wd * dt);
      e = Math.exp(-z * w * dt); B = (v0 + z * w * x0) / wd;
      this.x = this.to + e * (x0 * c + B * s);
      this.v = e * ((B * wd - z * w * x0) * c - (x0 * wd + z * w * B) * s);
    } else {
      e = Math.exp(-w * dt); B = v0 + w * x0;
      this.x = this.to + e * (x0 + B * dt);
      this.v = e * (v0 - w * B * dt);
    }
    if (Math.abs(this.x - this.to) < this.eps && Math.abs(this.v) < this.eps * 30) { this.x = this.to; this.v = 0; return false; }
    return true;
  };
  Spring.prototype.snap = function (v) { this.x = this.to = v; this.v = 0; };
  Spring.prototype.tune = function (w, z) { this.w = w; this.z = z; };

  /* ───────── 折射曲线：凸面（超椭圆）玻璃边缘，从外沿 t=0 到平顶 t=1 的位移量 ─────────
     p 是超椭圆的指数：2 是正圆弧（整圈都在弯，像一颗水滴），4 是方圆（只有最外沿几个像素在弯）。折射率 1.5。 */
  function makeLUT(p) {
    var N = 256, out = new Float32Array(N), ior = 1.5, thick = 1.15, base = 0.34, max = 0, i;
    for (i = 0; i < N; i++) {
      var t = (i + 0.5) / N, u = 1 - t, up = Math.pow(u, p);
      var f = Math.pow(1 - up, 1 / p);
      var slope = Math.pow(u, p - 1) / Math.pow(1 - up, (p - 1) / p) * thick;
      var a1 = Math.atan(slope), a2 = Math.asin(Math.sin(a1) / ior);
      out[i] = (f * thick + base) * Math.tan(a1 - a2);
      if (out[i] > max) max = out[i];
    }
    for (i = 0; i < N; i++) out[i] /= max;
    return out;
  }
  var CURVE = 3, LUTS = {};
  function lutFor(p) { p = p || CURVE; return LUTS[p] || (LUTS[p] = makeLUT(p)); }

  /* ───────── 位移图的零件：四个角、四条边（R 通道存横向、G 通道存纵向，128 = 不动）─────────
     角块画的是「这个角附近真实的折射场」，边条只有一个像素宽、沿着边拉长。玻璃改尺寸时只要挪它们的位置。 */
  var TILES = {}, RAMPS = null, NAMES = ['t', 'b', 'l', 'r', 'tl', 'tr', 'bl', 'br'];
  /* 这些小图只跟圆角、边宽、曲线有关，每一页算出来都一样。样稿每换一页是一份新文档，所以算过的存在这次会话里，下一页直接拿；
     画的时候用不走显卡的画布（willReadFrequently）：走显卡的话每转一张 PNG 都要从显卡读回一次，一页一百多张要 150–200 毫秒，换页就卡在这里。 */
  var STORE_KEY = 'lq-maps-1', store = null, storeT = 0;
  function saved() { if (!store) { try { store = JSON.parse(g.sessionStorage.getItem(STORE_KEY)) || {}; } catch (e) { store = {}; } } return store; }
  function keep(key, val) { saved()[key] = val; if (storeT) return; storeT = setTimeout(function () { storeT = 0; try { g.sessionStorage.setItem(STORE_KEY, JSON.stringify(store)); } catch (e) {} }, 300); }
  function png(w, h, fn) {
    var c = doc.createElement('canvas');
    c.width = w; c.height = h;
    var ctx = c.getContext('2d', { willReadFrequently: true }), img = ctx.createImageData(w, h), d = img.data, k = 0;
    for (var y = 0; y < h; y++) for (var x = 0; x < w; x++, k += 4) { var f = fn(x, y); d[k] = 128 + f[0] * 127; d[k + 1] = 128 + f[1] * 127; d[k + 2] = 128; d[k + 3] = 255; }
    ctx.putImageData(img, 0, 0);
    return c.toDataURL('image/png');
  }
  /* 载入过的零件图留着：定形以后要把它们画到一张画布上（见 bake）/ keep the loaded tile images: bake() draws them onto one canvas */
  var IMGS = {};
  function imgOf(u) { var im = IMGS[u]; if (!im) { im = IMGS[u] = new Image(); im.src = u; } return im; }
  function preload(urls, done) {
    var left = urls.length;
    function one() { if (--left === 0) done(); }
    urls.forEach(function (u) {
      var im = imgOf(u);
      if (im.complete && im.naturalWidth) one(); else { im.addEventListener('load', one); im.addEventListener('error', one); }
    });
  }
  function makeTiles(r, b, curve) {
    curve = curve || CURVE;
    var key = r + '/' + b + '/' + curve;
    if (TILES[key]) return TILES[key];
    var c = Math.max(r, b), n = c + 1, LUT = lutFor(curve), N = LUT.length;
    function prof(d) { return d < 0 || d >= b ? 0 : LUT[Math.min(N - 1, (d / b * N) | 0)]; }
    function corner(x, y) {   // x、y：到左边、上边的距离。返回这一点的取样偏移（往玻璃里面取）
      var qx = r - x, qy = r - y, m;
      if (qx > 0 && qy > 0) { var l = Math.sqrt(qx * qx + qy * qy) || 1; m = prof(r - l); return [qx / l * m, qy / l * m]; }
      if (x < y) return [prof(x), 0];
      return [0, prof(y)];
    }
    var had = saved()['t' + key];
    var T = TILES[key] = { key: key, r: r, b: b, c: c, n: n, ready: false, wait: [], url: had || {
      tl: png(n, n, function (x, y) { return corner(x + 0.5, y + 0.5); }),
      tr: png(n, n, function (x, y) { var f = corner(n - x - 0.5, y + 0.5); return [-f[0], f[1]]; }),
      bl: png(n, n, function (x, y) { var f = corner(x + 0.5, n - y - 0.5); return [f[0], -f[1]]; }),
      br: png(n, n, function (x, y) { var f = corner(n - x - 0.5, n - y - 0.5); return [-f[0], -f[1]]; }),
      t: png(1, b, function (x, y) { return [0, prof(y + 0.5)]; }),
      b: png(1, b, function (x, y) { return [0, -prof(b - y - 0.5)]; }),
      l: png(b, 1, function (x) { return [prof(x + 0.5), 0]; }),
      r: png(b, 1, function (x) { return [-prof(b - x - 0.5), 0]; })
    } };
    if (!had) keep('t' + key, T.url);
    preload(NAMES.map(function (nm) { return T.url[nm]; }), function () { T.ready = true; var w = T.wait; T.wait = []; w.forEach(function (fn) { fn(); }); });
    return T;
  }
  /* 中央放大用的两条渐变（从 255 匀速降到 0）：拉到多大都还是一条直线，放大多少交给滤镜里的系数去调 */
  function ramps() {
    if (!RAMPS) {
      var had = saved().ramps;
      RAMPS = { ready: false, wait: [], x: had ? had.x : png(256, 1, function (x) { return [(127 - x) / 127, 0]; }), y: had ? had.y : png(1, 256, function (x, y) { return [0, (127 - y) / 127]; }) };
      if (!had) keep('ramps', { x: RAMPS.x, y: RAMPS.y });
      preload([RAMPS.x, RAMPS.y], function () { RAMPS.ready = true; var w = RAMPS.wait; RAMPS.wait = []; w.forEach(function (fn) { fn(); }); });
    }
    return RAMPS;
  }
  function whenReady(res, fn) { if (res.ready) fn(); else res.wait.push(fn); }

  /* ───────── 每块玻璃一个滤镜 ───────── */
  var svg = null, seq = 0, items = [], byEl = g.WeakMap ? new WeakMap() : null, ro = null;
  function sv(tag, attrs, parent) {
    var n = doc.createElementNS(NS, tag);
    if (attrs) for (var k in attrs) n.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(n);
    return n;
  }
  function href(n, url) { n.setAttribute('href', url); n.setAttributeNS(XL, 'xlink:href', url); }
  function ensureSvg() {
    if (svg) return;
    svg = sv('svg', { 'aria-hidden': 'true', 'class': 'lq-defs' });
    svg.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
    doc.body.appendChild(svg);
  }
  /* 旧内核（Chrome 87 / Safari 13 及更早）不认 :where()，v2-liquid.css 里「.lq 默认 position: relative」那一条整条失效，
     玻璃体就会按外层定位、盖住一大片。只在这些内核上逐个补：静态定位的改成 relative。
     Old engines drop the :where() rule that makes .lq position:relative; patch static elements one by one there only. */
  var WHERE = false;
  try { WHERE = !!(g.CSS && CSS.supports && CSS.supports('selector(:where(a))')); } catch (e) { WHERE = false; }
  function unstatic(el) { if (getComputedStyle(el).position === 'static') el.style.position = 'relative'; }
  function radiusOf(el, w, h) {
    var v = getComputedStyle(el).borderTopLeftRadius || '0', n = parseFloat(v) || 0;
    if (v.indexOf('%') > 0) n = Math.min(w, h) * n / 100;
    return Math.min(n, w / 2, h / 2);
  }
  function optsOf(el) {
    var p = PRESETS[el.getAttribute('data-lq')] || PRESETS.pill;
    var o = { bezel: p.bezel, depth: p.depth, mag: p.mag || 0, disp: p.disp || 0, curve: p.curve || CURVE, pad: p.pad, tone: p.tone || null };
    ['bezel', 'depth', 'mag', 'disp', 'curve', 'pad'].forEach(function (key) { var a = el.getAttribute('data-lq-' + key); if (a != null && a !== '') o[key] = Number(a); });
    return o;
  }
  /* 先柔化、再折射：反过来的话，边缘那一圈弯曲会被后面的模糊抹平，看上去就只是一块毛玻璃 */
  function chain(st) { return 'blur(var(--lq-blur, 8px)) url(#' + st.id + ') saturate(var(--lq-sat, 1.7)) brightness(var(--lq-dim, 1))'; }
  var KEEP = ['1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0', '0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0', '0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0'];
  function buildFilter(st) {
    ensureSvg();
    var o = st.o, split = o.disp > 0, n = split ? 3 : 1, i;
    st.id = 'lq-' + (++seq);
    var f = st.filter = sv('filter', { id: st.id, 'color-interpolation-filters': 'sRGB', filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', x: 0, y: 0, width: 1, height: 1 });
    var fl = sv('feFlood', { 'flood-color': '#808080', 'flood-opacity': 1, result: 'n' }, f);
    st.imgs = NAMES.map(function (nm) { return sv('feImage', { preserveAspectRatio: 'none', result: nm, x: 0, y: 0, width: 1, height: 1 }, f); });
    var mg = sv('feMerge', { result: 'map' }, f);
    sv('feMergeNode', { 'in': 'n' }, mg);
    NAMES.forEach(function (nm) { sv('feMergeNode', { 'in': nm }, mg); });
    st.live = [fl].concat(st.imgs, [mg]);   // 拼位移图的十个节点；烤好以后换成一张图（见 bake）/ the ten nodes that build the map, swapped for one image once baked
    if (o.mag) {
      st.rx = sv('feImage', { preserveAspectRatio: 'none', result: 'rx', x: 0, y: 0, width: 1, height: 1 }, f);
      st.ry = sv('feImage', { preserveAspectRatio: 'none', result: 'ry', x: 0, y: 0, width: 1, height: 1 }, f);
      sv('feComposite', { 'in': 'rx', in2: 'ry', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: -0.5, result: 'rr' }, f);
      st.mcm = sv('feColorMatrix', { 'in': 'rr', type: 'matrix', values: '1 0 0 0 0 0 1 0 0 0 0 0 1 0 0 0 0 0 1 0', result: 'mg' }, f);
    }
    st.disp = []; st.mix = [];
    for (i = 0; i < n; i++) {
      if (o.mag) st.mix.push(sv('feComposite', { 'in': 'map', in2: 'mg', operator: 'arithmetic', k1: 0, k2: 1, k3: 1, k4: -0.5, result: 'm' + i }, f));
      st.disp.push(sv('feDisplacementMap', { 'in': 'SourceGraphic', in2: o.mag ? 'm' + i : 'map', xChannelSelector: 'R', yChannelSelector: 'G', scale: 0, result: 'd' + i }, f));
      if (split) sv('feColorMatrix', { 'in': 'd' + i, type: 'matrix', values: KEEP[i], result: 'c' + i }, f);
    }
    if (split) {   /* 色散：红、绿、蓝各弯一次（蓝弯得最多），再叠回去，边缘就有一圈很细的彩边 */
      sv('feBlend', { 'in': 'c0', in2: 'c1', mode: 'screen', result: 'rg' }, f);
      sv('feBlend', { 'in': 'rg', in2: 'c2', mode: 'screen', result: 'out' }, f);
      /* 出口：平时接色散后的 out；滚动中改接 d1（中间那一道，弯折量正好 1 倍），见 motion() / the exit: 'out' normally, 'd1' while scrolling */
      st.tail = sv('feOffset', { 'in': 'out', dx: 0, dy: 0, result: 'fin' }, f);
    }
    if (o.tone) sv('feColorMatrix', { type: 'matrix', values: o.tone[0] + ' 0 0 0 0 0 ' + o.tone[1] + ' 0 0 0 0 0 ' + o.tone[2] + ' 0 0 0 0 0 1 0' }, f);
    svg.appendChild(f);
  }
  function put(n, x, y, w, h) {
    n.setAttribute('x', x.toFixed(2)); n.setAttribute('y', y.toFixed(2));
    n.setAttribute('width', Math.max(0.01, w).toFixed(2)); n.setAttribute('height', Math.max(0.01, h).toFixed(2));
  }
  /* ───────── 弹窗的亮边 ─────────
     弹窗长大、缩回时每一帧大小都不一样，亮边得跟着重画。样式表里的画法（整块铺三层渐变，用遮罩抠掉中间，再加三层内阴影）画一次没什么，
     放在弹窗上就是每一帧把整块弹窗大小的画面来回算好几遍：按手机的像素密度量，光这一圈就把展开从六十帧压到三十帧。
     这里换成几圈描边，只碰边上那几个像素；颜色、粗细、亮点的位置都照原来那几层算，停下来看不出差别
     The popup's rim. A popup changes size on every frame, so its rim repaints on every frame. The stylesheet's recipe (three full-size
     gradients, a mask that cuts out the middle, three inset shadows) is fine once, but here it re-shaded the whole popup several times a
     frame: at a phone's pixel density that alone took the opening from 60 fps to 30. These are strokes that touch only the edge pixels,
     with colours, widths and glint positions worked out from the same layers */
  var RIM = [['g1', 12], ['g2', 8], ['g3', 5], ['g4', 2.5], ['hi', 1], ['r0', 1.2], ['r2', 1.2], ['r1', 1.2]], rimN = 0;
  function rimOf(st) {
    var id = 'lq-rim-' + (++rimN), s = sv('svg', { 'class': 'lq-rim', 'aria-hidden': 'true' }), d = sv('defs', null, s), R = { el: [], svg: s };
    function glint(k, cls) { var e = sv('radialGradient', { id: id + k, cx: 0, cy: 0, r: 1 }, d); sv('stop', { offset: 0, 'class': cls }, e); sv('stop', { offset: 0.7, 'class': 's0' }, e); return e; }
    R.a = glint('a', 's1'); R.b = glint('b', 's2');
    R.h = sv('linearGradient', { id: id + 'h', gradientUnits: 'userSpaceOnUse', x1: 0, y1: 0, x2: 0 }, d);
    R.hs = [0.095, 0.0125, 0.0125, 0.035].map(function (o, i) { return sv('stop', { offset: i > 1 ? 1 : 0, 'stop-color': '#fff', 'stop-opacity': o }, R.h); });
    RIM.forEach(function (x) {
      var n = sv('rect', { 'class': x[0] }, s), u = { hi: 'h', r1: 'a', r2: 'b' }[x[0]];
      if (u) n.setAttribute('stroke', 'url(#' + id + u + ')');
      R.el.push(n);
    });
    st.spec.classList.add('is-rim'); st.spec.appendChild(s); st.rim = R;
    rimLight(st, 0);
  }
  function rimLight(st, v) {
    var x = v / 100;
    st.rim.a.setAttribute('gradientTransform', 'translate(' + (0.24 + x).toFixed(4) + ' 0) scale(.62 1.5)');
    st.rim.b.setAttribute('gradientTransform', 'translate(' + (0.76 - x).toFixed(4) + ' 1) scale(.54 1.5)');
  }
  /* 位置和粗细都对齐到屏幕的实际像素（浏览器画方框时也是这样对齐的），不然边会虚 / snapped to device pixels, as the browser snaps boxes, or the edge blurs */
  function rimTo(st, l, t, w, h, r) {
    var R = st.rim, d = g.devicePixelRatio || 1, i, e, n;
    w = (Math.round((l + w) * d) - Math.round(l * d)) / d; h = (Math.round((t + h) * d) - Math.round(t * d)) / d; r = Math.min(r, w / 2, h / 2);
    if (R.d !== d) { R.d = d; R.w = RIM.map(function (x) { return x[1] === 1.2 ? Math.max(1, Math.round(1.2 * d)) / d : x[1]; }); R.el.forEach(function (n, k) { n.setAttribute('stroke-width', R.w[k].toFixed(3)); }); }
    for (i = 0; i < RIM.length; i++) { e = R.w[i]; n = R.el[i]; n.setAttribute('x', (e / 2).toFixed(3)); n.setAttribute('y', (e / 2).toFixed(3)); n.setAttribute('width', Math.max(0.01, w - e).toFixed(3)); n.setAttribute('height', Math.max(0.01, h - e).toFixed(3)); n.setAttribute('rx', Math.max(0, r - e / 2).toFixed(3)); }
    R.h.setAttribute('y2', h.toFixed(2)); R.hs[1].setAttribute('offset', (r / h).toFixed(4)); R.hs[2].setAttribute('offset', (1 - r / h).toFixed(4));
  }
  /* 把八块零件摆到当前尺寸上。只改属性，不画图，所以每一帧都能跑 */
  function layout(st, w, h, r) {
    var T = st.tile;
    st.w = w; st.h = h; st.r = r;
    if (!T || !(w > 0) || !(h > 0)) return;
    var o = st.o, P = padOf(st), hw = w / 2, hh = h / 2, i, gi;
    r = Math.min(r, hw, hh);
    var k = T.r > 0 ? r / T.r : 1;
    if (!(k > 0)) k = 1;
    k = Math.min(k, hw / T.c, hh / T.c);   // 玻璃比角块还小的时候整体缩一缩，四个角才不会叠在一起
    var cs = T.n * k, bs = T.b * k, W = w + 2 * P, H = h + 2 * P, I = st.imgs;
    st.key = W.toFixed(2) + '|' + H.toFixed(2) + '|' + r.toFixed(2) + '|' + T.key;
    if (st.baked && st.bakedKey !== st.key) unbake(st);
    st.filter.setAttribute('width', W.toFixed(2)); st.filter.setAttribute('height', H.toFixed(2));
    put(I[0], P, P, w, bs); put(I[1], P, P + h - bs, w, bs); put(I[2], P, P, bs, h); put(I[3], P + w - bs, P, bs, h);
    put(I[4], P, P, cs, cs); put(I[5], P + w - cs, P, cs, cs); put(I[6], P, P + h - cs, cs, cs); put(I[7], P + w - cs, P + h - cs, cs, cs);
    var D = o.depth * LQ.strength * Math.min(1, Math.max(0.35, k)), n = st.disp.length;
    if (o.mag) {
      put(st.rx, 0, 0, W, H); put(st.ry, 0, 0, W, H);
      var S = 2 * D * (1 + o.disp) + o.mag * Math.max(W, H), aX = o.mag * W / S, aY = o.mag * H / S;
      st.mcm.setAttribute('values', aX.toFixed(5) + ' 0 0 0 ' + (0.5 - 0.5 * aX).toFixed(5) + ' 0 ' + aY.toFixed(5) + ' 0 0 ' + (0.5 - 0.5 * aY).toFixed(5) + ' 0 0 1 0 0 0 0 0 1 0');
      for (i = 0; i < n; i++) {
        gi = n > 1 ? 1 + (i - 1) * o.disp : 1;
        var kA = 2 * D * gi / S;
        st.mix[i].setAttribute('k2', kA.toFixed(5)); st.mix[i].setAttribute('k4', (-0.5 * kA).toFixed(5));
        st.disp[i].setAttribute('scale', S.toFixed(2));
      }
    } else {
      for (i = 0; i < n; i++) { gi = n > 1 ? 1 + (i - 1) * o.disp : 1; st.disp[i].setAttribute('scale', (2 * D * gi).toFixed(2)); }
    }
    /* 和可见形状一样大的（弹窗、滑钮，pad = 0）不用遮罩：圆角由 border-radius: inherit 裁，backdrop-filter 认它。
       以前弹窗也套着一张和自己一样大的遮罩，长大的每一帧都要整张重画，手机屏上这一张就是十来兆显存
       Glasses the size of their visible shape (popups, knobs, pad = 0) need no mask: border-radius clips backdrop-filter. A popup
       used to carry a mask as large as itself, re-rasterised on every frame it grew: some 10 MB on a phone screen */
    if (P && (st.cr !== r || st.cp !== P)) {   /* 玻璃体比可见形状大出 pad 一圈（模糊要从外面取像素），再裁回圆角形状 */
      st.cr = r; st.cp = P;
      /* 用遮罩裁，不用 clip-path：Chrome 给 backdrop-filter 只按 clip-path 的外接矩形裁，圆角外那块会被压暗，胶囊两头露出黑角。
         遮罩画在内容框里（padding = pad），四个角各一个圆、中间两条十字，合起来就是圆角矩形 */
      var D = (2 * r).toFixed(2) + 'px', cc = 'radial-gradient(closest-side,#000 calc(100% - .6px),transparent 100%)', ff = 'linear-gradient(#000,#000)', bs = st.body.style;
      var mi = [cc, cc, cc, cc, ff, ff].join(','), mz = [D + ' ' + D, D + ' ' + D, D + ' ' + D, D + ' ' + D, '100% calc(100% - ' + D + ')', 'calc(100% - ' + D + ') 100%'].join(',');
      bs.webkitClipPath = bs.clipPath = 'none'; bs.boxSizing = 'border-box'; bs.padding = P + 'px';
      ['webkitMask', 'mask'].forEach(function (k) { bs[k + 'Image'] = mi; bs[k + 'Position'] = 'left top,right top,left bottom,right bottom,center,center'; bs[k + 'Size'] = mz; bs[k + 'Repeat'] = 'no-repeat'; bs[k + 'Origin'] = 'content-box'; bs[k + 'Clip'] = 'content-box'; });
    }
    if (!st.lock) wantBake(st);
  }
  /* ───────── 定形以后把位移图烤成一张图 ─────────
     八块零件 + 合并，浏览器每次重画玻璃都要重新拼一遍；页面上有一点东西在动（节日小灯、报价、弹窗长大），
     十来块玻璃就跟着每帧重拼，一帧拖到三四十毫秒。玻璃停在一个尺寸上 0.4 秒以后，在空闲时把拼好的图画到一张画布上，
     滤镜改成只读这一张；尺寸再变（按下、展开）时 layout() 先换回八块零件，动完再烤。看起来一模一样。
     Bake the map once a glass holds its size: the eight tiles + merge are re-composited on every repaint of the glass,
     so anything animating on the page (festival bulbs, quotes, a popup growing) made a dozen glasses re-merge every frame
     (30–40 ms frames). After 0.4 s at one size, draw the merged map onto one canvas when idle and point the filter at it;
     layout() swaps the tiles back in when the size changes again. Pixel-identical. */
  var BAKE = !!doc.createElement('canvas').getContext;
  function idle(fn) { if (g.requestIdleCallback) g.requestIdleCallback(fn, { timeout: 1200 }); else setTimeout(fn, 60); }
  /* 烤好的图按尺寸存着（见 mapCache.ts）。边距 pad 也算进去：外框一样大、边距不同，画出来不是同一张
     Baked maps by size (see mapCache.ts). The pad is part of the key: same outer box, different pad = a different map */
  var MAPS = createMapCache(24, 3e6);
  function mapKey(st) { return st.key + '|' + padOf(st); }
  function wantBake(st) {
    if (!BAKE || (st.baked && st.bakedKey === st.key)) return;
    clearTimeout(st.bt); st.bt = 0;
    /* 刚出现的玻璃（换页）遇到存过的尺寸，直接用，不等 / a glass that just appeared at a known size takes the map at once */
    var had = st.once ? null : MAPS.get(mapKey(st));
    st.once = true;
    if (had) { wear(st, st.key, had); return; }
    /* 弹窗里面的玻璃和弹窗自己一样，不当着人的面拆装滤镜（见 Pop.place 上面那段）/ glasses inside a popup are left alone too, like the popup itself */
    if (st.el.closest && st.el.closest('.lq-pop')) return;
    st.bt = setTimeout(function () { st.bt = 0; idle(function () { bake(st); }); }, 400);
  }
  function bake(st) {
    var T = st.tile, f = st.filter, key = st.key, i;
    if (!T || !T.ready || st.lock || !f || !st.el.isConnected || (st.baked && st.bakedKey === key)) return;
    var W = parseFloat(f.getAttribute('width')), H = parseFloat(f.getAttribute('height'));
    if (!(W > 0) || !(H > 0)) return;
    var had = MAPS.get(mapKey(st));
    if (had) { wear(st, key, had); return; }
    /* 按 1 倍烤，不跟屏幕倍率走：八块零件本身就是 1 像素对 1 CSS 像素，放大到 2 倍不多出任何细节，图却大四倍。
       滤镜里的图每画一帧都要整张交给显卡进程，做色散时还要交三遍：2 倍时合成线程一帧 12–14 毫秒，屏幕掉到三十几帧；1 倍时 3–4 毫秒，满 60 帧。
       Bake at 1x, not at the screen's ratio: the tiles are one pixel per CSS pixel, so 2x adds no detail but four times the data.
       Images in a filter are handed to the GPU process on every drawn frame (three times with the chromatic split): at 2x the
       compositor took 12–14 ms a frame and the screen fell to 30-odd fps; at 1x it takes 3–4 ms and holds 60. */
    var c = doc.createElement('canvas');
    c.width = Math.max(1, Math.ceil(W)); c.height = Math.max(1, Math.ceil(H));
    var x = c.getContext('2d', { willReadFrequently: true });   // 马上要读回成 PNG，别走显卡（同 png()）/ read back at once, so keep it off the GPU
    if (!x) return;
    x.scale(c.width / W, c.height / H); x.fillStyle = '#808080'; x.fillRect(0, 0, W, H);
    for (i = 0; i < NAMES.length; i++) {
      var im = imgOf(T.url[NAMES[i]]), n = st.imgs[i];
      if (!im.complete || !im.naturalWidth) return;
      x.drawImage(im, +n.getAttribute('x'), +n.getAttribute('y'), +n.getAttribute('width'), +n.getAttribute('height'));
    }
    var url;
    try { url = c.toDataURL('image/png'); } catch (e) { return; }
    var pre = new Image(), map = { im: pre, url: url, W: W, H: H };
    pre.src = url;
    MAPS.set(mapKey(st), map, c.width * c.height);
    wear(st, key, map);
  }
  /* 换上烤好的那一张（等它解码好）/ swap the baked map in, once decoded */
  function wear(st, key, map) {
    var f = st.filter, W = map.W, H = map.H, url = map.url;
    function on() {
      if (st.key !== key || st.lock || !st.filter || !st.el.isConnected || (st.baked && st.bakedKey === key)) return;
      if (!st.bakeEl) st.bakeEl = sv('feImage', { preserveAspectRatio: 'none', result: 'map', x: 0, y: 0 });
      href(st.bakeEl, url);
      st.bakeEl.setAttribute('width', W.toFixed(2)); st.bakeEl.setAttribute('height', H.toFixed(2));
      if (!st.baked) {
        f.insertBefore(st.bakeEl, st.live[0]);
        st.live.forEach(function (nd) { if (nd.parentNode) nd.parentNode.removeChild(nd); });
        st.baked = true;
      }
      st.bakedKey = key;
    }
    if (map.im.complete && map.im.naturalWidth) on(); else map.im.addEventListener('load', on);
  }
  function unbake(st) {
    if (!st.baked) return;
    var f = st.filter, b = st.bakeEl;
    st.live.forEach(function (nd) { f.insertBefore(nd, b); });
    f.removeChild(b);
    st.baked = false; st.bakedKey = '';
  }
  /* 圆角或弧面宽度变了才需要换一套零件（很小的几张图）；换好之前先把旧的缩放着用 */
  function retile(st, r, b) {
    var T = makeTiles(r, b, st.o.curve);
    if (T === st.tile) { st.want = null; return; }
    if (T === st.want) return;
    st.want = T;
    function go() {
      if (st.want !== T) return;
      st.want = null; st.tile = T;
      NAMES.forEach(function (nm, i) { href(st.imgs[i], T.url[nm]); });
      if (st.o.mag) { href(st.rx, RAMPS.x); href(st.ry, RAMPS.y); }
      layout(st, st.w, st.h, st.r);
      if (!st.on) { st.on = true; st.body.style.webkitBackdropFilter = chain(st); st.body.style.backdropFilter = chain(st); }
    }
    whenReady(T, function () { if (st.o.mag) whenReady(ramps(), go); else go(); });
  }
  function want(st) {
    var hw = st.w / 2, hh = st.h / 2;
    return { r: Math.max(1, Math.round(Math.min(st.r, hw, hh))), b: Math.max(1, Math.round(Math.min(st.o.bezel, hw, hh))) };
  }
  function settle(st) {
    st.timer = 0;
    if (!st.filter || st.lock || !(st.w > 0) || !(st.h > 0) || !st.el.isConnected) return;
    var q = want(st);
    retile(st, q.r, q.b);
  }
  /* 玻璃体要比看得见的形状大出一圈（模糊得从外面取像素），大多少看这块玻璃的模糊半径；第一次真正要用的时候才去读样式 */
  function padOf(st) {
    if (st.pad < 0) {
      var blur = parseFloat(getComputedStyle(st.el).getPropertyValue('--lq-blur')) || 0, s = st.body.style;
      st.pad = Math.ceil(blur * 2.5);
      s.left = s.top = s.right = s.bottom = -st.pad + 'px';
    }
    return st.pad;
  }
  function measure(st, w, h) {
    if (!st.filter) return;
    var el = st.el;
    if (w == null) { w = el.offsetWidth; h = el.offsetHeight; }
    if (!(w > 0) || !(h > 0)) { st.w = st.h = 0; return; }
    var r = radiusOf(el, w, h);
    if (!st.tile && !st.want) { st.w = w; st.h = h; st.r = r; var q = want(st); retile(st, q.r, q.b); return; }
    layout(st, w, h, r);
    if (!st.lock) { clearTimeout(st.timer); st.timer = setTimeout(function () { settle(st); }, 160); }
  }
  // React 重写 className（比如铃铛开关时加减 open）会把这里加的 lq 一起冲掉，里面两层玻璃就变成普通元素占位置、
  // 把图标挤偏。盯着 class，掉了就补回来。
  // React rewriting className (e.g. the bell toggling "open") wipes the lq class added here, and the two glass
  // layers then take up room and push the icon off centre. Watch the class and put it back.
  var classMo = null;
  function keepClass(el) {
    if (!g.MutationObserver) return;
    if (!classMo) classMo = new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i++) { var t = list[i].target; if (!t.classList.contains('lq') && byEl && byEl.get(t)) t.classList.add('lq'); }
    });
    classMo.observe(el, { attributes: true, attributeFilter: ['class'] });
  }
  function apply(el, variant) {
    if (!el || el.nodeType !== 1) return null;
    var st = byEl && byEl.get(el);
    if (st) return st;
    if (variant && !el.hasAttribute('data-lq')) el.setAttribute('data-lq', variant);
    el.classList.add('lq');
    keepClass(el);
    if (!WHERE) unstatic(el);
    var body = doc.createElement('i'), spec = doc.createElement('i');
    body.className = 'lq-b'; spec.className = 'lq-s';
    body.setAttribute('aria-hidden', 'true'); spec.setAttribute('aria-hidden', 'true');
    el.insertBefore(spec, el.firstChild); el.insertBefore(body, spec);
    st = { el: el, body: body, spec: spec, o: optsOf(el), w: 0, h: 0, r: 0, cr: -1, pad: 0, tile: null, want: null, on: false, lock: false, timer: 0, filter: null, vis: true, lx: '' };
    if (byEl) byEl.set(el, st);
    items.push(st);
    if (light && light.cur) lightPaint(st);
    if (seer) seer.observe(el);
    if (REFRACT && el.getAttribute('data-lq-refract') !== '0') {
      st.pad = st.o.pad != null ? st.o.pad : -1;   // -1：还没读样式，见 padOf
      if (st.pad >= 0) body.style.left = body.style.top = body.style.right = body.style.bottom = -st.pad + 'px';
      buildFilter(st);
      if (g.ResizeObserver) {
        if (!ro) ro = new ResizeObserver(function (list) {
          list.forEach(function (en) {
            var s = byEl.get(en.target);
            if (!s) return;
            var bb = en.borderBoxSize && en.borderBoxSize[0];
            if (bb) measure(s, bb.inlineSize, bb.blockSize); else measure(s);
          });
        });
        ro.observe(el);   // 第一次量尺寸就交给它的头一次回调：那时整页已经排好版，而且还在同一帧、画出来之前
      } else measure(st);
      /* 以前这里每接管一块玻璃就当场读一次样式、量一次宽高。读这两样会逼浏览器立刻把整页的样式和排版算完，
         而前面刚插了节点、改了样式——一页二十来块玻璃就是连着重排二十来遍，换页、切标签的时候尤其重。 */
    }
    return st;
  }
  function prune() {
    items = items.filter(function (st) {
      if (st.el.isConnected) return true;
      if (st.filter && st.filter.parentNode) st.filter.parentNode.removeChild(st.filter);
      if (ro) ro.unobserve(st.el);
      if (seer) seer.unobserve(st.el);
      return false;
    });
    pops.forEach(function (p) { if (!p.panel.isConnected) lift(p.sh); });   // 用它的组件被拆掉了，面板没来得及关 / its component went away without closing it
  }
  /* 拷贝出来的东西（弹窗里那份钮的影子、关上时留下的快照，标 data-lq-skip）已经是画好的样子，不再接管一遍
     Copies (the ghost of the button, the snapshot left while closing, marked data-lq-skip) already look finished: never claim them again */
  function ghosted(el) { return !!(el.closest && el.closest('.lq-pop-ghost, [data-lq-skip]')); }
  function mount(scope) { [].forEach.call((scope || doc).querySelectorAll('[data-lq]'), function (el) { if (!ghosted(el)) apply(el); }); }

  /* 之后才渲染出来的元素（下单按钮每次切品种都会重画）：登记选择器，出现就接管 */
  var autos = [], mo = null;
  function repair() { items.forEach(function (st) { if (st.el.isConnected && st.body.parentNode !== st.el) { st.el.insertBefore(st.spec, st.el.firstChild); st.el.insertBefore(st.body, st.spec); } }); }
  /* 在 root（整页，或刚插进来的一棵子树，连它自己算上）里找 sel / every match of sel in root, root itself included */
  function each(root, sel, fn) {
    if (root !== doc && root.matches && root.matches(sel)) fn(root);
    [].forEach.call(root.querySelectorAll(sel), fn);
  }
  /* 只扫刚插进来的子树，不再每次整页查一遍：报价每秒重画几行，整页十几个选择器查下来也要好几毫秒。
     整页扫描改成空闲时补一次（兜住「元素没新增、只是后来才加上类名」这种少见情况）。
     Scan only the subtrees just added instead of the whole page per mutation (live quotes re-render rows every
     second); a whole-page pass still runs when the browser is idle, to catch a class added later without a node add. */
  function scanIn(root) {
    autos.forEach(function (a) {
      each(root, a.sel, function (el) {
        if (byEl.get(el) || ghosted(el)) return;
        if (a.attrs) for (var key in a.attrs) el.setAttribute(key, a.attrs[key]);
        apply(el, a.variant);
      });
    });
    marks.forEach(function (a) { each(root, a.sel, function (el) { for (var key in a.attrs) if (!el.hasAttribute(key)) el.setAttribute(key, a.attrs[key]); }); });
    lensAutos.forEach(function (a) {
      each(root, a.sel, function (el) {
        if (el._lqLens || ghosted(el) || !el.isConnected) return;
        el._lqLens = new Lens(el, typeof a.o === 'function' ? a.o(el) : a.o);
      });
    });
    each(root, '[data-lq]', function (el) { if (!ghosted(el)) apply(el); });
  }
  function scan(roots, removed) {
    if (!roots) { fullT = 0; repair(); scanIn(doc); prune(); return; }
    if (removed) repair();
    for (var i = 0; i < roots.length; i++) if (roots[i].isConnected) scanIn(roots[i]);
    if (removed) prune();
    idleFull();
  }
  var fullT = 0;
  function idleFull() {
    if (fullT) return;
    var ric = g.requestIdleCallback;
    /* 最多一秒半补扫一次 / at most one whole-page pass per 1.5 s */
    fullT = setTimeout(function () { if (ric) ric(function () { scan(); }, { timeout: 2000 }); else scan(); }, 1500);
  }
  var lensAutos = [], marks = [];
  /* 只加属性、不做成玻璃（比如给普通按钮加上弹性 data-lq-live）/ add attributes only, no glass */
  function mark(sel, attrs) { marks.push({ sel: sel, attrs: attrs }); watch(); scan(); }
  function autoLens(sel, o) { lensAutos.push({ sel: sel, o: o || {} }); watch(); scan(); }
  function watch() {
    if (mo || !g.MutationObserver) return;
    /* 变动回调在浏览器画下一帧之前就会跑，所以新出现的按钮不会「先没玻璃、后有玻璃」地闪一下；走势图自己每秒重画，不用管 */
    mo = new MutationObserver(function (list) {
      for (var i = 0; i < list.length; i++) {
        var rec = list[i], t = rec.target, a = rec.addedNodes, r = rec.removedNodes, j;
        if (!a.length && !r.length) continue;
        if (t.closest && t.closest('.chart, .lq-defs, .tv-lightweight-charts, [data-lq-skip], .lq-b, .lq-s')) continue;
        /* 只换了文字（每秒跳动的报价）不用管；有元素进来才扫那一棵子树，有元素被拿走才清点 */
        for (j = 0; j < a.length; j++) {
          var n = a[j];
          if (n.nodeType !== 1 || n.classList.contains('lq-b') || n.classList.contains('lq-s') || n.classList.contains('lq-thumb') || n.hasAttribute('data-lq-skip')) continue;
          later(n);
        }
        if (!gone) for (j = 0; j < r.length; j++) if (r[j].nodeType === 1 && !r[j].hasAttribute('data-lq-skip')) { gone = true; later(null); break; }
      }
    });
    mo.observe(doc.body, { childList: true, subtree: true });
  }
  var queued = false, pend = [], gone = false;
  function later(n) {
    if (n && pend.length <= 60) pend.push(n);
    if (queued) return;
    queued = true;
    Promise.resolve().then(function () {
      queued = false;
      var list = pend, rm = gone; pend = []; gone = false;
      if (list.length > 60) { scan(); return; }   // 一次插进来太多（换页）：整页扫一遍更省 / a whole page swap: one full pass is cheaper
      /* 去掉被别的根包住的子树 / drop roots nested inside another root */
      var roots = list.filter(function (x, i) { for (var k = 0; k < list.length; k++) if (k !== i && list[k] !== x && list[k].contains(x)) return false; return list.indexOf(x) === i; });
      scan(roots, rm);
    });
  }
  function auto(sel, variant, attrs) { autos.push({ sel: sel, variant: variant, attrs: attrs }); watch(); scan(); }
  function refreshAll() { items.forEach(function (st) { if (st.filter) { st.o = optsOf(st.el); measure(st); } }); }
  /* 变形开始前先把「最终形状」的零件备好并锁住：过程中只缩放，不来回换图 */
  function pretile(el, r, w, h) {
    var st = byEl && byEl.get(el);
    if (!st || !st.filter) return;
    st.lock = true;
    clearTimeout(st.timer);
    retile(st, Math.max(1, Math.round(r)), Math.max(1, Math.round(Math.min(st.o.bezel, w / 2, h / 2))));
  }

  /* ───────── 滚动中先不做色散 ─────────
     色散要把折射算三遍（红、绿、蓝各一遍）。内容在玻璃底下滚动时，每块玻璃每帧都要重算，图表页十几块玻璃一起算，
     滚起来只剩三十来帧。滚动中只算中间那一遍（看起来就是少了那圈很细的彩边，动着的时候看不出来），停下 0.2 秒再接回去。
     Chromatic split renders the refraction three times (R, G, B). While content scrolls under the glass every glass re-renders
     every frame, and a dozen of them on the chart page held scrolling near 30 fps. While scrolling only the middle pass runs
     (the hair-thin colour fringe is what goes, invisible in motion); it comes back 0.2 s after scrolling stops. */
  var moving = false, moveT = 0;
  function motion(on) {
    moving = on;
    for (var i = 0; i < items.length; i++) if (items[i].tail) items[i].tail.setAttribute('in', on ? 'd1' : 'out');
  }
  function onMove(e) {
    /* 弹窗里面滚：底下的玻璃没动，不用切。以前切一下，整页每块玻璃的彩边都灭一下再亮回来
       Scrolling inside a popup moves nothing under the page's glasses; switching used to blink the fringe of every one of them */
    if (e && e.target && e.target.closest && e.target.closest('.lq-pop')) return;
    if (!moving) motion(true);
    clearTimeout(moveT);
    moveT = setTimeout(function () { motion(false); }, 200);
  }
  if (REFRACT) doc.addEventListener('scroll', onMove, { capture: true, passive: true });

  /* ───────── 高光：鼠标移动、页面滚动、手机倾斜时，边缘的亮点跟着慢慢走 ───────── */
  var light = { cur: 0, to: 0, px: 0, sc: 0, tilt: 0, on: false };
  /* 只写到每块玻璃自己的高光层上（--lq-x 只有 .lq > .lq-s::before 在用）。以前写在 <html> 上：自定义属性会继承，
     滚动时每一帧整页两千多个元素都要重算样式，一帧三十多毫秒。
     Written onto each glass's own highlight layer (only .lq > .lq-s::before reads --lq-x). It used to go on <html>,
     and an inherited custom property there restyled the whole page (2,000+ elements, 30+ ms) on every scroll frame. */
  function lightPaint(st) {
    var v = (light.cur * 0.72).toFixed(1);
    if (st.lx === v) return;   // 没变就不写 / unchanged: no write
    st.lx = v; if (st.rim) rimLight(st, Number(v)); else st.spec.style.setProperty('--lq-x', v);
  }
  /* 只更新看得见的玻璃；重新露面的那一刻补上当前值。没有 IntersectionObserver（Safari 12.0）就照旧全部更新
     Only on-screen glasses are updated; one coming back into view catches up at once. Without IntersectionObserver, all are */
  var seer = !CALM && byEl && g.IntersectionObserver ? new IntersectionObserver(function (list) {
    for (var i = 0; i < list.length; i++) { var s = byEl.get(list[i].target); if (s) { s.vis = list[i].isIntersecting; if (s.vis) lightPaint(s); } }
  }, { rootMargin: '80px' }) : null;
  /* 有遮罩的弹窗开着时只走弹窗里面的高光：底下的玻璃一重画，弹窗背后那一大块模糊就要整块重算，手机拿在手里一直在微微地晃，就一直在算。
     弹窗关上的那一刻再补齐（relight）
     While a modal is open only the glints inside it move: repainting any glass below makes the popup re-blur its whole backdrop,
     and a phone held in the hand never stops swaying. The others catch up as the modal closes (relight) */
  function modalOn() { return pops.some(function (p) { return p.state === 1 && p.o.modal; }); }
  function relight(all) {
    var only = !all && modalOn();
    for (var i = 0; i < items.length; i++) { var st = items[i]; if (st.vis && st.el.isConnected && (!only || (st.el.closest && st.el.closest('.lq-pop')))) lightPaint(st); }
  }
  function lightTick(dt) {
    if (busy()) return true;   // 弹窗正在长大 / 收回：让它先走完 / a popup is moving: let it finish first
    light.cur += (light.to - light.cur) * (1 - Math.exp(-7.7 * dt));   // 按时间追，120 赫兹的屏幕上不会快一倍 / time-based: the same pace at 120 Hz
    relight();
    if (Math.abs(light.to - light.cur) > 0.15) return true;
    light.on = false;
    return false;
  }
  function lightAim() { light.to = light.px + light.sc + light.tilt; if (!light.on) { light.on = true; run(lightTick); } }
  if (!CALM) {
    doc.addEventListener('pointermove', function (e) { if (e.pointerType === 'touch') return; light.px = (e.clientX / g.innerWidth - 0.5) * 50; lightAim(); }, { passive: true });
    g.addEventListener('scroll', function () { light.sc = Math.sin((g.pageYOffset || 0) / 420) * 18; lightAim(); }, { passive: true });
    /* 安卓上不用授权就能读到倾斜角；iOS 要先弹窗授权，样稿里不去打扰。这一条没在真机上验证过 */
    if (g.DeviceOrientationEvent && typeof g.DeviceOrientationEvent.requestPermission !== 'function') {
      /* 用的是手机左右歪了多少度（重力落在屏幕横轴上的那一份），不是 gamma 本身：手机竖着拿的时候 gamma 会从 +90 一下跳到 -90，
         亮点就跟着整条边来回闪。手拿着不动时传感器也在抖：离上次采用的角度不到一度不理，最多每 33 毫秒采用一次；亮点本来就是慢慢追过去的，看不出差别
         Uses how far the phone leans sideways (gravity along the screen's x axis), not gamma itself: held upright, gamma jumps from +90 to -90
         and the glint flickered from edge to edge. Sensors also jitter in a still hand: ignore under one degree from the last accepted lean and
         accept at most every 33 ms; the glint eases anyway */
      var lean = null, leanT = 0, D2R = Math.PI / 180;
      g.addEventListener('deviceorientation', function (e) {
        if (e.gamma == null) return;
        var t = now(); if (t - leanT < 33) return;
        var v = Math.asin(clamp(Math.cos((e.beta || 0) * D2R) * Math.sin(e.gamma * D2R), -1, 1)) / D2R;
        if (lean != null && Math.abs(v - lean) < 1) return;
        lean = v; leanT = t; light.tilt = clamp(v, -30, 30) * 1.2; lightAim();
      }, { passive: true });
    }
  }

  /* ───────── 有弹性的按钮（标了 data-lq-live）─────────
     悬停：微微鼓起，宽和高各用一根快慢不同的弹簧，所以会像水滴一样晃一下；
     按下：鼓得更多，落点泛起一团光；按住拖走：跟着手指走一小段、沿拖的方向被拉长；松手：弹回去。 */
  var lives = g.WeakMap ? new WeakMap() : null, pressed = null;
  function Live(el) {
    var self = this;
    this.el = el; this.hover = false; this.down = null; this.up = -1e4;
    this.sx = new Spring(1, 17, 0.42, 0.0004); this.sy = new Spring(1, 12, 0.34, 0.0004);
    this.tx = new Spring(0, 34, 1, 0.02); this.ty = new Spring(0, 34, 1, 0.02);
    this.tick = function (dt) { var a = self.sx.step(dt), b = self.sy.step(dt), c = self.tx.step(dt), d = self.ty.step(dt); self.paint(); return a || b || c || d; };
  }
  Live.prototype.mode = function (m) {
    if (m === 'press') { this.sx.tune(16, 0.6); this.sy.tune(16, 0.6); this.tx.tune(34, 1); this.ty.tune(34, 1); }
    else if (m === 'release') { this.sx.tune(12.6, 0.58); this.sy.tune(11, 0.5); this.tx.tune(12.6, 0.58); this.ty.tune(12.6, 0.58); }
    else { this.sx.tune(17, 0.42); this.sy.tune(12, 0.34); }
  };
  Live.prototype.aim = function () {
    var el = this.el, w = el.offsetWidth || 1, h = el.offsetHeight || 1, side = Math.max(w, h), d = this.down;
    var kp = Number(el.getAttribute('data-lq-press')) || 0.08;
    var k = d ? Math.min(kp, 10 / side) : this.hover ? Math.min(0.036, 5 / side) : 0, px = 0, py = 0, ex = 0, ey = 0;
    if (d) {
      var small = side <= 72, reach = small ? 4 + 0.15 * side : Math.min(10, 3 + 0.04 * side), cap = small ? 0.2 : 0.12;
      px = reach * Math.tanh(d.dx / (reach * 4)); py = reach * Math.tanh(d.dy / (reach * 4));
      ex = Math.min(cap, 0.5 * Math.abs(px) / w); ey = Math.min(cap, 0.5 * Math.abs(py) / h);
    }
    if (CALM) { k = px = py = ex = ey = 0; }
    this.sx.to = (1 + k) * (1 + ex) / Math.sqrt(1 + ey);
    this.sy.to = (1 + k) * (1 + ey) / Math.sqrt(1 + ex);
    this.tx.to = px; this.ty.to = py;
    run(this.tick);
  };
  Live.prototype.paint = function () {
    var s = this.el.style, sx = this.sx.x, sy = this.sy.x, tx = this.tx.x, ty = this.ty.x;
    var still = Math.abs(sx - 1) < 0.0005 && Math.abs(sy - 1) < 0.0005, home = Math.abs(tx) < 0.03 && Math.abs(ty) < 0.03;
    s.scale = still ? '' : sx.toFixed(4) + ' ' + sy.toFixed(4);
    s.translate = home ? '' : tx.toFixed(2) + 'px ' + ty.toFixed(2) + 'px';
  };
  Live.prototype.glow = function (e) {
    var st = byEl && byEl.get(this.el), to = st ? st.spec : this.el, r = this.el.getBoundingClientRect();
    to.style.setProperty('--gx', (e.clientX - r.left).toFixed(1) + 'px'); to.style.setProperty('--gy', (e.clientY - r.top).toFixed(1) + 'px');
  };
  /* 那团光现在有多亮，和样式里写的一样：按着是全亮，松手后半秒里暗下去，鼠标停在上面时留一半。
     自己记，不去读样式：点下去的同一刻 React 常常刚把 lq 这个类冲掉，读到的会是一颗没人按过的按钮
     How bright the glow is right now, as the stylesheet has it: full while held, fading over half a second after release, half under a mouse.
     Remembered, not read back: React has often just wiped the lq class in the same commit, and the styles then show a button nobody pressed */
  Live.prototype.lit = function () {
    var low = this.hover ? 0.5 : 0, t = this.down ? 0 : clamp((now() - this.up) / 500, 0, 1);
    return low + (1 - low) * Math.pow(1 - t, 1.7);
  };
  function liveOf(t) {
    var el = t && t.closest ? t.closest('[data-lq-live]') : null;
    if (!el || el.disabled) return null;
    var L = lives.get(el);
    if (!L) { L = new Live(el); lives.set(el, L); }
    return L;
  }
  function letGo() {
    if (!pressed) return;
    var L = pressed; pressed = null;
    L.down = null; L.up = now(); L.el.classList.remove('is-press'); L.mode('release'); L.aim();
  }
  if (lives) {
    doc.addEventListener('pointerover', function (e) {
      if (e.pointerType === 'touch') return;
      var L = liveOf(e.target);
      if (L && !L.hover) { L.hover = true; if (!L.down) L.mode('hover'); L.aim(); }
    }, true);
    doc.addEventListener('pointerout', function (e) {
      var L = liveOf(e.target);
      if (L && L.hover && !(e.relatedTarget && L.el.contains(e.relatedTarget))) { L.hover = false; if (!L.down) L.mode('hover'); L.aim(); }
    }, true);
    /* 在捕获阶段取：有的部件自己的指针处理会把被按到的东西重画掉，等事件冒泡上来就找不到它属于哪块玻璃了 */
    doc.addEventListener('pointerdown', function (e) {
      if (e.button) return;
      var L = liveOf(e.target);
      if (!L) return;
      letGo();
      pressed = L; L.down = { x: e.clientX, y: e.clientY, dx: 0, dy: 0 };
      L.glow(e); L.el.classList.add('is-press'); L.mode('press'); L.aim();
    }, true);
    doc.addEventListener('pointermove', function (e) {
      if (!pressed || !pressed.down) return;
      pressed.down.dx = e.clientX - pressed.down.x; pressed.down.dy = e.clientY - pressed.down.y;
      pressed.glow(e); pressed.aim();
    }, { passive: true, capture: true });
    ['pointerup', 'pointercancel', 'dragend'].forEach(function (n) { doc.addEventListener(n, letGo, { passive: true, capture: true }); });
    g.addEventListener('blur', letGo);
  }

  /* ───────── 透镜选中块 ─────────
     平时：一块浅色底，躺在文字下面。
     按住：浮到文字上面、变大、变成一颗透明的透镜，跟着手指走；底下的字被它放大、染上一点紫。
     移动：跑得越快被拉得越长（同时变扁，面积大致不变）。快到位时才落下去，落下那一下边缘亮一下。 */
  /* 弹簧的拷贝：预先算整段飞行时推的是它 / a copy of a spring, advanced when solving a flight ahead */
  function twin(s) { var n = new Spring(s.x, s.w, s.z, s.eps); n.to = s.to; n.v = s.v; return n; }
  function Lens(track, o) {
    var self = this;
    o = this.o = o || {};
    this.track = track; this.sel = o.items || 'a,button'; this.bar = o.bar || track;
    var th = this.thumb = doc.createElement('i');
    th.className = 'lq-thumb'; th.setAttribute('aria-hidden', 'true'); th.setAttribute('data-lq', o.variant || 'lens');
    track.classList.add('lq-track');
    if (!WHERE) unstatic(track);
    track.insertBefore(th, track.firstChild);
    apply(th);
    this.X = new Spring(0, 30, 1, 0.03); this.W = new Spring(0, 24, 0.86, 0.03); this.K = new Spring(0, 16, 0.6, 0.003); this.S = new Spring(0, 18, 0.55, 0.02);
    this.down = null; this.fly = false; this.shown = false; this.up = false; this.back = 0; this.swallow = 0; this.h = 0;
    this.flight = null;
    this.tick = function (dt) {
      if (self.flight) return self.follow(dt);
      var a = self.X.step(dt), b = self.W.step(dt), c = self.K.step(dt), d = self.S.step(dt);
      if (self.fly && !self.down && Math.abs(self.X.x - self.X.to) < 3 && Math.abs(self.X.v) < 320) { self.fly = false; self.K.to = 0; self.land(); c = true; }
      self.paint();
      return a || b || c || d || !!self.down || self.fly;
    };
    track.addEventListener('dragstart', function (e) { e.preventDefault(); });   // 链接默认能被拖走，会抢掉手势
    track.addEventListener('pointerdown', function (e) {
      if (e.button || (o.enabled && !o.enabled()) || !self.items().length) return;
      self.down = { id: e.pointerId, x: e.clientX };
      try { track.setPointerCapture(e.pointerId); } catch (err) {}
      clearTimeout(self.back);
      self.drop(); self.fly = false; self.K.to = 1; self.X.tune(34, 1);
      self.aim(e.clientX);
      run(self.tick);
    });
    track.addEventListener('pointermove', function (e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      self.aim(e.clientX);
      self.S.to = 4 * Math.tanh((e.clientX - d.x) / 150);
      run(self.tick);
    });
    function end(e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      self.down = null; self.S.to = 0;
      try { track.releasePointerCapture(e.pointerId); } catch (err) {}
      var it = e.type === 'pointercancel' ? null : self.near(self.X.to + self.W.to / 2);
      /* 按住的时候手势归这条轨道管，浏览器自己那一下点击会点到轨道上而不是某一项：吞掉它，改成对最近的那一项补一次点击。
         触屏上那一下点击会晚一点才到，所以留出一小段时间窗，而不是只等到这一轮事件结束 */
      self.swallow = now() + 380;
      if (it) { it.click(); self.go(it); } else self.sync(true);
    }
    track.addEventListener('pointerup', end);
    track.addEventListener('pointercancel', end);
    track.addEventListener('click', function (e) {
      if (e.isTrusted && now() < self.swallow) { e.stopPropagation(); e.preventDefault(); return; }
      var it = e.target.closest ? e.target.closest(self.sel) : null;
      if (it && track.contains(it) && !self.down && e.isTrusted) self.go(it);   // 键盘回车
    }, true);
    if (g.ResizeObserver) new ResizeObserver(function () { if (!self.down && !self.fly) self.sync(false); }).observe(track);
    /* 选中项变了才飞过去；同一项只是宽度、位置变了（页签上的数字变了、文字换了语言）就直接挪到位，不浮起来。
       透镜自己的类名变化（浮起 / 落下）不算。
       Fly only when the selected item changes; if the same item merely moved or resized (a count in the tab changed)
       re-place the thumb without lifting. The thumb's own class flips (lift / land) are ignored. */
    if (g.MutationObserver) new MutationObserver(function (list) {
      if (self.down) return;
      var own = true;
      for (var i = 0; i < list.length; i++) { var t = list[i].target; if (t !== th && t.parentNode !== th) { own = false; break; } }
      if (own) return;
      var cur = self.current();
      if (cur && cur === self.cur && !self.fly && !self.dwell) { self.sync(false); return; }
      clearTimeout(self.back); self.dwell = false; self.sync(true);
    })
      .observe(track, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-current', 'aria-checked', 'aria-selected', 'class'] });
    this.sync(false);
  }
  Lens.prototype.items = function () { return [].filter.call(this.track.querySelectorAll(this.sel), function (el) { return el.offsetWidth > 0; }); };
  Lens.prototype.current = function () {
    var list = this.items();
    for (var i = 0; i < list.length; i++) if (list[i].getAttribute('aria-pressed') === 'true' || list[i].hasAttribute('aria-current') || list[i].getAttribute('aria-checked') === 'true' || list[i].getAttribute('aria-selected') === 'true' || list[i].classList.contains('on') || list[i].classList.contains('is-on')) return list[i];
    return null;
  };
  Lens.prototype.box = function (it) {
    /* 项包在一个定位的外壳里（顶栏「其他」那颗钮）时，offsetLeft 是相对外壳的：沿 offsetParent 一路加回到轨道
       An item inside a positioned wrapper (the nav's "More" button) reports offsets against the wrapper: add them up to the track */
    var p = this.o.inset || 0, x = it.offsetLeft, y = it.offsetTop, op = it.offsetParent;
    while (op && op !== this.track && this.track.contains(op)) { x += op.offsetLeft + op.clientLeft; y += op.offsetTop + op.clientTop; op = op.offsetParent; }
    return { x: x + p, y: y + p, w: it.offsetWidth - 2 * p, h: it.offsetHeight - 2 * p };
  };
  Lens.prototype.near = function (cx) {
    var self = this, best = null, bd = 1e9;
    this.items().forEach(function (it) { var b = self.box(it), d = Math.abs(b.x + b.w / 2 - cx); if (d < bd) { bd = d; best = it; } });
    return best;
  };
  /* 栏有多宽在这里量一次记下来。以前是每画一帧量一次：量宽度会逼浏览器当场把整页重排完，
     切标签时底下的内容刚换过，这一下就是几十上百毫秒，镜片滑到一半画面跟着顿住。 */
  Lens.prototype.place = function (bx) { this.thumb.style.top = bx.y + 'px'; this.thumb.style.height = bx.h + 'px'; this.h = bx.h; this.bw = this.bar.offsetWidth || 1; };
  Lens.prototype.aim = function (clientX) {
    var list = this.items();
    if (!list.length) return;
    var b = this.track.getBoundingClientRect(), sc = b.width / (this.track.offsetWidth || 1) || 1;
    var x = (clientX - b.left) / sc - this.track.clientLeft, bx = this.box(this.near(x));
    var first = this.box(list[0]), last = this.box(list[list.length - 1]);
    this.W.to = bx.w;
    /* 两头取左右最小 / 最大，不假定第一项在左边：阿拉伯语（从右往左）里第一项在最右，原来的写法会把镜片钉死在第一项上，点哪一项都回到它。
       Edges are the min / max of both ends, not first-left / last-right: in RTL the first item is rightmost and the old clamp pinned the lens to it. */
    var lo = Math.min(first.x, last.x), hi = Math.max(first.x + first.w, last.x + last.w);
    this.X.to = clamp(x - bx.w / 2, lo, Math.max(lo, hi - bx.w));
    if (!this.shown) { this.place(bx); this.X.snap(this.X.to); this.W.snap(bx.w); this.thumb.style.opacity = '1'; this.shown = true; }
  };
  /* 滑到某一项；如果它不是真正的「当前项」（样稿里其余页面没做），停一下再弹回来 */
  Lens.prototype.go = function (it) {
    var self = this, bx = this.box(it), cur = this.current();
    this.place(bx);
    this.X.to = bx.x; this.W.to = bx.w; this.X.tune(15, 0.78);
    this.fly = true; this.K.to = 1;
    this.thumb.style.opacity = '1'; this.shown = true;
    clearTimeout(this.back);
    this.dwell = it !== cur;
    if (it !== cur) this.back = setTimeout(function () { self.dwell = false; if (!self.down) self.sync(true); }, this.o.dwell || 640);
    this.launch();
  };
  Lens.prototype.sync = function (animate) {
    var cur = this.current(), th = this.thumb;
    this.cur = cur;
    if (!cur) { th.style.opacity = '0'; this.shown = false; return; }
    var bx = this.box(cur);
    this.place(bx);
    /* 正飞往（或正落在）同一个位置：让它飞完 / already flying to or settling on this very spot: let it finish */
    if (this.flight && this.shown && this.flight.tx === bx.x && this.flight.tw === bx.w) { th.style.opacity = '1'; return; }
    this.drop();
    this.X.to = bx.x; this.W.to = bx.w;
    if (!animate || !this.shown || CALM) { this.X.snap(bx.x); this.W.snap(bx.w); this.K.snap(0); this.S.snap(0); this.fly = false; this.paint(); }
    else {
      this.X.tune(15, 0.78);
      if (Math.abs(this.X.x - bx.x) > 2) { this.fly = true; this.K.to = 1; this.launch(); }
      else { if (!this.fly) this.K.to = 0; run(this.tick); }
    }
    th.style.opacity = '1'; this.shown = true;
  };
  /* 飞过去交给浏览器的合成层：整段轨迹先算好，宽度一次定成终点的，路上用横向缩放补差，不再每帧改宽度。
     脚本只跟着播放进度更新类名和整条栏的反应；主线程被新页面占住时，选中块照样飞到位。
     没有 Element.animate（Safari 13 及更早）就照旧逐帧跑。
     The flight runs on the compositor: the whole path is solved first, the width is set once to the target's and made up
     with horizontal scale on the way. Script only follows the playback for classes and the bar's reaction, so the lens
     still arrives while a new page holds the main thread. Without Element.animate it runs frame by frame as before. */
  Lens.prototype.launch = function () {
    var th = this.thumb, f = this.flight;
    if (f && !f.landed && f.tx === this.X.to && f.tw === this.W.to) { run(this.tick); return; }
    this.drop();
    if (!CALM && th.animate) {
      var plan = planFlight(twin(this.X), twin(this.W), twin(this.K), SLOW), F = Math.max(8, this.W.to), self = this, anim = null;
      try {
        anim = th.animate(plan.s.map(function (p) { return { transform: self.shape(p.x, p.xv, p.w, p.k, F) }; }), { duration: flightLength(plan), easing: 'linear' });
      } catch (e) { anim = null; }
      if (anim) {
        th.style.width = F.toFixed(2) + 'px'; th.style.transform = this.shape(this.X.to, 0, this.W.to, 0, F);   // 播完就停在这里 / where it rests afterwards
        this.flight = { plan: plan, anim: anim, t0: now(), len: flightLength(plan), tx: this.X.to, tw: this.W.to, landed: false };
      }
    }
    run(this.tick);
  };
  /* 播到哪了：把弹簧的位置和速度对上 / sync the springs to the playback position */
  Lens.prototype.seek = function () {
    var f = this.flight, t = Number(f.anim.currentTime) || 0;
    if (f.anim.playState === 'finished' || now() - f.t0 > f.len + 600) t = f.len;
    var p = sampleFlight(f.plan, t);
    this.X.x = p.x; this.X.v = p.xv; this.W.x = p.w; this.W.v = p.wv; this.K.x = p.k; this.K.v = p.kv;
    return t;
  };
  Lens.prototype.follow = function (dt) {
    var f = this.flight, t = this.seek(), d = this.S.step(dt);
    if (!f.landed && t >= f.plan.land * f.plan.ms) { f.landed = true; this.fly = false; this.K.to = 0; this.land(); }
    if (t >= f.len) { this.flight = null; this.X.snap(f.tx); this.W.snap(f.tw); this.K.snap(0); this.paint(); f.anim.cancel(); return d; }
    this.paint();
    return true;
  };
  /* 半路叫停：从当下的位置、速度交还给逐帧的弹簧 / stop mid-way and hand position and velocity back to the live springs */
  Lens.prototype.drop = function () {
    var f = this.flight;
    if (!f) return;
    this.seek(); this.flight = null;
    this.paint(); f.anim.cancel();
  };
  /* F 是元素实际的宽，w 是此刻看上去的宽 / F is the element's real width, w the width it should appear to have */
  Lens.prototype.shape = function (x, v, w, k, F) {
    var o = this.o, lift = clamp(k, 0, 1.3), h = this.h || 1;
    w = Math.max(8, w);
    var st = CALM ? 0 : Math.min(0.24, Math.abs(v) / 2600);
    var gx = o.growX == null ? 8 : o.growX, gy = o.growY == null ? 6 : o.growY;
    var sx = (1 + st) * (1 + lift * 2 * gx / w), sy = (1 + lift * 2 * gy / h) / Math.sqrt(1 + st);
    return 'translate3d(' + (x + (w - F) / 2).toFixed(2) + 'px,0,0) scale(' + (sx * w / F).toFixed(4) + ',' + sy.toFixed(4) + ')';
  };
  Lens.prototype.paint = function () {
    var th = this.thumb, o = this.o, lift = clamp(this.K.x, 0, 1.3), w = Math.max(8, this.W.x);
    if (!this.flight) { th.style.width = w.toFixed(2) + 'px'; th.style.transform = this.shape(this.X.x, this.X.v, w, this.K.x, w); }
    var up = lift > 0.05;
    if (up !== this.up) { this.up = up; th.classList.toggle('is-up', up); this.track.classList.toggle('is-lift', up); }
    if (o.react !== false && !CALM) {   /* 整条栏也跟着有反应：按住时微微变宽，拖的方向上被带偏一点点 */
      var bar = this.bar, tw = this.bw || (this.bw = bar.offsetWidth || 1), bs = 1 + lift * (o.barGrow == null ? 6 : o.barGrow) / tw;
      bar.style.scale = Math.abs(bs - 1) < 0.0004 ? '' : bs.toFixed(4);
      bar.style.translate = Math.abs(this.S.x) < 0.03 ? '' : this.S.x.toFixed(2) + 'px 0';
    }
  };
  /* 重播「落下」的那一圈亮：以前用 offsetWidth 逼一次整页重排来重启动画，换到下一帧再加类，省掉这次重排
     Replay the landing flash by re-adding the class next frame instead of forcing a whole-page reflow */
  Lens.prototype.land = function () { var th = this.thumb; th.classList.remove('is-land'); g.requestAnimationFrame(function () { th.classList.add('is-land'); }); };

  /* 拖出头之后的「橡皮筋」：越拖越费劲，最多多走 max */
  function band(over, max) { return max * (1 - 1 / (1 + 0.55 * over / max)); }
  function speedOf(hist) {   // 最近 80 毫秒的平均速度（px / ms）
    var n = hist.length, last = hist[n - 1], i = n - 1;
    while (i > 0 && last.t - hist[i - 1].t <= 80) i--;
    var dt = last.t - hist[i].t;
    return dt > 0 ? (last.x - hist[i].x) / dt : 0;
  }

  /* ───────── 开关 ─────────
     平时：一颗白色实心的钮。按住：钮浮起来、放大到一倍半、变透明，轨道的颜色从它里面透出来、在边缘被折弯。
     跟手拖动，拖出头有橡皮筋；甩一下按甩的方向算，否则看停在哪一半。 */
  function Toggle(el, o) {
    var self = this;
    o = this.o = o || {}; this.el = el;
    el.classList.add('lq-switch');
    if (!el.hasAttribute('role')) el.setAttribute('role', 'switch');
    this.on = el.getAttribute('aria-checked') === 'true';
    el.setAttribute('aria-checked', String(this.on));
    el.innerHTML = '<i class="lq-sw-track" aria-hidden="true"></i><i class="lq-sw-thumb" data-lq="knob" aria-hidden="true"></i>';
    this.thumb = el.lastChild;
    apply(this.thumb);
    this.P = new Spring(this.on ? 1 : 0, 15, 0.7, 0.002); this.K = new Spring(0, 16, 0.6, 0.004);
    this.down = null; this.swallow = 0; this.up = false;
    this.tick = function (dt) { var a = self.P.step(dt), b = self.K.step(dt); self.paint(); return a || b || !!self.down; };
    el.addEventListener('pointerdown', function (e) {
      if (e.button || el.disabled) return;
      self.down = { id: e.pointerId, x: e.clientX, p0: self.P.x, moved: false, hist: [{ t: now(), x: e.clientX * self.sign() }] };
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      self.K.to = 1; self.P.tune(40, 1);
      run(self.tick);
    });
    el.addEventListener('pointermove', function (e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      var dx = (e.clientX - d.x) * self.sign(), tr = self.travel(), raw = d.p0 + dx / tr;
      if (Math.abs(dx) > 3) d.moved = true;
      d.hist.push({ t: now(), x: e.clientX * self.sign() }); if (d.hist.length > 12) d.hist.shift();
      self.P.to = raw < 0 ? -band(-raw * tr, 12) / tr : raw > 1 ? 1 + band((raw - 1) * tr, 12) / tr : raw;
      run(self.tick);
    });
    function end(e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      self.down = null; self.K.to = 0; self.P.tune(15, 0.7);
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}
      self.swallow = now() + 380;   // 松手后浏览器补发的那一下点击不再算一次（触屏上它来得晚）
      var next = self.on, v = speedOf(d.hist);
      if (e.type !== 'pointercancel') next = !d.moved ? !self.on : Math.abs(v) > 0.11 ? v > 0 : self.P.x > 0.5;
      self.set(next, true);
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('click', function (e) { e.preventDefault(); if (now() < self.swallow) return; self.set(!self.on, true); });   // 键盘空格 / 回车
    if (g.ResizeObserver) new ResizeObserver(function () { self.paint(); }).observe(el);   // 面板还没展开时量到的宽度是 0，展开后要重画
    this.paint();
  }
  // 从右往左的界面（阿拉伯语）：关在右、开在左，拖动方向也反过来 / RTL: off sits on the right, on on the left, and drags invert
  Toggle.prototype.sign = function () { return g.getComputedStyle && g.getComputedStyle(this.el).direction === 'rtl' ? -1 : 1; };
  Toggle.prototype.travel = function () { return Math.max(1, this.el.clientWidth - this.thumb.offsetWidth - 4); };
  Toggle.prototype.set = function (v, user) {
    var changed = v !== this.on;
    this.on = v; this.el.setAttribute('aria-checked', String(v));
    this.P.to = v ? 1 : 0;
    run(this.tick);
    if (changed && user && this.o.onChange) this.o.onChange(v);
  };
  Toggle.prototype.paint = function () {
    var p = this.P.x, k = clamp(this.K.x, 0, 1.2), up = k > 0.05;
    this.el.style.setProperty('--p', clamp(p, 0, 1).toFixed(3));
    this.thumb.style.setProperty('--solid', clamp(1 - 1.4 * k, 0, 1).toFixed(3));
    var tr = this.travel(), x = this.sign() < 0 ? (1 - p) * tr : p * tr;
    this.thumb.style.transform = 'translate3d(' + x.toFixed(2) + 'px,0,0) scale(' + (1 + 0.5 * k).toFixed(4) + ')';
    if (up !== this.up) { this.up = up; this.thumb.classList.toggle('is-up', up); }
  };

  /* ───────── 滑杆 ─────────
     平时：细轨道上一颗白色的钮。按住：钮变成透镜，底下的轨道被它放大、折弯；点轨道上任意位置，钮直接过去再跟着拖。 */
  function Slider(el, o) {
    var self = this;
    o = this.o = o || {}; this.el = el;
    this.min = o.min == null ? 0 : o.min; this.max = o.max == null ? 1 : o.max; this.step = o.step || 0.01;
    this.value = clamp(o.value == null ? this.min : o.value, this.min, this.max);
    el.classList.add('lq-slider');
    el.setAttribute('role', 'slider'); el.tabIndex = 0;
    el.setAttribute('aria-valuemin', this.min); el.setAttribute('aria-valuemax', this.max);
    el.setAttribute('aria-orientation', 'horizontal');
    el.innerHTML = '<i class="lq-sl-track" aria-hidden="true"><i class="lq-sl-fill"></i></i><i class="lq-sl-thumb" data-lq="nub" aria-hidden="true"></i>';
    this.thumb = el.lastChild; this.fill = el.firstChild.firstChild;
    apply(this.thumb);
    this.F = new Spring(this.frac(this.value), 30, 1, 0.0006); this.K = new Spring(0, 16, 0.6, 0.004);
    this.down = null; this.up = false;
    this.tick = function (dt) { var a = self.F.step(dt), b = self.K.step(dt); self.paint(); return a || b || !!self.down; };
    function at(e) {
      var b = el.getBoundingClientRect(), tw = self.thumb.offsetWidth, f = clamp((e.clientX - b.left - tw / 2) / Math.max(1, b.width - tw), 0, 1);
      self.F.to = f;
      self.commit(self.min + f * (self.max - self.min), true);
    }
    el.addEventListener('pointerdown', function (e) {
      if (e.button) return;
      self.down = { id: e.pointerId };
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      self.K.to = 1; at(e); run(self.tick);
    });
    el.addEventListener('pointermove', function (e) { if (self.down && self.down.id === e.pointerId) { at(e); run(self.tick); } });
    function end(e) {
      if (!self.down || self.down.id !== e.pointerId) return;
      self.down = null; self.K.to = 0; self.F.to = self.frac(self.value);
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}
      run(self.tick);
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keydown', function (e) {
      var k = e.key, big = (self.max - self.min) / 10, v = self.value;
      if (k === 'ArrowRight' || k === 'ArrowUp') v += self.step; else if (k === 'ArrowLeft' || k === 'ArrowDown') v -= self.step;
      else if (k === 'PageUp') v += big; else if (k === 'PageDown') v -= big; else if (k === 'Home') v = self.min; else if (k === 'End') v = self.max; else return;
      e.preventDefault(); self.set(v, true);
    });
    if (g.ResizeObserver) new ResizeObserver(function () { self.paint(); }).observe(el);
    this.commit(this.value, false);
    this.paint();
  }
  Slider.prototype.frac = function (v) { return (v - this.min) / (this.max - this.min || 1); };
  Slider.prototype.commit = function (v, user) {
    var s = this.step, snapped = clamp(Math.round((v - this.min) / s) * s + this.min, this.min, this.max);
    snapped = Math.round(snapped * 1e6) / 1e6;
    var changed = snapped !== this.value;
    this.value = snapped;
    this.el.setAttribute('aria-valuenow', snapped);
    if (this.o.text) this.el.setAttribute('aria-valuetext', this.o.text(snapped));
    if (changed && user && this.o.onInput) this.o.onInput(snapped);
  };
  Slider.prototype.set = function (v, user) { this.commit(v, user); this.F.to = this.frac(this.value); run(this.tick); };
  Slider.prototype.paint = function () {
    var el = this.el, tw = this.thumb.offsetWidth || 36, W = Math.max(1, el.clientWidth - tw), f = clamp(this.F.x, 0, 1), k = clamp(this.K.x, 0, 1.2), up = k > 0.05;
    var st = CALM ? 0 : Math.min(0.05, Math.abs(this.F.v * W) / 9000), x = f * W;
    this.fill.style.width = (x + tw / 2).toFixed(2) + 'px';
    this.thumb.style.setProperty('--solid', clamp(1 - 1.35 * k, 0, 1).toFixed(3));
    this.thumb.style.transform = 'translate3d(' + x.toFixed(2) + 'px,0,0) scale(' + ((1 + st) * (1 + 0.5 * k)).toFixed(4) + ',' + ((1 + 0.5 * k) / Math.sqrt(1 + st)).toFixed(4) + ')';
    if (up !== this.up) { this.up = up; this.thumb.classList.toggle('is-up', up); }
  };

  /* ───────── 滑动确认 ─────────
     一颗上了色的玻璃钮，拖到头才算数（防误触）。拖的时候钮变成透镜，经过的字被它放大；没拖到头松手会弹回去。 */
  function Confirm(el, o) {
    var self = this;
    o = this.o = o || {}; this.el = el;
    el.classList.add('lq-confirm');
    el.setAttribute('role', 'button'); el.tabIndex = 0;
    el.innerHTML = '<span class="lq-cf-well" aria-hidden="true"><i class="lq-cf-fill"></i><span class="lq-cf-text">' + (o.text || '滑动确认') + '</span></span>'
      + '<i class="lq-cf-knob" data-lq="knob" data-lq-tone="violet" aria-hidden="true">' + (o.icon || '') + '</i>';
    this.knob = el.lastChild;
    apply(this.knob);
    this.F = new Spring(0, 40, 1, 0.0006); this.K = new Spring(0, 16, 0.6, 0.004);
    this.down = null; this.done = false; this.up = false;
    this.tick = function (dt) { var a = self.F.step(dt), b = self.K.step(dt); self.paint(); return a || b || !!self.down; };
    el.addEventListener('pointerdown', function (e) {
      if (e.button || self.done) return;
      self.down = { id: e.pointerId, x: e.clientX, f0: self.F.x };
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      self.K.to = 1; self.F.tune(40, 1); run(self.tick);
    });
    el.addEventListener('pointermove', function (e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      var tr = self.travel(), raw = d.f0 + (e.clientX - d.x) / tr;
      self.F.to = raw < 0 ? -band(-raw * tr, 10) / tr : raw > 1 ? 1 + band((raw - 1) * tr, 10) / tr : raw;
      run(self.tick);
    });
    function end(e) {
      var d = self.down;
      if (!d || d.id !== e.pointerId) return;
      self.down = null; self.K.to = 0;
      try { el.releasePointerCapture(e.pointerId); } catch (err) {}
      if (e.type !== 'pointercancel' && self.F.to >= 0.86) self.finish(); else { self.F.tune(14, 0.55); self.F.to = 0; run(self.tick); }
    }
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
    el.addEventListener('keydown', function (e) { if ((e.key === 'Enter' || e.key === ' ') && !self.done) { e.preventDefault(); self.finish(); } });
    if (g.ResizeObserver) new ResizeObserver(function () { self.paint(); }).observe(el);
    this.paint();
  }
  Confirm.prototype.travel = function () { return Math.max(1, this.el.clientWidth - this.knob.offsetWidth - 8); };
  Confirm.prototype.finish = function () {
    if (this.done) return;
    this.done = true; this.F.tune(18, 0.72); this.F.to = 1; this.K.to = 0;
    this.el.classList.add('is-done'); this.el.setAttribute('aria-disabled', 'true');
    run(this.tick);
    if (this.o.onConfirm) this.o.onConfirm();
  };
  Confirm.prototype.paint = function () {
    var f = this.F.x, k = clamp(this.K.x, 0, 1.2), up = k > 0.05, x = f * this.travel();
    this.el.style.setProperty('--f', clamp(f, 0, 1).toFixed(3));
    this.el.style.setProperty('--x', x.toFixed(2) + 'px');
    this.knob.style.transform = 'translate3d(' + x.toFixed(2) + 'px,0,0) scale(' + (1 + 0.12 * k).toFixed(4) + ')';
    if (up !== this.up) { this.up = up; this.knob.classList.toggle('is-up', up); }
  };

  /* ───────── 从触发它的那块玻璃里「长出来」的面板 ─────────
     打开：面板从触发它的那块玻璃的位置、大小、圆角出发，长到自己的尺寸；宽和高各一根弹簧，快慢不同，所以像水滴一样晃一下。
     关闭：原路缩回去，缩完触发它的那块玻璃再露出来。全程是同一块玻璃在变，边缘的折射每一帧都跟着形状走。 */
  var pops = [], scrim = null;
  function scrimEl() {
    if (!scrim) {
      scrim = doc.createElement('div');
      scrim.className = 'lq-scrim';
      scrim.addEventListener('click', function () { closeAll(); });
      doc.body.appendChild(scrim);
      /* 第一次用：先让浏览器记住「透明」这个起点，再加 .on。不然新元素一出生就是半黑，没有淡入，整屏猛地暗一下（进页后第一次开弹窗的那一闪）
         First use: commit the transparent state before .on lands; a brand-new element otherwise paints at full dim with no fade, a one-frame flash */
      void g.getComputedStyle(scrim).opacity;
    }
    return scrim;
  }
  function closeAll(except) { pops.forEach(function (p) { if (p !== except && p.state === 1) p.close(); }); }
  var FOCUSABLE = 'a[href],button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex="-1"])';
  /* 面板刚长出来的那一瞬间，里面还留着触发它的那块玻璃上的内容（很快淡掉）：这是一份不能点、读屏也读不到的拷贝 */
  function ghostify(gh, html) {
    gh.innerHTML = html;
    [].forEach.call(gh.querySelectorAll('.lq-b, .lq-s, .lq-thumb'), function (n) { n.parentNode.removeChild(n); });
    [].forEach.call(gh.querySelectorAll('*'), function (n) {
      for (var i = n.attributes.length - 1; i >= 0; i--) { var a = n.attributes[i].name; if (a === 'id' || a === 'tabindex' || (a.indexOf('data-') === 0 && a !== 'data-tone')) n.removeAttribute(a); }
    });
  }
  /* 拷贝里的字照钮自己的样子排（字号、字重、颜色、图标和字怎么并排），刚按下去的那团光也带过去（返回它的位置和亮度，由 paint 画在玻璃上：
     画在拷贝里会被钮的形状裁出一圈硬边，面板一长大就露出一块圆斑）。
     不然打开的第一帧里字突然换个大小、光突然灭掉，关上的最后一帧再跳回来，头尾各闪一下。只管停在正中的弹窗、触发它的是一颗钮的时候
     The ghost copies the button's own type and layout, and the glow of the press comes along too (its place and strength are returned and paint
     draws it on the glass: inside the ghost it was clipped to the button's shape and showed as a disc once the panel grew). Otherwise the label
     changes size and the glow goes out on the first frame, and it all jumps back on the last: a blink at each end. Only for centred popups grown
     from a button */
  var LOOK = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'color'], ROW = ['display', 'flexDirection', 'alignItems', 'justifyContent', 'gap', 'padding'];
  function echo(gh, tr) {
    var s = gh.style, on = !!tr && /^button$/i.test(tr.tagName), cs = on ? getComputedStyle(tr) : null, row = on && /flex|grid/.test(cs.display);
    LOOK.concat(ROW).forEach(function (k) { s[k] = on && (row || ROW.indexOf(k) < 0) ? cs[k] || '' : ''; });
    var st = on && byEl ? byEl.get(tr) : null, L = st && lives ? lives.get(tr) : null, a = L ? L.lit() : 0;
    if (!(a > 0.02)) return null;
    var x = parseFloat(st.spec.style.getPropertyValue('--gx')), y = parseFloat(st.spec.style.getPropertyValue('--gy'));
    return [x === x ? x : tr.offsetWidth / 2, y === y ? y : tr.offsetHeight / 2, 0.28 * a];
  }
  /* 弹窗关闭钮和面板圆角同心：关闭钮离上边多远，离右边就多远（iOS 的做法），不管标题栏怎么排、内容离边多少。
     量出来再挪，不写死 / the close button sits concentric with the panel's rounded corner: its right gap equals its top gap */
  function alignHead(inner) {
    var w = inner.offsetWidth; if (!w) return;
    /* 用布局位置量（offsetLeft/Top 一路加到 inner），开场动画的缩放不影响 / layout offsets, immune to the open animation's transforms */
    function pos(e) { var l = 0, t = 0, n = e; while (n && n !== inner) { l += n.offsetLeft; t += n.offsetTop; var op = n.offsetParent; if (!op || !inner.contains(op) && op !== inner) { if (op !== inner) return null; } n = op; } return n === inner ? { t: t, r: w - l - e.offsetWidth } : null; }
    /* 右上角那颗圆钮：认类名，也认任何宽高相等、28–44px 的按钮（v2 各页面的关闭钮类名不一样）/ the round top-right button, by class or by shape */
    var xs = inner.querySelectorAll('.xbtn, .v2-pp-x, [data-pop-close], button'), x = null;
    for (var i = 0; i < xs.length; i++) {
      var e = xs[i]; if (!e.offsetWidth) continue;
      if (!e.matches('.xbtn, .v2-pp-x, [data-pop-close]') && (e.offsetWidth !== e.offsetHeight || e.offsetWidth < 28 || e.offsetWidth > 44)) continue;
      e.style.marginRight = '';
      var c = pos(e);
      if (!c || c.t < 0 || c.t > 32 || c.r < -1 || c.r > 40) continue;   // 只管右上角那一颗 / only the top-right one
      x = e; break;
    }
    if (!x) return;
    var xi = pos(x), d = xi.t - xi.r;   // 右边空得少就往里挪 / push inward by the shortfall
    if (Math.abs(d) > 0.5) x.style.marginRight = ((parseFloat(getComputedStyle(x).marginRight) || 0) + d).toFixed(1) + 'px';
  }

  /* 触发它的钮自己有没有底：玻璃件、有底色的都算有；底栏的「更多」、文字行没有
     Does the trigger have a surface of its own? Glass or a filled button does; a tab bar item or a text row does not */
  function isBare(el) {
    if (el.classList.contains('lq') || el.classList.contains('gl') || (byEl && byEl.get(el))) return false;
    var cs = getComputedStyle(el), m = /rgba?\(([^)]+)\)/.exec(cs.backgroundColor), p = m ? m[1].split(/[,\s/]+/).filter(Boolean).map(Number) : [];
    return cs.backgroundImage === 'none' && (!p.length || (p.length > 3 && p[3] < 0.04));
  }

  function Pop(o) {
    var self = this;
    this.o = o; this.state = 0;   // 0 关着，1 正在开 / 开着，2 正在关
    var p = this.panel = doc.createElement('div');
    p.className = 'lq-pop' + (o.cls ? ' ' + o.cls : '');
    p.hidden = true; p.tabIndex = -1;
    p.setAttribute('role', o.role || 'dialog');
    if (o.label) p.setAttribute('aria-label', o.label);
    if (o.modal) p.setAttribute('aria-modal', 'true');
    p.setAttribute('data-lq', o.variant || 'panel');
    /* 单个面板改玻璃参数（例：盖在忙乱图表上的列表，边缘弯得窄一点、浅一点）：o.lq = { bezel, depth, ... } 写成 data-lq-* */
    if (o.lq) Object.keys(o.lq).forEach(function (k) { p.setAttribute('data-lq-' + k, String(o.lq[k])); });
    var inn = this.inner = doc.createElement('div');
    inn.className = 'lq-pop-in';
    var gh = this.ghost = doc.createElement('div');
    gh.className = 'lq-pop-ghost' + (o.ghostCls ? ' ' + o.ghostCls : ''); gh.setAttribute('aria-hidden', 'true');
    if ('inert' in gh) gh.inert = true;
    p.appendChild(inn); p.appendChild(gh);
    /* 内容换了（React 晚一拍画进来、列表多了一行）：再对一次标题栏；跳动的价格只换文字，不算 */
    var alignQ = 0; this.align = function () { if (alignQ) return; alignQ = g.requestAnimationFrame(function () { alignQ = 0; if (self.state === 1) alignHead(inn); }); };
    if (g.MutationObserver) new MutationObserver(function (ms) { for (var i = 0; i < ms.length; i++) { var a = ms[i].addedNodes, r = ms[i].removedNodes, j; for (j = 0; j < a.length; j++) if (a[j].nodeType === 1) return self.align(); for (j = 0; j < r.length; j++) if (r[j].nodeType === 1) return self.align(); } }).observe(inn, { childList: true, subtree: true });
    doc.body.appendChild(p);
    var st = this.st = apply(p);
    if (st) rimOf(st);
    /* 影子单独一层：按最后的大小只画一次，之后跟着面板缩放、淡入。以前写在面板上，一圈能盖满手机屏幕的模糊影子每一帧都要重画。只在开着的时候待在页面里
       The shadow on a layer of its own: painted once at the final size, then scaled and faded with the panel. On the panel itself, a blur large
       enough to cover a phone screen was repainted on every frame. In the page only while the popup is open */
    var sh = this.sh = doc.createElement('div');
    sh.className = 'lq-pop-sh'; sh.setAttribute('aria-hidden', 'true'); sh.setAttribute('data-lq-skip', '');
    this.px = new Spring(0, 15, 0.74, 0.0008); this.py = new Spring(0, 12.5, 0.66, 0.0008); this.oy = new Spring(0, 18, 0.8, 0.05);
    this.A = null; this.B = null; this.rA = 0; this.rB = val(o.radius) || 26; this.trig = null; this.drag = null; this.mark = null;
    this.from = o.from || { blur: 3.5, dim: 0.68, tint: [255, 255, 255, 0.07] };
    this.to = o.to || { blur: 20, dim: 0.6, tint: [26, 26, 33, 0.56] };
    this.memo = {};
    /* 开到底的材质写在面板上一次就够，给里面没写自己材质的小玻璃继承；过渡中的值只写在玻璃体那一层（见 paint）
       The resting material goes on the panel once, for glasses inside that inherit it; the values in between go on the glass layer only (see paint) */
    if (o.to) { p.style.setProperty('--lq-blur', o.to.blur + 'px'); p.style.setProperty('--lq-dim', String(o.to.dim)); p.style.setProperty('--lq-tint', mixTint(o.to.tint, o.to.tint, 1)); }
    if (st && st.filter) { st.lock = true; retile(st, Math.round(this.rB), Math.round(st.o.bezel)); }   // 先把最终形状的零件备好，第一次打开就不用等
    this.tick = function (dt) {
      var a = self.px.step(dt), b = self.py.step(dt), c = self.oy.step(dt);
      if (self.mid) { a = self.tx.step(dt) || a; b = self.ty.step(dt) || b; c = self.hx.step(dt) || c; }
      self.paint();
      if (self.state === 2 && self.px.x < 0.006 && self.py.x < 0.006 && (!self.mid || (self.tx.x < 0.006 && self.ty.x < 0.006))) { self.finishClose(); return false; }   // 剩不到千分之六（两像素）才换回钮 / hand back to the button within ~2 px
      if (!a && !b && !c && !self.drag) { if (self.state === 2) self.finishClose(); else self.settled(); return false; }
      return true;
    };
    this.onDown = function (e) {
      if (self.state !== 1) return;
      var t = e.target;
      if (p.contains(t) || (self.trig && self.trig.contains(t)) || (t.closest && t.closest('.lq-pop, .mnote'))) return;
      if (o.modal && t === scrim) return;   // 点遮罩由遮罩自己的 click 来关，别关两遍
      self.close();
    };
    this.onKey = function (e) {
      if (self.state !== 1) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); self.close(); return; }
      if (e.key === 'Tab' && o.modal) {
        var f = [].filter.call(p.querySelectorAll(FOCUSABLE), function (n) { return n.offsetWidth > 0 && !gh.contains(n); });
        if (!f.length) { e.preventDefault(); return; }
        var first = f[0], last = f[f.length - 1], act = doc.activeElement;
        if (e.shiftKey && (act === first || act === p)) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && act === last) { e.preventDefault(); first.focus(); }
      }
    };
    this.onResize = function () { if (self.state === 1) { self.place(); self.paint(); } };
    /* anchor: 'center' —— 停在屏幕正中间，但还是从按下的那颗按钮里飞出来、关掉时缩回同一颗。
       跨半个屏幕飞，整块平移会显得硬，所以朝着目标的那条边先走（px / py），背着目标的那条边跟在后面（tx / ty）：中途被拉长，到位再收拢，像一滴水被甩过去 */
    this.mid = o.anchor === 'center';
    this.tx = new Spring(0, 10.5, 0.9, 0.0008); this.ty = new Spring(0, 9.5, 0.88, 0.0008); this.hx = new Spring(0, 17, 0.86, 0.05);
    p.addEventListener('click', function (e) { var c = e.target.closest ? e.target.closest('[data-pop-close]') : null; if (c && p.contains(c)) self.close(); });
    p.addEventListener('pointerdown', function () { if (self.state === 1) self.settled(); }, true);   // 没停稳就碰到里面：先放开，按住时的透镜要取里面的字 / touched before it landed: the lens under the finger samples the text in here
    /* 手机上：按住面板顶部那一段往下拖，可以把它拖回去 */
    p.addEventListener('pointerdown', function (e) {
      if (!val(o.dismiss) || e.button || self.state !== 1) return;
      var h = e.target.closest ? e.target.closest('[data-pop-grab]') : null;
      if (!h || (e.target.closest && e.target.closest('button, a, input'))) return;
      self.drag = { id: e.pointerId, y: e.clientY, hist: [{ t: now(), x: e.clientY }] };
      try { p.setPointerCapture(e.pointerId); } catch (err) {}
      self.oy.tune(40, 1);
    });
    p.addEventListener('pointermove', function (e) {
      var d = self.drag;
      if (!d || d.id !== e.pointerId) return;
      var dy = e.clientY - d.y;
      d.hist.push({ t: now(), x: e.clientY }); if (d.hist.length > 12) d.hist.shift();
      self.oy.to = dy < 0 ? -band(-dy, 14) : dy;
      run(self.tick);
    });
    function dragEnd(e) {
      var d = self.drag;
      if (!d || d.id !== e.pointerId) return;
      self.drag = null; self.oy.tune(18, 0.8);
      try { p.releasePointerCapture(e.pointerId); } catch (err) {}
      var v = speedOf(d.hist), far = self.oy.to > 110 || v > 0.6;
      self.oy.to = 0;
      if (far && e.type !== 'pointercancel') self.close(); else run(self.tick);
    }
    p.addEventListener('pointerup', dragEnd);
    p.addEventListener('pointercancel', dragEnd);
    pops.push(this);
  }
  /* 刘海 / 灵动岛 / 状态栏和底部横条占掉的高度（iOS 的 safe-area），面板不能伸进去，否则关闭钮被挡住点不到
     Safe-area insets (notch / status bar / home indicator): panels must stay clear of them */
  var safeProbe = null;
  function safeInsets() {
    if (!safeProbe) {
      safeProbe = document.createElement('div');
      safeProbe.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px);padding-bottom:env(safe-area-inset-bottom,0px)';
      document.body.appendChild(safeProbe);
    }
    var cs = g.getComputedStyle(safeProbe);
    return { t: parseFloat(cs.paddingTop) || 0, b: parseFloat(cs.paddingBottom) || 0 };
  }
  /* 弹窗一直锁着（pretile），停下来也不烤成一张图：烤就是当着人的面拆掉滤镜换一张，点里面的按钮改了高度还要拆装两遍，
     而一块面板烤和不烤一帧只差 0.1 毫秒（实测 2.5 / 2.6 毫秒），不值得（2026-12-22）
     Popups stay locked (pretile) and are never baked, even at rest: baking swaps the filter's insides while the user is looking,
     twice more whenever a tap changes the height, and for a single panel it only saves about 0.1 ms a frame (2.5 vs 2.6 measured) */
  /* 量起点：触发它的那块玻璃在哪、多大、多圆。
     停在正中的弹窗量的是眼前这颗钮真实的样子（按下去是鼓起来的），第一帧才严丝合缝；而且只在打开和关上的那一刻量：
     开着的时候起点用不上，以前里面的高度每变一次就重新量一遍，半路上量到挪了位置的钮，面板会跳一下。
     贴着钮排的菜单照旧用没鼓起来的尺寸，跟着钮走
     Measure the start: where the trigger is, how big, how round. A centred popup takes the button exactly as it looks now (swollen by the
     press) so the first frame matches, and only when opening and closing: re-measuring on every height change could catch a button that had
     moved and jerk the panel. Menus anchored to their button keep using its unswollen size and follow it. */
  Pop.prototype.aim = function () {
    var tr = this.trig, b = tr.getBoundingClientRect(), w = tr.offsetWidth, h = tr.offsetHeight, mid = this.mid;
    if (this.A && !(b.width > 0 && b.height > 0)) return;   // 钮已经不在页面上了：用上一次量到的 / the trigger is gone: keep the last box
    this.A = mid ? { l: b.left, t: b.top, w: b.width, h: b.height } : { l: b.left + b.width / 2 - w / 2, t: b.top + b.height / 2 - h / 2, w: w, h: h };
    this.gw = w; this.gh = h;
    this.rA = radiusOf(tr, w, h) * (mid && h ? b.height / h : 1);
    this.ghost.style.width = w + 'px'; this.ghost.style.height = h + 'px';
  };
  function lift(n) { if (n.parentNode) n.parentNode.removeChild(n); }
  Pop.prototype.shadeBox = function () { var s = this.sh.style, B = this.B; s.width = B.w + 'px'; s.height = B.h + 'px'; s.borderRadius = this.rB + 'px'; };
  /* 量出终点（面板自己的位置与大小）/ measure the end: the panel's own place and size */
  Pop.prototype.place = function () {
    var o = this.o, tr = this.trig, p = this.panel, inn = this.inner;
    this.rB = val(o.radius) || 26;
    var vw = root.offsetWidth || root.clientWidth, vh = g.innerHeight, m = val(o.margin, vw);   // 用 offsetWidth：弹窗打开时滚动条会藏起来，clientWidth 会跟着变，重新量高度时就会横跳
    if (m == null) m = 12;
    var an = val(o.anchor, vw) || 'tr';
    // 阿拉伯语：写死的对齐边左右对调，面板朝屏幕里面长；anchor 是函数的自己会判断 / RTL: swap fixed anchors
    if (typeof o.anchor !== 'function' && g.getComputedStyle(tr).direction === 'rtl') an = { tr: 'tl', tl: 'tr', br: 'bL', bl: 'be', be: 'bl', al: 'ae', ae: 'al', r: 'l' }[an] || an;
    if (this.mid !== (an === 'center')) { this.mid = an === 'center'; inn.style.transformOrigin = this.mid ? '0 0' : ''; }
    if (!this.mid || !this.A) this.aim();
    var A = this.A, Bw = Math.min(val(o.width, vw) || 320, vw - 2 * m), sc = inn.scrollTop;
    inn.style.width = Bw + 'px'; inn.style.height = 'auto';
    var sa = safeInsets(), mt = m + sa.t, mb = m + sa.b, nh = inn.offsetHeight, fh = parseFloat(getComputedStyle(inn).height);
    if (fh > nh) nh = Math.ceil(fh - 0.01);   // offsetHeight 四舍五入会少掉零点几像素，里面就多出一截能滚的 / offsetHeight rounds down and would leave a sliver to scroll
    var Bh = Math.min(nh, vh - mt - mb);
    if (an === 'center') {   // 手机键盘弹出来时，以还看得见的那一块为准居中
      var vv = g.visualViewport, H = vv ? Math.min(vv.height, vh) : vh, off = vv ? vv.offsetTop : 0;
      if (Bh > H - mt - mb) Bh = H - mt - mb;
    }
    inn.style.height = Bh + 'px';
    if (sc) inn.scrollTop = sc;   // 量高度时放开了一下，滚动位置会回到顶上：放回去 / measuring let go of the height and reset the scroll position: put it back
    var B = { w: Bw, h: Bh, l: 0, t: 0 };
    if (an === 'tl') { B.l = A.l; B.t = A.t; }
    else if (an === 'bc') { B.l = A.l + A.w / 2 - Bw / 2; B.t = A.t + A.h - Bh; }
    else if (an === 'br') { B.l = A.l + A.w - Bw; B.t = A.t + A.h - Bh; }
    else if (an === 'bL') { B.l = A.l; B.t = A.t + A.h - Bh; }
    else if (an === 'l') { B.l = A.l - Bw - 8; B.t = A.t; }
    else if (an === 'r') { B.l = A.l + A.w + 8; B.t = A.t; }                       // 在右边展开（左栏的工具组）
    else if (an === 'bl') { B.l = A.l; B.t = A.t + A.h + 8; }                        // 在下面展开，左对齐 / 右对齐（工具栏的下拉菜单）
    else if (an === 'be') { B.l = A.l + A.w - Bw; B.t = A.t + A.h + 8; }
    else if (an === 'al') { B.l = A.l; B.t = A.t - Bh - 8; }                          // 在上面展开（底栏）
    else if (an === 'ae') { B.l = A.l + A.w - Bw; B.t = A.t - Bh - 8; }
    else if (an === 'center') {
      B.l = Math.round((vw - Bw) / 2); B.t = Math.round(Math.max(off + mt, off + (H - Bh) / 2)); this.B = B; this.shadeBox();   // 停在整像素上：内容高度变了重新居中时字不会糊一下 / whole pixels, so text stays crisp when it re-centres
      pretile(p, this.rB, Bw, Bh);
      return;
    }
    else if (an === 'bottom') { B.l = (vw - Bw) / 2; B.t = vh - mb - Bh; }
    else { B.l = A.l + A.w - Bw; B.t = A.t; }
    B.l = clamp(B.l, m, Math.max(m, vw - m - Bw)); B.t = clamp(B.t, mt, Math.max(mt, vh - mb - Bh));
    this.B = B; this.shadeBox();
    pretile(p, this.rB, Bw, Bh);
  };
  Pop.prototype.open = function () {
    var o = this.o, p = this.panel;
    if (this.state === 1) return;
    hold(700);
    closeAll(this);
    if (this.state === 0) {
      var tr = val(o.trigger);
      if (!tr) return;
      if (byEl && byEl.get(tr)) tr.classList.add('lq');   // 这一刻可能刚被 React 冲掉（见 keepClass），少了它下面读到的都不对 / React may have wiped it just now (see keepClass)
      this.trig = tr; this.bare = isBare(tr);
      this.mark = (o.mark && o.mark(tr)) || tr;   // 「已展开」标在谁身上（默认就是触发它的那个元素）
      this.focusBack = doc.activeElement;
      p.hidden = false;
      this.sh.style.zIndex = getComputedStyle(p).zIndex; p.parentNode.insertBefore(this.sh, p);
      var gs = byEl && byEl.get(p); if (gs && light.cur) lightPaint(gs);   // 高光先对上，不等它「露面」/ glint in place before the first frame
      p.style.left = '-9999px'; p.style.top = '0px'; p.style.width = '10px'; p.style.height = '10px';
      if (o.render) o.render(this.inner, this);
      ghostify(this.ghost, o.ghost === false ? '' : (typeof o.ghost === 'function' ? o.ghost(tr) : tr.innerHTML));
      this.A = null;
      this.place();
      this.glow = echo(this.ghost, this.mid ? tr : null);
      /* 停在正中的弹窗，里面的内容是跟着面板一起放大的：不说一声的话，浏览器每一帧都按新的大小把字重新画一遍，手机上一帧画不完就闪。
         说了就只按最终大小画一次，之后只缩放那张画好的。关上时才撤，免得停下来那一刻又换一次画法
         A centred popup scales its content as it grows. Unless told, the browser re-rasterises every glyph at every size, and a phone that
         can't finish in one frame blinks. Told, it paints once at full size and scales the picture. Kept until it closes, so nothing switches at rest */
      this.inner.style.willChange = this.mid ? 'transform' : '';
      alignHead(this.inner);   // place() 把里面定成最终宽度之后才量 / after place() fixes the final width
      this.px.snap(0); this.py.snap(0); this.oy.snap(0); this.tx.snap(0); this.ty.snap(0); this.hx.snap(0);
      if (this.mid) this.inner.style.transformOrigin = '0 0';
      if (!val(o.keep)) tr.style.visibility = 'hidden';   // keep：触发它的按钮留在原地（下拉菜单），不跟着变形
      this.mark.setAttribute('aria-expanded', 'true');
      doc.addEventListener('pointerdown', this.onDown, true);
      doc.addEventListener('keydown', this.onKey, true);
      g.addEventListener('resize', this.onResize);
      if (this.mid && g.visualViewport) { g.visualViewport.addEventListener('resize', this.onResize); g.visualViewport.addEventListener('scroll', this.onResize); }
    }
    if (this.state === 2) this.swap();
    this.state = 1; this.still = false;
    if (o.modal) { scrimEl().classList.add('on'); root.classList.add('lq-lock'); }
    p.classList.add('is-open'); p.classList.remove('is-closing');
    this.px.tune(15, 0.74); this.py.tune(12.5, 0.66);
    if (this.mid) { this.px.tune(15.5, 0.82); this.py.tune(14, 0.78); this.tx.tune(10.5, 0.9); this.ty.tune(9.5, 0.88); }
    this.px.to = 1; this.py.to = 1; this.tx.to = 1; this.ty.to = 1;
    if (CALM) { this.px.snap(1); this.py.snap(1); this.tx.snap(1); this.ty.snap(1); }
    this.paint();
    run(this.tick);
    if (o.onOpen) o.onOpen(this);
    this.align();
    var f = val(o.focus) ? p.querySelector(val(o.focus)) : null;
    try { (f || p).focus({ preventScroll: true }); } catch (e) { (f || p).focus(); }
  };
  Pop.prototype.close = function () {
    if (this.state !== 1 || (this.o.guard && !this.o.guard(this))) return;
    hold(450);
    this.state = 2; this.still = false;
    this.panel.classList.remove('is-open'); this.panel.classList.add('is-closing');
    this.px.tune(20, 1); this.py.tune(22, 1);
    if (this.mid) {   // 回去之前再量一次按钮在哪：开着的时候页面可能多了一行
      this.aim(); this.glow = null;
      this.swap(); this.px.tune(21, 1); this.py.tune(21, 1); this.tx.tune(15.5, 1); this.ty.tune(15.5, 1); this.hx.to = 0;
    }
    this.px.to = 0; this.py.to = 0; this.oy.to = 0; this.tx.to = 0; this.ty.to = 0;
    if (this.o.modal) { scrimEl().classList.remove('on'); root.classList.remove('lq-lock'); relight(true); }
    run(this.tick);
    if (CALM) this.finishClose();
  };
  Pop.prototype.finishClose = function () {
    if (this.state !== 2) return;
    this.state = 0;
    var p = this.panel, tr = this.trig, had = p.contains(doc.activeElement) || doc.activeElement === p;
    p.hidden = true; p.classList.remove('is-closing'); this.inner.style.willChange = ''; lift(this.sh);
    if (tr) tr.style.visibility = '';
    if (this.mark) this.mark.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', this.onDown, true);
    doc.removeEventListener('keydown', this.onKey, true);
    g.removeEventListener('resize', this.onResize);
    if (this.mid && g.visualViewport) { g.visualViewport.removeEventListener('resize', this.onResize); g.visualViewport.removeEventListener('scroll', this.onResize); }
    var fb = this.focusBack && doc.contains(this.focusBack) && this.focusBack.offsetWidth ? this.focusBack : tr;
    if (had && fb && fb.focus) { try { fb.focus({ preventScroll: true }); } catch (e) { fb.focus(); } }
    if (this.o.onClose) this.o.onClose(this);
  };
  Pop.prototype.refit = function () {
    if (this.state !== 1 || !this.A || !this.B) return;
    if (this.mid) {   // 停在中间的：上下两边一起挪，中心不动
      var was = this.B, bh = was.h + this.hx.x;
      this.place();
      if (this.B.h === was.h && this.B.w === was.w && this.B.l === was.l && this.B.t === was.t) return;   // 大小没变，什么都不用重画 / same box: nothing to repaint
      if (!CALM && Math.abs(bh - this.B.h) > 1) { this.hx.snap(bh - this.B.h); this.hx.to = 0; run(this.tick); }
      this.paint(); run(this.tick);
      return;
    }
    var h0 = lerp(this.A.h, this.B.h, this.py.x);
    this.place();
    var d = this.B.h - this.A.h;
    if (Math.abs(d) > 4 && !CALM) { this.py.snap((h0 - this.A.h) / d); this.py.tune(17, 0.86); this.py.to = 1; }
    this.paint(); run(this.tick);
  };
  Pop.prototype.toggle = function () { if (this.state === 1) this.close(); else this.open(); };
  /* 去程和回程，领头的那条边对调：把两组弹簧的位置和速度换过来，半路掉头也不会跳一下 */
  Pop.prototype.swap = function () {
    if (!this.mid) return;
    [[this.px, this.tx], [this.py, this.ty]].forEach(function (p) { var x = p[0].x, v = p[0].v; p[0].x = p[1].x; p[0].v = p[1].v; p[1].x = x; p[1].v = v; });
  };
  /* 停在正中间的面板：四条边各走各的进度 */
  Pop.prototype.edges = function () {
    var A = this.A, B = this.B, back = this.state === 2, hx = this.hx.x;
    function axis(a0, a1, b0, b1, lead, trail) {
      var d = (b0 + b1) / 2 - (a0 + a1) / 2, k = clamp(Math.abs(d) / 240, 0, 1), tr = lerp(lead, trail, k), neg = (d < 0) !== back;
      return [lerp(a0, b0, neg ? lead : tr), lerp(a1, b1, neg ? tr : lead)];
    }
    var x = axis(A.l, A.l + A.w, B.l, B.l + B.w, this.px.x, this.tx.x), y = axis(A.t, A.t + A.h, B.t - hx / 2, B.t + B.h + hx / 2, this.py.x, this.ty.x);
    return { L: x[0], R: x[1], T: y[0], Bt: y[1], q: clamp((this.px.x + this.py.x + this.tx.x + this.ty.x) / 4, 0, 1) };
  };
  /* 只写变了的值 / write only what changed */
  Pop.prototype.put = function (id, s, k, v) { if (this.memo[id] === v) return; this.memo[id] = v; if (k.charAt(0) === '-') s.setProperty(k, v); else s[k] = v; };
  /* 停稳了：里面的内容放到完全不透明。透明度一到 1，浏览器就把整块内容换一种画法重画一遍；以前是飞到四分之三的时候到 1 的，手机正好在那里卡一下。
     现在路上最多到千分之九百九十九，停稳了、画面不动的时候才放开，看不出来
     Landed: the content goes fully opaque. Reaching exactly 1 makes the browser repaint all of it another way, and that used to fall three
     quarters into the flight, where a phone hitched. It now stops at 0.999 on the way and lets go once nothing moves */
  Pop.prototype.settled = function () {
    if (!this.mid || this.still) return;
    this.still = true; this.paint();
  };
  var SHADE = [12, 34, 0, 0, 0, 0.42];   // 起点的影子：往下、多散、颜色 / the starting shadow: y, blur, colour
  Pop.prototype.paint = function () {
    var A = this.A, B = this.B;
    if (!A || !B) return;
    var p = this.panel, X = this.px.x, Y = this.py.x, oy = this.oy.x, q = clamp((X + Y) / 2, 0, 1), s = p.style;
    var L = lerp(A.l, B.l, X), R = lerp(A.l + A.w, B.l + B.w, X), T = lerp(A.t, B.t, Y) + oy * q, Bt = lerp(A.t + A.h, B.t + B.h, Y) + oy * q;
    if (this.mid) { var E = this.edges(); L = E.L; R = E.R; T = E.T; Bt = E.Bt; q = E.q; }
    var w = Math.max(8, R - L), h = Math.max(8, Bt - T), t = this.to, f = this.from;
    s.left = L.toFixed(2) + 'px'; s.top = T.toFixed(2) + 'px'; s.width = w.toFixed(2) + 'px'; s.height = h.toFixed(2) + 'px';
    var rad = Math.round(lerp(this.rA, this.rB, q) * 4) / 4;
    this.put('r', s, 'borderRadius', rad + 'px');
    if (this.st.rim) rimTo(this.st, L, T, w, h, rad);
    /* 玻璃一边长大一边「变厚」：从清玻璃过渡到磨砂，里面的内容才读得清；影子也跟着变深变远 */
    var m = smooth(0.05, 0.75, q), gs = this.st, b = gs.body.style;
    if (f.tint[3] > t.tint[3]) m = dilute(m, A.w * A.h, w * h);   // 从实心的钮长出来：颜色按面积摊薄，见 tint.ts / grown from a solid button: thin the colour out by area
    /* 写在玻璃体自己那一层上。以前写在面板上，这三个量会往下继承：每一帧弹窗里几百个元素都要重算样式，里面的小玻璃还跟着变紫
       Written on the glass layer itself. On the panel they are inherited: every element inside was restyled on every frame, and the small
       glasses in there turned violet along the way */
    /* 普通按钮没有玻璃的模糊和压暗：第一帧照按钮的样子，一离开按钮就很快变成玻璃，不然底下的字和线会清清楚楚地穿过弹窗
       A plain button has none of the glass's blur or dimming. The first frame looks like the button; it turns to glass as soon as it leaves,
       or the text and lines underneath would show sharply through the popup */
    var fb = lerp(f.blur, Math.max(f.blur, 3.5), smooth(0, 0.1, q)), fd = lerp(f.dim, Math.min(f.dim, 0.68), smooth(0, 0.3, q));
    this.put('bl', b, '--lq-blur', (m >= 1 ? t.blur : m <= 0 && (q <= 0 || f.blur >= 3.5) ? f.blur : Math.round(lerp(fb, t.blur, m))) + 'px');   // 半路上取整数：每一种模糊半径显卡都要现编一段程序 / whole pixels on the way: the GPU compiles one program per radius
    this.put('di', b, '--lq-dim', lerp(fd, t.dim, m).toFixed(3));
    this.put('ti', b, '--lq-tint', mixTint(f.tint, t.tint, m));   // 颜色和透明度要一起过渡，见 tint.ts / see tint.ts
    /* 紫钮上半截那层反光、刚按下去的那团光，都跟着化开 / the sheen on a violet button and the glow of the press both dissolve on the way */
    var sheen = (f.sheen || 0) * (1 - m), G = this.glow, ga = G ? G[2] * (1 - smooth(0, 0.3, q)) : 0, bi = [];
    if (ga > 0.004) bi.push('radial-gradient(130px circle at ' + ((w - this.gw) / 2 + G[0]).toFixed(1) + 'px ' + ((h - this.gh) / 2 + G[1]).toFixed(1) + 'px,rgba(255,255,255,' + ga.toFixed(3) + '),rgba(255,255,255,0) 72%)');
    if (sheen > 0.004) bi.push('linear-gradient(180deg,rgba(255,255,255,' + sheen.toFixed(3) + '),rgba(255,255,255,0) 52%)');
    this.put('sh', b, 'backgroundImage', bi.join(','));
    /* 没有底的钮：玻璃从无到有地长出来，缩回去时也慢慢化掉。以前第一帧凭空冒出一颗玻璃、最后一帧整颗消失，底栏像眨了一下。
       淡的是玻璃自己那两层，不是面板：面板带透明度的话，玻璃就取不到后面的画面了
       A trigger with no surface: the glass fades in from nothing and dissolves on the way back. It used to appear whole on the first
       frame and vanish on the last, so the tab bar blinked. The two glass layers fade, not the panel: opacity on the panel would cut off its backdrop */
    var v = this.bare ? smooth(0, 0.2, q) : 1, hl = v * (f.spec == null ? 1 : lerp(f.spec, 1, smooth(0, 0.3, q)));   // hl：边缘那圈高光。普通按钮没有这一圈，也从无到有 / the rim light, which a plain button does not have
    this.put('vb', b, 'opacity', v < 1 ? v.toFixed(3) : ''); this.put('vs', gs.spec.style, 'opacity', hl < 1 ? hl.toFixed(3) : '');
    /* 影子：钮自己的那一份写在面板上，长大一点就化掉（面板还小，重画很便宜）；弹窗的那一大片在单独一层里跟着缩放、淡入
       The shadow: the button's own stays on the panel and dissolves early, while the panel is still small and cheap to repaint; the popup's
       large one lives on its own layer, scaling and fading in with the panel */
    var c = f.shade || SHADE, e = f.edge == null ? 0.3 : f.edge, z = v * (1 - smooth(0, 0.4, q));
    this.put('sd', s, 'boxShadow', '0 0 0 .5px rgba(0,0,0,' + (0.5 * hl).toFixed(2) + ')' + (z > 0.004 ? ',0 ' + c[0] + 'px ' + c[1] + 'px rgba(' + c[2] + ',' + c[3] + ',' + c[4] + ',' + (c[5] * z).toFixed(3) + '),0 2px 10px rgba(0,0,0,' + (e * z).toFixed(3) + ')' : ''));
    var hs = this.sh.style, sx = w / B.w, sy = h / B.h;
    hs.transform = 'translate3d(' + L.toFixed(2) + 'px,' + T.toFixed(2) + 'px,0)' + (Math.abs(sx - 1) > 0.0004 || Math.abs(sy - 1) > 0.0004 ? ' scale(' + sx.toFixed(4) + ',' + sy.toFixed(4) + ')' : '');
    this.put('so', hs, 'opacity', Math.max(0.001, v * smooth(0, 0.6, q)).toFixed(3));   // 从头就留一丝，免得飞到一半才开始画 / never fully off, or it would first paint mid-flight
    if (this.mid) {   // 里面的内容跟着面板一起飞、一起变大，从标题开始露出来
      /* 还看不见的时候先按原大小摆着：浏览器照第一眼的大小来画，从小钮开始就会先画一张小的，飞到一半发现不够清楚又整块重画一遍，手机正好卡在半路
         While still invisible the content sits at full size: the browser paints for the size it first sees, so starting small meant painting
         a small picture and then the whole thing again halfway through, which is exactly where a phone hitched */
      var k = this.state !== 2 && q <= 0.34 ? 1 : Math.min(1, w / B.w);
      this.inner.style.transform = 'translate3d(' + ((w - B.w * k) / 2).toFixed(2) + 'px,0,0)' + (k < 0.9995 ? ' scale(' + k.toFixed(4) + ')' : '');
      /* 打开时从第一帧起就留一丝（千分之一，看不见）：全透明的内容浏览器先不画，等到飞到一半才开始画，正好卡在最显眼的地方
         While opening it starts at 0.001, invisible: fully transparent content isn't painted until halfway through the flight, where the stall shows most */
      var op = this.state === 2 ? smooth(0.42, 0.9, q) : Math.max(0.001, smooth(0.34, 0.78, q));
      this.put('io', this.inner.style, 'opacity', this.still && op > 0.999 ? '' : Math.min(0.999, op).toFixed(3));   // 见 settled / see settled
      var gk = this.gw ? A.w / this.gw : 1, go = 1 - smooth(0, 0.3, q);
      this.ghost.style.transform = 'translate3d(' + ((w - this.gw) / 2).toFixed(2) + 'px,' + ((h - this.gh) / 2).toFixed(2) + 'px,0)' + (Math.abs(gk - 1) > 0.0005 ? ' scale(' + gk.toFixed(4) + ')' : '');
      this.put('go', this.ghost.style, 'opacity', go.toFixed(3)); this.put('gv', this.ghost.style, 'visibility', go > 0 ? '' : 'hidden');
      return;
    }
    this.inner.style.transform = 'translate3d(' + (B.l - L).toFixed(2) + 'px,' + (B.t + oy * q - T).toFixed(2) + 'px,0)';
    this.put('io', this.inner.style, 'opacity', (this.state === 2 ? smooth(0.5, 0.96, q) : Math.max(0.001, smooth(0.3, 0.8, q))).toFixed(3));
    this.ghost.style.transform = 'translate3d(' + (A.l - L).toFixed(2) + 'px,' + (A.t + oy * q - T).toFixed(2) + 'px,0)';
    this.put('go', this.ghost.style, 'opacity', (1 - smooth(0, 0.3, q)).toFixed(3));
  };

  /* ───────── 第一次打开弹窗之前，先在看不见的地方排练一遍 ─────────
     每次打开 App 后的第一个弹窗，显卡要现编二十来段模糊程序、铺一整块画布，手机上会愣住小半秒：钮没了、弹窗还没出来，看着就是闪一下。
     趁没人碰屏幕，按真实大小从小到大画一遍（透明度千分之一，看不见），这些就都备好了。一有人碰屏幕马上收摊。
     样板里标了 data-rehearse 的是按住才出现的透镜（选中块、滑动确认的钮），最后也各画几帧：不然第一次按下去，正好在手指底下愣一下。
     p 是一块闲着的面板，html 是里面放的样板；done(true) 排练完了，done(false) 被打断，过一会儿再来。返回一个「马上停」
     Rehearse once, out of sight, before the first popup opens. The first one after every app start made the GPU compile twenty-odd blur
     programs and allocate a full panel: a phone froze for a good part of a second with the button gone and no popup yet, which reads as a
     flash. While nobody touches the screen, draw it once at real size from small to large at 0.001 opacity. Any touch stops it at once.
     Elements marked data-rehearse are the lenses that only exist under a finger (the selected pill, the slide knob); they get a few frames
     at the end too, or the very first press stalls right under the finger.
     p is an idle panel, html the sample to put in it; done(true) = finished, done(false) = interrupted, try later. Returns a stop function */
  function rehearse(p, html, done) {
    var w = doc.createElement('div'), n = 0, off = false, EV = ['pointerdown', 'wheel', 'keydown'], X = [p.px, p.py, p.tx, p.ty], bw = 0, bh = 0;
    function end(ok) {
      if (off) return;
      off = true;
      EV.forEach(function (k) { doc.removeEventListener(k, stop, true); });
      p.panel.hidden = true; p.inner.innerHTML = ''; p.inner.style.willChange = '';
      lift(p.sh); doc.body.appendChild(p.panel); lift(w); prune();
      X.forEach(function (s) { s.snap(0); }); p.A = p.B = null;
      done(ok);
    }
    function stop() { end(false); }
    function step() {
      if (off) return;
      if (doc.hidden || busy()) return end(false);
      if (n > 20) return press();
      X.forEach(function (s) { s.x = n / 20; });
      p.paint();
      p.st.body.style.setProperty('--lq-blur', n + 'px'); p.memo.bl = '';   // 0–20 的每一种模糊都画到 / every blur radius from 0 to 20
      n++;
      g.requestAnimationFrame(function () { g.requestAnimationFrame(function () { g.setTimeout(step, 40); }); });   // 每一步之间歇一口气，页面上在动的东西不会跟着顿 / a breather between steps so whatever moves on the page stays smooth
    }
    function press() {
      [].forEach.call(p.inner.querySelectorAll('[data-rehearse]'), function (el) { apply(el, el.getAttribute('data-rehearse')); });
      g.setTimeout(function () { end(true); }, 450);
    }
    function stage() {
      if (off) return;
      if (doc.hidden || busy()) return end(false);
      scrimEl();
      bw = Math.min(448, root.clientWidth - 24);
      w.setAttribute('aria-hidden', 'true'); w.setAttribute('data-lq-skip', ''); if ('inert' in w) w.inert = true;
      w.style.cssText = 'position:fixed;left:0;top:0;right:0;bottom:0;overflow:hidden;opacity:.001;pointer-events:none;z-index:70';
      p.inner.innerHTML = html;
      p.inner.style.width = bw + 'px'; p.inner.style.height = 'auto'; p.inner.style.transformOrigin = '0 0'; p.inner.style.willChange = 'transform';
      p.mid = true; p.gw = 96; p.gh = 40; p.rA = 20; p.rB = 34;
      w.appendChild(p.sh); w.appendChild(p.panel); doc.body.appendChild(w); p.panel.hidden = false;
      bh = Math.min(p.inner.offsetHeight || 600, g.innerHeight - 60); p.inner.style.height = bh + 'px';
      p.A = { l: 12, t: g.innerHeight * 0.7, w: 96, h: 40 }; p.B = { l: 12, t: 30, w: bw, h: bh }; p.shadeBox();
      step();
    }
    EV.forEach(function (k) { doc.addEventListener(k, stop, true); });
    /* 边缘折射用的零件图也先画好，一次空闲画一套 / the refraction tiles too, one set per idle slot */
    var R = [34, 32, 30];
    (function tiles() { if (off) return; var r = R.shift(); if (!r) { whenReady(makeTiles(34, 22, p.st.o.curve), stage); return; } makeTiles(r, 22, p.st.o.curve); idle(tiles); })();
    return stop;
  }

  var LQ = g.LQ = {
    refract: REFRACT, calm: CALM, motion: { system: SYS_CALM, pref: MPREF, choose: chooseMotion }, strength: 1, presets: PRESETS,
    mount: mount, apply: apply, auto: auto, autoLens: autoLens, mark: mark, watch: watch, refresh: refreshAll, prune: prune, run: run, Spring: Spring,
    lens: function (track, o) { return track ? new Lens(track, o) : null; },
    toggle: function (el, o) { return el ? new Toggle(el, o) : null; },
    slider: function (el, o) { return el ? new Slider(el, o) : null; },
    confirm: function (el, o) { return el ? new Confirm(el, o) : null; },
    pop: function (o) { return new Pop(o); }, rehearse: rehearse,
    closeAll: closeAll,
    hold: hold, busy: busy, safe: safeInsets,
    slow: function (n) { if (n != null) SLOW = clamp(Number(n) || 1, 1, 20); return SLOW; },
    state: function (el) { return byEl ? byEl.get(el) : null; }
  };
})(window);
export default window.LQ;
