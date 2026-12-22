// @ts-nocheck
// 中秋常驻：右上角的月亮、掠过的薄云、飘落的桂花
// Mid-Autumn ambient: the moon top right, thin clouds passing, osmanthus drifting down
// 只经 ctx 跟页面打交道（见 env.ts），所以同一份代码能在 Worker 里跑，也能在页面里跑。
// Reaches the page only through ctx (see env.ts), so the same code runs in the worker or on the page.

function rnd(a, b) { return a + Math.random() * (b - a); }
function aces(x) { return Math.max(0, Math.min(1, (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14))); }

/* 用 CPU 给小月亮着色（和开场着色器同一套光照），返回 2R+2 大小的 canvas；R 为设备像素；m 为月面像素（可空）
   Shades a small moon on the CPU with the intro shader's lighting; R in device px, m the baked moon pixels (may be null) */
export function moonSprite(mk, m, R, gain) {
  var S = Math.ceil(R * 2) + 2, cv = mk();
  cv.width = cv.height = S;
  var cx = cv.getContext('2d'), img = cx.createImageData(S, S), o = img.data;
  var G = Math.max(16, Math.min(m ? m.n : 16, Math.ceil(R * 2.2))), A = new Float32Array(G * G), H = new Float32Array(G * G), B = new Float32Array(G * G);
  if (m) {
    var k = m.n / G;
    for (var gy = 0; gy < G; gy++) for (var gx = 0; gx < G; gx++) {
      var x0 = Math.floor(gx * k), y0 = Math.floor(gy * k), x1 = Math.max(x0 + 1, Math.floor((gx + 1) * k)), y1 = Math.max(y0 + 1, Math.floor((gy + 1) * k)), sa = 0, sh = 0, sb = 0, cnt = 0;
      for (var yy = y0; yy < y1; yy++) for (var xx = x0; xx < x1; xx++) { var id = (yy * m.n + xx) * 4; sa += m.d[id]; sh += m.d[id + 1]; sb += m.d[id + 2]; cnt++; }
      A[gy * G + gx] = sa / cnt / 255; H[gy * G + gx] = (sh / cnt / 255 - 0.5) / 4; B[gy * G + gx] = sb / cnt / 255;
    }
  } else { for (var z = 0; z < G * G; z++) A[z] = 0.62; }
  function smp(arr, fx, fy) {
    fx = Math.max(0, Math.min(G - 1.001, fx)); fy = Math.max(0, Math.min(G - 1.001, fy));
    var ix = fx | 0, iy = fy | 0, tx = fx - ix, ty = fy - iy, i0 = iy * G + ix;
    return (arr[i0] * (1 - tx) + arr[i0 + 1] * tx) * (1 - ty) + (arr[i0 + G] * (1 - tx) + arr[i0 + G + 1] * tx) * ty;
  }
  var L = [-0.29, 0.12, 0.95], ll = Math.hypot(L[0], L[1], L[2]); L = [L[0] / ll, L[1] / ll, L[2] / ll];
  var c0 = S / 2, step = 2 / G;
  for (var j = 0; j < S; j++) for (var i = 0; i < S; i++) {
    var qx = (i + 0.5 - c0) / R, qy = (c0 - (j + 0.5)) / R, r = Math.sqrt(qx * qx + qy * qy), p = (j * S + i) * 4;
    var aa = Math.max(0, Math.min(1, (1 - r) * R + 0.5));
    if (aa <= 0) { o[p + 3] = 0; continue; }
    var fx = (qx * 0.5 + 0.5) * G - 0.5, fy = (qy * 0.5 + 0.5) * G - 0.5;
    var al = smp(A, fx, fy), sx = (smp(H, fx + 1, fy) - smp(H, fx - 1, fy)) / (2 * step), sy = (smp(H, fx, fy + 1) - smp(H, fx, fy - 1)) / (2 * step);
    var mu = Math.sqrt(Math.max(0, 1 - r * r)), rl = Math.max(0, Math.min(1, (1 - r) / 0.12)), nx = qx - sx * 1.3 * rl, ny = qy - sy * 1.3 * rl, nz = mu, nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl; ny /= nl; nz /= nl;
    var mu0 = Math.max(0, nx * L[0] + ny * L[1] + nz * L[2]);
    var ls = 2 * mu0 / (mu0 + mu + 0.05), sh2 = (ls * 0.62 + mu0 * 1.25 * 0.38) * (0.8 + 0.2 * Math.pow(mu, 0.4));
    var cool = Math.max(0, Math.min(1, (0.62 - al) * 2.2));
    var e = al * sh2 * 2.05 * (gain || 1);
    o[p] = 255 * Math.pow(aces(e * (1.0 - 0.06 * cool)), 1 / 2.2);
    o[p + 1] = 255 * Math.pow(aces(e * (0.92 - 0.0 * cool)), 1 / 2.2);
    o[p + 2] = 255 * Math.pow(aces(e * (0.78 + 0.1 * cool)), 1 / 2.2);
    o[p + 3] = 255 * aa;
  }
  cx.putImageData(img, 0, 0);
  return cv;
}

/* 桂花小花 / one osmanthus floret */
function floretSprite(mk, px, blur, petal) {
  var pad = Math.ceil(blur * 2.5) + Math.ceil(px * 0.4) + 2, S = Math.ceil(px) + pad * 2, c = mk();
  c.width = c.height = S;
  var x = c.getContext('2d'), r = px / 2;
  x.translate(S / 2, S / 2);
  if (blur > 0.3) x.filter = 'blur(' + blur.toFixed(2) + 'px)';
  var gr = x.createRadialGradient(0, 0, 0, 0, 0, r);
  var gw = x.createRadialGradient(0, 0, 0, 0, 0, r * 1.7); gw.addColorStop(0, 'rgba(255,214,150,0.28)'); gw.addColorStop(1, 'rgba(255,214,150,0)');
  x.fillStyle = gw; x.beginPath(); x.arc(0, 0, r * 1.7, 0, Math.PI * 2); x.fill();
  gr.addColorStop(0, '#eea044'); gr.addColorStop(0.4, '#fbc767'); gr.addColorStop(1, '#fff0c6');
  x.fillStyle = gr;
  if (petal) { x.beginPath(); x.ellipse(0, 0, r * 0.55, r, 0, 0, Math.PI * 2); x.fill(); }
  else for (var k = 0; k < 4; k++) { var a = k * Math.PI / 2 + 0.3; x.beginPath(); x.arc(Math.cos(a) * r * 0.46, Math.sin(a) * r * 0.46, r * 0.47, 0, Math.PI * 2); x.fill(); }
  x.filter = 'none';
  if (!petal) { x.fillStyle = 'rgba(200,112,34,0.8)'; x.beginPath(); x.arc(0, 0, r * 0.16, 0, Math.PI * 2); x.fill(); }
  return c;
}

/* 2D 值噪声云条 / a strip of value-noise cloud */
function vnoise2(seed) {
  function h(x, y) { var n = Math.sin(x * 127.1 + y * 311.7 + seed * 74.7) * 43758.5453; return n - Math.floor(n); }
  return function (x, y) {
    var ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy;
    fx = fx * fx * (3 - 2 * fx); fy = fy * fy * (3 - 2 * fy);
    var a = h(ix, iy), b = h(ix + 1, iy), c = h(ix, iy + 1), d = h(ix + 1, iy + 1);
    return (a + (b - a) * fx) + ((c + (d - c) * fx) - (a + (b - a) * fx)) * fy;
  };
}
function cloudStrip(mk, wc, hc, seed) {
  var c = mk(); c.width = wc; c.height = hc;
  var x = c.getContext('2d'), im = x.createImageData(wc, hc), d = im.data, n = vnoise2(seed);
  for (var j = 0; j < hc; j++) for (var i = 0; i < wc; i++) {
    var u = i / wc, v = j / hc, f = 0, a = 0.5, fr = 1;
    for (var o = 0; o < 5; o++) { f += a * n(u * 7 * fr + o * 13, v * 2.2 * fr + o * 7); a *= 0.5; fr *= 2.1; }
    var env = Math.sin(Math.PI * u) * Math.pow(Math.sin(Math.PI * v), 1.6);
    var den = Math.max(0, Math.min(1, (f * env * 1.15 - 0.22) / 0.4));
    var p = (j * wc + i) * 4; d[p] = d[p + 1] = d[p + 2] = 255; d[p + 3] = 255 * den * den * (3 - 2 * den);
  }
  x.putImageData(im, 0, 0);
  return c;
}

export function ambient(ctx) {
  var c = ctx.canvas, x = c.getContext('2d'), W, H, D, phone, L = {}, raf = 0, dead = false, pend = false;
  var clouds = [], petals = [], sprMoon = null, sprites = [], layer = ctx.mk(), lx = layer.getContext('2d');
  /* 重活（月亮、云、桂花贴图）不在切换那一帧做：空闲时分几步做完，做好之前只画月光底和光晕 */
  var MAP = null, idles = [];
  function idleRun(fn) { idles.push(ctx.idle(function () { if (!dead) fn(); })); }
  function calmDraw() { if (ctx.calm && sprites.length) draw(7.3); }
  function needMoon() {
    if (MAP) idleRun(function () { buildMoon(); calmDraw(); });
    else if (!pend) {
      pend = true;   /* 月面像素要页面那边的 WebGL 烘 / the moon's pixels are baked by the page's WebGL */
      ctx.asset(function (m, cached) {
        if (dead) return;
        MAP = m;
        if (cached) needMoon(); else { buildMoon(); calmDraw(); }
      });
    }
  }
  function layout(m) {
    W = m.w; H = m.h; D = m.dpr; phone = W < 760;
    L.R = phone ? 40 : 74; L.x = W - (phone ? 34 : 64); L.y = phone ? 58 : 40;
    layer.width = Math.ceil(W * D / 2); layer.height = Math.ceil(H * D / 2);
    if (sprites.length) { needMoon(); return; }
    if (pend) return;
    pend = true;
    idleRun(function () {
      for (var b = 0; b < 3; b++) { sprites.push(floretSprite(ctx.mk, 10 * D, [0, 1.2, 2.6][b] * D, false)); sprites.push(floretSprite(ctx.mk, 8 * D, [0, 1.2, 2.6][b] * D, true)); }
      var NPt = phone ? 4 : 7;
      for (var i = 0; i < NPt; i++) petals.push(newPetal(true));
      idleRun(function () {
        for (var s = 0; s < 4; s++) clouds.push({ img: cloudStrip(ctx.mk, 260, 46, s * 3.7 + 1), u: Math.random(), sp: rnd(0.0035, 0.007) * (s % 2 ? 1 : 0.8), dy: [-0.55, 0.35, 0.9, -1.4][s], w: [5.2, 4.2, 6, 3.6][s], h: [0.9, 0.7, 1.1, 0.55][s], a: [0.75, 0.6, 0.5, 0.45][s] });
        pend = false; needMoon(); calmDraw();
      });
    });
  }
  function buildMoon() {
    var raw = moonSprite(ctx.mk, MAP, L.R * D, 1.0), m = ctx.mk(); m.width = raw.width + 8; m.height = raw.height + 8;
    var sx = m.getContext('2d'); sx.filter = 'blur(' + (0.5 * D).toFixed(2) + 'px)'; sx.drawImage(raw, 4, 4); sprMoon = m;
  }
  function newPetal(init) {
    var bl = Math.random() < 0.6 ? 2 : 1;
    return { x: rnd(0, W), y: init ? rnd(0, H) : -20, vy: rnd(7, 13), vx: rnd(3, 8), ph: Math.random() * 6.28, fw: rnd(0.3, 0.6), rot: Math.random() * 6.28, vr: rnd(-0.5, 0.5), kind: Math.random() < 0.3 ? 1 : 0, bl: bl, a: bl === 2 ? rnd(0.4, 0.55) : rnd(0.45, 0.6), s: bl === 2 ? rnd(1.2, 1.6) : rnd(0.85, 1.1) };
  }
  layout(ctx);
  ctx.resize(function (m) { layout(m); calmDraw(); });

  function draw(t) {
    var R = L.R * D, mx = L.x * D, my = L.y * D;
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.clearRect(0, 0, c.width, c.height);
    /* 月光铺在顶部的一层极淡的光 */
    var wash = x.createRadialGradient(mx, my, R, mx, my, R * 9);
    wash.addColorStop(0, 'rgba(255,228,180,0.075)'); wash.addColorStop(0.35, 'rgba(200,190,220,0.025)'); wash.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = wash; x.fillRect(0, 0, c.width, Math.min(c.height, my + R * 9));
    var halo = x.createRadialGradient(mx, my, R * 0.95, mx, my, R * 3.2);
    halo.addColorStop(0, 'rgba(255,232,190,0.30)'); halo.addColorStop(0.25, 'rgba(255,225,180,0.10)'); halo.addColorStop(1, 'rgba(255,220,170,0)');
    x.fillStyle = halo; x.beginPath(); x.arc(mx, my, R * 3.2, 0, 6.2832); x.fill();
    if (sprMoon) { x.globalAlpha = 0.44; x.drawImage(sprMoon, mx - sprMoon.width / 2, my - sprMoon.height / 2); x.globalAlpha = 1; }
    /* 云：先画进半分辨率的层，再按离月亮的距离上色（近处被照亮，远处是暗灰） */
    lx.setTransform(1, 0, 0, 1, 0, 0); lx.globalCompositeOperation = 'source-over'; lx.clearRect(0, 0, layer.width, layer.height);
    var hs = 0.5;
    for (var i = 0; i < clouds.length; i++) {
      var cl = clouds[i], cw = cl.w * R * hs * 2.2, chh = cl.h * R * hs * 2.2, span = cw + layer.width * 0.35;
      var u = (cl.u + t * cl.sp) % 1, cx = mx * hs - span * 0.55 + u * span, cy = my * hs + cl.dy * R * hs - chh / 2;
      lx.globalAlpha = cl.a * Math.sin(Math.PI * u);
      lx.drawImage(cl.img, cx - cw / 2, cy, cw, chh);
    }
    lx.globalAlpha = 1; lx.globalCompositeOperation = 'source-in';
    var lg = lx.createRadialGradient(mx * hs, my * hs, 0, mx * hs, my * hs, R * hs * 6);
    lg.addColorStop(0, 'rgba(255,244,222,0.95)'); lg.addColorStop(0.22, 'rgba(236,226,214,0.55)'); lg.addColorStop(0.55, 'rgba(150,156,180,0.22)'); lg.addColorStop(1, 'rgba(90,96,120,0.10)');
    lx.fillStyle = lg; lx.fillRect(0, 0, layer.width, layer.height);
    x.drawImage(layer, 0, 0, c.width, c.height);
    /* 桂花 */
    for (var k = 0; k < petals.length; k++) {
      var p = petals[k], spr = sprites[p.bl * 2 + p.kind];
      var px = (p.x + Math.sin(t * p.fw + p.ph) * 18) * D, py = p.y * D, fl = Math.cos(t * p.fw * 1.4 + p.ph);
      x.setTransform(Math.cos(p.rot + t * p.vr) * p.s * Math.max(0.25, Math.abs(fl)), Math.sin(p.rot + t * p.vr) * p.s * Math.max(0.25, Math.abs(fl)), -Math.sin(p.rot + t * p.vr) * p.s, Math.cos(p.rot + t * p.vr) * p.s, px, py);
      x.globalAlpha = p.a * Math.min(1, py / (60 * D) + 0.2);
      x.drawImage(spr, -spr.width / 2, -spr.height / 2);
    }
    x.setTransform(1, 0, 0, 1, 0, 0); x.globalAlpha = 1;
  }
  var stopIdle = function () { idles.forEach(function (f) { f(); }); };
  if (ctx.calm) { return function () { dead = true; stopIdle(); }; }
  var t0 = performance.now(), lastDraw = 0, prev = t0;
  function loop(now) {
    if (dead) return;
    pace.next();
    if (ctx.hidden() || ctx.busy()) { prev = now; return; }   /* 弹窗正在长大时先停 / hold while a popup animates */
    var dt = Math.min(0.1, (now - prev) / 1000); prev = now;
    for (var k = 0; k < petals.length; k++) { var p = petals[k]; p.y += p.vy * dt; p.x += p.vx * dt * (0.6 + 0.4 * Math.sin(now / 3000 + p.ph)); if (p.y > H + 24 || p.x > W + 30) petals[k] = newPetal(false); }
    if (now - lastDraw < 32) return;
    lastDraw = now;
    draw((now - t0) / 1000 + 4);
  }
  var pace = ctx.pacer(loop);
  pace.next();
  return function () { dead = true; pace.stop(); stopIdle(); };
}
